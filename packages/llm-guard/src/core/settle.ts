/**
 * LLM 呼び出しが失敗したときの精算。
 *
 * 失敗には2種類ある。
 * - 提供元が 4xx を返して断った失敗(不正な要求・認証・429 など): 生成は
 *   始まっておらず課金されない。予約を全額戻してよい(release)。
 * - それ以外の失敗: 5xx(500/502/504/529 など)、時間切れ・通信断・中断・
 *   ストリームの途中切れ。5xx は上流が生成と課金を済ませたあとで返ることが
 *   あり、状態の無い失敗も途中まで課金された可能性がある。予約を戻すとその
 *   分が台帳に載らず、月の上限を超えても止まらない。見込み額のまま確定する
 *   (finalize)。多めに数える側に倒す。
 *
 * 呼び出し元の catch では release を直接呼ばず、必ずこの関数を使う。
 */

import type { Reservation, TenantUsageGuard } from "./reservation";

/**
 * 提供元が 4xx を返して断った失敗 = 生成は始まっておらず課金されない。
 * 5xx は課金後に返ることがあるので含めない(PR #73 の Codex P1)。
 */
export function isProviderStatusRejection(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
}

/**
 * settleOnFailure の結果。
 * - released / finalized_estimate: 精算を台帳に書けた。
 * - release_failed / finalize_failed: 精算の書き込みが失敗した(DB の障害、同じ予約の
 *   二重精算など)。DB が反映したあとで応答だけが失われた場合もあり、呼び出し側では
 *   反映されたかを決められない。精算し直さず、警告やアラートに回して台帳と突き合わせる
 *   こと (PR #73 の Codex P2)。
 */
export type SettleOutcome = "released" | "finalized_estimate" | "release_failed" | "finalize_failed";

/**
 * 呼び出し失敗時の精算。4xx で断られたら release、
 * 5xx と状態の無い失敗(時間切れ・通信断・中断)は見込み額で finalize（多めに数える側に倒す）。
 * 精算の書き込みが失敗しても投げず、*_failed を返す。元の失敗は呼び出し元がそのまま投げ直すこと。
 */
export async function settleOnFailure(
  guard: Pick<TenantUsageGuard, "finalize" | "release">,
  reservation: Reservation,
  err: unknown,
): Promise<SettleOutcome> {
  if (isProviderStatusRejection(err)) {
    try {
      await guard.release(reservation);
    } catch (settleErr) {
      console.warn("[llm-guard] release failed while settling a rejected call:", settleErr);
      return "release_failed";
    }
    return "released";
  }
  try {
    await guard.finalize(reservation, reservation.estimatedTokens);
  } catch (settleErr) {
    console.warn("[llm-guard] finalize failed while settling a failed call:", settleErr);
    return "finalize_failed";
  }
  return "finalized_estimate";
}
