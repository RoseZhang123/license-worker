import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import worker, { __TEST_HOOKS__ } from "../src/worker.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = join(HERE, "..");
const SEED_SQL_PATH = join(WORKER_ROOT, "seed-codes.sql");
const DEVICE_A = "dev_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DEVICE_B = "dev_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

class FakeStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async first() {
    const sql = this.sql;
    if (sql.includes("FROM activation_codes WHERE code = ?")) {
      const row = this.db.activationCodes.get(this.values[0]);
      return row ? { ...row } : null;
    }
    if (sql.includes("FROM licenses WHERE license_id = ?")) {
      const row = this.db.licenses.get(this.values[0]);
      return row ? { ...row } : null;
    }
    if (sql.includes("FROM licenses WHERE code = ?")) {
      return [...this.db.licenses.values()].find((row) => row.code === this.values[0]) || null;
    }
    throw new Error(`Unsupported first SQL: ${sql}`);
  }

  async run() {
    const sql = this.sql;
    if (sql.startsWith("UPDATE activation_codes SET status = 'used'")) {
      const [usedAt, licenseId, buyerEmail, deviceId, code] = this.values;
      const row = this.db.activationCodes.get(code);
      if (!row || row.status !== "unused") return { meta: { changes: 0 } };
      Object.assign(row, {
        status: "used",
        used_at: usedAt,
        license_id: licenseId,
        buyer_email: buyerEmail,
        device_id: deviceId
      });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("INSERT INTO licenses")) {
      const [licenseId, code, plan, mode, activatedAt, expiresAt, buyerEmail, deviceId] = this.values;
      this.db.licenses.set(licenseId, {
        license_id: licenseId,
        code,
        plan,
        mode,
        activated_at: activatedAt,
        expires_at: expiresAt,
        buyer_email: buyerEmail,
        device_id: deviceId,
        status: "active"
      });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE licenses SET status = 'expired'")) {
      const row = this.db.licenses.get(this.values[0]);
      if (!row) return { meta: { changes: 0 } };
      row.status = "expired";
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE licenses SET plan = ?")) {
      const [plan, expiresAt, licenseId] = this.values;
      const row = this.db.licenses.get(licenseId);
      if (!row) return { meta: { changes: 0 } };
      row.plan = plan;
      row.expires_at = expiresAt;
      row.status = "active";
      return { meta: { changes: 1 } };
    }
    throw new Error(`Unsupported run SQL: ${sql}`);
  }
}

class FakeD1 {
  constructor() {
    this.activationCodes = new Map();
    this.licenses = new Map();
  }

  prepare(sql) {
    return new FakeStatement(this, sql);
  }

  addCode(code, overrides = {}) {
    this.activationCodes.set(code, {
      code,
      plan: "PERSONAL_MONTHLY",
      mode: "consumer",
      status: "unused",
      created_at: "2026-05-30T00:00:00.000Z",
      used_at: null,
      license_id: null,
      buyer_email: null,
      device_id: null,
      ...overrides
    });
  }
}

function env(db = new FakeD1()) {
  return { DB: db, ALLOWED_ORIGIN: "chrome-extension://test" };
}

function envWithEmail(db = new FakeD1()) {
  const sent = [];
  return {
    env: {
      DB: db,
      ALLOWED_ORIGIN: "chrome-extension://test",
      SUPPORT_EMAIL: "owner@example.com",
      FEEDBACK_FROM_EMAIL: "support@example.com",
      EMAIL: {
        send: async (message) => {
          sent.push(message);
          return { messageId: "msg_test" };
        }
      }
    },
    sent
  };
}

