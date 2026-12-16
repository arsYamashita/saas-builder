# @saas/llm-guard

Shared LLM governance primitives for saas-builder and generated templates:

1. **Tenant-scoped daily + monthly token cost guard** — atomic reservation
   (reserve → finalize/release), 429-shaped rejection, and overage alerting.
2. **Common Claude model ID constants** (`MODELS`) + a silent-model-degradation
   guard (`assertValidModel`).

Built by consolidating (指示書 `2026-07-06_025` + `2026-07-06_031`) three
independent implementations that all emerged from the same KB entry —
`30_Knowledge/errors/claude_api_user_cost_limit_missing.md` — because nobody
had a shared place to put this logic:

| Source | What it contributed | Where it lives now |
|---|---|---|
| `packages/gov-doc-engine/src/analyzer/usage-guard.ts` (this repo) | Storage-agnostic pure functions (`applyReservation`, `reservationAdjustment`), the `TenantUsageGuard` interface, `InMemoryTenantUsageGuard` reference impl | Moved into `src/core/reservation.ts`. gov-doc-engine's file is now a thin re-export of this package (see below) — no behavior change, just deduplication. |
| `aria-for-salon-app/functions/src/claude-usage-store.ts` | Firestore adapter: `runTransaction`, `sha256(tenantId)`-prefixed fixed-length doc IDs (Firestore's 1500-byte doc-ID limit workaround) | Ported into `src/adapters/firestore.ts`, extended to two collections (`llm_usage_daily` / `llm_usage_monthly`) checked atomically in one transaction. |
| `ai-business-navigator/supabase/functions/_shared/usage-guard.ts` + migration `20260706000000_add_api_usage_limits.sql` | Supabase adapter: `reserve_api_usage()` / `adjust_api_usage()` RPCs, `INSERT ... ON CONFLICT DO UPDATE ... WHERE` atomic upsert (fixes the TOCTOU race of read-check-insert) | Ported into `src/adapters/supabase.ts` + `sql/supabase-usage-schema.sql`, extended to a `reserve_llm_usage()` RPC that checks daily + monthly limits in one call and returns which axis was exceeded (for `AlertSink`). |

None of the three source implementations had a **daily** limit (only
monthly) or a dedicated **overage AlertSink** (they only did
`console.error`) — both are new in this package, added per instruction
`2026-07-06_025`.

**aria-for-salon-app and ai-business-navigator are separate repositories and
were not modified by this change** — they still run their own copies. This
package is the shared implementation for saas-builder itself (gov-doc-engine)
and for any new generated template. Migrating the two existing repos onto
`@saas/llm-guard` is a follow-up (they'd need to add it as a dependency,
which isn't possible from inside this monorepo) — noted as a TODO, not done
here.

## Usage

```ts
import {
  MODELS,
  assertValidModel,
  checkAndReserveUsage,
  InMemoryTenantUsageGuard,
  ConsoleAlertSink,
  DEFAULT_DAILY_TOKEN_LIMIT,
  DEFAULT_MONTHLY_TOKEN_LIMIT,
} from "@saas/llm-guard";

// Backward-compatible signature: 1st arg = MONTHLY limit (same meaning as the
// original gov-doc-engine `new InMemoryTenantUsageGuard(monthly)`), daily is
// explicit opt-in via options (Codex review 2026-07-06 P2 on PR #39).
const guard = new InMemoryTenantUsageGuard(DEFAULT_MONTHLY_TOKEN_LIMIT, {
  dailyTokenLimit: DEFAULT_DAILY_TOKEN_LIMIT,
  alertSink: new ConsoleAlertSink(),
});

const check = await checkAndReserveUsage(guard, tenantId, estimatedTokens);
if (!check.allowed) {
  return Response.json({ error: check.message }, { status: check.status });
}
// check.reservation carries the reservation-time period keys — pass it back:
//   on success: await guard.finalize(check.reservation, actualTokens)
//   on failure: await settleOnFailure(guard, check.reservation, err)
//     (release only when the provider rejected with a 4xx status; 5xx may
//      come back after the upstream already generated and billed, and
//      timeouts, dropped connections and aborts may have been billed partly,
//      so all of those are finalized at the estimate instead)
//     settleOnFailure never throws. It returns "release_failed" or
//     "finalize_failed" when the ledger write failed; alert on those.
// Settle each reservation once. A second finalize/release on the same
// Reservation object throws ReservationAlreadySettledError and leaves the
// ledger untouched (a second release used to subtract other reservations'
// usage). A settle whose write failed still counts as settled: the DB may
// have applied it before the error came back, so do not call it again;
// alert and reconcile instead. The check is per object: a reservation serialized and restored in
// another process is not caught, which would need a reservation id in the DB.
// To retry the LLM call, reserve again and settle each attempt on its own.
// This guarantees the adjustment lands in the bucket the reservation was made
// in, even if the call crosses a UTC day/month boundary (Codex P2 on PR #39).

const model = MODELS.opus;
assertValidModel(model); // throws UnknownModelError on unknown/empty/old-gen IDs
```

For production, swap `InMemoryTenantUsageGuard` for `firestoreUsageStore(db,
opts)` or `supabaseUsageStore(client, opts)` — both implement the same
`TenantUsageGuard` interface (and both default `dailyTokenLimit` to
`DEFAULT_DAILY_TOKEN_LIMIT`, since they are new APIs with no
backward-compatibility constraint).

## Limits are placeholders

`DEFAULT_DAILY_TOKEN_LIMIT` (70,000) and `DEFAULT_MONTHLY_TOKEN_LIMIT`
(2,000,000) are **placeholders carried over from the pre-existing
implementations** (day_care_web_app's original guess). Actual cost tolerance
is a human/product decision — see `src/core/limits.ts` for the full
rationale. Override via the adapter's `options.dailyTokenLimit` /
`options.monthlyTokenLimit`.

## Model IDs

`MODELS` is the single source of truth for which Claude model string to call
(`opus: claude-opus-5-5`, `sonnet: claude-sonnet-5-5`, `haiku:
claude-haiku-5-5`). `assertValidModel()` is an **allowlist** check (not a
version-number blocklist) — it accepts the exact values in `MODELS` and in
`LEGACY_MODELS`, the previous defaults (`claude-opus-4-8`, `claude-sonnet-5`,
`claude-haiku-4-5-20251001`). `LEGACY_MODELS` exists so that an environment
override such as `GOV_DOC_ENGINE_CLAUDE_MODEL` that still holds a previous
default keeps working after a default bump; new code should use `MODELS`.
Pattern-matching on version suffixes is avoided on purpose: rejecting
anything ending in `-4-5` would also reject `claude-haiku-4-5-20251001`. Any
ID outside the allowlist — unknown, empty, or an older generation like
`claude-sonnet-4-5` — throws `UnknownModelError` (generic user-facing
message; full detail goes to `console.error` only, per
`api_error_message_internal_leak` KB guidance).

When bumping a default, move the old value into `LEGACY_MODELS` and drop the
entry that was there before only after checking that no deployed environment
still uses it.

`packages/gov-doc-engine/src/config/models.ts` and `lib/ai/models.ts` both
re-export from this module — see those files for the app-level wiring.
