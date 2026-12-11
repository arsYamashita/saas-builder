#!/usr/bin/env npx tsx
/**
 * create-app — minimal scaffold CLI for spinning up a new standalone SaaS
 * app from the saas-builder fixed common core (+ optional business
 * template overlay from templates/<key>/).
 *
 * This does NOT talk to Supabase / the generation-runs DB — unlike the
 * DB-driven `POST /api/projects/[projectId]/export-files` route, it works
 * purely from files already in this repo, so it can be dry-run offline
 * before wiring up a real project.
 *
 * Usage:
 *   npm run create-app -- --name <app> [--out <dir>] [--template <key>]
 *
 * Examples:
 *   npm run create-app -- --name my-app
 *   npm run create-app -- --name my-app --template community_membership_saas
 *   npm run create-app -- --name my-app --out /tmp/scaffold-dryrun --template community_membership_saas
 *
 * What gets written:
 *   - Fixed common core (always): package.json, tsconfig.json, next.config.js,
 *     playwright.config.ts, vitest.config.ts, .env.example (optional keys
 *     commented out), eslint.config.mjs, middleware.ts, app/layout.tsx,
 *     app/page.tsx, .gitignore, README.md, next-env.d.ts,
 *     tests/playwright/{auth,smoke}.spec.ts, lib/supabase/{server,client}.ts
 *     (compat), components/built-with-badge.tsx (viral badge) — via the same
 *     writeExportScaffold() helper the DB-driven export route uses.
 *   - Additionally (always): lib/env.ts + instrumentation.ts (startup env
 *     validation), lib/db/supabase/{admin,server,client}.ts, lib/payments/*,
 *     lib/billing/{stripe,webhook-errors}.ts, lib/rate-limit.ts, PLUS
 *     whichever packages/<name> (@saas/<name>) workspace packages those
 *     files actually import (currently @saas/auth + @saas/payments,
 *     auto-detected — see detectSaasWorkspaceDeps() below) copied in under
 *     packages/, declared as "@saas/<name>": "file:./packages/<name>" in
 *     the generated package.json, and added to next.config.js's
 *     transpilePackages (these ship raw TS source, not a prebuilt dist).
 *     Without this, the generated app's own @saas/* imports are dangling —
 *     see [[saas_builder_scaffold_missing_saas_packages]].
 *     docs/rules/*.md (the shared generation contract — 06/08 are the
 *     mandatory ones for API + DB boundaries), docs/security-checklist.md
 *     (9-item security checklist, kept alongside the derived app so it
 *     stays reviewable after divergence — see M5 instruction 2026-07-06_034).
 *   - With --template <key>: templates/<key>/src/** flattened onto the
 *     project root (src/app -> app, src/lib -> lib, src/types -> types)
 *     and templates/<key>/supabase/{migrations,seed.sql} -> supabase/.
 *     Business templates ship their own self-contained tenants/users/
 *     memberships schema + RLS policies + guards — this is NOT layered on
 *     top of the builder's own supabase/migrations/ (those model the
 *     BUILDER's internal DB — projects, generation_runs — a different
 *     schema entirely, and would collide table names if copied in too).
 *     The repo's own tsconfig.json excludes templates/, so template type
 *     errors (test files included) only surface in the generated app.
 *     scripts/__tests__/create-app-template-typecheck.test.ts generates
 *     every templates/<key> app and runs tsc --noEmit on it as the guard.
 */
import fs from "node:fs";
import path from "node:path";
import { writeExportScaffold } from "../lib/quality/write-export-scaffold";
import { getScaffoldNextConfig } from "../lib/quality/scaffold/next-config";

const REPO_ROOT = path.resolve(__dirname, "..");

const SAAS_IMPORT_RE = /@saas\/([a-zA-Z0-9_-]+)/g;

