import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import {
  getStripeClient,
  buildIdempotencyKey,
  createCheckoutSession,
  hashPayload,
  isStripeIdempotencyError,
  reserveSubscriptionCheckoutSlot,
  releaseSubscriptionCheckoutSlot,
  SubscriptionConflictError,
  CheckoutPayloadMismatchError,
} from "@/lib/payments";
import { createAdminClient } from "@/lib/db/supabase/admin";
import { requireCurrentUser } from "@/lib/auth/current-user";
import { getCurrentTenantForUser } from "@/lib/tenant/current-tenant";
import { getAffiliateTracking } from "@/lib/affiliate/tracking";
import { findAffiliateByCode } from "@/lib/affiliate/find-affiliate-by-code";
import { findOrCreateReferral } from "@/lib/affiliate/find-or-create-referral";
import { parseJsonBody, serverErrorResponse } from "@/lib/api/errors";

// Client-generated purchase-attempt identifier (UUID or similar).
// Charset/length-restricted so it embeds safely in a Stripe idempotency
// key (Stripe caps keys at 255 chars).
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export async function POST(req: NextRequest) {
  try {
    const parsedBody = await parseJsonBody<Record<string, unknown>>(req);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;
    const membershipPlanId = body.membership_plan_id as string | undefined;
    const attemptId = body.attempt_id as string | undefined;

    if (!membershipPlanId) {
      return NextResponse.json(
        { error: "membership_plan_id is required" },
        { status: 400 }
      );
    }

    if (attemptId !== undefined && !ATTEMPT_ID_PATTERN.test(attemptId)) {
      return NextResponse.json(
        { error: "attempt_id must match [A-Za-z0-9_-]{1,64}" },
        { status: 400 }
      );
    }

    const user = await requireCurrentUser();
    const tenantMembership = await getCurrentTenantForUser();
    const tenantId = tenantMembership.tenant_id;
    const supabase = createAdminClient();
    const stripe = getStripeClient();

    const { data: plan, error: planError } = await supabase
      .from("membership_plans")
      .select("*")
      .eq("id", membershipPlanId)
      .eq("tenant_id", tenantId)
      .single();

    if (planError || !plan) {
      if (planError) {
        return serverErrorResponse("billing/checkout", planError, {
          status: 404,
          message: "Plan not found",
        });
      }
      return NextResponse.json({ error: "Plan not found" }, { status: 404 });
    }

    if (!plan.price_id) {
      return NextResponse.json(
        { error: "price_id is not set on the plan" },
        { status: 400 }
      );
    }

    // The Checkout params are built BEFORE the reservation, so the
    // reservation can compare their hash (migration 0022). Looking up the
    // affiliate and the referral is find-or-create and has no money effect,
    // so running it before the conflict guard is safe.
    const { affiliateCode, visitorToken } = await getAffiliateTracking();

    let referralId: string | null = null;
    let affiliateId: string | null = null;

    if (affiliateCode) {
      const affiliate = await findAffiliateByCode(tenantId, affiliateCode);

      if (affiliate) {
        affiliateId = affiliate.id;

        const referral = await findOrCreateReferral({
          tenantId,
          affiliateId: affiliate.id,
          visitorToken,
          referredUserId: user.id,
        });

        referralId = referral.id;
      }
    }

    const checkoutParams: Stripe.Checkout.SessionCreateParams = {
      mode: "subscription",
      line_items: [
        {
          price: plan.price_id,
          quantity: 1,
        },
      ],
      success_url: `${process.env.NEXT_PUBLIC_APP_URL}/billing?checkout=success`,
      cancel_url: `${process.env.NEXT_PUBLIC_APP_URL}/billing?checkout=cancel`,
      client_reference_id: user.id,
      customer_email: user.email,
      metadata: {
        tenant_id: tenantId,
        app_user_id: user.id,
        membership_plan_id: membershipPlanId,
        referral_id: referralId ?? "",
        affiliate_id: affiliateId ?? "",
      },
    };

    const payloadHash = hashPayload(checkoutParams);

    // Conflict guard: ATOMICALLY reserve a checkout slot for this
    // tenant+user before creating anything in Stripe. A plain
    // SELECT-then-create check has a TOCTOU race — two concurrent
    // requests from the same user can both read "no conflict" before
    // either writes anything, and both go on to create a separate Stripe
    // subscription. `stripe_subscription_id` being UNIQUE on
    // `subscriptions` does NOT close that race (it only dedupes the SAME
    // Stripe subscription id arriving twice, e.g. a webhook retry — not
    // two DIFFERENT Stripe subscriptions for one user). The reservation
    // (backed by a DB unique constraint checked inside a single RPC call —
    // see supabase/migrations/0019_subscription_checkout_reservations.sql)
    // closes that race instead. See
    // [[stripe_recurring_subscription_missing_conflict_guard]].
    //
    // Cast: the real SupabaseClient type is far more general (and more
    // deeply generic) than the narrow duck-typed interfaces these helpers
    // need — see the PromiseLike note in subscription-guard.ts.
    const reservationClient = supabase as unknown as Parameters<
      typeof reserveSubscriptionCheckoutSlot
    >[0];

    let reservationId: string;
    let payloadHashChecked: boolean;
    try {
      const reservation = await reserveSubscriptionCheckoutSlot(
        reservationClient,
        // attemptId: a retry of the SAME attempt (lost response, etc.)
        // gets back the SAME reservation instead of a 409, so it can
        // still reach Stripe's own idempotency-key replay below.
        // payloadHash: the same attempt with a CHANGED payload is refused
        // here (migration 0022), because its Stripe key differs and Stripe
        // would create a second Checkout Session for it.
        { tenantId, userId: user.id, attemptId, payloadHash }
      );
      reservationId = reservation.reservationId;
      payloadHashChecked = reservation.payloadHashChecked;
    } catch (conflictError) {
      if (conflictError instanceof CheckoutPayloadMismatchError) {
        // Do not release: the live reservation belongs to the earlier
        // request of this attempt. Do not call Stripe at all.
        return NextResponse.json(
          {
            error:
              "前の購入手続きと内容が違います。前の手続きを最後まで進めるか、前と同じプランを選び直してください。30分たつと新しい内容で手続きできます。",
            code: "CHECKOUT_PAYLOAD_MISMATCH",
          },
          { status: 409 }
        );
      }
      if (conflictError instanceof SubscriptionConflictError) {
        return NextResponse.json(
          {
            error: "An active subscription already exists for this account",
            code: "SUBSCRIPTION_CONFLICT",
          },
          { status: 409 }
        );
      }
      return serverErrorResponse("billing/checkout", conflictError, {
        message: "Failed to verify existing subscription status",
      });
    }

    try {
      // Idempotency key: without it, a client-side retry or network timeout
      // on this endpoint creates a second Checkout Session (and, once paid, a
      // second subscription) for the same purchase attempt.
      // See [[stripe_checkout_idempotency_key_missing]].
      //
      // The key is built ONLY from stable parts — no time component. The
      // client sends attempt_id (a UUID minted once per page mount and reused
      // across retries of that attempt), so retries map to the same key no
      // matter how much time passes, while a fresh visit to the billing page
      // starts a new attempt. Stripe keys stay valid for 24h. If an older
      // client omits attempt_id, the key degrades to user+plan: retries are
      // still deduplicated, and a genuine repeat purchase of the same plan is
      // deduplicated within Stripe's 24h key window (acceptable for
      // subscription checkout, where an immediate same-plan re-purchase is
      // itself almost always a duplicate).
      // The key also carries a hash of the exact params sent to Stripe. Stripe
      // rejects a reused key whose parameters differ (idempotency_error), so
      // when the content changes within one attempt (referral cookie set,
      // price_id swapped, ...) the key must change too, while an identical
      // retry keeps the same key. The hash and the request use this one
      // object so they cannot drift apart.
      // See [[idempotency_key_only_completion_check_ignores_changed_input_after_reconnect]].
      const idempotencyKey = buildIdempotencyKey([
        "checkout",
        user.id,
        membershipPlanId,
        attemptId ?? "",
        // Without migration 0022 the reservation could not compare the
        // payload, so keep the previous key: Stripe then rejects a changed
        // payload (idempotency_error, answered 409 below) instead of
        // creating a second Checkout Session.
        ...(payloadHashChecked ? [payloadHash] : []),
      ]);

      const session = await createCheckoutSession(
        stripe,
        checkoutParams,
        idempotencyKey
      );

      return NextResponse.json({ url: session.url }, { status: 200 });
    } catch (error) {
      // Stripe's idempotency_error means an earlier request already created
      // a Checkout Session with this key. The reservation belongs to that
      // session, so keep it: releasing it would let another attempt reserve
      // and create a second session while the first is still payable.
      if (isStripeIdempotencyError(error)) {
        throw error;
      }
      // The reservation is only useful up to a successful Checkout Session
      // creation — on any failure past that point, release it immediately
      // instead of making the user wait out the full TTL to retry.
      // Best-effort: a release failure just falls back to the TTL expiry.
      await releaseSubscriptionCheckoutSlot(
        supabase as unknown as Parameters<typeof releaseSubscriptionCheckoutSlot>[0],
        reservationId
      ).catch((releaseError) => {
        console.error(
          "[billing/checkout] failed to release checkout reservation:",
          releaseError
        );
      });
      throw error;
    }
  } catch (error) {
    if (isStripeIdempotencyError(error)) {
      // Stripe saw this key with different parameters. Do not log the key or
      // the customer email; the message from Stripe is generic.
      // Stripe's message for this error quotes the idempotency key, so only
      // a fixed line is logged.
      console.error("[billing/checkout] stripe idempotency_error");
      return NextResponse.json(
        {
          error: "checkout_retry_required",
          code: "CHECKOUT_RETRY_REQUIRED",
          message: "もう一度お試しください",
        },
        { status: 409 }
      );
    }
    return serverErrorResponse("billing/checkout", error, {
      message: "Failed to create checkout session",
    });
  }
}
