import Anthropic from "@anthropic-ai/sdk";
import { settleOnFailure } from "@saas/llm-guard";
import { resolveClaudeModel } from "../config/models";
import { buildUserPrompt, SYSTEM_INSTRUCTIONS } from "./prompt";
import { SUBSIDY_OUTPUT_JSON_SCHEMA } from "./output-schema";
import { SubsidyExtractionSchema, type SubsidyExtraction, type DiffAnalysisRequest } from "./schema";
import { recordAiFailure, type AlertSink, type FailureThresholdTracker } from "./alerts";
import { findUnsourcedFields } from "./grounding";
import { DEFAULT_ESTIMATED_TOKENS_PER_REQUEST, type TenantUsageGuard } from "./usage-guard";

const PIPELINE_NAME = "gov-doc-engine.subsidy-extraction";

export class AiApiUnavailableError extends Error {}
export class AiUsageLimitExceededError extends Error {}
export class AiResponseParseError extends Error {}
/**
 * 出力の上限 (max_tokens) で応答が打ち切られた。JSON が途中で切れているので、
 * 解析の失敗と同じ扱いで呼び出し側に返す (AiResponseParseError を継承)。
 */
export class AiResponseTruncatedError extends AiResponseParseError {}
export class AiRefusalError extends Error {}

/**
 * 1回の呼び出しの出力の上限。既定のモデル (claude-opus-5-5) は思考を切れず、
 * effort が low でも思考と JSON が同じ上限を分け合う。前の 2048 では JSON の前に
 * 上限に届くおそれがあるので広げた。実際に使った分だけが finalize で精算される。
 */
export const MAX_OUTPUT_TOKENS = 8192;

/**
 * output_config.effort を受け付けないモデル。1つ前の既定の Haiku 4.5 は
 * effort を送ると 400 になるので、このモデルのときだけ effort を外す。
 */
function supportsEffort(model: string): boolean {
  return !model.startsWith("claude-haiku-4-5");
}

/** claude-api スキルが要求する最小限のレスポンス形。実 SDK の型に依存しない。 */
export interface ClaudeMessageResponse {
  stop_reason: string | null;
  content: Array<{ type: string; text?: string }>;
  usage: {
    input_tokens: number;
    output_tokens: number;
    /**
     * cache_control 使用時、Anthropic はキャッシュ書き込み/読み出しトークンを
     * input_tokens (非キャッシュ分のみ) とは別勘定で返す。これらを実測合算に
     * 含めないと finalize の払い戻しが過多になり、テナントが月次上限を
     * 実質すり抜けられる (Codex P2 指摘)。SDK/プロバイダによっては欠落・null に
     * なり得るため optional/null-safe に扱う。
     */
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  };
}

/**
 * 実測トークンの合算。プロンプト総量 =
 * input_tokens(非キャッシュ分) + cache_creation + cache_read、これに output_tokens を加える。
 * cache フィールドは optional/null-safe（未提供なら 0 扱い）。
 */
export function totalTokensFromUsage(usage: ClaudeMessageResponse["usage"]): number {
  return (
    usage.input_tokens +
    usage.output_tokens +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  );
}

/**
 * Anthropic SDK バージョンへの結合を1箇所（createAnthropicClaudeClient）に閉じ込めるための
 * 最小インターフェイス。テストではこの形を満たす plain object を注入し、実 SDK を
 * インスタンス化しない（= 実 Claude API 課金呼び出しはテストで発生しない）。
 */
export interface ClaudeMessagesClient {
  messages: {
    create(params: {
      model: string;
      max_tokens: number;
      system?: Array<{ type: "text"; text: string; cache_control?: { type: "ephemeral" } }>;
      messages: Array<{ role: "user"; content: string }>;
      output_config?: {
        effort?: "low" | "medium" | "high" | "max";
        format?: { type: "json_schema"; schema: Record<string, unknown> };
      };
    }): Promise<ClaudeMessageResponse>;
  };
}