/**
 * Scans already-copied files for `@saas/<name>` import specifiers. The
 * files copied in step 2 below (lib/db/supabase/*, lib/payments/*,
 * lib/billing/{stripe,webhook-errors}.ts, lib/rate-limit.ts) are thin
 * re-export shims around `@saas/*` workspace packages (packages/auth,
 * packages/payments, ...) — this detects which of those packages actually
 * need to ship alongside the generated app. Scanning (rather than
 * hardcoding ["auth", "payments"]) means a future shim change (e.g.
 * lib/rate-limit.ts moving onto @saas/supabase-guard) is picked up
 * automatically, without another manual edit here. See
 * [[saas_builder_scaffold_missing_saas_packages]].
 */
function detectSaasWorkspaceDeps(filePaths: string[]): string[] {
  const names = new Set<string>();
  for (const filePath of filePaths) {
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, "utf8");
    const matches = content.match(SAAS_IMPORT_RE);
    if (!matches) continue;
    for (const m of matches) names.add(m.slice("@saas/".length));
  }
  return Array.from(names).sort();
}

/**
 * Copies packages/<name> (the `@saas/<name>` workspace package source —
 * package.json + src/) into outDir/packages/<name>, skipping the
 * package's own node_modules and test files, so the generated app is a
 * self-contained copy that does not depend on this monorepo being present
 * alongside it.
 */
function copySaasWorkspacePackage(name: string, outDir: string) {
  const srcDir = path.join(REPO_ROOT, "packages", name);
  if (!fs.existsSync(srcDir)) {
    throw new Error(
      `[create-app] Detected an "@saas/${name}" import in a copied file, but packages/${name} does not exist in this repo.`
    );
  }
  copyDirSkippingTests(srcDir, path.join(outDir, "packages", name));
}

function copyDirSkippingTests(srcDir: string, destDir: string) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    if (/\.test\.[jt]sx?$/.test(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirSkippingTests(srcPath, destPath);
    } else {
      copyFile(srcPath, destPath);
    }
  }
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(p));
    else out.push(p);
  }
  return out;
}

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      args[key] = value;
    }
  }
  return args;
}

