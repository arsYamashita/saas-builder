import { describe, it, expect, vi } from "vitest";
import { InMemoryTenantUsageGuard, type Reservation } from "../core/reservation";
import { isProviderStatusRejection, settleOnFailure } from "../core/settle";

const TENANT = "tenant-1";
const ESTIMATE = 8000;

async function setup() {
  const guard = new InMemoryTenantUsageGuard(1_000_000, { dailyTokenLimit: 100_000 });
  // 予約前に別の使用量を入れておき、「予約前の値に戻る」ことを確かめる
  const before = await guard.reserve(TENANT, 500);
  if (!before) throw new Error("setup reserve failed");
  const reservation = (await guard.reserve(TENANT, ESTIMATE)) as Reservation;
  expect(guard.getMonthlyUsed(TENANT)).toBe(500 + ESTIMATE);
  return { guard, reservation };
}

function withStatus(status: unknown): Error {
  return Object.assign(new Error("failed"), { status });
}

describe("isProviderStatusRejection", () => {
  it.each([400, 401, 403, 404, 413, 429, 499])("status %i は状態付きの拒否", (s) => {
    expect(isProviderStatusRejection(withStatus(s))).toBe(true);
  });
  // 5xx は上流が生成と課金を済ませたあとで返ることがあるので、戻してよい拒否に含めない
  it.each([500, 502, 503, 504, 529, 599])("status %i は戻してよい拒否とみなさない", (s) => {
    expect(isProviderStatusRejection(withStatus(s))).toBe(false);
  });
  it.each([200, 399, 600, "429", undefined, null, NaN])("status %s は拒否とみなさない", (s) => {
    expect(isProviderStatusRejection(withStatus(s))).toBe(false);
  });
  it("null / 文字列 / undefined の err でも投げない", () => {
    expect(isProviderStatusRejection(null)).toBe(false);
    expect(isProviderStatusRejection(undefined)).toBe(false);
    expect(isProviderStatusRejection("boom")).toBe(false);
  });
});

describe("settleOnFailure", () => {
  it.each([400, 429, 499])("status %i: 日次・月次とも予約前の値に戻る", async (status) => {
    const { guard, reservation } = await setup();
    const result = await settleOnFailure(guard, reservation, withStatus(status));
    expect(result).toBe("released");
    expect(guard.getMonthlyUsed(TENANT)).toBe(500);
    expect(guard.getDailyUsed(TENANT)).toBe(500);
  });

  it.each([
    ["new Error(timeout)", new Error("timeout")],
    ["APIConnectionTimeoutError", Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" })],
    ["APIUserAbortError", Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" })],
  ])("状態の無い失敗 (%s): 見込み額が使用量に残る", async (_label, err) => {
    const { guard, reservation } = await setup();
    const result = await settleOnFailure(guard, reservation, err);
    expect(result).toBe("finalized_estimate");
    expect(guard.getMonthlyUsed(TENANT)).toBe(500 + ESTIMATE);
    expect(guard.getDailyUsed(TENANT)).toBe(500 + ESTIMATE);
  });

  // 課金後に 5xx が返っても使用量が台帳から消えないこと（PR #73 の Codex P1）
  it.each([500, 502, 504, 529])("status %i: 見込み額が使用量に残る", async (status) => {
    const { guard, reservation } = await setup();
    const result = await settleOnFailure(guard, reservation, withStatus(status));
    expect(result).toBe("finalized_estimate");
    expect(guard.getMonthlyUsed(TENANT)).toBe(500 + ESTIMATE);
    expect(guard.getDailyUsed(TENANT)).toBe(500 + ESTIMATE);
  });

  it("5xx が続いても見込み額が積み上がり、月の上限で予約が止まる", async () => {
    // 月 20000、日の上限は十分大きく。1回の見込みは 8000。
    const guard = new InMemoryTenantUsageGuard(20_000, { dailyTokenLimit: 1_000_000 });
    for (let i = 0; i < 2; i++) {
      const r = (await guard.reserve(TENANT, ESTIMATE)) as Reservation;
      expect(r).not.toBeNull();
      await settleOnFailure(guard, r, withStatus(502));
    }
    expect(guard.getMonthlyUsed(TENANT)).toBe(2 * ESTIMATE);
    expect(await guard.reserve(TENANT, ESTIMATE)).toBeNull();
  });

  it.each([200, 399, 600, "429"])("status %s: 状態付きとみなさず見込み額で確定する", async (status) => {
    const { guard, reservation } = await setup();
    const result = await settleOnFailure(guard, reservation, withStatus(status));
    expect(result).toBe("finalized_estimate");
    expect(guard.getMonthlyUsed(TENANT)).toBe(500 + ESTIMATE);
  });

  // release に失敗したことを呼び出し側が戻り値で知れること（PR #73 の Codex P2）
  it("release が投げても settleOnFailure は投げず、release_failed を返す", async () => {
    const { reservation } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const guard = {
      finalize: vi.fn(),
      release: vi.fn().mockRejectedValue(new Error("db down")),
    };
    await expect(settleOnFailure(guard, reservation, withStatus(429))).resolves.toBe("release_failed");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("finalize が投げても settleOnFailure は投げず、finalize_failed を返す", async () => {
    const { reservation } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const guard = {
      finalize: vi.fn().mockRejectedValue(new Error("db down")),
      release: vi.fn(),
    };
    await expect(settleOnFailure(guard, reservation, new Error("timeout"))).resolves.toBe("finalize_failed");
    expect(guard.finalize).toHaveBeenCalledWith(reservation, ESTIMATE);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

// 同じ予約を二度精算すると、ほかの予約の使用量まで減らせていた（PR #73 の Codex P2）
describe("settleOnFailure — 同じ予約の二重精算", () => {
  it("同じ予約を二度 release しても、ほかの使用量は減らない", async () => {
    const { guard, reservation } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(settleOnFailure(guard, reservation, withStatus(429))).resolves.toBe("released");
    await expect(settleOnFailure(guard, reservation, withStatus(429))).resolves.toBe("release_failed");
    expect(guard.getMonthlyUsed(TENANT)).toBe(500);
    expect(guard.getDailyUsed(TENANT)).toBe(500);
    warn.mockRestore();
  });
});