/**
 * 実 Anthropic SDK を ClaudeMessagesClient に適合させるファクトリ。
 * 自動再試行は切ってある (maxRetries: 0)。再試行は analyzeDiff が受け持ち、
 * 試行ごとに予約を取り直して精算する (retry オプション)。
 * SDK バージョン差異による型の結合はここに閉じ込め、呼び出し側は narrow interface
 * のみを意識すればよいようにする。
 */
export function createAnthropicClaudeClient(apiKey: string): ClaudeMessagesClient {
  // SDK の自動再試行は切る。再試行があると、課金された可能性のある 502 や通信断の
  // あとに 429 で終わった場合、analyzeDiff には最後の 429 だけが届き、予約を全額
  // 戻してしまう (PR #73 の Codex P1)。1回の予約に対して上流へ送るのは1回だけにし、
  // 失敗の精算は settleOnFailure がその1回の結果で決める。
  const sdk = new Anthropic({ apiKey, maxRetries: 0 });
  return {
    messages: {
      create: (params) =>
        sdk.messages.create(
          params as Anthropic.MessageCreateParamsNonStreaming,
        ) as unknown as Promise<ClaudeMessageResponse>,
    },
  };
}

/**
 * 環境変数から Claude クライアントを構築する。ANTHROPIC_API_KEY が未設定なら null を返す。
 * null の場合のアラート送出は analyzeDiff() 側が担う（ここでは投げない）。
 */
export function createClaudeClientFromEnv(
  env: Record<string, string | undefined> = process.env,
): ClaudeMessagesClient | null {
  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  return createAnthropicClaudeClient(apiKey);
}

/**
 * analyzeDiff の再試行の設定。SDK の自動再試行を切ったので (PR #73)、一時的な 429 や
 * 529 で失敗しないよう analyzeDiff が呼び直す。既定は SDK の既定 (再試行2回) と同じ
 * 3回の試行、待ちは 0.5 秒から倍にして 8 秒で頭打ち。上流が retry-after で待ちを
 * 指定したときは 60 秒まで従う。
 */
export interface AnalyzeDiffRetryOptions {
  /** 上流へ送る回数の上限 (最初の1回を含む)。1 で再試行しない。既定 3。 */
  maxAttempts?: number;
  /** 1回目の再試行の前の待ち (ミリ秒)。以後は倍にする。既定 500。 */
  baseDelayMs?: number;
  /** 倍にしていく待ちの上限 (ミリ秒)。既定 8000。 */
  maxDelayMs?: number;
  /**
   * 上流が retry-after で指定した待ちに従う上限 (ミリ秒)。既定 60000。これを超える
   * 指定のときは呼び直さない (早く送り直しても、また断られるだけになる)。
   * 以前の SDK の自動再試行は上限なしで従っていた。
   */
  maxRetryAfterMs?: number;
}

export const DEFAULT_ANALYZE_RETRY: Required<AnalyzeDiffRetryOptions> = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 8000,
  maxRetryAfterMs: 60_000,
};

export interface AnalyzeDiffDeps {
  /** null の場合 ANTHROPIC_API_KEY 未設定として扱い、アラートを出して呼び出しをスキップする。 */
  client: ClaudeMessagesClient | null;
  usageGuard: TenantUsageGuard;
  alertSink: AlertSink;
  failureTracker: FailureThresholdTracker;
  model?: string;
  now?: () => Date;
  retry?: AnalyzeDiffRetryOptions;
  /** 再試行の前の待ち。試験で差し替える。既定は setTimeout。 */
  sleep?: (ms: number) => Promise<void>;
}

function headerOf(err: unknown, name: string): string | null {
  const headers = (err as { headers?: unknown } | null)?.headers;
  if (!headers || typeof headers !== "object") return null;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
  // ふつうのオブジェクトでも、Headers と同じく名前の大文字と小文字を区別しない。
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name && typeof value === "string") return value;
  }
  return null;
}

/**
 * 呼び直してよい失敗か。SDK の自動再試行と同じ条件にする: x-should-retry が
 * あればそれに従い、無ければ 408、409、429、5xx と、接続の失敗 (APIConnectionError と
 * その時間切れ)。中断や 4xx の拒否、状態の無いふつうの例外は呼び直さない。
 */
