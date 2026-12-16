import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { NextRequest } from "next/server";

// 指示書186: 登録フローをやり直せる形にする。
// (a) runSignupFlow を 2 回呼んでも tenants / tenant_users は 1 つずつ
// (b) テナント作成に失敗したあと getCurrentTenantForUser で立て直される
// (c) Supabase の応答が遅くても (3〜7 秒) 登録が maxDuration の内側で通る

type Row = Record<string, unknown>;

type FakeOptions = {
  /** 全ての呼び出し (問い合わせ・RPC・認証) に足す遅延を返す。ミリ秒。 */
  delay?: () => number;
  /** true の間、ensure_signup_tenant は何も作らずに失敗する (ロールバック済みを模す)。 */
  failRpc?: boolean;
  /** true の間、ensure_signup_tenant が DB に無い (migration 0020 の前) ように振る舞う。 */
  rpcMissing?: boolean;
};

function createFakeDb(options: FakeOptions = {}) {
  const tables: Record<string, Row[]> = {
    users: [],
    tenants: [],
    tenant_users: [],
  };
  const calls = { rpc: 0, rawInsert: 0 };
  const state = {
    failRpc: options.failRpc ?? false,
    rpcMissing: options.rpcMissing ?? false,
    /** rpcMissing のときに RPC が返すエラー。既定は PostgREST の実際の形。 */
    rpcError: null as { code: string; message: string } | null,
    /** 状態を問わない所属の確認の直前に1回だけ呼ぶ (同時の立て直しの割り込みを模す)。 */
    beforeAnyMembershipCheck: null as null | (() => void),
    /** requireTenantUser の .single() に返す DB エラー。 */
    membershipReadError: null as null | { code: string; message: string },
    /** users の upsert に1回だけ返すエラー (同時の登録の 23505 を模す)。 */
    usersUpsertErrorOnce: null as null | { code: string; message: string },
  };
  let seq = 0;

  const wait = async () => {
    const ms = options.delay?.() ?? 0;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  };

  function activeMembership(userId: string) {
    const row = tables.tenant_users
      .filter((r) => r.user_id === userId && r.status === "active")
      .sort((a, b) => String(a.joined_at).localeCompare(String(b.joined_at)))[0];
    if (!row) return null;
    return {
      tenant_id: row.tenant_id,
      role: row.role,
      status: row.status,
      tenants: tables.tenants.find((t) => t.id === row.tenant_id) ?? null,
    };
  }

  const client = {
    from(table: string) {
      return {
        upsert(values: Row, opts?: { ignoreDuplicates?: boolean }) {
          const apply = async () => {
            await wait();
            if (table === "users" && state.usersUpsertErrorOnce) {
              const err = state.usersUpsertErrorOnce;
              state.usersUpsertErrorOnce = null;
              return { data: null, error: err };
            }
            const i = tables[table].findIndex((r) => r.id === values.id);
            if (i >= 0) {
              if (!opts?.ignoreDuplicates) tables[table][i] = { ...tables[table][i], ...values };
            } else {
              tables[table].push({ ...values });
            }
            return { data: values, error: null };
          };
          return {
            select: () => ({ single: apply }),
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              apply().then(resolve, reject),
          };
        },
        // 素の insert は、RPC の無い DB (rpcMissing) のときだけ許す。
        // それ以外で呼ばれたら数えて、試験で 0 件を確認する。
        insert(values: Row) {
          calls.rawInsert += 1;
          if (!state.rpcMissing) {
            throw new Error(`raw insert into ${table} is not allowed`);
          }
          seq += 1;
          const row = { id: `${table}-${seq}`, ...values };
          tables[table].push(row);
          const result = { data: row, error: null };
          return {
            select: () => ({ single: async () => result }),
            then: (resolve: (v: typeof result) => unknown) => resolve(result),
          };
        },
        select() {
          const filters: Record<string, unknown> = {};
          const q = {
            eq(col: string, val: unknown) {
              filters[col] = val;
              return q;
            },
            order: () => q,
            limit: () => q,
            single: async () => {
              await wait();
              if (table === "tenant_users") {
                if (state.membershipReadError) {
                  return { data: null, error: state.membershipReadError };
                }
                const m = activeMembership(String(filters.user_id));
                return m
                  ? { data: { tenant_id: m.tenant_id }, error: null }
                  : { data: null, error: { code: "PGRST116", message: "0 rows" } };
              }
              const row = tables[table].find((r) => r.id === filters.id);
              return row
                ? { data: row, error: null }
                : {
                    data: null,
                    error: { code: "PGRST116", message: "0 rows" },
                  };
            },
            maybeSingle: async () => {
              await wait();
              if (table === "tenant_users") {
                if (filters.status === undefined) {
                  // 状態を問わない所属の確認 (recoverInterruptedSignup)
                  const hook = state.beforeAnyMembershipCheck;
                  state.beforeAnyMembershipCheck = null;
                  hook?.();
                  const any = tables.tenant_users.find((r) => r.user_id === filters.user_id);
                  return { data: any ? { tenant_id: any.tenant_id } : null, error: null };
                }
                return {
                  data: activeMembership(String(filters.user_id)),
                  error: null,
                };
              }
              // affiliates など、この試験では常に「無い」
              return { data: null, error: null };
            },
          };
          return q;
        },
      };
    },
    async rpc(name: string, args: Row) {
      await wait();
      calls.rpc += 1;
      if (name !== "ensure_signup_tenant") {
        return { data: null, error: { message: "unknown rpc" } };
      }
      if (state.rpcMissing) {
        return {
          data: null,
          error: state.rpcError ?? {
            code: "PGRST202",
            message:
              "Could not find the function public.ensure_signup_tenant(p_name, p_slug, p_user_id) in the schema cache",
          },
        };
      }
      if (state.failRpc) {
        return { data: null, error: { message: "tenant creation failed" } };
      }
      // RPC 本体 (0020 の SQL) と同じ振る舞い: 既存所属があれば作らない。
      // 有効でない所属だけがある人には作らずに失敗する。
      let created = false;
      let membership = activeMembership(String(args.p_user_id));
      if (!membership && tables.tenant_users.some((r) => r.user_id === args.p_user_id)) {
        return {
          data: null,
          error: { code: "P0001", message: "ensure_signup_tenant: user has no active membership but has an inactive one" },
        };
      }
      if (!membership) {
        seq += 1;
        const tenant = {
          id: `tenant-${seq}`,
          name: args.p_name,
          slug: args.p_slug,
          owner_user_id: args.p_user_id,
          plan_type: "starter",
          status: "active",
        };
        tables.tenants.push(tenant);
        tables.tenant_users.push({
          tenant_id: tenant.id,
          user_id: args.p_user_id,
          role: "owner",
          status: "active",
          joined_at: new Date().toISOString(),
        });
        created = true;
        membership = activeMembership(String(args.p_user_id));
      }
      const t = membership!.tenants as Row;
      return {
        data: [
          {
            tenant_id: t.id,
            tenant_name: t.name,
            tenant_slug: t.slug,
            owner_user_id: t.owner_user_id,
            plan_type: t.plan_type,
            tenant_status: t.status,
            created,
          },
        ],
        error: null,
      };
    },
  };

  return { client, tables, calls, state, wait };
}