function post(path, body, ip = "127.0.0.1") {
  const payload = path.startsWith("/api/license/")
    ? { device_id: DEVICE_A, ...body }
    : body;
  return new Request(`https://license.applyease.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip
    },
    body: JSON.stringify(payload)
  });
}

async function readJson(response) {
  return response.json();
}

function splitSqlValues(valuesSql) {
  return valuesSql
    .split(/,(?=(?:[^']*'[^']*')*[^']*$)/)
    .map((value) => value.trim());
}

function assertActivationSeedSqlMatchesSchema(seedSql, label) {
  const schema = readFileSync(join(WORKER_ROOT, "schema.sql"), "utf8");
  const insert = seedSql.match(/INSERT INTO activation_codes \(([^)]+)\) VALUES\s*([\s\S]*);/);
  assert.ok(insert, `${label} 必须包含 activation_codes INSERT`);
  const schemaColumnSection = schema.match(/CREATE TABLE IF NOT EXISTS activation_codes \(([\s\S]*?)\);/);
  assert.ok(schemaColumnSection, "schema.sql 必须包含 activation_codes table");

  const schemaColumns = new Set();
  for (const line of schemaColumnSection[1].split("\n")) {
    const column = line.trim().match(/^([a-z_]+)/i)?.[1];
    if (column) schemaColumns.add(column);
  }

  const seedColumns = insert[1].split(",").map((column) => column.trim());
  assert.doesNotMatch(insert[1], /\bduration_days\b/,
    `${label} 不能再插入已从 schema 删除的 duration_days`);
  for (const column of seedColumns) {
    assert.ok(schemaColumns.has(column), `${label} 插入了 schema 不存在的列：${column}`);
  }

  const rows = insert[2].trim().split(/\),\s*\n\s*\(/);
  assert.ok(rows.length >= 60, `${label} 应包含至少 60 个 internal testing codes（3 个套餐 × 20；个人版年付已取消）`);
  for (const row of rows) {
    const cleaned = row.replace(/^\(/, "").replace(/\),?$/, "");
    assert.equal(splitSqlValues(cleaned).length, seedColumns.length,
      `${label} 行字段数与列数不一致：${row.slice(0, 80)}`);
  }
}

test("generate-codes.js emits activation_codes SQL matching schema columns", () => {
  const generated = execFileSync("node", ["scripts/generate-codes.js"], {
    cwd: WORKER_ROOT,
    encoding: "utf8"
  });
  assertActivationSeedSqlMatchesSchema(generated, "generate-codes.js output");
});

test("local seed-codes.sql matches activation_codes schema columns", {
  skip: existsSync(SEED_SQL_PATH) ? false : "seed-codes.sql is locally generated and gitignored"
}, () => {
  assertActivationSeedSqlMatchesSchema(readFileSync(SEED_SQL_PATH, "utf8"), "seed-codes.sql");
});

test("issue-unused-code dry-run reserves existing code or creates a bound replacement", () => {
  const output = execFileSync("node", [
    "scripts/issue-unused-code.js",
    "--plan", "PERSONAL_MONTHLY",
    "--email", "Buyer@Example.com",
    "--dry-run"
  ], {
    cwd: WORKER_ROOT,
    encoding: "utf8"
  });

  assert.match(output, /UPDATE activation_codes[\s\S]*buyer_email = 'buyer@example\.com'/,
    "script should first reserve an unused unassigned stock code for the purchase email");
  assert.match(output, /INSERT INTO activation_codes \(code, plan, mode, status, created_at, buyer_email, note\)/,
    "script should create a new bound code when no unused stock code is available");
  assert.match(output, /'PERSONAL_MONTHLY'/);
  assert.match(output, /'consumer'/);
});

test("normalizeCode removes spaces and hyphens", () => {
  assert.equal(__TEST_HOOKS__.normalizeCode(" ae-pm-abcd-1234 "), "AEPMABCD1234");
});

test("normalizeEmail lowercases valid purchase email and rejects invalid values", () => {
  assert.equal(__TEST_HOOKS__.normalizeEmail(" Student@Example.COM "), "student@example.com");
  assert.equal(__TEST_HOOKS__.normalizeEmail("not-an-email"), "");
});

test("normalizeDeviceId accepts extension device ids only", () => {
  assert.equal(__TEST_HOOKS__.normalizeDeviceId(DEVICE_A), DEVICE_A);
  assert.equal(__TEST_HOOKS__.normalizeDeviceId("device-a"), "");
  assert.equal(__TEST_HOOKS__.normalizeDeviceId("dev_nothex"), "");
});

test("plan period: personal is a 3-day trial, enterprise uses calendar month / year", () => {
  const jan31 = new Date("2026-01-31T12:00:00.000Z");
  const leapDay = new Date("2024-02-29T12:00:00.000Z");

  // 试用到当地第 3 天 23:59:59：默认东八区，1 月 31 日 20:00（北京）激活 → 2 月 3 日 23:59:59（北京）= 15:59:59Z
  assert.equal(
    __TEST_HOOKS__.addPlanPeriod(jan31, "PERSONAL_MONTHLY").toISOString(),
    "2026-02-03T15:59:59.000Z"
  );
  assert.equal(
    __TEST_HOOKS__.addPlanPeriod(jan31, "ENTERPRISE_MONTHLY").toISOString(),
    "2026-02-28T12:00:00.000Z"
  );
  assert.equal(
    __TEST_HOOKS__.addPlanPeriod(leapDay, "ENTERPRISE_YEARLY").toISOString(),
    "2025-02-28T12:00:00.000Z"
  );
});

test("trial ends at 23:59:59 local time on the 3rd day after activation", () => {
  // 12 月 1 日中午（北京）激活 → 12 月 4 日 23:59:59（北京）
  const noonBeijing = new Date("2026-12-01T04:00:00.000Z");
  assert.equal(
    __TEST_HOOKS__.addPlanPeriod(noonBeijing, "PERSONAL_MONTHLY", -480).toISOString(),
    "2026-12-04T15:59:59.000Z"
  );
  // 北京 12 月 2 日凌晨 1 点（UTC 仍是 12 月 1 日）按当地日期算 → 12 月 5 日 23:59:59
  assert.equal(
    __TEST_HOOKS__.addPlanPeriod(new Date("2026-12-01T17:00:00.000Z"), "PERSONAL_MONTHLY", -480).toISOString(),
    "2026-12-05T15:59:59.000Z"
  );
  // 纽约（UTC-5，offset 300）12 月 1 日 23:00 激活 → 12 月 4 日 23:59:59 纽约 = 12 月 5 日 04:59:59Z
  assert.equal(
    __TEST_HOOKS__.addPlanPeriod(new Date("2026-12-02T04:00:00.000Z"), "PERSONAL_MONTHLY", 300).toISOString(),
    "2026-12-05T04:59:59.000Z"
  );
  // 没带 / 不合法的时区 → 按东八区
  for (const bad of [undefined, null, "", "  ", " 60 ", "-480", true, [], "abc", 9999, -841, 1.5, NaN]) {
    assert.equal(__TEST_HOOKS__.normalizeTzOffset(bad), -480);
  }
  assert.equal(__TEST_HOOKS__.normalizeTzOffset(0), 0);
  assert.equal(__TEST_HOOKS__.normalizeTzOffset(-840), -840);
  assert.equal(__TEST_HOOKS__.normalizeTzOffset(720), 720);
});

test("activate uses the client's timezone offset for the trial end", async () => {
  const db = new FakeD1();
  db.addCode("AEPMTZ000001", { plan: "PERSONAL_MONTHLY", buyer_email: "student@example.com" });
  const body = await readJson(await worker.fetch(post("/api/license/activate", {
    code: "AEPMTZ000001",
    email: "student@example.com",
    tz_offset_minutes: 0
  }), env(db)));
  assert.equal(body.ok, true);
  assert.match(body.license.expires_at, /T23:59:59\.000Z$/);
});

test("activate redeems an unused code and creates an email-bound license", async () => {
  const db = new FakeD1();
  db.addCode("AEPMABCD1234", {
    plan: "PERSONAL_MONTHLY",
    buyer_email: "student@example.com"
  });

  const response = await worker.fetch(post("/api/license/activate", {
    code: "AE-PM-ABCD-1234",
    email: "Student@Example.com"
  }), env(db));
  const body = await readJson(response);

  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.license.plan, "PERSONAL_MONTHLY");
  assert.equal(body.license.mode, "consumer");
  assert.equal(body.license.buyer_email, "student@example.com");
  assert.equal(db.activationCodes.get("AEPMABCD1234").status, "used");
  assert.equal(db.activationCodes.get("AEPMABCD1234").buyer_email, "student@example.com");
  assert.equal(db.activationCodes.get("AEPMABCD1234").device_id, DEVICE_A);
  assert.equal(db.licenses.size, 1);
  assert.equal([...db.licenses.values()][0].device_id, DEVICE_A);
});

test("activate is idempotent for the same email and device but blocks another device or email", async () => {
  const db = new FakeD1();
  db.addCode("AEPMCODE0001", { buyer_email: "student@example.com" });

  const first = await readJson(await worker.fetch(post("/api/license/activate", {
    code: "AEPMCODE0001",
    email: "student@example.com"
  }, "10.0.0.1"), env(db)));
  const second = await readJson(await worker.fetch(post("/api/license/activate", {
    code: "AEPMCODE0001",
    email: "STUDENT@example.com"
  }, "10.0.0.2"), env(db)));
  const differentDeviceResponse = await worker.fetch(post("/api/license/activate", {
    code: "AEPMCODE0001",
    email: "student@example.com",
    device_id: DEVICE_B
  }, "10.0.0.4"), env(db));
  const differentDevice = await readJson(differentDeviceResponse);
  const thirdResponse = await worker.fetch(post("/api/license/activate", {
    code: "AEPMCODE0001",
    email: "other@example.com"
  }, "10.0.0.3"), env(db));
  const third = await readJson(thirdResponse);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.equal(differentDeviceResponse.status, 403);
  assert.equal(differentDevice.error, "DEVICE_MISMATCH");
  assert.equal(thirdResponse.status, 409);
  assert.equal(third.error, "CODE_ALREADY_USED");
  assert.equal(db.licenses.size, 1);
});

test("activate rejects unused codes that were not pre-bound to a purchase email", async () => {
  const db = new FakeD1();
  db.addCode("AEPMUNBOUND1");

  const response = await worker.fetch(post("/api/license/activate", {
    code: "AE-PM-UNBOUND-1",
    email: "student@example.com"
  }), env(db));
  const body = await readJson(response);

  assert.equal(response.status, 403);
  assert.equal(body.error, "EMAIL_MISMATCH");
  assert.equal(db.activationCodes.get("AEPMUNBOUND1").status, "unused");
  assert.equal(db.licenses.size, 0);
});

test("activate rejects missing or invalid device ids", async () => {
  const db = new FakeD1();
  db.addCode("AEPMNODEVICE", { buyer_email: "student@example.com" });

  const response = await worker.fetch(post("/api/license/activate", {
    code: "AE-PM-NO-DEVICE",
    email: "student@example.com",
    device_id: ""
  }), env(db));
  const body = await readJson(response);

  assert.equal(response.status, 400);
  assert.equal(body.error, "BAD_REQUEST");
  assert.equal(db.activationCodes.get("AEPMNODEVICE").status, "unused");
  assert.equal(db.licenses.size, 0);
});

test("activate enforces pre-assigned purchase email on unused codes", async () => {
  const db = new FakeD1();
  db.addCode("AEPMASSIGNED01", {
    plan: "PERSONAL_MONTHLY",
    buyer_email: "buyer@example.com"
  });

  const wrongResponse = await worker.fetch(post("/api/license/activate", {
    code: "AE-PM-ASSIGNED-01",
    email: "other@example.com"
  }), env(db));
  const rightResponse = await worker.fetch(post("/api/license/activate", {
    code: "AE-PM-ASSIGNED-01",
    email: "BUYER@example.com"
  }), env(db));
  const right = await readJson(rightResponse);

  assert.equal(wrongResponse.status, 403);
  assert.equal((await readJson(wrongResponse)).error, "EMAIL_MISMATCH");
  assert.equal(rightResponse.status, 200);
  assert.equal(right.ok, true);
  assert.equal(right.license.buyer_email, "buyer@example.com");
});

test("verify accepts matching active license and rejects mismatched email or device", async () => {
  const db = new FakeD1();
  db.addCode("AEPMVERIFY01", { buyer_email: "student@example.com" });
  const activated = await readJson(await worker.fetch(post("/api/license/activate", {
    code: "AEPMVERIFY01",
    email: "student@example.com"
  }), env(db)));

  const okResponse = await worker.fetch(post("/api/license/verify", {
    license_id: activated.license.license_id,
    email: "student@example.com"
  }), env(db));
  const badResponse = await worker.fetch(post("/api/license/verify", {
    license_id: activated.license.license_id,
    email: "other@example.com"
  }), env(db));
  const deviceResponse = await worker.fetch(post("/api/license/verify", {
    license_id: activated.license.license_id,
    email: "student@example.com",
    device_id: DEVICE_B
  }), env(db));

  assert.equal(okResponse.status, 200);
  assert.equal((await readJson(okResponse)).ok, true);
  assert.equal(badResponse.status, 403);
  assert.equal((await readJson(badResponse)).error, "EMAIL_MISMATCH");
  assert.equal(deviceResponse.status, 403);
  assert.equal((await readJson(deviceResponse)).error, "DEVICE_MISMATCH");
});

test("verify marks expired licenses as expired", async () => {
  const db = new FakeD1();
  db.licenses.set("lic_expired", {
    license_id: "lic_expired",
    code: "EXPIRED",
    plan: "PERSONAL_MONTHLY",
    mode: "consumer",
    activated_at: "2020-01-01T00:00:00.000Z",
    expires_at: "2020-02-01T00:00:00.000Z",
    buyer_email: "student@example.com",
    device_id: DEVICE_A,
    status: "active"
  });

  const response = await worker.fetch(post("/api/license/verify", {
    license_id: "lic_expired",
    email: "student@example.com"
  }), env(db));
  const body = await readJson(response);

  assert.equal(response.status, 403);
  assert.equal(body.error, "LICENSE_EXPIRED");
  assert.equal(db.licenses.get("lic_expired").status, "expired");
});

test("license renewal is an operator-side license update, not a public code endpoint", async () => {
  const response = await worker.fetch(post("/api/license/renew", {
    license_id: "lic_active",
    code: "AE-PM-RENEW-001",
    email: "student@example.com"
  }), env());

  assert.equal(response.status, 400);
  assert.equal((await readJson(response)).error, "BAD_REQUEST");
});

test("renew-license dry-run extends licenses without consuming activation codes", () => {
  const output = execFileSync("node", [
    "scripts/renew-license.js",
    "--plan", "PERSONAL_MONTHLY",
    "--email", "Buyer@Example.com",
    "--license-id", "lic_target",
    "--dry-run"
  ], {
    cwd: WORKER_ROOT,
    encoding: "utf8"
  });

  assert.match(output, /UPDATE licenses/);
  assert.match(output, /plan = 'PERSONAL_MONTHLY'/);
  assert.match(output, /buyer_email = 'buyer@example\.com'/);
  assert.match(output, /mode = 'consumer'/);
  assert.match(output, /license_id = 'lic_target'/);
  assert.match(output, /\+3 days/);
  assert.match(output, /'\+8 hours', 'start of day', '\+4 days', '-1 second', '-8 hours'/);
  assert.match(output, /WHEN datetime\(expires_at\) > datetime\('now'\)/);
  assert.doesNotMatch(output, /UPDATE activation_codes/);
});

test("feedback endpoint validates payload and sends support email when configured", async () => {
  const { env: testEnv, sent } = envWithEmail();
  const response = await worker.fetch(post("/api/feedback", {
    type: "bug",
    message: "Autofill stopped on the NTU application page after clicking Start Filling.",
    contact: "student@example.com",
    account_mode: "consumer",
    license_id: "lic_feedback",
    page_url: "https://gradadmissions.ntu.edu.sg/apply/frm",
    page: { school: "ntu", isApplicationForm: true },
    extension_version: "0.1.0",
    diagnostic: {
      schema: "applyease_diagnostic_report_v1",
      context: { accountMode: "consumer", school: "ntu" },
      events: []
    }
  }), testEnv);
  const body = await readJson(response);

  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.emailed, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.com");
  assert.equal(sent[0].from.email, "support@example.com");
  assert.equal(sent[0].replyTo, "student@example.com");
  assert.match(sent[0].subject, /Bug report/);
  assert.match(sent[0].text, /lic_feedback/);
  assert.match(sent[0].text, /Diagnostic summary included: yes/);
  assert.match(sent[0].html, /Autofill stopped/);
  assert.match(sent[0].html, /applyease_diagnostic_report_v1/);
  // Full diagnostic goes as a JSON attachment (no 12000-char truncation in the body any more).
  assert.equal(sent[0].attachments.length, 1);
  assert.equal(sent[0].attachments[0].type, "application/json");
  assert.match(sent[0].attachments[0].filename, /^applyease-diagnostic-.+\.json$/);
  const attached = JSON.parse(attachmentText(sent[0].attachments[0]));
  assert.equal(attached.schema, "applyease_diagnostic_report_v1");
});

// The worker attaches the diagnostic as raw UTF-8 bytes (an ArrayBuffer), not a base64 string.
function attachmentText(attachment) {
  assert.ok(attachment.content instanceof ArrayBuffer, "attachment content must be bytes, not a (base64) string");
  return new TextDecoder().decode(attachment.content);
}

function diagnosticPayload(overrides = {}) {
  return {
    type: "diagnostic",
    message: "保存不了",
    contact: "",
    account_mode: "consumer",
    license_id: "lic_diag",
    extension_version: "0.1.11",
    page: { school: "hkust", isApplicationForm: true },
    diagnostic: {
      schema: "applyease_diagnostic_report_v1",
      context: { accountMode: "consumer", school: "hkust" },
      events: [{ type: "fill_fields", details: { page: "pg_ap_acadqual", fields: [{ n: "学历·当前 GPA", len: 3 }] } }]
    },
    ...overrides
  };
}

test("diagnostic feedback: contact optional, short note ok, UTF-8 JSON attached, only to SUPPORT_EMAIL", async () => {
  const { env: testEnv, sent } = envWithEmail();
  const response = await worker.fetch(post("/api/feedback", diagnosticPayload()), testEnv);
  const body = await readJson(response);

  assert.equal(response.status, 200);
  assert.equal(body.emailed, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.com");
  assert.equal(sent[0].replyTo, undefined, "no contact → no Reply-To");
  assert.match(sent[0].subject, /Diagnostic report/);
  assert.match(sent[0].subject, /lic_diag/);
  assert.match(sent[0].text, /Contact: not provided/);
  assert.match(sent[0].text, /保存不了/);
  const attached = JSON.parse(attachmentText(sent[0].attachments[0]));
  assert.equal(attached.events[0].details.fields[0].n, "学历·当前 GPA", "Chinese survives the UTF-8 bytes round trip");
});

test("diagnostic feedback: a contact never becomes the recipient", async () => {
  const { env: testEnv, sent } = envWithEmail();
  await worker.fetch(post("/api/feedback", diagnosticPayload({ contact: "attacker@example.com" })), testEnv);
  assert.equal(sent[0].to, "owner@example.com");
  assert.equal(sent[0].replyTo, "attacker@example.com");
});

test("diagnostic feedback: rejects 1-char message, missing diagnostic, and oversize diagnostic", async () => {
  const { env: testEnv, sent } = envWithEmail();
  const tooShort = await worker.fetch(post("/api/feedback", diagnosticPayload({ message: "x" })), testEnv);
  const noDiag = await worker.fetch(post("/api/feedback", diagnosticPayload({ diagnostic: null })), testEnv);
  const huge = await worker.fetch(post("/api/feedback", diagnosticPayload({
    diagnostic: { schema: "applyease_diagnostic_report_v1", events: Array.from({ length: 60 }, () => ({ type: "fill_fields", details: { fields: Array.from({ length: 80 }, () => ({ n: "a".repeat(150) })) } })) }
  })), testEnv);

  assert.equal(tooShort.status, 400);
  assert.equal(noDiag.status, 400);
  assert.equal(huge.status, 413);
  assert.equal((await readJson(huge)).error, "PAYLOAD_TOO_LARGE");
  assert.equal(sent.length, 0);
});

test("feedback fails closed (503) when email is not configured, instead of ok-and-drop", async () => {
  const noBinding = await worker.fetch(post("/api/feedback", diagnosticPayload()), env());
  assert.equal(noBinding.status, 503);
  assert.equal((await readJson(noBinding)).error, "FEEDBACK_UNAVAILABLE");

  const { env: noRecipientEnv, sent } = envWithEmail();
  delete noRecipientEnv.SUPPORT_EMAIL;
  const noRecipient = await worker.fetch(post("/api/feedback", diagnosticPayload()), noRecipientEnv);
  assert.equal(noRecipient.status, 503);
  assert.equal(sent.length, 0);
});

test("feedback returns 502 when the email send throws", async () => {
  const { env: testEnv } = envWithEmail();
  testEnv.EMAIL.send = async () => {
    const error = new Error("domain not configured");
    error.code = "E_SENDER_DOMAIN_NOT_CONFIGURED";
    throw error;
  };
  const response = await worker.fetch(post("/api/feedback", diagnosticPayload()), testEnv);
  assert.equal(response.status, 502);
  assert.equal((await readJson(response)).error, "FEEDBACK_SEND_FAILED");
});

// /api/config endpoint tests (Codex review #2 NEEDS WORK: tests + Authorization 文档化)
// 覆盖 200 wrapper + 304 If-None-Match(raw/quoted) + 401(no auth / wrong prefix)
// + 503(kv_not_bound / kv_empty / kv_corrupt_shape)。
function makeKV(map) {
  return {
    get: async (key) => (map[key] !== undefined ? map[key] : null)
  };
}

function getConfigRequest(headers = {}) {
  return new Request("https://license.applyease.test/api/config", {
    method: "GET",
    headers
  });
}

function envWithConfigKV(kv, db = new FakeD1()) {
  return { DB: db, ALLOWED_ORIGIN: "chrome-extension://test", CONFIG_KV: kv };
}

const VALID_AUTH = { authorization: "ApplyEase lic_test_123" };

test("GET /api/config 200 returns wrapper shape with ETag header", async () => {
  const bundlePayload = {
    schemaVersion: 1,
    configVersion: "abc",
    bundle: { hku: { "hku_mapping.json": { pages: {} } } },
    fileCount: 1
  };
  const kv = makeKV({
    bundle: JSON.stringify(bundlePayload),
    etag: "abc",
    schemaVersion: "1"
  });
  const response = await worker.fetch(getConfigRequest(VALID_AUTH), envWithConfigKV(kv));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("etag"), "abc");
  assert.equal(response.headers.get("x-applyease-schema-version"), "1");
  const body = await readJson(response);
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.configVersion, "abc");
  assert.equal(body.fileCount, 1);
  assert.ok(body.bundle && body.bundle.hku, "wrapper 必须含 bundle.<school>");
});

test("GET /api/config 304 when If-None-Match matches etag", async () => {
  const kv = makeKV({
    bundle: JSON.stringify({ schemaVersion: 1, configVersion: "abc", bundle: { hku: {} }, fileCount: 1 }),
    etag: "abc",
    schemaVersion: "1"
  });
  const response = await worker.fetch(
    getConfigRequest({ ...VALID_AUTH, "if-none-match": "abc" }),
    envWithConfigKV(kv)
  );
  assert.equal(response.status, 304);
  assert.equal(response.headers.get("etag"), "abc");
});

test("GET /api/config 304 normalizes quoted If-None-Match (\"abc\" matches abc)", async () => {
  const kv = makeKV({
    bundle: JSON.stringify({ schemaVersion: 1, configVersion: "abc", bundle: { hku: {} }, fileCount: 1 }),
    etag: "abc",
    schemaVersion: "1"
  });
  const response = await worker.fetch(
    getConfigRequest({ ...VALID_AUTH, "if-none-match": '"abc"' }),
    envWithConfigKV(kv)
  );
  assert.equal(response.status, 304);
});

test("GET /api/config 401 when Authorization header missing", async () => {
  const kv = makeKV({ bundle: JSON.stringify({ schemaVersion: 1, bundle: {} }), etag: "abc", schemaVersion: "1" });
  const response = await worker.fetch(getConfigRequest({}), envWithConfigKV(kv));
  assert.equal(response.status, 401);
  const body = await readJson(response);
  assert.equal(body.status, "unauthorized");
});

test("GET /api/config 401 when Authorization uses wrong prefix (Bearer)", async () => {
  const kv = makeKV({ bundle: JSON.stringify({ schemaVersion: 1, bundle: {} }), etag: "abc", schemaVersion: "1" });
  const response = await worker.fetch(
    getConfigRequest({ authorization: "Bearer lic_test_123" }),
    envWithConfigKV(kv)
  );
  assert.equal(response.status, 401);
});

test("GET /api/config 503 kv_not_bound when env.CONFIG_KV is missing", async () => {
  const response = await worker.fetch(getConfigRequest(VALID_AUTH), env(new FakeD1()));
  assert.equal(response.status, 503);
  const body = await readJson(response);
  assert.equal(body.status, "unavailable");
  assert.equal(body.reason, "kv_not_bound");
});

test("GET /api/config 503 kv_empty when bundle key is null", async () => {
  const kv = makeKV({ bundle: null, etag: "abc", schemaVersion: "1" });
  const response = await worker.fetch(getConfigRequest(VALID_AUTH), envWithConfigKV(kv));
  assert.equal(response.status, 503);
  const body = await readJson(response);
  assert.equal(body.reason, "kv_empty");
});

test("GET /api/config 503 kv_corrupt_shape when bundle JSON missing 'bundle' field", async () => {
  const kv = makeKV({
    bundle: JSON.stringify({ schemaVersion: 1 }), // 缺 bundle 字段
    etag: "abc",
    schemaVersion: "1"
  });
  const response = await worker.fetch(getConfigRequest(VALID_AUTH), envWithConfigKV(kv));
  assert.equal(response.status, 503);
  const body = await readJson(response);
  assert.equal(body.reason, "kv_corrupt_shape");
});

test("feedback endpoint rejects missing contact or too-short message", async () => {
  const badContact = await worker.fetch(post("/api/feedback", {
    type: "suggestion",
    message: "Please support more schools soon.",
    contact: ""
  }), env());
  const badMessage = await worker.fetch(post("/api/feedback", {
    type: "bug",
    message: "short",
    contact: "wechat-id"
  }), env());

  assert.equal(badContact.status, 400);
  assert.equal((await readJson(badContact)).error, "BAD_REQUEST");
  assert.equal(badMessage.status, 400);
  assert.equal((await readJson(badMessage)).error, "BAD_REQUEST");
});

test("feedback scrubs free text from the diagnostic and query strings from page_url (old clients)", async () => {
  const { env: testEnv, sent } = envWithEmail();
  await worker.fetch(post("/api/feedback", diagnosticPayload({
    page_url: "https://w5.ab.ust.hk/cgi-bin/x.r?f_appl_nbr=62600662171#top",
    diagnostic: {
      schema: "applyease_diagnostic_report_v1",
      context: { accountMode: "consumer", message: "ctx Example University" },
      events: [
        { type: "manual_attention", details: {
          message: "Degree: \"Example University Master\" is not available",
          error: "constrained_no_match: student_profile.education[0].degree_type",
          skippedCount: 1
        } },
        { type: "autofill_error", details: { errorName: "TypeError", message: "reading 'Zhang San'" } },
        { type: "page_status_error", details: { errorName: "Error: Example University", error: "Example University rejected" } }
      ]
    }
  })), testEnv);

  assert.equal(sent.length, 1);
  const attached = attachmentText(sent[0].attachments[0]);
  assert.doesNotMatch(attached, /Example University|Zhang San/);
  const parsed = JSON.parse(attached);
  assert.equal(parsed.events[0].details.error, "constrained_no_match");
  assert.equal(parsed.events[0].details.skippedCount, 1);
  assert.equal(parsed.events[1].details.errorName, "TypeError");
  assert.equal("errorName" in parsed.events[2].details, false);
  assert.equal("error" in parsed.events[2].details, false);
  assert.match(sent[0].text, /Page: https:\/\/w5\.ab\.ust\.hk\/cgi-bin\/x\.r\n/);
  assert.doesNotMatch(sent[0].text + sent[0].html, /62600662171/);
});

test("diagnostic error codes: whole code or code-before-colon only; lowercase sentences dropped", async () => {
  const { env: testEnv, sent } = envWithEmail();
  await worker.fetch(post("/api/feedback", diagnosticPayload({
    diagnostic: { schema: "applyease_diagnostic_report_v1", events: [
      { type: "a", details: { error: "popup_commit_failed" } },
      { type: "b", details: { error: "zhang san rejected the value" } }
    ] }
  })), testEnv);
  const parsed = JSON.parse(attachmentText(sent[0].attachments[0]));
  assert.equal(parsed.events[0].details.error, "popup_commit_failed");
  assert.equal("error" in parsed.events[1].details, false);
});

test("diagnostic is rebuilt from an allowlist: unknown keys at any level are dropped", async () => {
  const { env: testEnv, sent } = envWithEmail();
  await worker.fetch(post("/api/feedback", diagnosticPayload({
    diagnostic: {
      schema: "applyease_diagnostic_report_v1",
      privacy_note: "x", leaked_top: "Zhang San",
      runtime: { extension_version: "0.1.11", cookie: "Zhang San" },
      context: { school: "hkust", profileName: "Zhang San" },
      events: [{ at: "2026-11-25T00:00:00.000Z", type: "fill_fields", raw: "Zhang San", details: {
        page: "p1", value: "Zhang San", label: "Zhang San",
        fields: [{ n: "pNAME", len: 9, value: "Zhang San", extra: { deep: "Zhang San" } }]
      } }],
      trimmed_for_size: { original_events: 5, kept_events: 1, note: "Zhang San" }
    }
  })), testEnv);
  const attached = attachmentText(sent[0].attachments[0]);
  assert.doesNotMatch(attached, /Zhang San/);
  const parsed = JSON.parse(attached);
  assert.deepEqual(Object.keys(parsed).sort(), ["context", "events", "generated_at", "runtime", "schema", "trimmed_for_size"]);
  assert.deepEqual(parsed.runtime, { extension_version: "0.1.11" });
  assert.deepEqual(parsed.context, { school: "hkust" });
  assert.deepEqual(parsed.events[0].details, { page: "p1", fields: [{ n: "pNAME", len: 9 }] });
  assert.deepEqual(parsed.trimmed_for_size, { original_events: 5, kept_events: 1 });
});

test("diagnostic strings are masked like the extension (url / email / long number)", async () => {
  const { env: testEnv, sent } = envWithEmail();
  await worker.fetch(post("/api/feedback", diagnosticPayload({
    diagnostic: { schema: "applyease_diagnostic_report_v1", events: [
      { type: "a", details: { page: "https://x.test/a?id=1 a@b.co 62600662171" } }
    ] }
  })), testEnv);
  const page = JSON.parse(attachmentText(sent[0].attachments[0])).events[0].details.page;
  assert.equal(page, "[url] [email] [number]");
});

test("diagnostic: malformed runtime is ignored and non-string errorName dropped (no 500)", async () => {
  const { env: testEnv, sent } = envWithEmail();
  const response = await worker.fetch(post("/api/feedback", diagnosticPayload({
    diagnostic: { schema: "applyease_diagnostic_report_v1", runtime: "abc",
      events: [{ type: "a", details: { errorName: [["ZhangSan"]] } }] }
  })), testEnv);
  assert.equal(response.status, 200);
  const parsed = JSON.parse(attachmentText(sent[0].attachments[0]));
  assert.deepEqual(parsed.runtime, {});
  assert.equal("errorName" in parsed.events[0].details, false);
});
