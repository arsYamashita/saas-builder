#!/usr/bin/env node
// npm audit の結果で CI を止める検査。
//
// 使い方:
//   node .github/scripts/npm-audit-gate.mjs [--dir <path>]... [--level high]
//        [--allowlist .github/npm-audit-allowlist.json] [--include-dev]
//
// - 各 --dir（既定はカレント）で `npm audit --package-lock-only --json` を実行する。
//   既定は本番依存だけ（--omit=dev）。--include-dev で開発依存も含める。
// - package.json に workspaces があるときは --workspaces --include-workspace-root を付ける。
//   lockfile に載っている workspace の package.json が1つでも欠けていれば失敗にする
//   （欠けた workspace の依存は監査から黙って抜け、0 件と出るため）。
// - --level 以上の勧告が1件でもあれば失敗する。ただし許可リストにある勧告は、
//   期限（expires）までは警告にとどめる。期限切れや理由のない項目は失敗にする。
// - npm audit 自体が失敗した（通信エラーなど）ときも失敗にする。

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEVERITY_RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

export function advisoryId(via) {
  const m = typeof via.url === 'string' ? via.url.match(/GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i) : null;
  return m ? m[0] : `npm-${via.source}`;
}

// npm audit --json（auditReportVersion 2）から勧告を重複なしで取り出す。
export function collectAdvisories(report) {
  const out = new Map();
  for (const vuln of Object.values(report.vulnerabilities ?? {})) {
    for (const via of vuln.via ?? []) {
      if (typeof via !== 'object' || via === null) continue;
      const id = advisoryId(via);
      const key = `${id}|${via.name}`;
      if (!out.has(key)) {
        out.set(key, {
          id,
          package: via.name,
          severity: via.severity,
          title: via.title,
          url: via.url,
          range: via.range,
        });
      }
    }
  }
  return [...out.values()];
}

// 報告の欠けを探す。次のどちらかに当たる項目を返す。しきい値以上なら失敗として扱う。
// - 文字列の via（間接依存）が、vulnerabilities にない名前を指している
// - via をたどっても勧告オブジェクトに行き着かない（循環しても固定点まで回すので誤判定しない）
export function unresolvedVulnerabilities(report) {
  const vulns = report.vulnerabilities ?? {};
  const entries = Object.entries(vulns);
  const stringVias = (v) => (v.via ?? []).filter((via) => typeof via === 'string');
  const reachable = new Set(
    entries.filter(([, v]) => (v.via ?? []).some((via) => via !== null && typeof via === 'object')).map(([n]) => n),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, v] of entries) {
      if (!reachable.has(name) && stringVias(v).some((via) => reachable.has(via))) {
        reachable.add(name);
        changed = true;
      }
    }
  }
  return entries
    .filter(([name, v]) => !reachable.has(name) || stringVias(v).some((via) => !(via in vulns)))
    .map(([name, v]) => ({ id: `unresolved-${name}`, package: name, severity: v.severity, title: '勧告まで辿れない報告', url: '', range: v.range }));
}

export function isRealDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

// 許可リストの形を確かめる。問題があれば文の配列を返す。
export function validateAllowlist(allowlist) {
  const problems = [];
  const entries = allowlist?.entries;
  if (!Array.isArray(entries)) return ['許可リストに entries の配列がない'];
  entries.forEach((e, i) => {
    if (!e || typeof e.id !== 'string' || !e.id) problems.push(`entries[${i}]: id がない`);
    if (!e || typeof e.reason !== 'string' || !e.reason.trim()) problems.push(`entries[${i}] (${e?.id}): reason がない`);
    if (!e || !isRealDate(e.expires)) {
      problems.push(`entries[${i}] (${e?.id}): expires が実在する YYYY-MM-DD でない`);
    }
  });
  return problems;
}

// 勧告を、止める・許可・しきい値未満に振り分ける。today は YYYY-MM-DD。
export function evaluate(advisories, { level = 'high', allowlist = { entries: [] }, today }) {
  const threshold = SEVERITY_RANK[level];
  if (threshold === undefined) throw new Error(`不明な level: ${level}`);
  const entries = allowlist.entries ?? [];
  const used = new Set();
  const blocking = [];
  const allowed = [];
  const expired = [];
  const below = [];
  for (const adv of advisories) {
    const rank = SEVERITY_RANK[adv.severity] ?? SEVERITY_RANK.critical;
    if (rank < threshold) {
      below.push(adv);
      continue;
    }
    const idx = entries.findIndex((e) => e.id === adv.id && (!e.package || e.package === adv.package));
    if (idx === -1) {
      blocking.push(adv);
      continue;
    }
    used.add(idx);
    const entry = entries[idx];
    if (entry.expires < today) {
      expired.push({ ...adv, entry });
    } else {
      allowed.push({ ...adv, entry });
    }
  }
  const unused = entries.filter((_, i) => !used.has(i));
  return { blocking, allowed, expired, below, unused, failed: blocking.length + expired.length > 0 };
}