let db: ReturnType<typeof createFakeDb>;

vi.mock("@/lib/db/supabase/admin", () => ({
  createAdminClient: () => db.client,
}));

vi.mock("@/lib/auth/session", () => ({
  getAuthSession: vi.fn(async () => ({
    user: { id: "user-1", email: "user1@example.com", displayName: null },
  })),
}));

vi.mock("@/lib/affiliate/find-affiliate-by-code", () => ({
  findAffiliateByCode: vi.fn(async () => {
    await db.wait();
    return { id: "aff-1" };
  }),
}));

vi.mock("@/lib/affiliate/find-or-create-referral", () => ({
  findOrCreateReferral: vi.fn(async () => {
    // 実装は最大 3 回の問い合わせをするので、3 回分待つ。
    await db.wait();
    await db.wait();
    await db.wait();
    return { id: "ref-1" };
  }),
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(async () => true),
}));

const serverClientHolder: { client: unknown } = { client: null };
vi.mock("@/lib/db/supabase/server", () => ({
  createClient: async () => serverClientHolder.client,
}));

import { runSignupFlow, isSignupTenantRpcMissing } from "../signup-flow";
import { requireCurrentUser, requireTenantUser } from "@/lib/auth/current-user";
import { getCurrentTenantForUser } from "@/lib/tenant/current-tenant";
import { POST, maxDuration } from "@/app/api/auth/signup/route";

