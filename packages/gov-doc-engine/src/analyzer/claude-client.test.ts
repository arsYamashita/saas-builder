import { describe, it, expect, vi } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import {
  analyzeDiff,
  retryDelayMs,
  isRetryableCallError,
  DEFAULT_ANALYZE_RETRY,
  createAnthropicClaudeClient,
  totalTokensFromUsage,
  AiApiUnavailableError,
  AiUsageLimitExceededError,
  AiResponseParseError,
  AiResponseTruncatedError,
  AiRefusalError,
  MAX_OUTPUT_TOKENS,
  type ClaudeMessagesClient,
  type ClaudeMessageResponse,
} from "./claude-client";
import { MODELS } from "@saas/llm-guard";
import { InMemoryTenantUsageGuard } from "./usage-guard";
import { FailureThresholdTracker, InMemoryAlertSink } from "./alerts";
import type { DiffAnalysisRequest } from "./schema";

// このテストファイルは実 Claude API を一切呼ばない。ClaudeMessagesClient は
// すべてテスト用のフェイク/モックであり、ネットワークにもコストにも触れない。

function makeRequest(overrides: Partial<DiffAnalysisRequest> = {}): DiffAnalysisRequest {
  return {
    tenantId: "tenant-1",
    sourceId: "mirasapo-plus-subsidy-search",
    sourceUrl: "https://mirasapo-plus.go.jp/subsidy/",
    previousText: "ものづくり補助金のみ掲載",
    // VALID_EXTRACTION の金額(5万〜450万)・締切(2026年8月28日)を本文に含めることで
    // 数値グラウンディングが通り、confidence 据え置き・アラート0件になる。
    currentText:
      "ものづくり補助金 + IT導入補助金2026 通常枠が追加。補助額は5万円から450万円、申請期限は2026年8月28日。",
    ...overrides,
  };
}

function makeClient(response: ClaudeMessageResponse): ClaudeMessagesClient {
  return { messages: { create: vi.fn().mockResolvedValue(response) } };
}

const VALID_EXTRACTION = {
  isRelevant: true,
  subsidyName: "IT導入補助金2026（通常枠）",
  targetIndustries: ["全業種"],
  amount: { min: 50_000, max: 4_500_000, unit: "JPY", description: "補助率1/2以内" },
  applicationDeadline: { date: "2026-08-28", description: null },
  summary: "IT導入補助金2026 通常枠が新設された。",
  sourceUrl: "https://mirasapo-plus.go.jp/subsidy/",
  confidence: "high",
};

function makeDeps(client: ClaudeMessagesClient | null) {
  return {
    client,
    // 後方互換シグネチャ: 第1引数 = 月次上限（移設前の gov-doc-engine と同じ）。
    // 日次上限は options で明示オプトイン — このテストは月次のみ検証する。
    usageGuard: new InMemoryTenantUsageGuard(1_000_000),
    alertSink: new InMemoryAlertSink(),
    failureTracker: new FailureThresholdTracker(60, 3),
    // 再試行の待ちは試験では入れない（待った時間は sleeps に残す）
    sleep: vi.fn(async (_ms: number) => {}),
  };
}

