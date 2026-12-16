import { createAdminClient } from "@/lib/db/supabase/admin";
import { getAuthSession } from "@/lib/auth/session";
import { recoverInterruptedSignup } from "@/lib/auth/signup-flow";

/**
 * 自分でテナントを作らせないプラン (招待制など) の有無を確認した結果、
 * 現在のコードには該当するプランが無い (tenants.plan_type は signup の
 * "starter" のみで、招待フローも未実装)。そのため、所属が見つからない
 * ユーザーは常に立て直しの対象にする。招待制を入れるときは、この定数を
 * プランの判定に置き換えること。
 */
const ALLOW_SELF_SERVE_TENANT_RECOVERY = true;

async function findActiveMembership(userId: string) {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("tenant_users")
    .select("tenant_id, role, status, tenants(*)")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("joined_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to fetch tenant: ${error.message}`);
  }

  return data;
}

export async function getCurrentTenantForUser() {
  // 本人確認は session で行う。users の行が無い人の立て直しも
  // recoverInterruptedSignup が受け持つので、requireCurrentUser を通さない。
  const session = await getAuthSession();
  if (!session.user) {
    throw new Error("Unauthorized");
  }
  const sessionUser = session.user;

  const found = await findActiveMembership(sessionUser.id);
  if (found) {
    return found;
  }

  // 所属が無い = 登録の途中で止まった可能性がある。所属の行が1つも無い人だけを
  // 1 回だけ立て直し (recoverInterruptedSignup)、再度探す。立て直しは
  // ensure_signup_tenant (user_id 単位の lock と既存確認つき) を通るので、
  // 同時に何回呼ばれてもテナントは 1 つしかできない。再帰はしない。
  // 立て直しを試さなかったときも探し直す。同時に走った別の立て直しが、最初の
  // 確認と recoverInterruptedSignup の確認の間に所属を作っていることがある。
  if (ALLOW_SELF_SERVE_TENANT_RECOVERY) {
    await recoverInterruptedSignup(sessionUser);
    const recovered = await findActiveMembership(sessionUser.id);
    if (recovered) {
      return recovered;
    }
  }

  throw new Error("Active tenant membership not found");
}