const signupArgs = {
  userId: "user-1",
  email: "user1@example.com",
  displayName: "User One",
  tenantName: "Acme",
};

beforeEach(() => {
  db = createFakeDb();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runSignupFlow の冪等性", () => {
  it("(a) 2 回呼んでも tenants と tenant_users は 1 つずつ", async () => {
    const first = await runSignupFlow(signupArgs);
    const second = await runSignupFlow(signupArgs);

    expect(db.tables.tenants).toHaveLength(1);
    expect(db.tables.tenant_users).toHaveLength(1);
    expect(second.tenant.id).toBe(first.tenant.id);
    // 2 回目は既存所属が見つかるので RPC まで進まない。
    expect(db.calls.rpc).toBe(1);
    expect(db.calls.rawInsert).toBe(0);
  });

  it("(a) 同時に呼んでも (RPC 側の既存確認で) 1 つだけ", async () => {
    await Promise.all([runSignupFlow(signupArgs), runSignupFlow(signupArgs)]);
    // フェイクの RPC は同期的に完結するため、先に着いた 1 件だけが作る。
    expect(db.tables.tenants).toHaveLength(1);
    expect(db.tables.tenant_users).toHaveLength(1);
  });

  it("RPC が失敗したら throw し、素の insert は行わない", async () => {
    db.state.failRpc = true;
    await expect(runSignupFlow(signupArgs)).rejects.toThrow(
      /Failed to create tenant/
    );
    expect(db.tables.tenants).toHaveLength(0);
    expect(db.tables.tenant_users).toHaveLength(0);
    expect(db.calls.rawInsert).toBe(0);
  });
});

describe("getCurrentTenantForUser の立て直し", () => {
  it("(b) テナント作成に失敗したあとに呼ぶと所属が立て直される", async () => {
    db.state.failRpc = true;
    await expect(runSignupFlow(signupArgs)).rejects.toThrow();
    expect(db.tables.tenant_users).toHaveLength(0);

    // 障害が直った状態で、ログイン後の最初のアクセスを模す。
    db.state.failRpc = false;
    const membership = await getCurrentTenantForUser();

    expect(membership.role).toBe("owner");
    expect(db.tables.tenants).toHaveLength(1);
    expect(db.tables.tenant_users).toHaveLength(1);

    // もう一度呼んでも増えない。
    await getCurrentTenantForUser();
    expect(db.tables.tenants).toHaveLength(1);
    expect(db.tables.tenant_users).toHaveLength(1);
  });

  it("(b) 立て直しは 1 回だけ。直らないなら従来どおり throw する", async () => {
    db.state.failRpc = true;
    await expect(getCurrentTenantForUser()).rejects.toThrow(
      /Failed to create tenant/
    );
    expect(db.calls.rpc).toBe(1);
  });

  it("所属があれば立て直しの処理は呼ばれない", async () => {
    await runSignupFlow(signupArgs);
    const before = db.calls.rpc;
    await getCurrentTenantForUser();
    expect(db.calls.rpc).toBe(before);
  });
});

describe("users 行なしで中断した人の立て直し (入口は requireCurrentUser)", () => {
  it("users 行なし -> 復旧 -> 解決。テナントと所属は 1 つ、再呼び出しで増えない", async () => {
    expect(db.tables.users).toHaveLength(0);

    const user = await requireCurrentUser();

    expect(user.id).toBe("user-1");
    expect(db.tables.users).toHaveLength(1);
    expect(db.tables.tenants).toHaveLength(1);
    expect(db.tables.tenant_users).toHaveLength(1);

    await requireCurrentUser();
    await getCurrentTenantForUser();
    expect(db.tables.users).toHaveLength(1);
    expect(db.tables.tenants).toHaveLength(1);
    expect(db.tables.tenant_users).toHaveLength(1);
    expect(db.calls.rpc).toBe(1);
  });

  it("復旧は 1 回だけ。RPC が失敗し続けるなら throw し、RPC は 1 回しか呼ばない", async () => {
    db.state.failRpc = true;
    await expect(requireCurrentUser()).rejects.toThrow(
      /Failed to create tenant/
    );
    expect(db.calls.rpc).toBe(1);
  });

  it("users 行があれば復旧処理は走らない", async () => {
    await runSignupFlow(signupArgs);
    const before = db.calls.rpc;
    await requireCurrentUser();
    expect(db.calls.rpc).toBe(before);
  });
});

