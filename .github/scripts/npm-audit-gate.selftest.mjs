// npm-audit-gate.mjs の試験。実行: node --test .github/scripts/npm-audit-gate.selftest.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  collectAdvisories,
  evaluate,
  isRealDate,
  unresolvedVulnerabilities,
  validateAllowlist,
  workspaceCheck,
} from './npm-audit-gate.mjs';

const report = {
  vulnerabilities: {
    next: {
      via: [
        { source: 1, name: 'next', title: 'SSRF', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', severity: 'critical' },
        { source: 2, name: 'next', title: 'DoS', url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff', severity: 'moderate' },
      ],
    },
    // 間接依存は文字列の via だけを持つ。勧告は葉のパッケージ側で数える。
    'some-wrapper': { via: ['next'] },
    lodash: {
      via: [{ source: 3, name: 'lodash', title: 'Prototype Pollution', url: 'https://github.com/advisories/GHSA-1111-2222-3333', severity: 'high' }],
    },
  },
};

test('勧告を重複なしで取り出し、文字列の via は数えない', () => {
  const advs = collectAdvisories(report);
  assert.deepEqual(advs.map((a) => a.id).sort(), ['GHSA-1111-2222-3333', 'GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff']);
});

test('high 以上が許可リストになければ失敗する', () => {
  const r = evaluate(collectAdvisories(report), { level: 'high', today: '2026-12-11' });
  assert.equal(r.failed, true);
  assert.equal(r.blocking.length, 2);
  assert.equal(r.below.length, 1);
});

test('期限内の許可は通し、期限切れは失敗にする', () => {
  const advs = collectAdvisories(report);
  const allowlist = {
    entries: [
      { id: 'GHSA-aaaa-bbbb-cccc', package: 'next', reason: 'r', expires: '2026-12-31' },
      { id: 'GHSA-1111-2222-3333', reason: 'r', expires: '2026-12-10' },
    ],
  };
  const r = evaluate(advs, { level: 'high', allowlist, today: '2026-12-11' });
  assert.equal(r.allowed.length, 1);
  assert.equal(r.expired.length, 1);
  assert.equal(r.failed, true);
  const r2 = evaluate(advs, { level: 'high', allowlist, today: '2026-12-01' });
  assert.equal(r2.failed, false);
});

test('許可リストの package が違えば許可しない', () => {
  const allowlist = { entries: [{ id: 'GHSA-aaaa-bbbb-cccc', package: 'other', reason: 'r', expires: '2099-01-01' }] };
  const r = evaluate(collectAdvisories(report), { level: 'critical', allowlist, today: '2026-12-11' });
  assert.equal(r.failed, true);
  assert.equal(r.unused.length, 1);
});

test('脆弱性がなければ合格する', () => {
  const r = evaluate([], { level: 'high', today: '2026-12-11' });
  assert.equal(r.failed, false);
});

test('理由や期限のない許可項目を見つける', () => {
  assert.deepEqual(validateAllowlist({ entries: [{ id: 'GHSA-x', reason: 'ok', expires: '2027-01-31' }] }), []);
  assert.equal(validateAllowlist({ entries: [{ id: 'GHSA-x', expires: '2027-01-31' }] }).length, 1);
  assert.equal(validateAllowlist({ entries: [{ id: 'GHSA-x', reason: 'ok', expires: 'someday' }] }).length, 1);
  assert.equal(validateAllowlist({}).length, 1);
});

test('実在しない日付の期限を許可リストで弾く', () => {
  assert.equal(isRealDate('2027-01-31'), true);
  assert.equal(isRealDate('2026-99-99'), false);
  assert.equal(isRealDate('2027-02-30'), false);
  assert.equal(validateAllowlist({ entries: [{ id: 'GHSA-x', reason: 'ok', expires: '2026-99-99' }] }).length, 1);
});

test('勧告まで辿れない間接依存の報告は失敗にする', () => {
  const broken = { vulnerabilities: { wrapper: { severity: 'high', via: ['missing-leaf'] } } };
  const advs = [...collectAdvisories(broken), ...unresolvedVulnerabilities(broken)];
  const r = evaluate(advs, { level: 'high', today: '2026-12-11' });
  assert.equal(r.failed, true);
  assert.equal(r.blocking[0].package, 'wrapper');
  // 葉に勧告がある通常の間接依存は辿れる
  assert.deepEqual(unresolvedVulnerabilities(report), []);
});

test('一部の via だけが参照切れでも見つける', () => {
  const partial = {
    vulnerabilities: {
      a: { severity: 'high', via: ['c', 'missing'] },
      c: { severity: 'low', via: [{ source: 9, name: 'c', url: 'https://github.com/advisories/GHSA-cccc-cccc-cccc', severity: 'low' }] },
    },
  };
  assert.deepEqual(unresolvedVulnerabilities(partial).map((u) => u.package), ['a']);
});

test('循環する via でも、勧告に届くなら未解決にしない', () => {
  const cyclic = {
    vulnerabilities: {
      a: { severity: 'high', via: ['b', 'c'] },
      b: { severity: 'high', via: ['a'] },
      c: { severity: 'high', via: [{ source: 9, name: 'c', url: 'https://github.com/advisories/GHSA-cccc-cccc-cccc', severity: 'high' }] },
    },
  };
  assert.deepEqual(unresolvedVulnerabilities(cyclic), []);
  const loopOnly = { vulnerabilities: { a: { severity: 'high', via: ['b'] }, b: { severity: 'high', via: ['a'] } } };
  assert.deepEqual(unresolvedVulnerabilities(loopOnly).map((u) => u.package).sort(), ['a', 'b']);
});

function makeRepo(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'audit-gate-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), JSON.stringify(content));
  }
  return root;
}

test('lockfile にある workspace の package.json が欠けていれば見つける', () => {
  const lock = { packages: { '': { workspaces: ['apps/*'] }, 'apps/web': {}, 'apps/api': {}, 'node_modules/next': {}, 'node_modules/web': { link: true } } };
  const ok = makeRepo({
    'package.json': { name: 'root', workspaces: ['apps/*'] },
    'package-lock.json': lock,
    'apps/web/package.json': { name: 'web' },
    'apps/api/package.json': { name: 'api' },
  });
  assert.deepEqual(workspaceCheck(ok).missing, []);
  assert.equal(workspaceCheck(ok).members.length, 2);
  const broken = makeRepo({
    'package.json': { name: 'root', workspaces: ['apps/*'] },
    'package-lock.json': lock,
    'apps/web/package.json': { name: 'web' },
  });
  assert.deepEqual(workspaceCheck(broken).missing, ['apps/api']);
});

test('workspaces がなければ workspace の確認をしない', () => {
  const root = makeRepo({ 'package.json': { name: 'solo' }, 'package-lock.json': { packages: { '': {}, 'node_modules/a': {} } } });
  const r = workspaceCheck(root);
  assert.equal(r.workspaces, false);
  assert.deepEqual(r.missing, []);
});