describe("analyzeDiff", () => {
  it("returns a validated SubsidyExtraction on success and finalizes usage to the actual token count", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
      usage: { input_tokens: 1200, output_tokens: 300 },
    });
    const deps = makeDeps(client);

    const result = await analyzeDiff(makeRequest(), deps);

    expect(result.subsidyName).toBe("IT導入補助金2026（通常枠）");
    expect(result.amount.max).toBe(4_500_000);
    // 予約 8000 (DEFAULT_ESTIMATED_TOKENS_PER_REQUEST) -> 実測 1500 に補正
    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(1500);
    expect(deps.alertSink.failures).toHaveLength(0);
  });

  it("throws AiApiUnavailableError and alerts when client is null (ANTHROPIC_API_KEY missing)", async () => {
    const deps = makeDeps(null);
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toThrow(AiApiUnavailableError);
    expect(deps.alertSink.failures).toHaveLength(1);
    expect(deps.alertSink.failures[0].reason).toBe("api_key_missing");
  });

  it("throws AiUsageLimitExceededError when the tenant is over budget, without calling Claude at all", async () => {
    const client = makeClient({ stop_reason: "end_turn", content: [], usage: { input_tokens: 0, output_tokens: 0 } });
    const deps = makeDeps(client);
    await deps.usageGuard.reserve("tenant-1", 999_999); // exhaust the tenant's budget first

    await expect(analyzeDiff(makeRequest(), deps)).rejects.toThrow(AiUsageLimitExceededError);
    expect(client.messages.create).not.toHaveBeenCalled();
  });

  it("releases the reservation and alerts when the provider rejects with a 4xx status", async () => {
    const rejection = Object.assign(new Error("rate limited"), { status: 429 });
    const client: ClaudeMessagesClient = {
      messages: { create: vi.fn().mockRejectedValue(rejection) },
    };
    const deps = makeDeps(client);

    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(rejection);
    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(0); // reservation released, no residual charge
    expect(deps.alertSink.failures.map((f) => f.reason)).toContain("call_error");
  });

  it.each([500, 502, 529])(
    "keeps the estimate charged when the provider fails with %i (may have been billed already)",
    async (status) => {
      const failure = Object.assign(new Error("upstream error"), { status });
      const client: ClaudeMessagesClient = {
        messages: { create: vi.fn().mockRejectedValue(failure) },
      };
      // 1回の試行の精算だけを見る（再試行は別の describe で見る）
      const deps = { ...makeDeps(client), retry: { maxAttempts: 1 } };

      await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
      expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(8000);
      expect(deps.alertSink.failures.map((f) => f.reason)).toContain("call_error");
    },
  );

  it("keeps the estimate charged and rethrows when the call fails without a status", async () => {
    const failure = new Error("socket hang up");
    const client: ClaudeMessagesClient = {
      messages: { create: vi.fn().mockRejectedValue(failure) },
    };
    const deps = makeDeps(client);

    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    // 予約 8000 (DEFAULT_ESTIMATED_TOKENS_PER_REQUEST) が見込み額のまま残る
    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(8000);
    expect(deps.alertSink.failures.map((f) => f.reason)).toContain("call_error");
  });

  it("throws AiRefusalError and alerts on stop_reason: refusal", async () => {
    const client = makeClient({ stop_reason: "refusal", content: [], usage: { input_tokens: 100, output_tokens: 0 } });
    const deps = makeDeps(client);

    await expect(analyzeDiff(makeRequest(), deps)).rejects.toThrow(AiRefusalError);
    expect(deps.alertSink.failures.map((f) => f.reason)).toContain("refusal");
  });

  it("throws AiResponseTruncatedError and alerts max_tokens when the reply hits the output cap", async () => {
    const client = makeClient({
      stop_reason: "max_tokens",
      content: [{ type: "text", text: '{"isRelevant": tr' }],
      usage: { input_tokens: 100, output_tokens: MAX_OUTPUT_TOKENS },
    });
    const deps = makeDeps(client);

    const err = await analyzeDiff(makeRequest(), deps).catch((e) => e);
    expect(err).toBeInstanceOf(AiResponseTruncatedError);
    // 既存の呼び出し側が AiResponseParseError で受けていても拾えること
    expect(err).toBeInstanceOf(AiResponseParseError);
    expect(deps.alertSink.failures.map((f) => f.reason)).toEqual(["max_tokens"]);
  });

  it("sends max_tokens with room for thinking and effort low on the default model", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    await analyzeDiff(makeRequest(), makeDeps(client));

    const params = vi.mocked(client.messages.create).mock.calls[0][0];
    expect(params.max_tokens).toBe(MAX_OUTPUT_TOKENS);
    expect(MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(8192);
    expect(params.output_config?.effort).toBe("low");
  });

  it("omits effort for the previous Haiku default, which rejects it", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    await analyzeDiff(makeRequest(), { ...makeDeps(client), model: "claude-haiku-4-5-20251001" });

    const params = vi.mocked(client.messages.create).mock.calls[0][0];
    expect(params.output_config).not.toHaveProperty("effort");
    expect(params.output_config?.format?.type).toBe("json_schema");
  });

  it("throws AiResponseParseError and alerts on invalid JSON in the response", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: "not json" }],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    const deps = makeDeps(client);

    await expect(analyzeDiff(makeRequest(), deps)).rejects.toThrow(AiResponseParseError);
    expect(deps.alertSink.failures.map((f) => f.reason)).toContain("json_parse_error");
  });

  it("throws AiResponseParseError and alerts when the JSON fails Zod schema validation", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ isRelevant: "yes-not-a-boolean" }) }],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    const deps = makeDeps(client);

    await expect(analyzeDiff(makeRequest(), deps)).rejects.toThrow(AiResponseParseError);
    expect(deps.alertSink.failures.map((f) => f.reason)).toContain("json_parse_error");
  });

  it("triggers a threshold-exceeded alert after 3 failures within the window (silent degradation guard)", async () => {
    const deps = makeDeps(null);
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toThrow();
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toThrow();
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toThrow();
    expect(deps.alertSink.thresholdExceededEvents).toHaveLength(1);
  });

  it("uses resolveClaudeModel()'s default model id when deps.model is not overridden", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    const deps = makeDeps(client);

    await analyzeDiff(makeRequest(), deps);

    expect(client.messages.create).toHaveBeenCalledWith(
      expect.objectContaining({ model: MODELS.opus }),
    );
  });

  it("respects an explicit deps.model override (no hardcoded model id downstream)", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    const deps = { ...makeDeps(client), model: MODELS.sonnet };

    await analyzeDiff(makeRequest(), deps);

    expect(client.messages.create).toHaveBeenCalledWith(expect.objectContaining({ model: MODELS.sonnet }));
  });
});