describe("migration 0020 の前の DB (RPC ensure_signup_tenant が無い)", () => {
  beforeEach(() => {
    db.state.rpcMissing = true;
  });

  it("登録の API は前と同じ別々の insert でテナントと所属を1つずつ作る", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await runSignupFlow(signupArgs);

    expect(db.tables.tenants).toHaveLength(1);
    expect(db.tables.tenant_users).toHaveLength(1);
    expect(db.tables.tenant_users[0]).toMatchObject({
      tenant_id: result.tenant.id,
      user_id: "user-1",
      role: "owner",
      status: "active",
    });
    expect(db.calls.rawInsert).toBe(2);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("所属がすでにあれば、送り直しても insert しない", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    await runSignupFlow(signupArgs);
    await runSignupFlow(signupArgs);
    expect(db.tables.tenants).toHaveLength(1);
    expect(db.calls.rawInsert).toBe(2);
  });

  it("所属の無い人の立て直しはせず、前と同じエラーにする (同時の立て直しで二重に作らない)", async () => {
    await expect(getCurrentTenantForUser()).rejects.toThrow(
      "Active tenant membership not found"
    );
    expect(db.tables.tenants).toHaveLength(0);
    expect(db.calls.rawInsert).toBe(0);
  });

  it("users 行の無い人は users 行だけを作り、テナントは作らない", async () => {
    const user = await requireCurrentUser();
    expect(user.id).toBe("user-1");
    expect(db.tables.users).toHaveLength(1);
    expect(db.tables.tenants).toHaveLength(0);
    expect(db.calls.rawInsert).toBe(0);
  });

  it("名前の違う関数の PGRST202 や、ほかのエラーでは insert に戻らない", async () => {
    db.state.rpcError = {
      code: "PGRST202",
      message: "Could not find the function public.other_function() in the schema cache",
    };
    await expect(runSignupFlow(signupArgs)).rejects.toThrow(/Failed to create tenant/);
    db.state.rpcError = { code: "42501", message: "permission denied for function ensure_signup_tenant" };
    await expect(runSignupFlow(signupArgs)).rejects.toThrow(/Failed to create tenant/);
    expect(db.calls.rawInsert).toBe(0);
    expect(db.tables.tenants).toHaveLength(0);
  });
});

