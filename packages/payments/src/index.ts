/**
 * @saas/payments — the hardened Stripe integration surface shared by
 * saas-builder and generated templates.
 *
 * See this package's README.md for the mandatory usage rules
 * (idempotencyKey required on checkout, signature verification required on
 * webhooks) before using any of these exports.
 */
export { getStripeClient } from "./stripe-client";
export { buildIdempotencyKey } from "./idempotency";
export {
  canonicalJson,
  hashPayload,
  isStripeIdempotencyError,
} from "./payload-hash";
export { createCheckoutSession } from "./checkout";
export { verifyWebhookSignature } from "./webhook";
export { MissingWebhookMetadataError } from "./errors";
export {
  assertNoConflictingActiveSubscription,
  reserveSubscriptionCheckoutSlot,
  releaseSubscriptionCheckoutSlot,
  releaseSubscriptionCheckoutSlotForUser,
  SubscriptionConflictError,
  CheckoutPayloadMismatchError,
  isPayloadHashReserveMissing,
  CONFLICTING_SUBSCRIPTION_STATUSES,
  DEFAULT_CHECKOUT_RESERVATION_TTL_SECONDS,
  type SubscriptionConflictCheckClient,
  type SubscriptionReservationClient,
} from "./subscription-guard";
export {
  createBillingProductAndPrice,
  BillingCatalogWriteError,
  BillingCatalogIdempotentReplayError,
  type BillingCatalogClient,
  type CreateBillingProductAndPriceParams,
} from "./billing-catalog";
export type { default as Stripe } from "stripe";
