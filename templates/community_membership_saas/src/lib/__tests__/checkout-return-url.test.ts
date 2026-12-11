// ============================================================
// Stripe checkout routes — 決済のあとの戻り先の検査
// ============================================================
// POST /api/stripe/checkout/{purchase,subscription} は、本文の successUrl と
// cancelUrl を Stripe の success_url / cancel_url に渡す。アプリ自身の
// オリジン（NEXT_PUBLIC_APP_URL）の外を指す値は 400 で拒み、Stripe を
// 呼ばないことを確かめる。Stripe は模擬にし、本物の API は呼ばない。
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const APP_URL = "https://app.example.com";

const mockSessionsCreate = vi.fn();

vi.mock("@/lib/payments", () => ({
  getStripeClient: () => ({
    checkout: { sessions: { create: mockSessionsCreate } },
  }),
  buildIdempotencyKey: (parts: string[]) => parts.join(":"),
}));

// 購入とプランの問い合わせに、見つかった1行と「既存なし」を返す模擬。
vi.mock("@/lib/db/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      const handler = () => chain;
      chain.select = handler;
      chain.eq = handler;
      chain.single = async () =>
        table === "contents"
          ? {
              data: {
                id: "c1",
                title: "Content",
                price_amount: 1000,
                currency: "jpy",
                stripe_price_id: "price_c1",
                visibility_mode: "rules_based",
              },
              error: null,
            }
          : {
              data: {
                id: "p1",
                stripe_price_id: "price_p1",
                stripe_price_id_yearly: null,
                name: "Plan",
              },
              error: null,
            };
      chain.maybeSingle = async () => ({ data: null, error: null });
      return chain;
    },
  }),
}));

// 認証とテナントの所属は通す。GuardError と handleGuardError は本物を使う。
vi.mock("@/lib/guards", async () => {
  const actual = await import("../guards");
  return {
    ...actual,
    requireAuth: async () => ({ id: "u1", email: "u1@example.com" }),
    requireTenantMember: async () => ({
      id: "u1",
      email: "u1@example.com",
      tenantId: "t1",
      membershipId: "m1",
      role: "member",
    }),
  };
});

// 生成アプリでは @/lib/return-url が lib/return-url.ts を指す。テンプレートの
// まま試験するときも同じ本物を使うため、相対のパスの物を返す。
vi.mock("@/lib/return-url", async () => await import("../return-url"));

vi.mock("@/lib/db/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: vi.fn() } }),
}));

const purchaseRoute = await import(
  "../../app/api/stripe/checkout/purchase/route"
);
const subscriptionRoute = await import(
  "../../app/api/stripe/checkout/subscription/route"
);

const routes = [
  {
    name: "purchase",
    post: purchaseRoute.POST,
    baseBody: { tenantId: "t1", contentId: "c1" },
  },
  {
    name: "subscription",
    post: subscriptionRoute.POST,
    baseBody: { tenantId: "t1", planId: "p1" },
  },
] as const;

function request(body: Record<string, unknown>): Request {
  return new Request(`${APP_URL}/api/stripe/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const REJECTED_RETURN_URLS = [
  "https://evil.example/phish",
  "http://app.example.com/checkout/success", // スキーマ違い
  "https://app.example.com:8443/checkout/success", // ポート違い
  "https://app.example.com.evil.example/checkout/success", // 前方一致ならすり抜ける
  "https://app.example.com@evil.example/checkout/success",
  "https://evil.example@app.example.com/checkout/success", // 利用者情報つき
  "//evil.example/checkout/success",
  "/\\evil.example/checkout/success",
  "\\\\evil.example/checkout/success",
  "javascript:alert(1)",
  "data:text/html,hi",
  "checkout/success", // 相対だが / で始まらない
  " https://evil.example",
  "/checkout/\nsuccess", // 改行は URL の解析で消えるので、手前で拒む
  "/checkout/\tsuccess",
  123,
  { href: "https://evil.example" },
];

describe.each(routes)("POST /api/stripe/checkout/$name の戻り先", (route) => {
  const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = APP_URL;
    mockSessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/c/pay/cs_test_dummy" });
  });

  afterEach(() => {
    if (originalAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = originalAppUrl;
  });

  it.each(REJECTED_RETURN_URLS)(
    "successUrl に %j を渡すと 400 で拒み、Stripe を呼ばない",
    async (value) => {
      const res = await route.post(
        request({ ...route.baseBody, successUrl: value })
      );
      expect(mockSessionsCreate).not.toHaveBeenCalled();
      expect(res.status).toBe(400);
    }
  );

  it.each(REJECTED_RETURN_URLS)(
    "cancelUrl に %j を渡すと 400 で拒み、Stripe を呼ばない",
    async (value) => {
      const res = await route.post(
        request({ ...route.baseBody, cancelUrl: value })
      );
      expect(mockSessionsCreate).not.toHaveBeenCalled();
      expect(res.status).toBe(400);
    }
  );

  it("同じオリジンの絶対 URL は受け取り、Stripe の置き換え文字も残す", async () => {
    const res = await route.post(
      request({
        ...route.baseBody,
        successUrl: `${APP_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${APP_URL}/plans#top`,
      })
    );
    expect(res.status).toBe(200);
    const params = mockSessionsCreate.mock.calls[0][0];
    expect(params.success_url).toBe(
      `${APP_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`
    );
    expect(params.cancel_url).toBe(`${APP_URL}/plans#top`);
  });

  it("/ で始まる相対のパスは、アプリのオリジンの URL にして渡す", async () => {
    const res = await route.post(
      request({
        ...route.baseBody,
        successUrl: "/checkout/success?session_id={CHECKOUT_SESSION_ID}",
        cancelUrl: "/checkout/cancel",
      })
    );
    expect(res.status).toBe(200);
    const params = mockSessionsCreate.mock.calls[0][0];
    expect(params.success_url).toBe(
      `${APP_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`
    );
    expect(params.cancel_url).toBe(`${APP_URL}/checkout/cancel`);
  });

  it.each([
    ["省いた場合", {}],
    ["null の場合", { successUrl: null, cancelUrl: null }],
    ["空の文字列の場合", { successUrl: "", cancelUrl: "" }],
  ])(
    "%s は、今までどおりアプリの /checkout/success と /checkout/cancel にする",
    async (_label, extra) => {
      const res = await route.post(request({ ...route.baseBody, ...extra }));
      expect(res.status).toBe(200);
      const params = mockSessionsCreate.mock.calls[0][0];
      expect(params.success_url).toBe(`${APP_URL}/checkout/success`);
      expect(params.cancel_url).toBe(`${APP_URL}/checkout/cancel`);
    }
  );

  it("NEXT_PUBLIC_APP_URL が無いときは 500 にし、Stripe を呼ばない", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    const res = await route.post(
      request({ ...route.baseBody, successUrl: "/checkout/success" })
    );
    expect(mockSessionsCreate).not.toHaveBeenCalled();
    expect(res.status).toBe(500);
  });
});