describe("立て直しの対象と範囲", () => {
  it("有効でない所属の行だけがある人 (無効にされた人) には新しいテナントを作らない", async () => {
    db.tables.users.push({ id: "user-1", email: "user1@example.com", display_name: "User One" });
    db.tables.tenants.push({ id: "tenant-old", name: "Old", slug: "old", owner_user_id: "x", plan_type: "starter", status: "active" });
    db.tables.tenant_users.push({ tenant_id: "tenant-old", user_id: "user-1", role: "member", status: "suspended", joined_at: "2026-01-01" });

    await expect(getCurrentTenantForUser()).rejects.toThrow("Active tenant membership not found");
    await expect(requireTenantUser()).rejects.toThrow("Unauthorized");
    expect(db.calls.rpc).toBe(0);
    expect(db.tables.tenants).toHaveLength(1);
  });

  it("無効にされた人で runSignupFlow を呼んでも、関数 (フェイク) が断りテナントは増えない", async () => {
    db.tables.tenants.push({ id: "tenant-old", name: "Old", slug: "old", owner_user_id: "x", plan_type: "starter", status: "active" });
    db.tables.tenant_users.push({ tenant_id: "tenant-old", user_id: "user-1", role: "member", status: "suspended", joined_at: "2026-01-01" });
    await expect(runSignupFlow(signupArgs)).rejects.toThrow(/Failed to create tenant/);
    expect(db.tables.tenants).toHaveLength(1);
  });

  it("最初の確認のあとに別の立て直しが所属を作っていたら、それを返す", async () => {
    db.tables.users.push({ id: "user-1", email: "user1@example.com", display_name: "User One" });
    db.state.beforeAnyMembershipCheck = () => {
      db.tables.tenants.push({ id: "tenant-other", name: "T", slug: "t", owner_user_id: "user-1", plan_type: "starter", status: "active" });
      db.tables.tenant_users.push({ tenant_id: "tenant-other", user_id: "user-1", role: "owner", status: "active", joined_at: "2026-01-01" });
    };
    const membership = await getCurrentTenantForUser();
    expect(membership.tenant_id).toBe("tenant-other");
    expect(db.calls.rpc).toBe(0);

    db.state.beforeAnyMembershipCheck = null;
    db = createFakeDb();
    db.tables.users.push({ id: "user-1", email: "user1@example.com", display_name: "User One" });
    db.state.beforeAnyMembershipCheck = () => {
      db.tables.tenants.push({ id: "tenant-other", name: "T", slug: "t", owner_user_id: "user-1", plan_type: "starter", status: "active" });
      db.tables.tenant_users.push({ tenant_id: "tenant-other", user_id: "user-1", role: "owner", status: "active", joined_at: "2026-01-01" });
    };
    const { tenantId } = await requireTenantUser();
    expect(tenantId).toBe("tenant-other");
  });

  it("認証のメタデータの表示名が文字列でなくても、メールの前半で立て直す", async () => {
    const { getAuthSession } = await import("@/lib/auth/session");
    vi.mocked(getAuthSession).mockResolvedValueOnce({
      user: { id: "user-1", email: "user1@example.com", displayName: { bad: true } as unknown as string },
    } as Awaited<ReturnType<typeof getAuthSession>>);
    await getCurrentTenantForUser();
    expect(db.tables.users[0]).toMatchObject({ display_name: "user1" });
  });

  it("紹介は、その呼び出しでテナントを作ったときだけ記録する (登録済みのアドレスで送り直しても書かない)", async () => {
    const { findOrCreateReferral } = await import("@/lib/affiliate/find-or-create-referral");
    vi.mocked(findOrCreateReferral).mockClear();
    await runSignupFlow({ ...signupArgs, affiliateCode: "AFF" });
    expect(findOrCreateReferral).toHaveBeenCalledTimes(1);
    await runSignupFlow({ ...signupArgs, affiliateCode: "AFF" });
    expect(findOrCreateReferral).toHaveBeenCalledTimes(1);
  });

  it("紹介は、同時の登録でも関数がテナントを作った1回だけ記録する", async () => {
    const { findOrCreateReferral } = await import("@/lib/affiliate/find-or-create-referral");
    vi.mocked(findOrCreateReferral).mockClear();
    db = createFakeDb({ delay: () => 1 });
    await Promise.all([
      runSignupFlow({ ...signupArgs, affiliateCode: "AFF" }),
      runSignupFlow({ ...signupArgs, affiliateCode: "AFF" }),
      runSignupFlow({ ...signupArgs, affiliateCode: "AFF" }),
    ]);
    expect(db.tables.tenants).toHaveLength(1);
    expect(findOrCreateReferral).toHaveBeenCalledTimes(1);
  });

  it("users の作成が email の一意制約 (23505) に当たっても、同じ id の行があれば続ける", async () => {
    db.tables.users.push({ id: "user-1", email: "user1@example.com", display_name: "U" });
    db.state.usersUpsertErrorOnce = { code: "23505", message: 'duplicate key value violates unique constraint "users_email_key"' };
    const r = await runSignupFlow(signupArgs);
    expect(r.user).toMatchObject({ id: "user-1" });
  });

  it("23505 で同じ id の行が無い (別の人の email) ときは失敗にする", async () => {
    db.state.usersUpsertErrorOnce = { code: "23505", message: 'duplicate key value violates unique constraint "users_email_key"' };
    await expect(runSignupFlow(signupArgs)).rejects.toThrow(/Failed to upsert user profile/);
    expect(db.tables.tenants).toHaveLength(0);
  });

  it("登録でも、すでにある users の行を上書きしない", async () => {
    db.tables.users.push({ id: "user-1", email: "user1@example.com", display_name: "Saved", auth_provider: "google" });
    await runSignupFlow(signupArgs);
    expect(db.tables.users[0]).toMatchObject({ display_name: "Saved", auth_provider: "google" });
  });

  it("requireTenantUser は 0 行以外の DB エラーで立て直さずに投げる", async () => {
    db.tables.users.push({ id: "user-1", email: "user1@example.com", display_name: "User One" });
    db.state.membershipReadError = { code: "57014", message: "canceling statement due to statement timeout" };
    await expect(requireTenantUser()).rejects.toThrow(/Failed to fetch tenant membership/);
    expect(db.calls.rpc).toBe(0);
  });

  it("立て直しは本人が保存した表示名を上書きしない", async () => {
    db.tables.users.push({ id: "user-1", email: "user1@example.com", display_name: "User One", auth_provider: "google" });

    await getCurrentTenantForUser();

    expect(db.tables.users).toHaveLength(1);
    expect(db.tables.users[0]).toMatchObject({ display_name: "User One", auth_provider: "google" });
    expect(db.tables.tenant_users).toHaveLength(1);
  });

  it("users の行はあるが所属の無い人は requireTenantUser でも立て直る", async () => {
    db.tables.users.push({ id: "user-1", email: "user1@example.com", display_name: "User One" });

    const { tenantId } = await requireTenantUser();

    expect(db.tables.tenant_users).toHaveLength(1);
    expect(tenantId).toBe(db.tables.tenant_users[0].tenant_id);
    await requireTenantUser();
    expect(db.tables.tenants).toHaveLength(1);
  });

  it("同時に入口を呼んでもテナントは1つ (フェイクの RPC が既存確認をする範囲で)", async () => {
    db = createFakeDb({ delay: () => 1 });
    await Promise.all([
      getCurrentTenantForUser(),
      requireTenantUser(),
      requireCurrentUser(),
      getCurrentTenantForUser(),
    ]);
    expect(db.tables.tenants).toHaveLength(1);
    expect(db.tables.tenant_users).toHaveLength(1);
  });
});