describe("analyzeDiff numeric grounding (指示書188)", () => {
  // 本文「上限100万円」。amount.max 以外は null / 本文準拠にして、max だけを揺らす。
  function groundingExtraction(overrides: {
    max: number | null;
    date?: string | null;
    sourceUrl?: string;
  }) {
    return {
      isRelevant: true,
      subsidyName: "テスト補助金",
      targetIndustries: ["全業種"],
      amount: { min: null, max: overrides.max, unit: "JPY", description: null },
      applicationDeadline: { date: overrides.date ?? null, description: null },
      summary: "テスト",
      sourceUrl: overrides.sourceUrl ?? "https://example.go.jp/subsidy/",
      confidence: "high",
    };
  }

  function groundingRequest(currentText: string): Partial<DiffAnalysisRequest> {
    return { sourceUrl: "https://example.go.jp/subsidy/", currentText };
  }

  it("(a) downgrades confidence to low and records unsourced_numeric when AI invents a number", async () => {
    // 本文は「上限100万円」(= 1,000,000)。AI は桁を1つ余計に付けて 1,000,000,000 と返す。
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(groundingExtraction({ max: 1_000_000_000 })) }],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    const deps = makeDeps(client);

    const result = await analyzeDiff(makeRequest(groundingRequest("補助金の上限100万円")), deps);

    expect(result.confidence).toBe("low");
    expect(result.unsourcedFields).toEqual(["amount.max"]);
    // 抽出そのものは捨てない。
    expect(result.amount.max).toBe(1_000_000_000);
    const unsourced = deps.alertSink.failures.filter((f) => f.reason === "unsourced_numeric");
    expect(unsourced).toHaveLength(1);
    // detail はフィールド名のみ (本文・金額を載せない)。
    expect(unsourced[0].detail).toBe("amount.max");
  });

  it("(b) keeps confidence and leaves unsourcedFields empty when amount and 和暦 date are grounded", async () => {
    // 本文「上限100万円」「令和8年12月25日締切」。AI は max:1,000,000 / date:2026-12-25。
    const client = makeClient({
      stop_reason: "end_turn",
      content: [
        {
          type: "text",
          text: JSON.stringify(groundingExtraction({ max: 1_000_000, date: "2026-12-25" })),
        },
      ],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    const deps = makeDeps(client);

    const result = await analyzeDiff(
      makeRequest(groundingRequest("補助金の上限100万円。令和8年12月25日締切。")),
      deps,
    );

    expect(result.confidence).toBe("high");
    expect(result.unsourcedFields).toEqual([]);
    expect(deps.alertSink.failures).toHaveLength(0);
  });

  it("(c) always returns the request's sourceUrl even when the AI reports a different one", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [
        {
          type: "text",
          text: JSON.stringify(
            groundingExtraction({ max: 1_000_000, sourceUrl: "https://evil.example.com/other" }),
          ),
        },
      ],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    const deps = makeDeps(client);

    const result = await analyzeDiff(makeRequest(groundingRequest("補助金の上限100万円")), deps);

    expect(result.sourceUrl).toBe("https://example.go.jp/subsidy/");
  });
});

