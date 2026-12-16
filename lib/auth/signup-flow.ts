import { createAdminClient } from "@/lib/db/supabase/admin";
import { slugify } from "@/lib/utils/slugify";
import { findAffiliateByCode } from "@/lib/affiliate/find-affiliate-by-code";
import { findOrCreateReferral } from "@/lib/affiliate/find-or-create-referral";

type SignupFlowArgs = {
  userId: string;
  email: string;
  displayName: string;
  tenantName: string;
  affiliateCode?: string | null;
  visitorToken?: string | null;
  /**
   * "signup" は登録の API から、"recovery" はログイン後の立て直しから呼ぶ。
   * migration 0020 の RPC がまだ無い DB で、前と同じ insert に戻すのは
   * "signup" のときだけ (SignupTenantRpcMissingError を参照)。既定は "signup"。
   */
  mode?: "signup" | "recovery";
};

/**
 * DB に RPC ensure_signup_tenant (migration 0020) がまだ無い。
 *
 * 立て直しの経路 ("recovery") では、前と同じ別々の insert には戻さずにこれを
 * 投げる。ログイン後の画面は API を並べて呼ぶので、同じ人の立て直しが同時に
 * 走ると、既存の所属の確認だけではテナントが2つできる。立て直しが無かった
 * 前の動き (所属が無ければエラー) と同じにするため、呼び出し側はこれを受けて
 * 立て直しをあきらめる。
 */
export class SignupTenantRpcMissingError extends Error {
  constructor() {
    super("ensure_signup_tenant is not available (migration 0020 not applied)");
    this.name = "SignupTenantRpcMissingError";
  }
}

/**
 * RPC が DB に無いときの PostgREST のエラーだけを見分ける。PGRST202 は
 * 「その名前と引数の関数が schema cache に無い」。名前も確かめ、ほかの
 * エラー (権限、関数の中の失敗、接続) は今までどおり失敗として扱う。
 */
export function isSignupTenantRpcMissing(
  error:
    | { code?: string | null; message?: string | null; hint?: string | null }
    | null
    | undefined
): boolean {
  if (error?.code !== "PGRST202" || typeof error.message !== "string") {
    return false;
  }
  // 関数の名前は完全に一致させる (ensure_signup_tenant_v2 などは別の関数)。
  if (!error.message.startsWith("Could not find the function public.ensure_signup_tenant(")) {
    return false;
  }
  // 同じ名前で引数の違う関数があるとき、PostgREST は hint でその関数を挙げる。
  // それは「移行の前」ではなく呼び出しの誤りなので、insert に戻さない。
  return !(typeof error.hint === "string" && error.hint.includes("ensure_signup_tenant"));
}

type AdminClient = ReturnType<typeof createAdminClient>;

type SignupTenant = {
  id: string;
  name: string;
  slug: string;
  owner_user_id: string | null;
  plan_type: string;
  status: string;
};

/**
 * ユーザーの有効な所属を保証する。何度呼んでも同じテナントを返す。
 *
 * 1. tenant_users に有効な所属があれば、何も作らずそのテナントを返す。
 * 2. 無ければ RPC ensure_signup_tenant で tenants と tenant_users を
 *    1 トランザクションで作る (supabase/migrations/0020_*.sql)。RPC 側でも
 *    user_id 単位の lock と既存所属の確認をするので、同時実行でも二重に作らない。
 *
 * tenants / tenant_users への素の insert はここでは行わない。
 */
async function ensureTenantForUser(
  supabase: AdminClient,
  {
    userId,
    tenantName,
    displayName,
    mode,
  }: {
    userId: string;
    tenantName: string;
    displayName: string;
    mode: "signup" | "recovery";
  }
): Promise<{ tenant: SignupTenant; created: boolean }> {
  const { data: existing, error: existingError } = await supabase
    .from("tenant_users")
    .select("tenant_id, tenants(*)")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("joined_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (existingError) {
    throw new Error(
      `Failed to look up tenant membership: ${existingError.message}`
    );
  }

  const existingTenant = existing?.tenants as unknown as
    | SignupTenant
    | null
    | undefined;
  if (existingTenant) {
    return { tenant: existingTenant, created: false };
  }

  const resolvedName = tenantName.trim() || displayName.trim() || "workspace";
  const tenantSlug = `${slugify(resolvedName) || "workspace"}-${crypto
    .randomUUID()
    .slice(0, 8)}`;

  const { data: rows, error: rpcError } = await supabase.rpc(
    "ensure_signup_tenant",
    {
      p_user_id: userId,
      p_name: resolvedName,
      p_slug: tenantSlug,
    }
  );

  if (rpcError) {
    if (isSignupTenantRpcMissing(rpcError)) {
      if (mode === "recovery") {
        throw new SignupTenantRpcMissingError();
      }
      // migration 0020 の前の DB。登録の API では、前と同じ別々の insert で作る。
      console.warn(
        "[signup] ensure_signup_tenant is missing; falling back to separate inserts until migration 0020 is applied"
      );
      return {
        tenant: await insertTenantWithoutRpc(supabase, {
          userId,
          name: resolvedName,
          slug: tenantSlug,
        }),
        created: true,
      };
    }
    throw new Error(`Failed to create tenant: ${rpcError.message}`);
  }

  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row) {
    throw new Error("Failed to create tenant: empty RPC result");
  }

  return {
    tenant: {
      id: row.tenant_id,
      name: row.tenant_name,
      slug: row.tenant_slug,
      owner_user_id: row.owner_user_id,
      plan_type: row.plan_type,
      status: row.tenant_status,
    },
    created: row.created === true,
  };
}