describe("isSignupTenantRpcMissing", () => {
  const msg =
    "Could not find the function public.ensure_signup_tenant(p_name, p_slug, p_user_id) in the schema cache";
  it("関数が無いときの PostgREST の応答だけを true にする", () => {
    expect(isSignupTenantRpcMissing({ code: "PGRST202", message: msg, hint: null })).toBe(true);
    expect(
      isSignupTenantRpcMissing({
        code: "PGRST202",
        message: msg,
        hint: "Perhaps you meant to call the function public.current_user_tenant_ids",
      })
    ).toBe(true);
  });
  it("名前の似た別の関数、引数の違う同じ名前の関数、ほかのコードは false", () => {
    expect(
      isSignupTenantRpcMissing({
        code: "PGRST202",
        message: "Could not find the function public.ensure_signup_tenant_v2(p_user_id) in the schema cache",
      })
    ).toBe(false);
    expect(
      isSignupTenantRpcMissing({
        code: "PGRST202",
        message: msg,
        hint: "Perhaps you meant to call the function public.ensure_signup_tenant(p_name, p_user_id)",
      })
    ).toBe(false);
    expect(isSignupTenantRpcMissing({ code: "42883", message: msg })).toBe(false);
    expect(isSignupTenantRpcMissing(null)).toBe(false);
  });
});

describe("(c) 応答の遅い Supabase でも maxDuration の内側で通る", () => {
  it("1 回 7 秒 (最悪) の遅延でも合計が maxDuration 未満で 201 を返す", async () => {
    vi.useFakeTimers();
    db = createFakeDb({ delay: () => 7000 });

    const slow = async <T,>(value: T): Promise<T> => {
      await db.wait();
      return value;
    };
    serverClientHolder.client = {
      auth: {
        signUp: () => slow({ data: { user: { id: "user-1" } }, error: null }),
        signInWithPassword: () => slow({ data: {}, error: null }),
      },
    };

    const req = new NextRequest("http://localhost/api/auth/signup", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // 紹介コードつき = 待ちが最も多い経路
        cookie: "affiliate_code=ABC; visitor_token=tok",
      },
      body: JSON.stringify({
        email: "user1@example.com",
        password: "password-1234",
        displayName: "User One",
        tenantName: "Acme",
      }),
    });

    const start = Date.now();
    const pending = POST(req);
    await vi.runAllTimersAsync();
    const res = await pending;
    const elapsedMs = Date.now() - start;

    expect(res.status).toBe(201);
    expect(db.tables.tenants).toHaveLength(1);
    // signUp 1 + users の作成と読み直し 2 + 所属確認 1 + RPC 1 + affiliate 1
    // + referral 3 + signIn 1 = 10 回 x 7 秒
    expect(elapsedMs).toBe(70_000);
    expect(elapsedMs).toBeLessThan(maxDuration * 1000);
  });

  it("maxDuration は 60 秒を超える明示値", () => {
    expect(maxDuration).toBeGreaterThan(60);
  });
});