export function isRetryableCallError(err: unknown): boolean {
  const shouldRetry = headerOf(err, "x-should-retry");
  if (shouldRetry === "true") return true;
  if (shouldRetry === "false") return false;
  if (err instanceof Anthropic.APIConnectionError) return true;
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== "number") return false;
  return status === 408 || status === 409 || status === 429 || (status >= 500 && status < 600);
}

/**
 * 次の試行までの待ち (ミリ秒)。retry-after-ms、retry-after (秒か日時) があれば従い、
 * それが maxRetryAfterMs を超えるなら null (呼び直さない)。無ければ baseDelayMs から倍にして
 * maxDelayMs で頭打ちにし、最大 25% を引いて揺らす。
 */
export function retryDelayMs(
  err: unknown,
  retryNumber: number,
  options: Required<AnalyzeDiffRetryOptions>,
  nowMs: number = Date.now(),
): number | null {
  let fromHeader: number | undefined;
  const ms = headerOf(err, "retry-after-ms");
  // SDK と同じく、retry-after-ms が 0 のときは retry-after を見る。
  if (ms !== null && parseFloat(ms) > 0) fromHeader = parseFloat(ms);
  const after = headerOf(err, "retry-after");
  if (fromHeader === undefined && after !== null) {
    const seconds = parseFloat(after);
    fromHeader = Number.isNaN(seconds) ? Date.parse(after) - nowMs : seconds * 1000;
    if (Number.isNaN(fromHeader)) fromHeader = undefined;
  }
  if (fromHeader !== undefined) {
    if (fromHeader > options.maxRetryAfterMs) return null;
    return Math.max(0, fromHeader);
  }
  const backoff = Math.min(options.baseDelayMs * 2 ** (retryNumber - 1), options.maxDelayMs);
  return backoff * (1 - Math.random() * 0.25);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 再試行の回数の上限の上限。設定の誤りで上流へ送り続けないようにする。 */
const MAX_ATTEMPTS_LIMIT = 10;
/** setTimeout が受け付ける待ちの上限 (約24.8日)。 */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * 再試行の設定を確かめて既定値と合わせる。回数は 1 以上 MAX_ATTEMPTS_LIMIT 以下の整数、
 * 待ちは有限の 0 以上 (setTimeout の上限まで)。外れていたら予約の前に RangeError を投げる。
 * Infinity や NaN を通すと、429 が続いたときに予約が戻り続けて止まらなくなるため。
 */
export function resolveRetryOptions(options: AnalyzeDiffRetryOptions = {}): Required<AnalyzeDiffRetryOptions> {
  // undefined を渡された項目は既定値にする (スプレッドだと undefined で上書きされる)。
  const merged: Required<AnalyzeDiffRetryOptions> = {
    maxAttempts: options.maxAttempts ?? DEFAULT_ANALYZE_RETRY.maxAttempts,
    baseDelayMs: options.baseDelayMs ?? DEFAULT_ANALYZE_RETRY.baseDelayMs,
    maxDelayMs: options.maxDelayMs ?? DEFAULT_ANALYZE_RETRY.maxDelayMs,
    maxRetryAfterMs: options.maxRetryAfterMs ?? DEFAULT_ANALYZE_RETRY.maxRetryAfterMs,
  };
  const { maxAttempts, baseDelayMs, maxDelayMs, maxRetryAfterMs } = merged;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) {
    throw new RangeError(`retry.maxAttempts must be an integer from 1 to ${MAX_ATTEMPTS_LIMIT}`);
  }
  for (const [name, value] of [
    ["baseDelayMs", baseDelayMs],
    ["maxDelayMs", maxDelayMs],
    ["maxRetryAfterMs", maxRetryAfterMs],
  ] as const) {
    if (!Number.isFinite(value) || value < 0 || value > MAX_TIMER_MS) {
      throw new RangeError(`retry.${name} must be a finite number from 0 to ${MAX_TIMER_MS}`);
    }
  }
  return merged;
}

/**
 * 精算の書き込みの失敗を usage_settle_error として記録する。記録先が投げても、
 * 呼び出し元が扱っている上流のエラーや結果を失わないよう、ここで受け止める。
 */