/**
 * migration 0020 の前の DB 向け。前の runSignupFlow と同じく、tenants と
 * tenant_users を別々に insert する。途中で止まると所属の無いテナントが残る
 * 前の弱さはそのままなので、0020 を適用するまでのつなぎにだけ使う。
 */
async function insertTenantWithoutRpc(
  supabase: AdminClient,
  { userId, name, slug }: { userId: string; name: string; slug: string }
): Promise<SignupTenant> {
  const { data: tenant, error: tenantError } = await supabase
    .from("tenants")
    .insert({
      name,
      slug,
      owner_user_id: userId,
      plan_type: "starter",
      status: "active",
    })
    .select()
    .single();

  if (tenantError) {
    throw new Error(`Failed to create tenant: ${tenantError.message}`);
  }

  const { error: membershipError } = await supabase
    .from("tenant_users")
    .insert({
      tenant_id: tenant.id,
      user_id: userId,
      role: "owner",
      status: "active",
      joined_at: new Date().toISOString(),
    });

  if (membershipError) {
    throw new Error(
      `Failed to create tenant membership: ${membershipError.message}`
    );
  }

  return tenant as SignupTenant;
}

async function insertProfileIfMissing(
  supabase: AdminClient,
  profile: Record<string, unknown> & { id: string }
) {
  const { error: insertError } = await supabase
    .from("users")
    .upsert(profile, { onConflict: "id", ignoreDuplicates: true });
  // 同じ人の登録が同時に走ると、id より先に email の一意制約 (users_email_key)
  // で 23505 になることがある。そのときは読み直し、行が無ければ失敗にする。
  if (insertError && (insertError as { code?: string }).code !== "23505") {
    return { data: null, error: insertError };
  }
  const reread = await supabase.from("users").select("*").eq("id", profile.id).single();
  // 23505 のあとで同じ id の行が無い = 別の人の email。原因の分かる元のエラーを返す。
  if (insertError && reread.error) {
    return { data: null, error: insertError };
  }
  return reread;
}

/**
 * ログイン後の入口 (requireCurrentUser / requireTenantUser /
 * getCurrentTenantForUser) から、登録の途中で止まった人を1回だけ立て直す。
 *
 * 立て直すのは、所属の行が1つも無い人だけ。有効でない所属の行がある人は
 * 所属を無効にされた人なので、新しいテナントを作らない (RPC 側でも断る)。
 * migration 0020 の前の DB では立て直さない (SignupTenantRpcMissingError)。
 *
 * 戻り値は、立て直しを試したか。呼び出し側は結果によらず所属を探し直す
 * (同時に走った別の立て直しが作っていることがあるため)。
 */
export async function recoverInterruptedSignup(user: {
  id: string;
  email: string;
  displayName: string | null;
}): Promise<boolean> {
  const supabase = createAdminClient();
  const { data: anyMembership, error } = await supabase
    .from("tenant_users")
    .select("tenant_id")
    .eq("user_id", user.id)
    .limit(1)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to look up tenant membership: ${error.message}`);
  }
  if (anyMembership) {
    return false;
  }

  // displayName は認証のメタデータから来るので、文字列でないこともある。
  const metaName = typeof user.displayName === "string" ? user.displayName.trim() : "";
  const displayName = metaName || user.email.split("@")[0] || "workspace";
  try {
    await runSignupFlow({
      userId: user.id,
      email: user.email,
      displayName,
      tenantName: displayName,
      mode: "recovery",
    });
  } catch (recoveryError) {
    if (recoveryError instanceof SignupTenantRpcMissingError) {
      return false;
    }
    throw recoveryError;
  }
  return true;
}

export async function runSignupFlow({
  userId,
  email,
  displayName,
  tenantName,
  affiliateCode,
  visitorToken,
  mode = "signup",
}: SignupFlowArgs) {
  const supabase = createAdminClient();

  const profile = {
    id: userId,
    email,
    display_name: displayName,
    auth_provider: "email",
    updated_at: new Date().toISOString(),
  };

  // users の行は、無いときだけ作る。登録の API はパスワードを確かめる前に
  // ここを通るので、すでにある行 (別の経路で作った人や、登録を送り直した人) の
  // 表示名などを上書きしない。立て直しでも同じ。
  const { data: userRecord, error: userError } = await insertProfileIfMissing(
    supabase,
    profile
  );

  if (userError) {
    throw new Error(`Failed to upsert user profile: ${userError.message}`);
  }

  const { tenant, created } = await ensureTenantForUser(supabase, {
    userId,
    tenantName,
    displayName,
    mode,
  });

  // 紹介の記録は、この呼び出しでテナントを作ったときだけにする。登録の API は
  // パスワードを確かめる前にここを通るので、すでに登録済みのメールアドレスで
  // 送り直された場合に、その人のテナントへ紹介を書き込ませない。
  if (affiliateCode && created) {
    const affiliate = await findAffiliateByCode(tenant.id, affiliateCode);

    if (affiliate) {
      await findOrCreateReferral({
        tenantId: tenant.id,
        affiliateId: affiliate.id,
        visitorToken,
        referredUserId: userId,
      });
    }
  }

  return {
    user: userRecord,
    tenant,
  };
}