function copyFile(src: string, dest: string) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(srcDir: string, destDir: string) {
  if (!fs.existsSync(srcDir)) return;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      copyFile(srcPath, destPath);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const name = args.name;

  if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    console.error(
      "[create-app] --name <app> is required and must match ^[a-z0-9][a-z0-9-]*$"
    );
    process.exit(1);
  }

  const templateKey = args.template;
  const outDir = args.out
    ? path.resolve(args.out)
    : path.join(REPO_ROOT, "exports", "local", name);

  if (templateKey) {
    const templateDir = path.join(REPO_ROOT, "templates", templateKey);
    if (!fs.existsSync(templateDir)) {
      const available = fs.existsSync(path.join(REPO_ROOT, "templates"))
        ? fs.readdirSync(path.join(REPO_ROOT, "templates"))
        : [];
      console.error(
        `[create-app] Unknown --template "${templateKey}". Available: ${
          available.join(", ") || "(none found under templates/)"
        }`
      );
      process.exit(1);
    }
  }

  fs.mkdirSync(outDir, { recursive: true });

  const written: string[] = [];
  const track = (label: string) => written.push(label);

  // ── 1. Fixed scaffold boilerplate (package.json, tsconfig, next config,
  //       vitest config, .env.example, app/layout+page, middleware, badge,
  //       playwright tests, compat supabase client/server) — reuse the same
  //       writer the DB-driven export-files API route uses, so both paths
  //       produce identical baselines (incl. vitest.config.ts with the
  //       Playwright-spec exclusion, and the scaffold .env.example with
  //       optional keys commented out). ──
  await writeExportScaffold(outDir, `local-${name}`);
  track("scaffold boilerplate (package.json, tsconfig, next.config, vitest.config.ts, .env.example, app/, middleware.ts, components/built-with-badge.tsx, lib/supabase/*, tests/playwright/*)");

  // ── 2. Fixed common core: env validation + Supabase clients + hardened
  //       payments module (idempotency key + signature-verified webhook
  //       helpers) — see docs/rules/06-api-rules.md, "Payments (Stripe) —
  //       Security Baseline". ──
  copyFile(path.join(REPO_ROOT, "lib/env.ts"), path.join(outDir, "lib/env.ts"));
  // Wires lib/env.ts's validateEnv() into server startup (register() hook,
  // enabled by default in Next 15). Without
  // this, lib/env.ts is dead code — copying the validator alone does not
  // make it run. See [[missing_env_validation_startup]].
  copyFile(path.join(REPO_ROOT, "instrumentation.ts"), path.join(outDir, "instrumentation.ts"));
  copyDir(path.join(REPO_ROOT, "lib/db/supabase"), path.join(outDir, "lib/db/supabase"));
  copyDir(path.join(REPO_ROOT, "lib/payments"), path.join(outDir, "lib/payments"));
  copyFile(path.join(REPO_ROOT, "lib/billing/stripe.ts"), path.join(outDir, "lib/billing/stripe.ts"));
  copyFile(
    path.join(REPO_ROOT, "lib/billing/webhook-errors.ts"),
    path.join(outDir, "lib/billing/webhook-errors.ts")
  );
  // Redis-backed rate limiter (Upstash, in-memory fallback for local dev) —
  // required by unauthenticated auth endpoints (login/signup) per
  // docs/rules/06-api-rules.md, "Rate Limiting (mandatory for auth +
  // paid-API endpoints)". See [[saas_builder_security_debt_inheritance]].
  copyFile(path.join(REPO_ROOT, "lib/rate-limit.ts"), path.join(outDir, "lib/rate-limit.ts"));
  track("lib/env.ts + instrumentation.ts (startup validation wiring), lib/db/supabase/*, lib/payments/* (idempotency), lib/billing/{stripe,webhook-errors}.ts, lib/rate-limit.ts");

  // ── 2b. `@saas/*` workspace packages — lib/db/supabase/* and
  //        lib/payments/*/lib/billing/* (just copied above) are thin
  //        re-export shims around packages/auth and packages/payments;
  //        without shipping the package source + declaring the dependency,
  //        the generated app's `@saas/auth`, `@saas/auth/server`,
  //        `@saas/auth/client`, and `@saas/payments` imports are dangling —
  //        `npm install` / `tsc` fail immediately. See
  //        [[saas_builder_scaffold_missing_saas_packages]]. ──
  const saasDeps = detectSaasWorkspaceDeps([
    path.join(outDir, "lib/db/supabase/admin.ts"),
    path.join(outDir, "lib/db/supabase/server.ts"),
    path.join(outDir, "lib/db/supabase/client.ts"),
    ...listFilesRecursive(path.join(outDir, "lib/payments")),
    path.join(outDir, "lib/billing/stripe.ts"),
    path.join(outDir, "lib/billing/webhook-errors.ts"),
    path.join(outDir, "lib/rate-limit.ts"),
  ]);

  if (saasDeps.length > 0) {
    for (const depName of saasDeps) {
      copySaasWorkspacePackage(depName, outDir);
    }

    const pkgJsonPath = path.join(outDir, "package.json");
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    pkgJson.dependencies = pkgJson.dependencies ?? {};
    for (const depName of saasDeps) {
      pkgJson.dependencies[`@saas/${depName}`] = `file:./packages/${depName}`;
    }
    fs.writeFileSync(pkgJsonPath, JSON.stringify(pkgJson, null, 2) + "\n");

    // Regenerate next.config.js with transpilePackages — @saas/* ships raw
    // TS source (not a prebuilt dist), so Next must transpile it like
    // first-party app code (see next-config.ts).
    fs.writeFileSync(
      path.join(outDir, "next.config.js"),
      getScaffoldNextConfig(saasDeps.map((depName) => `@saas/${depName}`))
    );

    track(
      `packages/{${saasDeps.join(",")}} (@saas/* workspace package source, copied in) + matching file: dependencies in package.json + next.config.js transpilePackages`
    );
  }

  // ── 3. Shared generation-contract docs (06/08 are the mandatory API/DB
  //       boundary rules; the rest are included as reference since new code
  //       in this project should stay consistent with the same contract
  //       templates are generated against). NOTE: .env.example is NOT
  //       copied from the builder repo — writeExportScaffold writes a
  //       scaffold-specific one (optional keys commented out; see
  //       lib/quality/scaffold/env-example.ts) so the `cp .env.example
  //       .env.local` flow can't turn optional vars into present-but-empty
  //       strings that used to trip startup validation. ──
  copyDir(path.join(REPO_ROOT, "docs/rules"), path.join(outDir, "docs/rules"));
  // docs/rules/ also contains per-template subdirectories (e.g.
  // community_membership_saas/) that aren't rule files — only *.md at the
  // top level are the shared contract; leave any subdirs as-is (harmless
  // reference material) rather than filtering, to keep this step simple.
  track("docs/rules/*.md (shared generation contract; 06 + 08 are mandatory)");

  // docs/security-checklist.md is the curated 9-item security checklist
  // (RLS/security_invoker/Stripe/rate-limit/error-leak/parseJsonBody/
  // LLM-cost/env-validation/secrets) with links to the canonical
  // implementations above — every derived app must ship with a copy so it
  // stays reviewable even after diverging from saas-builder. See M5
  // instruction 2026-07-06_034.
  copyFile(
    path.join(REPO_ROOT, "docs/security-checklist.md"),
    path.join(outDir, "docs/security-checklist.md")
  );
  track("docs/security-checklist.md (9-item security checklist)");

  // ── 4. Optional business template overlay ──
  if (templateKey) {
    const templateDir = path.join(REPO_ROOT, "templates", templateKey);
    const srcDir = path.join(templateDir, "src");

    // Template source trees use "src/app", "src/lib", "src/types" — flatten
    // onto the project root (app/, lib/, types/) to match this scaffold's
    // "@/*" -> "./*" tsconfig alias (NOT "./src/*"; see tsconfig-json.ts).
    for (const sub of ["app", "lib", "types", "components"]) {
      copyDir(path.join(srcDir, sub), path.join(outDir, sub));
    }

    // Template's own supabase/ (schema + RLS + seed) is self-contained —
    // it defines its own tenants/users/memberships tables and does NOT
    // depend on (and would collide with) the builder's own
    // supabase/migrations/ (a different schema for the builder's internal
    // projects/generation_runs DB).
    copyDir(path.join(templateDir, "supabase"), path.join(outDir, "supabase"));

    const manifestSrc = path.join(templateDir, "manifest.json");
    if (fs.existsSync(manifestSrc)) {
      copyFile(manifestSrc, path.join(outDir, "template-manifest.json"));
    }

    track(`templates/${templateKey}/src/** flattened onto app/, lib/, types/ + supabase/migrations (self-contained schema+RLS)`);
  }

  console.log(`[create-app] Scaffolded "${name}"${templateKey ? ` (template: ${templateKey})` : ""} at:\n  ${outDir}\n`);
  console.log("Written:");
  for (const item of written) console.log(`  - ${item}`);
  console.log(
    "\nNext steps:\n" +
      `  cd ${path.relative(process.cwd(), outDir) || "."}\n` +
      "  cp .env.example .env.local   # fill in real (or dummy, for a build-only check) values\n" +
      "  npm install\n" +
      "  npm test           # vitest — unit tests only, no live Supabase/Stripe required\n" +
      "  npm run build\n"
  );
}

main().catch((error) => {
  console.error("[create-app] Failed:", error);
  process.exit(1);
});
