import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { __TEST_HOOKS__ } from "../scripts/issue-unused-code.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = join(HERE, "..");
const FAKE_WRANGLER = join(HERE, "fake-wrangler.mjs");
const SCRIPT = join(WORKER_ROOT, "scripts", "issue-unused-code.js");

// 在临时目录造一个名为 `wrangler` 的可执行 shim,转发给 fake-wrangler.mjs,
// 再把该目录 prepend 到 PATH,让 issue-unused-code.js 的 execFileSync("wrangler")
// 命中假 wrangler。返回 { env, cleanup }。
function withFakeWrangler(fixture) {
  const dir = mkdtempSync(join(tmpdir(), "fake-wrangler-"));
  const fixturePath = join(dir, "fixture.json");
  writeFileSync(fixturePath, JSON.stringify(fixture));

  const shimPath = join(dir, "wrangler");
  writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_WRANGLER}" "$@"\n`);
  chmodSync(shimPath, 0o755);

  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    FAKE_WRANGLER_FIXTURE: fixturePath,
    FAKE_WRANGLER_CALLLOG: join(dir, "calls.log")
  };
  return { env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// 运行 CLI,捕获 stdout/stderr/exit code(成功/失败都拿到 stderr)。
function runIssue(args, env) {
  const result = spawnSync("node", [SCRIPT, ...args], {
    cwd: WORKER_ROOT,
    encoding: "utf8",
    env
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout || "",
    stderr: result.stderr || ""
  };
}

// ---- 纯逻辑单测:evaluateEmailConflicts ----

test("evaluateEmailConflicts: 全新 email(无冲突行) → 放行", () => {
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts([], {
    plan: "ENTERPRISE_YEARLY",
    email: "new@example.com"
  });
  assert.equal(verdict.blocked, false);
});

test("evaluateEmailConflicts: 同 plan 未用码不出现在冲突行 → 放行(幂等由 reserve 保留)", () => {
  // 冲突查询只回 active_license / other_plan_code / used_code;同 plan 未用码不查回。
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts([], {
    plan: "ENTERPRISE_YEARLY",
    email: "same@example.com"
  });
  assert.equal(verdict.blocked, false);
});

test("evaluateEmailConflicts: 有 active license → 拒绝 + 提示 renew", () => {
  const rows = [{ kind: "active_license", plan: "ENTERPRISE_MONTHLY", ref: "lic_abc", status: "active" }];
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts(rows, {
    plan: "ENTERPRISE_YEARLY",
    email: "has-license@example.com"
  });
  assert.equal(verdict.blocked, true);
  assert.match(verdict.message, /active license/);
  assert.match(verdict.message, /licenses:renew/);
  assert.match(verdict.message, /lic_abc/);
});

test("evaluateEmailConflicts: 有不同 plan 的未用码 → 拒绝", () => {
  const rows = [{ kind: "other_plan_code", plan: "ENTERPRISE_MONTHLY", ref: "AEEMXXXX", status: "unused" }];
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts(rows, {
    plan: "ENTERPRISE_YEARLY",
    email: "other-plan@example.com"
  });
  assert.equal(verdict.blocked, true);
  assert.match(verdict.message, /一个邮箱只能一个 plan/);
  assert.match(verdict.message, /AEEMXXXX/);
});

test("evaluateEmailConflicts: 有 used 码但无 active license → 保守拒绝", () => {
  const rows = [{ kind: "used_code", plan: "ENTERPRISE_YEARLY", ref: "AEEYUSED1", status: "used" }];
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts(rows, {
    plan: "ENTERPRISE_YEARLY",
    email: "used@example.com"
  });
  assert.equal(verdict.blocked, true);
  assert.match(verdict.message, /no active license|无 active license/);
});

test("evaluateEmailConflicts: active license 优先于 used/other-plan 报告", () => {
  const rows = [
    { kind: "used_code", plan: "ENTERPRISE_YEARLY", ref: "AEEYUSED1", status: "used" },
    { kind: "active_license", plan: "ENTERPRISE_YEARLY", ref: "lic_win", status: "active" }
  ];
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts(rows, {
    plan: "ENTERPRISE_YEARLY",
    email: "both@example.com"
  });
  assert.equal(verdict.blocked, true);
  assert.match(verdict.message, /lic_win/);
});

// ---- 个人版（试用）升级到企业版（2026-12-01） ----

for (const [label, row] of [
  ["试用中（active license）", { kind: "active_license", plan: "PERSONAL_MONTHLY", ref: "lic_trial", status: "active" }],
  ["试用已过期（used 码）", { kind: "used_code", plan: "PERSONAL_MONTHLY", ref: "AEPMUSED1", status: "used" }],
  ["试用码没激活（unused 码）", { kind: "other_plan_code", plan: "PERSONAL_MONTHLY", ref: "AEPMUNUSED", status: "unused" }],
  ["旧个人版年付", { kind: "active_license", plan: "PERSONAL_YEARLY", ref: "lic_py", status: "active" }]
]) {
  test(`evaluateEmailConflicts: 个人版${label} → 发企业版码放行并列出试用记录`, () => {
    for (const plan of ["ENTERPRISE_MONTHLY", "ENTERPRISE_YEARLY"]) {
      const verdict = __TEST_HOOKS__.evaluateEmailConflicts([row], { plan, email: "trial@example.com" });
      assert.equal(verdict.blocked, false, `${plan}: ${verdict.message}`);
      assert.match(verdict.message, /升级到企业版/);
      assert.match(verdict.message, new RegExp(row.ref));
    }
  });
}

test("evaluateEmailConflicts: 个人版记录不影响对企业版记录的拦截", () => {
  const rows = [
    { kind: "used_code", plan: "PERSONAL_MONTHLY", ref: "AEPMUSED1", status: "used" },
    { kind: "active_license", plan: "ENTERPRISE_MONTHLY", ref: "lic_ent", status: "active" }
  ];
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts(rows, { plan: "ENTERPRISE_YEARLY", email: "both@example.com" });
  assert.equal(verdict.blocked, true);
  assert.match(verdict.message, /lic_ent/);
});

test("evaluateEmailConflicts: 反方向（有企业版再发个人版）仍拒绝", () => {
  const rows = [{ kind: "active_license", plan: "ENTERPRISE_MONTHLY", ref: "lic_ent", status: "active" }];
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts(rows, { plan: "PERSONAL_MONTHLY", email: "ent@example.com" });
  assert.equal(verdict.blocked, true);
});

test("evaluateEmailConflicts: 个人版再发个人版仍拒绝（试用不能靠重发续命）", () => {
  const rows = [{ kind: "used_code", plan: "PERSONAL_MONTHLY", ref: "AEPMUSED1", status: "used" }];
  const verdict = __TEST_HOOKS__.evaluateEmailConflicts(rows, { plan: "PERSONAL_MONTHLY", email: "again@example.com" });
  assert.equal(verdict.blocked, true);
});

test("parseWranglerJsonRows: 兼容数组包裹与单对象两种 wrangler 输出", () => {
  const arr = __TEST_HOOKS__.parseWranglerJsonRows('[{"results":[{"kind":"active_license"}]}]');
  assert.equal(arr.length, 1);
  const obj = __TEST_HOOKS__.parseWranglerJsonRows('{"results":[{"kind":"used_code"},{"kind":"active_license"}]}');
  assert.equal(obj.length, 2);
  const empty = __TEST_HOOKS__.parseWranglerJsonRows('[{"results":[]}]');
  assert.equal(empty.length, 0);
});

test("buildConflictCheckSql: 覆盖 active license / 不同 plan 未用码 / used 码三类", () => {
  const sql = __TEST_HOOKS__.buildConflictCheckSql({ plan: "ENTERPRISE_YEARLY", email: "x@y.com" });
  assert.match(sql, /FROM licenses[\s\S]*status = 'active'/);
  assert.match(sql, /FROM activation_codes[\s\S]*status = 'unused' AND plan != 'ENTERPRISE_YEARLY'/);
  assert.match(sql, /FROM activation_codes[\s\S]*status = 'used'/);
  assert.match(sql, /buyer_email = 'x@y\.com'/);
});

// ---- CLI 端到端(假 wrangler)单测 ----

test("CLI: ① 同 email + 同 plan 未用码 → 返回该码(幂等,退出 0)", () => {
  const { env, cleanup } = withFakeWrangler({
    conflictRows: [], // 同 plan 未用码不算冲突
    reserveCode: "AEEYEXISTINGCODE0"
  });
  try {
    const r = runIssue(["--plan", "ENTERPRISE_YEARLY", "--email", "same@example.com"], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /AE-EY-EXIS/); // reserve 命中的已存在码被打印
  } finally {
    cleanup();
  }
});

test("CLI: ② email 有 active license → 拒绝 + 非 0 退出", () => {
  const { env, cleanup } = withFakeWrangler({
    conflictRows: [{ kind: "active_license", plan: "ENTERPRISE_MONTHLY", ref: "lic_x", status: "active" }]
  });
  try {
    const r = runIssue(["--plan", "ENTERPRISE_YEARLY", "--email", "has@example.com"], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /拒绝发码/);
    assert.match(r.stderr, /licenses:renew/);
    assert.doesNotMatch(r.stdout, /AE-EY/); // 没有发出任何码
  } finally {
    cleanup();
  }
});

test("CLI: ③ email 有不同 plan 未用码 → 拒绝 + 非 0 退出", () => {
  const { env, cleanup } = withFakeWrangler({
    conflictRows: [{ kind: "other_plan_code", plan: "ENTERPRISE_MONTHLY", ref: "AEEMOTHER", status: "unused" }]
  });
  try {
    const r = runIssue(["--plan", "ENTERPRISE_YEARLY", "--email", "otherplan@example.com"], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /一个邮箱只能一个 plan/);
    assert.doesNotMatch(r.stdout, /AE-EY/);
  } finally {
    cleanup();
  }
});

test("CLI: ④ 全新 email → 正常发码(退出 0)", () => {
  const { env, cleanup } = withFakeWrangler({
    conflictRows: [],
    reserveCode: null,          // 无库存可 reserve
    createCode: "AEEYNEWCODE00001"
  });
  try {
    const r = runIssue(["--plan", "ENTERPRISE_YEARLY", "--email", "brandnew@example.com"], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /AE-EY-NEWC/);
  } finally {
    cleanup();
  }
});

test("CLI: ⑥ 试用过个人版的邮箱发企业版码 → 放行发码(退出 0)", () => {
  const { env, cleanup } = withFakeWrangler({
    conflictRows: [{ kind: "used_code", plan: "PERSONAL_MONTHLY", ref: "AEPMUSED1", status: "used" }],
    reserveCode: null,
    createCode: "AEEMUPGRADE00001"
  });
  try {
    const r = runIssue(["--plan", "ENTERPRISE_MONTHLY", "--email", "trial@example.com"], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /升级到企业版/);
    assert.match(r.stdout, /AE-EM-UPGR/);
  } finally {
    cleanup();
  }
});

test("CLI: ⑤ --force → 绕过冲突检查,即使有 active license 也发码", () => {
  const { env, cleanup } = withFakeWrangler({
    conflictRows: [{ kind: "active_license", plan: "ENTERPRISE_MONTHLY", ref: "lic_x", status: "active" }],
    reserveCode: null,
    createCode: "AEEYFORCED00001"
  });
  try {
    const r = runIssue(["--plan", "ENTERPRISE_YEARLY", "--email", "forced@example.com", "--force"], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /--force/);
    assert.match(r.stdout, /AE-EY-FORC/);
  } finally {
    cleanup();
  }
});
