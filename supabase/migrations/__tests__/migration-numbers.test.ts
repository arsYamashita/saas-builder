/**
 * migration の番号の重なりを見つける (DB 不要)。
 *
 * 別々のブランチがそれぞれ「main の最新の番号 + 1」で migration を足すと、
 * 同じ番号のファイルが2つできる。supabase の CLI は番号 (version) で適用の
 * 記録を取るので、後のほうが適用されないか、push が止まる。
 * KB: parallel_branches_same_migration_number_code_writes_unapplied_column。
 *
 * 例外は 0017 の2本だけ。どちらもすでに main にあり、適用の記録との
 * 対応を本番で確かめる前にファイル名を変えると記録とずれるので、名前を
 * 挙げて残す。新しい例外は足さない。重なったら、後から足すほうの番号を
 * 振り直す。
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS_DIR = join(__dirname, "..");

/** 名前を挙げて許す重なり。番号ごとに、重なってよいファイル名の組。 */
const KNOWN_DUPLICATES: Record<string, string[]> = {
  "0017": ["0017_audit_log_failures.sql", "0017_idempotency_keys.sql"],
};

function migrationFiles(dir: string = MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

function findDuplicateNumbers(
  files: string[],
  known: Record<string, string[]> = KNOWN_DUPLICATES
): Record<string, string[]> {
  const byNumber: Record<string, string[]> = {};
  for (const f of files) {
    // supabase の CLI は先頭の数字の並びを文字のまま version にする。
    // 00001_initial_schema.sql と 0001_init_builder.sql は別の version になるので、
    // ここも文字のまま比べる。
    const m = /^(\d+)_/.exec(f);
    const num = m ? m[1] : f;
    (byNumber[num] ??= []).push(f);
  }
  const problems: Record<string, string[]> = {};
  for (const [num, names] of Object.entries(byNumber)) {
    if (names.length < 2) continue;
    const allowed = known[num];
    const same =
      allowed !== undefined &&
      allowed.length === names.length &&
      [...allowed].sort().every((n, i) => n === [...names].sort()[i]);
    if (!same) problems[num] = names;
  }
  return problems;
}

describe("supabase/migrations の番号", () => {
  it("ファイル名は番号と _ で始まる", () => {
    const bad = migrationFiles().filter((f) => !/^\d{4,5}_[a-z0-9_]+\.sql$/.test(f));
    expect(bad).toEqual([]);
  });

  it("同じ番号のファイルが2つ以上ない (0017 の既存の2本だけは名前を挙げて許す)", () => {
    expect(findDuplicateNumbers(migrationFiles())).toEqual({});
  });

  it("重なりを見つける: 0020 が2本あれば失敗として返す", () => {
    expect(
      findDuplicateNumbers([
        "0019_a.sql",
        "0020_signup_tenant_idempotent_rpc.sql",
        "0020_idempotency_request_hash.sql",
      ])
    ).toEqual({
      "0020": ["0020_signup_tenant_idempotent_rpc.sql", "0020_idempotency_request_hash.sql"],
    });
  });

  it("0017 に3本目が足されたら、例外でも失敗として返す", () => {
    expect(
      findDuplicateNumbers([
        "0017_audit_log_failures.sql",
        "0017_idempotency_keys.sql",
        "0017_new.sql",
      ])
    ).toEqual({
      "0017": ["0017_audit_log_failures.sql", "0017_idempotency_keys.sql", "0017_new.sql"],
    });
  });

  it("桁数の違う番号 (00001 と 0001) は CLI と同じく別の番号として扱う", () => {
    expect(findDuplicateNumbers(["00001_initial_schema.sql", "0001_init_builder.sql"])).toEqual({});
  });

  it("0017 の片方が別の名前に変わったら、例外でも失敗として返す", () => {
    expect(
      findDuplicateNumbers(["0017_audit_log_failures.sql", "0017_renamed.sql"])
    ).toEqual({ "0017": ["0017_audit_log_failures.sql", "0017_renamed.sql"] });
  });
});