describe("totalTokensFromUsage / cache token accounting (Codex P2: cache分の過小計上防止)", () => {
  it("includes cache_creation and cache_read tokens when present", () => {
    expect(
      totalTokensFromUsage({
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: 700,
        cache_read_input_tokens: 1150,
      }),
    ).toBe(2000);
  });

  it("is null-safe / optional-safe when cache fields are absent or null", () => {
    expect(totalTokensFromUsage({ input_tokens: 100, output_tokens: 50 })).toBe(150);
    expect(
      totalTokensFromUsage({
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
      }),
    ).toBe(150);
  });

  it("analyzeDiff finalizes with cache tokens included (regression: cached usage fields present)", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
      // 実測合計 = 200 + 300 + 900 + 1600 = 3000。
      // 旧実装 (input+output のみ) だと 500 と過小計上され、予約8000との差 7500 が
      // 過剰に払い戻されてテナントが月次上限をすり抜けられた。
      usage: {
        input_tokens: 200,
        output_tokens: 300,
        cache_creation_input_tokens: 900,
        cache_read_input_tokens: 1600,
      },
    });
    const deps = makeDeps(client);

    await analyzeDiff(makeRequest(), deps);

    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(3000);
  });

  it("analyzeDiff still finalizes correctly when cache fields are absent (regression: no cached fields)", async () => {
    const client = makeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
      usage: { input_tokens: 1200, output_tokens: 300 },
    });
    const deps = makeDeps(client);

    await analyzeDiff(makeRequest(), deps);

    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(1500);
  });
});