// lockfile に載っている workspace（node_modules の外にあるパッケージ）を挙げ、
// それぞれの package.json が手元にあるかを確かめる。
export function workspaceCheck(rootDir) {
  const rootPkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const workspaces = Boolean(rootPkg.workspaces);
  const lockFile = path.join(rootDir, 'package-lock.json');
  if (!existsSync(lockFile)) throw new Error(`package-lock.json がない: ${rootDir}`);
  const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
  const members = Object.keys(lock.packages ?? {}).filter((k) => k !== '' && !k.split('/').includes('node_modules'));
  const missing = members.filter((m) => !existsSync(path.join(rootDir, m, 'package.json')));
  if (workspaces && members.length === 0) missing.push('（lockfile に workspace が1つもない）');
  return { workspaces, members, missing };
}

function runAudit(dir, { includeDev, workspaces }) {
  const args = ['audit', '--package-lock-only', '--json'];
  if (!includeDev) args.push('--omit=dev');
  if (workspaces) args.push('--workspaces', '--include-workspace-root');
  const res = spawnSync('npm', args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // npm audit は脆弱性があると 1 で終わる。それ以外の終了やシグナルは異常として扱う。
  if (res.error) throw new Error(`npm audit を起動できない: ${res.error.message}`);
  if (res.signal) throw new Error(`npm audit がシグナル ${res.signal} で止まった`);
  if (res.status !== 0 && res.status !== 1) throw new Error(`npm audit が終了コード ${res.status} で終わった\n${res.stderr}`);
  let report;
  try {
    report = JSON.parse(res.stdout);
  } catch {
    throw new Error(`npm audit の出力を読めない（終了コード ${res.status}）\n${res.stderr}`);
  }
  if (report.error) throw new Error(`npm audit が失敗した: ${report.error.summary ?? JSON.stringify(report.error)}`);
  if (!report.vulnerabilities || !report.metadata) throw new Error('npm audit の出力に vulnerabilities か metadata がない');
  return report;
}

function parseArgs(argv) {
  const opts = { dirs: [], level: 'high', allowlist: null, includeDev: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') opts.dirs.push(argv[++i]);
    else if (a === '--level') opts.level = argv[++i];
    else if (a === '--allowlist') opts.allowlist = argv[++i];
    else if (a === '--include-dev') opts.includeDev = true;
    else throw new Error(`不明な引数: ${a}`);
  }
  if (opts.dirs.length === 0) opts.dirs.push('.');
  return opts;
}

function line(adv) {
  return `${adv.severity}\t${adv.package}\t${adv.id}\t${adv.title}`;
}

export function main(argv = process.argv.slice(2), today = new Date().toISOString().slice(0, 10)) {
  const opts = parseArgs(argv);
  let allowlist = { entries: [] };
  if (opts.allowlist) {
    if (!existsSync(opts.allowlist)) throw new Error(`許可リストがない: ${opts.allowlist}`);
    allowlist = JSON.parse(readFileSync(opts.allowlist, 'utf8'));
    const problems = validateAllowlist(allowlist);
    if (problems.length) throw new Error(`許可リストの形が正しくない\n${problems.join('\n')}`);
  }
  const summary = [];
  let failed = false;
  const usedIds = new Set();
  for (const dir of opts.dirs) {
    const ws = workspaceCheck(dir);
    console.log(`\n== ${dir}${ws.workspaces ? `（workspace ${ws.members.length} 個）` : ''}${opts.includeDev ? '（開発依存を含む）' : ''}`);
    if (ws.missing.length) {
      console.log(`NG: lockfile にある workspace の package.json がない: ${ws.missing.join(', ')}。その依存は監査に入らない。`);
      summary.push(`| ${dir} | 測定できていない | - | - |`);
      failed = true;
      continue;
    }
    const report = runAudit(dir, { includeDev: opts.includeDev, workspaces: ws.workspaces });
    const advisories = [...collectAdvisories(report), ...unresolvedVulnerabilities(report)];
    const result = evaluate(advisories, { level: opts.level, allowlist, today });
    for (const a of result.allowed) usedIds.add(a.entry.id);
    for (const a of result.expired) usedIds.add(a.entry.id);
    for (const a of result.blocking) console.log(`NG\t${line(a)}`);
    for (const a of result.expired) console.log(`NG（許可の期限 ${a.entry.expires} 切れ）\t${line(a)}`);
    for (const a of result.allowed) console.log(`許可（${a.entry.expires} まで）\t${line(a)}`);
    if (result.below.length) console.log(`しきい値（${opts.level}）未満: ${result.below.length} 件`);
    summary.push(
      `| ${dir} | ${result.blocking.length + result.expired.length} | ${result.allowed.length} | ${result.below.length} |`,
    );
    if (result.failed) failed = true;
  }
  const unused = (allowlist.entries ?? []).filter((e) => !usedIds.has(e.id));
  for (const e of unused) console.log(`注意: 許可リストの ${e.id}（${e.package ?? '-'}）はもう出ていない。リストから外せる。`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [`### npm audit（${opts.level} 以上で失敗）`, '', '| 場所 | 止める | 許可中 | しきい値未満 |', '|---|---|---|---|', ...summary, ''].join('\n'),
    );
  }
  console.log(failed ? `\n結果: 失敗（上の NG を見る）` : '\n結果: 合格');
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`npm-audit-gate: ${err.message}`);
    process.exitCode = 2;
  }
}
