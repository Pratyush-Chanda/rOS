import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { API_PREFIX } from "../api.js";
import { ensureCredentialsFile } from "../auth.js";
import { validateConfig } from "../config.js";
import { createAuditStream } from "../audit.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";
import { MAX_BULK_OPERATIONS } from "../files-bulk.js";

const ORIGIN = "http://localhost:8000";

let stateDir;
let baseUrl;
let server;
let logger;
let audit;
let cookie;
let csrf;

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-files-bulk-test-"));
  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });
  audit = createAuditStream({ stateDir, logger });

  const bootstrap = ensureCredentialsFile(stateDir, { logger });
  const credentials = bootstrap.users[0];
  credentials.password = bootstrap.password;
  credentials.permissions.push("users.manage", "system.admin", "storage.read", "storage.write", "storage.list");
  fs.writeFileSync(
    path.join(stateDir, "credentials.json"),
    JSON.stringify({ users: [credentials] }, null, 2),
    { mode: 0o600 },
  );

  const config = validateConfig({
    host: "127.0.0.1",
    port: 0,
    allowedOrigins: [ORIGIN],
    logLevel: "error",
    stateDir,
    storageRoots: [],
    session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
    limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 600 },
  });

  const created = createService({ config, logger, audit });
  server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: credentials.name, password: credentials.password }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  csrf = body.csrfToken;
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];

  const createdUser = await fetch(`${baseUrl}${API_PREFIX}/users`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({ name: "bob", password: "password-for-bob-5678", roles: ["user"] }),
  });
  assert.equal(createdUser.status, 201);

  const login = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "bob", password: "password-for-bob-5678" }),
  });
  assert.equal(login.status, 200);
  const loginBody = await login.json();
  csrf = loginBody.csrfToken;
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
});

async function api(method, endpoint, { body, headers = {} } = {}) {
  const reqHeaders = {
    Origin: ORIGIN,
    Cookie: cookie,
    ...headers,
  };
  if (method !== "GET" && method !== "HEAD") {
    reqHeaders["X-CSRF-Token"] = csrf;
  }
  let payload = undefined;
  if (body !== undefined) {
    reqHeaders["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${API_PREFIX}${endpoint}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });
  let resBody = null;
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    resBody = await response.json().catch(() => null);
  } else {
    resBody = await response.text().catch(() => null);
  }
  return { status: response.status, headers: response.headers, body: resBody };
}

describe("Stage 10.5: bulk file operations (F2)", () => {
  it("provisions bob with a home root", async () => {
    const res = await api("GET", "/files/roots");
    assert.equal(res.status, 200);
    const home = res.body.roots.find((r) => r.id === "home-bob");
    assert.ok(home, "home-bob root must be visible");
  });

  it("writes a seed file", async () => {
    const res = await api("PUT", "/files/file?root=home-bob&path=seed.txt", {
      body: { content: "seed content", createOnly: false },
    });
    assert.equal(res.status, 200);
  });

  it("executes a mixed batch end-to-end", async () => {
    const res = await api("POST", "/files/bulk", {
      body: {
        operations: [
          { op: "write", root: "home-bob", path: "bulk-a.txt", content: "batch-a" },
          { op: "mkdir", root: "home-bob", path: "bulk-dir" },
          { op: "copy", root: "home-bob", from: "bulk-a.txt", to: "bulk-dir/a-copy.txt" },
          { op: "move", root: "home-bob", from: "bulk-a.txt", to: "bulk-dir/a-moved.txt" },
          { op: "remove", root: "home-bob", path: "bulk-dir/a-copy.txt" },
        ],
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 5);
    assert.ok(res.body.results.every((r) => r.ok === true));

    const gone = await api("GET", "/files/file?root=home-bob&path=bulk-a.txt");
    assert.equal(gone.status, 404);

    const moved = await api("GET", "/files/file?root=home-bob&path=bulk-dir/a-moved.txt");
    assert.equal(moved.status, 200);
    assert.equal(moved.body.content, "batch-a");

    const copyGone = await api("GET", "/files/file?root=home-bob&path=bulk-dir/a-copy.txt");
    assert.equal(copyGone.status, 404);
  });

  it("continues on failure and reports per-item results", async () => {
    const res = await api("POST", "/files/bulk", {
      body: {
        operations: [
          { op: "write", root: "home-bob", path: "bulk-ok.txt", content: "ok" },
          { op: "remove", root: "home-bob", path: "does-not-exist.txt" },
          { op: "write", root: "home-bob", path: "bulk-after-fail.txt", content: "after fail" },
        ],
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 3);
    assert.equal(res.body.results[0].ok, true);
    assert.equal(res.body.results[0].index, 0);
    assert.equal(res.body.results[1].ok, false);
    assert.equal(res.body.results[1].index, 1);
    assert.equal(res.body.results[1].reason, "not_found");
    assert.equal(res.body.results[2].ok, true);
    assert.equal(res.body.results[2].index, 2);

    const ok = await api("GET", "/files/file?root=home-bob&path=bulk-ok.txt");
    assert.equal(ok.status, 200);
    const afterFail = await api("GET", "/files/file?root=home-bob&path=bulk-after-fail.txt");
    assert.equal(afterFail.status, 200);
    assert.equal(afterFail.body.content, "after fail");
  });

  it("rejects an empty batch", async () => {
    const res = await api("POST", "/files/bulk", { body: { operations: [] } });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "invalid_input");
    assert.equal(res.body.error.reason, "empty_batch");
  });

  it(`rejects more than ${MAX_BULK_OPERATIONS} operations`, async () => {
    const operations = Array.from({ length: MAX_BULK_OPERATIONS + 1 }, (_unused, i) => ({
      op: "write",
      root: "home-bob",
      path: `too-many-${i}.txt`,
      content: "x",
    }));
    const res = await api("POST", "/files/bulk", { body: { operations } });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "invalid_input");
    assert.equal(res.body.error.reason, "too_many_operations");
    assert.equal(res.body.error.detail, String(MAX_BULK_OPERATIONS));
  });

  it("rejects an unknown operation", async () => {
    const res = await api("POST", "/files/bulk", {
      body: { operations: [{ op: "frobnicate", root: "home-bob", path: "x.txt" }] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].ok, false);
    assert.equal(res.body.results[0].index, 0);
    assert.equal(res.body.results[0].reason, "unknown_operation");
  });

  it("rejects an operation in another user's root", async () => {
    const res = await api("POST", "/files/bulk", {
      body: {
        operations: [
          { op: "write", root: "home-bob", path: "ok.txt", content: "ok" },
          { op: "write", root: "home-admin", path: "fail.txt", content: "fail" },
          { op: "write", root: "home-bob", path: "after-fail.txt", content: "after" },
        ],
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.results.length, 3);
    assert.equal(res.body.results[0].ok, true);
    assert.equal(res.body.results[1].ok, false);
    assert.equal(res.body.results[2].ok, true);
  });
});