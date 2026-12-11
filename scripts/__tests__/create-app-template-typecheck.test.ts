import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * create-app --template <key> で生成したアプリ全体が tsc --noEmit を通るかを
 * 確かめる回帰試験。
 *
 * このリポジトリの tsconfig.json は templates/ を exclude しているので、
 * テンプレートの中の型の誤り（試験ファイルを含む）は、リポジトリの
 * typecheck でも vitest でも見つからない。生成した直後のアプリで初めて
 * tsc が落ちる（community_membership_saas の lib/__tests__ で4件落ちていた）。
 *
 * create-app-scaffold-packages.test.ts と同じく、生成アプリの中で
 * npm install は走らせず、このリポジトリの node_modules を symlink して
 * 型の解決だけに使う。外への通信は無い。
 */

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const TSX_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
const TSC_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");
const CREATE_APP_SCRIPT = path.join(REPO_ROOT, "scripts", "create-app.ts");
const TEMPLATES_DIR = path.join(REPO_ROOT, "templates");

const templateKeys = fs
  .readdirSync(TEMPLATES_DIR, { withFileTypes: true })
  .filter(
    (e) =>
      e.isDirectory() &&
      fs.existsSync(path.join(TEMPLATES_DIR, e.name, "manifest.json"))
  )
  .map((e) => e.name)
  .sort();

describe("create-app --template: 生成アプリ全体の型検査", () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("テンプレートが1つ以上ある（空だと試験が何も確かめない）", () => {
    expect(templateKeys.length).toBeGreaterThan(0);
  });

  it.each(templateKeys)(
    "%s で生成したアプリが tsc --noEmit を誤り0件で通る",
    (templateKey) => {
      const outDir = fs.mkdtempSync(
        path.join(os.tmpdir(), `create-app-template-tsc-${templateKey}-`)
      );
      tempDirs.push(outDir);

      execFileSync(
        TSX_BIN,
        [
          CREATE_APP_SCRIPT,
          "--name",
          "template-tsc-test",
          "--out",
          outDir,
          "--template",
          templateKey,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" }
      );

      fs.symlinkSync(
        path.join(REPO_ROOT, "node_modules"),
        path.join(outDir, "node_modules"),
        "dir"
      );

      try {
        execFileSync(TSC_BIN, ["-p", "tsconfig.json", "--noEmit"], {
          cwd: outDir,
          encoding: "utf8",
        });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string };
        throw new Error(
          `${templateKey} で生成したアプリの tsc が落ちた:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`
        );
      }
    },
    120_000
  );
});
