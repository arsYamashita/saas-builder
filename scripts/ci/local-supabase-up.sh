#!/usr/bin/env bash
# CI / ローカルの Playwright スモーク用に、Docker 上で Supabase を起動する。
# 実在の Supabase プロジェクトには一切つながない。
#
# 1. 必要なサービス（DB と Auth と API ゲートウェイ）だけ起動する
# 2. supabase/migrations を psql でファイル名順に流す
#    （0017 が 2 本あり、supabase CLI の migration 履歴は version の重複で止まるため、
#     CLI の db.migrations は使わず、ここで直接流す）
# 3. テスト用ユーザー、users 行、テナント、owner の所属を作る
# 4. 接続情報を環境変数の形で出力する（GITHUB_ENV があればそこへ追記）
#
# 使い方: bash scripts/ci/local-supabase-up.sh
# 停止:   supabase stop --no-backup
set -euo pipefail

cd "$(dirname "$0")/../.."

TEST_USER_EMAIL="${TEST_USER_EMAIL:-test-e2e@example.com}"
TEST_USER_PASSWORD="${TEST_USER_PASSWORD:-TestPassword123}"

supabase start -x studio,imgproxy,storage-api,realtime,inbucket,edge-runtime,logflare,vector,mailpit,postgres-meta,supavisor

eval "$(supabase status -o env | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY|DB_URL)=')"

echo "== migrations を適用 =="
for f in $(ls supabase/migrations/*.sql | LC_ALL=C sort); do
  echo "apply: $f"
  psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$f" >/dev/null 2>&1 || { psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$f" 2>&1 | tail -5 >&2; exit 1; }
done

echo "== テストユーザーを作成 =="
HTTP=$(curl -s -o /tmp/create-user.json -w '%{http_code}' -X POST "$API_URL/auth/v1/admin/users" \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$TEST_USER_EMAIL\",\"password\":\"$TEST_USER_PASSWORD\",\"email_confirm\":true}")
if [ "$HTTP" != "200" ] && [ "$HTTP" != "201" ]; then
  echo "ユーザー作成に失敗: HTTP $HTTP"; cat /tmp/create-user.json; exit 1
fi

echo "== users / tenants / tenant_users を作成 =="
psql "$DB_URL" -v ON_ERROR_STOP=1 -q -v email="$TEST_USER_EMAIL" <<'SQL'
-- DO ブロックの中では psql 変数が展開されないので、セッション設定を経由する
SELECT set_config('e2e.email', :'email', false) \gset
DO $$
DECLARE
  v_email text := current_setting('e2e.email');
  v_user_id uuid;
  v_tenant_id uuid;
BEGIN
  SELECT id INTO v_user_id FROM auth.users WHERE email = v_email;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'auth.users に % が見つかりません', v_email;
  END IF;
  INSERT INTO users (id, email, display_name, auth_provider)
  VALUES (v_user_id, v_email, 'E2E Test User', 'email')
  ON CONFLICT (id) DO NOTHING;
  v_tenant_id := gen_random_uuid();
  INSERT INTO tenants (id, name, slug, owner_user_id, plan_type, status)
  VALUES (v_tenant_id, 'E2E Test Tenant', 'e2e-test-' || substr(v_tenant_id::text, 1, 8), v_user_id, 'starter', 'active');
  INSERT INTO tenant_users (tenant_id, user_id, role, status, joined_at)
  VALUES (v_tenant_id, v_user_id, 'owner', 'active', now());
END;
$$;
SQL

OUT="NEXT_PUBLIC_SUPABASE_URL=$API_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY=$ANON_KEY
SUPABASE_SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY
TEST_USER_EMAIL=$TEST_USER_EMAIL
TEST_USER_PASSWORD=$TEST_USER_PASSWORD"
if [ -n "${GITHUB_ENV:-}" ]; then
  printf '%s\n' "$OUT" >> "$GITHUB_ENV"
else
  printf '%s\n' "$OUT" > .env.local-supabase
  echo "接続情報を .env.local-supabase に書き出した（git 管理外）"
fi
