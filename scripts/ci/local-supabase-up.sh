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
# 前提: Docker、supabase CLI、psql、jq。再実行する前に supabase stop --no-backup で止めておく。
# 使い方: bash scripts/ci/local-supabase-up.sh
# 停止:   supabase --workdir scripts/ci/supabase-local stop --no-backup
# 注意:   Docker は公開ポートを全インターフェースに開くことがある。信頼できないネットワークでは動かさない。
set -euo pipefail

cd "$(dirname "$0")/../.."

# 手元のシェルに残った接続設定で、起動したローカル DB ではない所へ書き込まないようにする。
unset PGHOST PGHOSTADDR PGPORT PGUSER PGPASSWORD PGDATABASE PGSERVICE PGSERVICEFILE PGPASSFILE PGOPTIONS PGSSLMODE

TEST_USER_EMAIL="${TEST_USER_EMAIL:-test-e2e@example.com}"
TEST_USER_PASSWORD="${TEST_USER_PASSWORD:-TestPassword123}"

SB_WORKDIR=scripts/ci/supabase-local
SB="supabase --workdir $SB_WORKDIR"

# 前回のスタックが残っていると、初期化済みの DB に migration を再適用して止まる。
if $SB status >/dev/null 2>&1; then
  echo "ローカル Supabase がすでに起動している。次で止めてからやり直す: supabase --workdir $SB_WORKDIR stop --no-backup" >&2
  exit 1
fi

# 今回起動したスタックが途中で失敗したら止める（成功時はテストで使うので残す）。
STARTED=1
trap 'rc=$?; if [ "$rc" -ne 0 ] && [ "${STARTED:-0}" = 1 ]; then $SB stop --no-backup >/dev/null 2>&1 || true; fi' EXIT

$SB start -x studio,imgproxy,storage-api,realtime,inbucket,edge-runtime,logflare,vector,mailpit,postgres-meta,supavisor

STATUS_ENV=$($SB status -o env)
get() { printf '%s\n' "$STATUS_ENV" | sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}$/\1/p"; }
API_URL=$(get API_URL); ANON_KEY=$(get ANON_KEY); SERVICE_ROLE_KEY=$(get SERVICE_ROLE_KEY); DB_URL=$(get DB_URL)
for v in API_URL ANON_KEY SERVICE_ROLE_KEY DB_URL; do
  [ -n "${!v}" ] || { echo "supabase status から $v を取得できない" >&2; exit 1; }
done
# 実在の DB に書き込まないよう、接続先がこのマシンの中であることを確かめる。
case "$DB_URL" in
  postgresql://*@127.0.0.1:*|postgresql://*@localhost:*) ;;
  *) echo "DB_URL がローカルではない: $DB_URL" >&2; exit 1 ;;
esac

echo "== migrations を適用 =="
while IFS= read -r f; do
  echo "apply: $f"
  if ! out=$(psql -X "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$f" 2>&1); then
    echo "$out" | tail -10 >&2
    exit 1
  fi
done < <(printf '%s\n' supabase/migrations/*.sql | LC_ALL=C sort)

echo "== テストユーザーを作成 =="
BODY=$(mktemp)
BODY_JSON=$(jq -n --arg e "$TEST_USER_EMAIL" --arg p "$TEST_USER_PASSWORD" '{email:$e,password:$p,email_confirm:true}')
HTTP=$(curl -sS --noproxy '*' -o "$BODY" -w '%{http_code}' -X POST "$API_URL/auth/v1/admin/users" \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  -H 'Content-Type: application/json' \
  -d "$BODY_JSON")
if [ "$HTTP" != "200" ] && [ "$HTTP" != "201" ]; then
  echo "ユーザー作成に失敗: HTTP $HTTP"; cat "$BODY"; rm -f "$BODY"; exit 1
fi
rm -f "$BODY"

echo "== users / tenants / tenant_users を作成 =="
psql -X "$DB_URL" -v ON_ERROR_STOP=1 -q -v email="$TEST_USER_EMAIL" <<'SQL'
-- DO ブロックの中では psql 変数が展開されないので、セッション設定を経由する
SELECT set_config('e2e.email', :'email', false) \gset
DO $$
DECLARE
  v_email text := current_setting('e2e.email');
  v_user_id uuid;
  v_tenant_id uuid;
BEGIN
  SELECT id INTO v_user_id FROM auth.users WHERE lower(email) = lower(v_email);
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
  {
    printf 'NEXT_PUBLIC_SUPABASE_URL=%q\n' "$API_URL"
    printf 'NEXT_PUBLIC_SUPABASE_ANON_KEY=%q\n' "$ANON_KEY"
    printf 'SUPABASE_SERVICE_ROLE_KEY=%q\n' "$SERVICE_ROLE_KEY"
    printf 'TEST_USER_EMAIL=%q\n' "$TEST_USER_EMAIL"
    printf 'TEST_USER_PASSWORD=%q\n' "$TEST_USER_PASSWORD"
    echo 'NEXT_PUBLIC_APP_URL=http://localhost:3000'
  } > .env.local-supabase
  echo "接続情報を .env.local-supabase に書き出した（git 管理外）"
fi