describe("createAnthropicClaudeClient — SDK の自動再試行と予約の精算 (PR #73 の Codex P1)", () => {
  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "retry-after-ms": "0" },
    });
  }

  it("502 のあとの再試行が 429 で終わっても、課金された可能性のある予約を戻さない", async () => {
    // 課金された可能性のある 502 → 429 → 429 の順で返す上流
    const responses = [
      jsonResponse(502, { type: "error", error: { type: "api_error", message: "bad gateway" } }),
      jsonResponse(429, { type: "error", error: { type: "rate_limit_error", message: "rate limited" } }),
      jsonResponse(429, { type: "error", error: { type: "rate_limit_error", message: "rate limited" } }),
    ];
    const fetchMock = vi.fn(async () => responses.shift() ?? jsonResponse(429, {}));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const deps = makeDeps(createAnthropicClaudeClient("test-key"));
      const reserve = vi.spyOn(deps.usageGuard, "reserve");
      await expect(analyzeDiff(makeRequest(), deps)).rejects.toMatchObject({ status: 429 });
      // SDK は自分で再試行しない。analyzeDiff が試行ごとに予約を取り直し、
      // 1回の予約に対して上流へ送るのは1回だけ。
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(reserve).toHaveBeenCalledTimes(3);
      // 502 の分は見込み額で確定して台帳に残り、429 の2回分は戻る
      expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(8000);
      // 失敗の記録は最後に1回だけ
      expect(deps.alertSink.failures.filter((f) => f.reason === "call_error")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("一時的な 429 のあとに成功すれば、analyzeDiff は成功する（retry-after-ms の待ちに従う）", async () => {
    const ok = new Response(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "test-model",
        stop_reason: "end_turn",
        stop_sequence: null,
        content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
        usage: { input_tokens: 1200, output_tokens: 300 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const limited = new Response(
      JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "rate limited" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after-ms": "1200" } },
    );
    const responses = [limited, ok];
    const fetchMock = vi.fn(async () => responses.shift()!);
    vi.stubGlobal("fetch", fetchMock);
    try {
      const deps = makeDeps(createAnthropicClaudeClient("test-key"));
      const result = await analyzeDiff(makeRequest(), deps);
      expect(result.subsidyName).toBe(VALID_EXTRACTION.subsidyName);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(deps.sleep).toHaveBeenCalledWith(1200);
      // 429 の予約は戻り、成功した試行の実測だけが残る
      expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(1500);
      expect(deps.alertSink.failures).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// #73 で SDK の自動再試行を切った (maxRetries: 0)。一時的な 429 や 529 で analyzeDiff が
// 前より失敗しやすくなったので、予約を取り直してから呼び直す。
describe("analyzeDiff — 予約を取り直してから呼び直す", () => {
  const SUCCESS: Parameters<typeof makeClient>[0] = {
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
    usage: { input_tokens: 1200, output_tokens: 300 },
  };
  const withStatus = (status: number, headers?: Record<string, string>) =>
    Object.assign(new Error(`status ${status}`), { status, ...(headers ? { headers: new Headers(headers) } : {}) });

  function sequence(...steps: Array<Error | Parameters<typeof makeClient>[0]>): ReturnType<typeof makeClient> {
    const create = vi.fn();
    for (const step of steps) {
      if (step instanceof Error) create.mockRejectedValueOnce(step);
      else create.mockResolvedValueOnce(step);
    }
    return { messages: { create } };
  }

  it("429 のあとに成功すれば成功し、429 の予約は戻る", async () => {
    const client = sequence(withStatus(429), SUCCESS);
    const deps = makeDeps(client);
    const result = await analyzeDiff(makeRequest(), deps);
    expect(result.confidence).toBe("high");
    expect(client.messages.create).toHaveBeenCalledTimes(2);
    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(1500);
    expect(deps.alertSink.failures).toHaveLength(0);
  });

  it("529 のあとに成功すれば成功し、529 の見込み額は台帳に残る", async () => {
    const client = sequence(withStatus(529), SUCCESS);
    const deps = makeDeps(client);
    await analyzeDiff(makeRequest(), deps);
    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(8000 + 1500);
  });

  it("通信断（APIConnectionError）のあとも呼び直す", async () => {
    const client = sequence(new Anthropic.APIConnectionError({ message: "socket hang up" }), SUCCESS);
    const deps = makeDeps(client);
    await analyzeDiff(makeRequest(), deps);
    expect(client.messages.create).toHaveBeenCalledTimes(2);
    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(8000 + 1500);
  });

  it("試行は既定で3回まで。上限まで失敗したら最後のエラーを投げ、失敗の記録は1回", async () => {
    const last = withStatus(529);
    const client = sequence(withStatus(529), withStatus(529), last, SUCCESS);
    const deps = makeDeps(client);
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(last);
    expect(client.messages.create).toHaveBeenCalledTimes(3);
    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(3 * 8000);
    expect(deps.alertSink.failures.filter((f) => f.reason === "call_error")).toHaveLength(1);
  });

  it("待ちは指数で増え、上限で頭打ちになる", async () => {
    const client = sequence(withStatus(529), withStatus(529), withStatus(529), withStatus(529), SUCCESS);
    const deps = { ...makeDeps(client), retry: { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 3000 } };
    await analyzeDiff(makeRequest(), deps);
    const waits = deps.sleep.mock.calls.map(([ms]) => ms);
    expect(waits).toHaveLength(4);
    // 1000, 2000, 3000(頭打ち), 3000 から最大25%を引いた値
    expect(waits[0]).toBeGreaterThan(750);
    expect(waits[0]).toBeLessThanOrEqual(1000);
    expect(waits[1]).toBeGreaterThan(1500);
    expect(waits[1]).toBeLessThanOrEqual(2000);
    for (const w of waits.slice(2)) {
      expect(w).toBeGreaterThan(2250);
      expect(w).toBeLessThanOrEqual(3000);
    }
  });

  it("retry-after が待ちの上限を超えるときは呼び直さない", async () => {
    const failure = withStatus(429, { "retry-after": "120" });
    const client = sequence(failure, SUCCESS);
    const deps = makeDeps(client);
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    expect(client.messages.create).toHaveBeenCalledTimes(1);
  });

  it("x-should-retry: false なら呼び直さない", async () => {
    const failure = withStatus(529, { "x-should-retry": "false" });
    const client = sequence(failure, SUCCESS);
    const deps = makeDeps(client);
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    expect(client.messages.create).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401, 403, 404, 413])("status %i は呼び直さない", async (status) => {
    const failure = withStatus(status);
    const client = sequence(failure, SUCCESS);
    const deps = makeDeps(client);
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    expect(client.messages.create).toHaveBeenCalledTimes(1);
  });

  it("状態の無いふつうの失敗（中断など）は呼び直さない", async () => {
    const failure = new Error("aborted");
    const client = sequence(failure, SUCCESS);
    const deps = makeDeps(client);
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    expect(client.messages.create).toHaveBeenCalledTimes(1);
  });

  it("取り直しの予約が上限で断られたら、呼び直さずに最後の上流のエラーを投げる", async () => {
    const failure = withStatus(529);
    const client = sequence(failure, SUCCESS);
    // 月 10000。1回目の 529 で 8000 が残るので、2回目の 8000 は予約できない
    const deps = { ...makeDeps(client), usageGuard: new InMemoryTenantUsageGuard(10_000) };
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    expect(client.messages.create).toHaveBeenCalledTimes(1);
    expect(deps.usageGuard.getMonthlyUsed("tenant-1")).toBe(8000);
  });
});

// release の失敗を呼び出し側が知れなかった（PR #73 の Codex P2）
describe("analyzeDiff — 精算の書き込みの失敗をアラートに回す", () => {
  it("release が失敗したら usage_settle_error を記録する", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rejection = Object.assign(new Error("bad request"), { status: 400 });
    const client: ReturnType<typeof makeClient> = { messages: { create: vi.fn().mockRejectedValue(rejection) } };
    const deps = makeDeps(client);
    vi.spyOn(deps.usageGuard, "release").mockRejectedValue(new Error("db down"));
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(rejection);
    const reasons = deps.alertSink.failures.map((f) => f.reason);
    expect(reasons).toContain("usage_settle_error");
    expect(reasons).toContain("call_error");
    warn.mockRestore();
  });
});

// 1周目の Codex レビューの P2 と P3
describe("analyzeDiff — 再試行の設定と精算の記録の失敗", () => {
  const withStatus = (status: number) => Object.assign(new Error(`status ${status}`), { status });

  it.each([
    [{ maxAttempts: Infinity }],
    [{ maxAttempts: 0 }],
    [{ maxAttempts: 1.5 }],
    [{ maxAttempts: 11 }],
    [{ maxDelayMs: NaN }],
    [{ baseDelayMs: -1 }],
    [{ maxDelayMs: Infinity }],
    [{ maxRetryAfterMs: -5 }],
  ])("不正な設定 %o は予約と送信の前に RangeError で止める", async (retry) => {
    const create = vi.fn();
    const deps = { ...makeDeps({ messages: { create } }), retry };
    const reserve = vi.spyOn(deps.usageGuard, "reserve");
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBeInstanceOf(RangeError);
    expect(reserve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("usage_settle_error の記録先が投げても、上流のエラーをそのまま投げる", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rejection = withStatus(400);
    const deps = makeDeps({ messages: { create: vi.fn().mockRejectedValue(rejection) } });
    vi.spyOn(deps.usageGuard, "release").mockRejectedValue(new Error("db down"));
    const original = deps.alertSink.recordFailure.bind(deps.alertSink);
    vi.spyOn(deps.alertSink, "recordFailure").mockImplementation(async (event) => {
      if (event.reason === "usage_settle_error") throw new Error("alert sink down");
      return original(event);
    });
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(rejection);
    expect(deps.alertSink.failures.map((f) => f.reason)).toContain("call_error");
    warn.mockRestore();
  });

  it("成功したあとの確定の書き込みが失敗したら、usage_settle_error を記録して投げる", async () => {
    const deps = makeDeps(
      makeClient({
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
        usage: { input_tokens: 1200, output_tokens: 300 },
      }),
    );
    const dbErr = new Error("db down");
    vi.spyOn(deps.usageGuard, "finalize").mockRejectedValue(dbErr);
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(dbErr);
    expect(deps.alertSink.failures.map((f) => f.reason)).toEqual(["usage_settle_error"]);
  });

  it("取り直しの予約が投げたら呼び直さず、上流のエラーを投げる", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = withStatus(529);
    const create = vi.fn().mockRejectedValueOnce(failure);
    const deps = makeDeps({ messages: { create } });
    const reserve = deps.usageGuard.reserve.bind(deps.usageGuard);
    vi.spyOn(deps.usageGuard, "reserve")
      .mockImplementationOnce(reserve)
      .mockRejectedValueOnce(new Error("db down"));
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    expect(create).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("日次の上限で取り直しの予約が断られたら呼び直さない", async () => {
    const failure = withStatus(529);
    const create = vi.fn().mockRejectedValueOnce(failure);
    const deps = { ...makeDeps({ messages: { create } }), usageGuard: new InMemoryTenantUsageGuard(1_000_000, { dailyTokenLimit: 10_000 }) };
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    expect(create).toHaveBeenCalledTimes(1);
    expect(deps.usageGuard.getDailyUsed("tenant-1")).toBe(8000);
  });
});

describe("retryDelayMs — 上流が指定する待ち", () => {
  const err = (headers: Record<string, string>) => Object.assign(new Error("x"), { status: 429, headers: new Headers(headers) });

  it("retry-after-ms が 0 のときは retry-after (秒) に従う", () => {
    expect(retryDelayMs(err({ "retry-after-ms": "0", "retry-after": "2" }), 1, DEFAULT_ANALYZE_RETRY)).toBe(2000);
  });

  it("retry-after の HTTP の日時にも従う", () => {
    const now = Date.parse("2026-12-12T00:00:00Z");
    const at = new Date(now + 3000).toUTCString();
    expect(retryDelayMs(err({ "retry-after": at }), 1, DEFAULT_ANALYZE_RETRY, now)).toBe(3000);
  });

  it("retry-after-ms が正ならそれに従う", () => {
    expect(retryDelayMs(err({ "retry-after-ms": "750", "retry-after": "2" }), 1, DEFAULT_ANALYZE_RETRY)).toBe(750);
  });
});

// 2周目の Codex レビューの P2
describe("analyzeDiff — 2周目の指摘", () => {
  it("call_error の記録先も投げるとき、上流のエラーをそのまま投げる", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = Object.assign(new Error("overloaded"), { status: 529 });
    const deps = { ...makeDeps({ messages: { create: vi.fn().mockRejectedValue(failure) } }), retry: { maxAttempts: 1 } };
    vi.spyOn(deps.alertSink, "recordFailure").mockRejectedValue(new Error("alert sink down"));
    await expect(analyzeDiff(makeRequest(), deps)).rejects.toBe(failure);
    warn.mockRestore();
  });

  it("retry-after が 8 秒を少し超えても 60 秒までは待って呼び直す", async () => {
    const limited = Object.assign(new Error("rate limited"), { status: 429, headers: new Headers({ "retry-after": "10" }) });
    const create = vi
      .fn()
      .mockRejectedValueOnce(limited)
      .mockResolvedValueOnce({
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
        usage: { input_tokens: 1200, output_tokens: 300 },
      });
    const deps = makeDeps({ messages: { create } });
    await analyzeDiff(makeRequest(), deps);
    expect(deps.sleep).toHaveBeenCalledWith(10_000);
    expect(create).toHaveBeenCalledTimes(2);
  });
});

// Neon の指摘
describe("analyzeDiff — Neon の指摘", () => {
  const success = {
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify(VALID_EXTRACTION) }],
    usage: { input_tokens: 1200, output_tokens: 300 },
  };

  it("HTTP の日時の retry-after は deps.now の時計で待ちを決める", async () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const limited = Object.assign(new Error("rate limited"), {
      status: 429,
      headers: new Headers({ "retry-after": new Date(now.getTime() + 5000).toUTCString() }),
    });
    const create = vi.fn().mockRejectedValueOnce(limited).mockResolvedValueOnce(success);
    const deps = { ...makeDeps({ messages: { create } }), now: () => now };
    await analyzeDiff(makeRequest(), deps);
    expect(deps.sleep).toHaveBeenCalledWith(5000);
  });

  it("retry の項目に undefined を渡したら既定値を使う", async () => {
    const create = vi.fn().mockResolvedValue(success);
    const deps = { ...makeDeps({ messages: { create } }), retry: { maxAttempts: undefined, maxDelayMs: undefined } };
    await expect(analyzeDiff(makeRequest(), deps)).resolves.toBeDefined();
  });

  it("ふつうのオブジェクトのヘッダーも大文字と小文字を区別しない", () => {
    const err = Object.assign(new Error("x"), { status: 529, headers: { "X-Should-Retry": "false", "Retry-After": "2" } });
    expect(isRetryableCallError(err)).toBe(false);
    expect(retryDelayMs(err, 1, DEFAULT_ANALYZE_RETRY)).toBe(2000);
  });
});