async function recordSettleError(deps: AnalyzeDiffDeps, detail: string, at: Date): Promise<void> {
  try {
    await recordAiFailure(
      deps.alertSink,
      deps.failureTracker,
      { pipeline: PIPELINE_NAME, reason: "usage_settle_error", detail },
      at,
    );
  } catch (alertErr) {
    console.warn("[gov-doc-engine] failed to record usage_settle_error:", alertErr);
  }
}

/**
 * 差分 → 構造化 JSON 抽出のメイン関数。KB教訓3件をすべてこの関数の実行パスに内蔵する:
 *   1. llm_api_unbounded_text_input: DiffAnalysisRequestSchema が入力長を検証済み
 *      (呼び出し元が request を DiffAnalysisRequestSchema.parse() してから渡す前提)
 *   2. claude_api_user_cost_limit_missing: usageGuard.reserve/finalize/release
 *   3. ai_api_silent_degradation_no_alert: recordAiFailure を全失敗経路で呼ぶ
 *      (APIキー不在 / 呼び出し失敗 / refusal / JSON パース失敗)
 */
export async function analyzeDiff(
  request: DiffAnalysisRequest,
  deps: AnalyzeDiffDeps,
): Promise<SubsidyExtraction> {
  const now = deps.now ?? (() => new Date());

  if (!deps.client) {
    await recordAiFailure(
      deps.alertSink,
      deps.failureTracker,
      { pipeline: PIPELINE_NAME, reason: "api_key_missing" },
      now(),
    );
    throw new AiApiUnavailableError("ANTHROPIC_API_KEY is not configured — gov-doc-engine cannot call Claude");
  }

  const estimatedTokens = DEFAULT_ESTIMATED_TOKENS_PER_REQUEST;
  // 設定の誤りは予約や送信の前に止める。
  const retry = resolveRetryOptions(deps.retry);
  // reserve() は予約時の期間バケットキーを保持する Reservation を返す。
  // finalize/release にこのハンドルを渡すことで、UTC日/月境界を跨いだ補正が
  // 必ず予約時のバケットに当たる (Codex review 2026-07-06 P2 on PR #39)。
  let reservation = await deps.usageGuard.reserve(request.tenantId, estimatedTokens);
  if (!reservation) {
    throw new AiUsageLimitExceededError(`Tenant ${request.tenantId} exceeded its monthly Claude usage budget`);
  }

  const model = deps.model ?? resolveClaudeModel();
  const maxAttempts = retry.maxAttempts;
  const sleep = deps.sleep ?? defaultSleep;

  // 1回の予約で上流へ送るのは1回だけ (PR #73)。失敗したらその1回の結果で精算し、
  // 呼び直すときは予約を取り直す。
  let response: ClaudeMessageResponse;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await deps.client.messages.create({
        model,
        max_tokens: MAX_OUTPUT_TOKENS,
        // 抽出タスクなので低コストの effort で十分。
        output_config: {
          ...(supportsEffort(model) ? { effort: "low" as const } : {}),
          format: { type: "json_schema", schema: SUBSIDY_OUTPUT_JSON_SCHEMA },
        },
        // system prompt は全呼び出しで不変 → cache_control でキャッシュしコストを抑える。
        system: [{ type: "text", text: SYSTEM_INSTRUCTIONS, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: buildUserPrompt(request) }],
      });
      break;
    } catch (err) {
      const outcome = await settleOnFailure(deps.usageGuard, reservation, err);
      if (outcome === "release_failed" || outcome === "finalize_failed") {
        // 精算を台帳に書けなかった。黙っていると台帳のずれに気づけない (PR #73 の Codex P2)。
        await recordSettleError(deps, outcome, now());
      }

      let next: Awaited<ReturnType<TenantUsageGuard["reserve"]>> = null;
      if (attempt < maxAttempts && isRetryableCallError(err)) {
        const wait = retryDelayMs(err, attempt, retry, now().getTime());
        if (wait !== null) {
          await sleep(wait);
          // 取り直しの予約が上限で断られたら、呼び直さずに上流のエラーを返す。
          // 予約の失敗 (DB の障害) も同じく呼び直しを止める。
          next = await deps.usageGuard.reserve(request.tenantId, estimatedTokens).catch((reserveErr) => {
            console.warn("[gov-doc-engine] reserve failed before a retry; giving up:", reserveErr);
            return null;
          });
        }
      }
      if (next) {
        reservation = next;
        continue;
      }

      try {
        await recordAiFailure(
          deps.alertSink,
          deps.failureTracker,
          {
            pipeline: PIPELINE_NAME,
            reason: "call_error",
            detail: `${err instanceof Error ? err.message : String(err)} (attempts: ${attempt})`,
          },
          now(),
        );
      } catch (alertErr) {
        // 記録先が落ちていても、上流のエラーを呼び出し側へ届ける。
        console.warn("[gov-doc-engine] failed to record call_error:", alertErr);
      }
      throw err;
    }
  }

  // 呼び出し自体は成功した（トークンは実際に消費された）ので、パース結果に関わらず先に確定させる。
  // cache_creation/cache_read も含めた総量で確定する (Codex P2: input+output のみだと過小計上)。
  const actualTokens = totalTokensFromUsage(response.usage);
  try {
    await deps.usageGuard.finalize(reservation, actualTokens);
  } catch (finalizeErr) {
    // 成功した呼び出しの確定を台帳に書けなかった。今までどおり投げるが、先に記録する。
    await recordSettleError(deps, "finalize_failed_after_success", now());
    throw finalizeErr;
  }

  if (response.stop_reason === "refusal") {
    await recordAiFailure(deps.alertSink, deps.failureTracker, { pipeline: PIPELINE_NAME, reason: "refusal" }, now());
    throw new AiRefusalError("Claude declined the request (stop_reason: refusal)");
  }

  if (response.stop_reason === "max_tokens") {
    await recordAiFailure(
      deps.alertSink,
      deps.failureTracker,
      { pipeline: PIPELINE_NAME, reason: "max_tokens" },
      now(),
    );
    throw new AiResponseTruncatedError("Claude response was cut off at max_tokens");
  }

  const textBlock = response.content.find((b) => b.type === "text" && typeof b.text === "string");
  if (!textBlock?.text) {
    await recordAiFailure(
      deps.alertSink,
      deps.failureTracker,
      { pipeline: PIPELINE_NAME, reason: "json_parse_error", detail: "no text content in Claude response" },
      now(),
    );
    throw new AiResponseParseError("Claude response contained no text content");
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(textBlock.text);
  } catch (err) {
    await recordAiFailure(
      deps.alertSink,
      deps.failureTracker,
      { pipeline: PIPELINE_NAME, reason: "json_parse_error", detail: err instanceof Error ? err.message : String(err) },
      now(),
    );
    throw new AiResponseParseError("Claude response was not valid JSON");
  }

  const parsed = SubsidyExtractionSchema.safeParse(parsedJson);
  if (!parsed.success) {
    await recordAiFailure(
      deps.alertSink,
      deps.failureTracker,
      { pipeline: PIPELINE_NAME, reason: "json_parse_error", detail: parsed.error.message },
      now(),
    );
    throw new AiResponseParseError(`Claude response failed schema validation: ${parsed.error.message}`);
  }

  const data = parsed.data;

  // sourceUrl は AI の自己申告を信用せず、常にリクエストの URL で上書きする
  // (AI が本文中の別 URL を返しても、照合対象は収集元の URL に固定する)。
  data.sourceUrl = request.sourceUrl;

  // 数値グラウンディング: 本文に根拠の無い金額・締切日を検出する。
  // 1件以上あれば confidence を low に落とし unsourcedFields に積んで返す
  // (抽出そのものは捨てない)。detail はフィールド名のみ — 本文や金額は載せない。
  const unsourced = findUnsourcedFields(data, request.currentText);
  if (unsourced.length > 0) {
    data.confidence = "low";
    data.unsourcedFields = unsourced;
    await recordAiFailure(
      deps.alertSink,
      deps.failureTracker,
      { pipeline: PIPELINE_NAME, reason: "unsourced_numeric", detail: unsourced.join(",") },
      now(),
    );
  }

  return data;
}
