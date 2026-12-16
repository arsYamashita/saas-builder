# SaaS Builder

AI SaaS Builder — SaaSに必要な共通機能を固定し、業務固有部分だけを生成する。

## Pipeline

```
User → Gemini (要件整理/Blueprint) → Claude (DB/API/権限/実装) → Lovable (UI) → Claude (統合) → Playwright (E2E) → Preview
```

## Tech Stack

- **Frontend**: Next.js / Tailwind / shadcn/ui
- **Backend**: Supabase (PostgreSQL / Auth / Storage) / Stripe
- **AI**: Gemini / Claude / Lovable / Playwright

## Setup

```bash
npm install
cp .env.example .env.local
# Fill in environment variables
npm run dev
```

## Fixed Common Core

Auth / Multi-tenant / RBAC / Stripe Billing / Affiliate / Audit Logs / Notifications / Admin Layout

## Fixed Roles

owner / admin / staff / member / affiliate_manager

## First Template

`membership_content_affiliate` — 会員サイト / コンテンツ販売 / 月額課金 / 紹介制度

## Production Deploy

`vercel.json` の `git.deploymentEnabled.main: false`（PR #55, 2026-08-29〜）により、`main` への push では本番デプロイが自動起動しなくなった（Preview デプロイと CI は従来どおり自動実行される）。本番へ反映するには、マージ後に手動で以下のいずれかを実行する: (1) Vercel CLI がログイン済みの環境で `vercel --prod` を実行、または (2) Vercel ダッシュボード（`saas-builder` プロジェクト）の Deployments から対象コミットを選び "Promote to Production"。本番URL: https://saas-builder-cyan.vercel.app

### DB の移行（supabase/migrations）

本番の反映では DB の移行は流れない。新しい移行のファイルが入ったコミットを本番に出すときは、先に対象の DB へ移行をファイル名の順に適用する。番号の重なりは `supabase/migrations/__tests__/migration-numbers.test.ts` が止める（0017 の既存の2本だけは例外）。

| 移行 | 先に適用しなかったときのコードの動き |
|---|---|
| 0020_signup_tenant_idempotent_rpc | 登録の API は前と同じ別々の insert でテナントを作る。ログイン後の立て直しは、users の行が無い人にその行だけを作り、テナントは作らない（所属の無い人は前と同じエラーになる）。適用すると登録が1つの処理にまとまり、所属の行が1つも無い人の立て直しも動く |
| 0021_idempotency_request_hash | 冪等キーの処理は列なしで取り直し、中身を比べずに前と同じく再送か 409 を返す。適用すると同じ鍵で中身の違う要求に 422 を返す。適用より前に書かれた行は中身を示せないので、適用後は 422 になる |
