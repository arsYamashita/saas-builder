/**
 * Provider Pricing — Model cost estimation
 *
 * Pricing data for cost-per-generation tracking in Scoreboard v1.1.
 * Prices are in USD per 1M tokens. Update when models/pricing change.
 */

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
}

/**
 * Pricing table — keyed by model ID.
 * Partial model matching is supported: if exact match fails,
 * tries prefix match (e.g. "gemini-2.0-flash-001" matches "gemini-2.0-flash").
 */
export const MODEL_PRICING: Record<string, ModelPricing> = {
  // Gemini
  "gemini-2.0-flash": { inputPer1M: 0.10, outputPer1M: 0.40 },
  "gemini-2.5-flash-preview-05-20": { inputPer1M: 0.15, outputPer1M: 0.60 },
  "gemini-2.5-pro-preview-05-06": { inputPer1M: 1.25, outputPer1M: 10.00 },
  // Claude — 現行世代 (2026-07-06 指示書031: @saas/llm-guard MODELS 定数に対応する
  // エントリを追加。旧世代の行は履歴データ (過去の generation_run レコードに
  // 残る model 文字列) のコスト再計算のため残す — 削除しない)
  // 2026-12-16 (指示書148): claude-api skill キャッシュ (2026-11-03) の表に合わせて更新。
  // getModelPricing は完全一致を先に見て、次に一番長い前方一致を採るので、
  // "claude-opus-5-5-…" が "claude-opus-5" の行に当たらない (テストで固定)。
  "claude-opus-5-5": { inputPer1M: 4.00, outputPer1M: 20.00 },
  "claude-sonnet-5-5": { inputPer1M: 2.00, outputPer1M: 10.00 },
  // Haiku 5.5 は入力 100K トークンまでの料金。超えると $0.50/$2.50 になるが、
  // この表は1段なので短い入力の料金で見積もる。
  "claude-haiku-5-5": { inputPer1M: 0.10, outputPer1M: 0.50 },
  "claude-opus-5": { inputPer1M: 5.00, outputPer1M: 25.00 },
  "claude-opus-4-8": { inputPer1M: 5.00, outputPer1M: 25.00 },
  "claude-sonnet-5": { inputPer1M: 2.00, outputPer1M: 10.00 },
  "claude-sonnet-4-6": { inputPer1M: 3.00, outputPer1M: 15.00 },
  // 旧世代 (履歴データ用に維持)
  "claude-sonnet-4-5": { inputPer1M: 3.00, outputPer1M: 15.00 },
  "claude-sonnet-4-20250514": { inputPer1M: 3.00, outputPer1M: 15.00 },
  "claude-opus-4-20250514": { inputPer1M: 15.00, outputPer1M: 75.00 },
  "claude-haiku-4-5-20251001": { inputPer1M: 1.00, outputPer1M: 5.00 },
  // OpenAI
  "gpt-4o": { inputPer1M: 2.50, outputPer1M: 10.00 },
  "gpt-4o-mini": { inputPer1M: 0.15, outputPer1M: 0.60 },
};

/**
 * Look up pricing for a model ID.
 * Falls back to the longest matching prefix if exact match not found, so the
 * result does not depend on the order of the table's keys.
 */
export function getModelPricing(model: string): ModelPricing | null {
  if (MODEL_PRICING[model]) return MODEL_PRICING[model];

  // Prefix match: "gemini-2.0-flash-001" → "gemini-2.0-flash"
  let best: string | null = null;
  for (const key of Object.keys(MODEL_PRICING)) {
    if (model.startsWith(key) && (best === null || key.length > best.length)) {
      best = key;
    }
  }

  return best === null ? null : MODEL_PRICING[best];
}

/**
 * Estimate cost in USD from token counts and model ID.
 * Returns null if pricing is unavailable for the model.
 */
export function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number
): number | null {
  const pricing = getModelPricing(model);
  if (!pricing) return null;

  return (
    (inputTokens / 1_000_000) * pricing.inputPer1M +
    (outputTokens / 1_000_000) * pricing.outputPer1M
  );
}
