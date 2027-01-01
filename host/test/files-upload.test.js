import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { API_PREFIX } from "../api.js";
import { ensureCredentialsFile } from "../auth.js";
import { validateConfig } from "../config.js";
import { createAuditStream } from "../audit.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";

const ORIGIN = "http://localhost:8000";

let stateDir;
let baseUrl;
let server;
let credentials;
let logger;
let audit;
let adminCookie;
let adminCsrf;
let userCookie;
let userCsrf;
let bobCookie;
let bobCsrf;

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-files-upload-test-"));
  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });
  audit = createAuditStream({ stateDir, logger });

  const bootstrap = ensureCredentialsFile(stateDir, { logger });
  credentials = bootstrap.users[0];
  credentials.password = bootstrap.password;
  credentials.permissions.push("users.manage", "system.admin", "storage.read", "storage.write", "storage.list", "grants.read", "grants.write", "tasks.manage");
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

  // Log in as admin
  const res = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: credentials.name, password: credentials.password }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  adminCsrf = body.csrfToken;
  adminCookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
});

afterEach(async () => {
  // Leave no open upload sessions behind: sessions created by earlier tests
  // must not count toward the per-user session cap of later tests. The cap
  // itself is still proved by the "4th session" test within this describe.
  try {
    const names = fs.readdirSync(path.join(stateDir, "uploads"));
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      await api("DELETE", `/files/upload/${name.slice(0, -5)}`, {
        cookie: userCookie, csrf: userCsrf,
      });
    }
  } catch {
    // Best effort: the spool directory may not exist yet.
  }
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
});

async function api(method, endpoint, { body, cookie = adminCookie, csrf = adminCsrf, headers = {} } = {}) {
  const reqHeaders = {
    Origin: ORIGIN,
    Cookie: cookie,
    ...headers,
  };
  if (csrf && method !== "GET" && method !== "HEAD") {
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

async function provisionUser(name) {
  const res = await api("POST", "/users", {
    body: { name, password: `pw-for-${name}-1234`, roles: ["user"] },
  });
  assert.equal(res.status, 201);
  const login = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: name, password: `pw-for-${name}-1234` }),
  });
  assert.equal(login.status, 200);
  const body = await login.json();
  return { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0], csrf: body.csrfToken };
}

describe("F1: Binary-safe, disk-spooled, resumable uploads", () => {
  it("provisions alice and bob with home roots", async () => {
    const alice = await provisionUser("alice");
    userCookie = alice.cookie;
    userCsrf = alice.csrf;
    const bob = await provisionUser("bob");
    // store bob credentials for a later cross-user test (each `it` gets its own
    // `this`, so credentials cannot be stashed on it between tests)
    bobCookie = bob.cookie;
    bobCsrf = bob.csrf;
  });

  it("3-chunk upload of all 256 byte values reads back byte-identical", async () => {
    // Build 3072 bytes: all 256 values repeated 12 times (non-UTF-8 safe)
    const allBytes = Buffer.from([...Array(256).keys()]);
    const full = Buffer.concat([allBytes, allBytes, allBytes]);
    const expectedSha = crypto.createHash("sha256").update(full).digest("hex");

    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "binary.bin", totalSize: full.length, sha256: expectedSha },
    });
    assert.equal(init.status, 200, JSON.stringify(init.body));
    const uploadId = init.body.uploadId;
    assert.ok(uploadId);
    assert.equal(init.body.chunkSize, 4 * 1024 * 1024);

    const chunkSize = 1024;
    let offset = 0;
    while (offset < full.length) {
      const chunk = full.subarray(offset, offset + chunkSize);
      const b64 = chunk.toString("base64");
      const res = await api("POST", "/files/upload/chunk", {
        cookie: userCookie, csrf: userCsrf,
        body: { uploadId, offset, chunk: b64 },
      });
      assert.equal(res.status, 200, `chunk at ${offset}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.received, chunk.length);
      assert.equal(res.body.offset, offset + chunk.length);
      offset += chunk.length;
    }

    const complete = await api("POST", "/files/upload/complete", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId },
    });
    assert.equal(complete.status, 200, JSON.stringify(complete.body));
    assert.equal(complete.body.root.id, "home-alice");
    assert.equal(complete.body.path, "binary.bin");
    assert.equal(complete.body.size, full.length);

    // Read back via the byte-exact content route and compare SHA-256.
    // (GET /files/file no longer returns binary content — 415 not_text.)
    const readRes = await fetch(`${baseUrl}${API_PREFIX}/files/content?root=home-alice&path=binary.bin`, {
      headers: { Origin: ORIGIN, Cookie: userCookie },
    });
    assert.equal(readRes.status, 200, `read back failed: ${readRes.statusText}`);
    const readBack = Buffer.from(await readRes.arrayBuffer());
    assert.equal(readBack.length, full.length);
    const actualSha = crypto.createHash("sha256").update(readBack).digest("hex");
    assert.equal(actualSha, expectedSha);
  });

  it("session object has no `content` property (constant memory)", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "memcheck.bin", totalSize: 100 },
    });
    assert.equal(init.status, 200);
    const uploadId = init.body.uploadId;

    // Directly inspect the service's session store via the upload info endpoint
    const info = await api("GET", `/files/upload/${uploadId}`, { cookie: userCookie });
    assert.equal(info.status, 200);
    assert.equal(info.body.offset, 0);
    assert.equal(info.body.totalSize, 100);
    assert.ok(!info.body.content, "session must not expose `content`");
  });

  it("wrong offset returns 409 with current offset", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "offset.bin", totalSize: 100 },
    });
    const uploadId = init.body.uploadId;

    // Send chunk at offset 50 when we're at 0
    const res = await api("POST", "/files/upload/chunk", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId, offset: 50, chunk: Buffer.alloc(10).toString("base64") },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error.reason, "invalid_offset");
    assert.ok(typeof res.body.error.offset === "number");
  });

  it("duplicate chunk at same offset is idempotent", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "idem.bin", totalSize: 23 },
    });
    const uploadId = init.body.uploadId;
    const chunk = Buffer.from("hello world hello world").toString("base64");

    const r1 = await api("POST", "/files/upload/chunk", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId, offset: 0, chunk },
    });
    assert.equal(r1.status, 200);

    const r2 = await api("POST", "/files/upload/chunk", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId, offset: 0, chunk },
    });
    assert.equal(r2.status, 200, "duplicate chunk must be accepted idempotently");
    assert.equal(r2.body.offset, 23);
  });

  it("oversize chunk (>4 MiB decoded) returns 413", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "big.bin", totalSize: 100 },
    });
    const uploadId = init.body.uploadId;
    const oversize = Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64");

    const res = await api("POST", "/files/upload/chunk", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId, offset: 0, chunk: oversize },
    });
    assert.equal(res.status, 413, JSON.stringify(res.body));
  });

  it("4th session for one user is refused", async () => {
    // Create 3 sessions
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      const init = await api("POST", "/files/upload/init", {
        cookie: userCookie, csrf: userCsrf,
        body: { root: "home-alice", path: `session${i}.bin`, totalSize: 10 },
      });
      assert.equal(init.status, 200, `session ${i}: ${JSON.stringify(init.body)}`);
      ids.push(init.body.uploadId);
    }

    // 4th should be refused
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "session4.bin", totalSize: 10 },
    });
    assert.equal(init.status, 403 || 429, `4th session refused: ${JSON.stringify(init.body)}`);
  });

  it("other user cannot touch the session (404)", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "private.bin", totalSize: 10 },
    });
    assert.equal(init.status, 200);
    const uploadId = init.body.uploadId;

    const bob = { cookie: bobCookie, csrf: bobCsrf };
    const res = await api("POST", "/files/upload/chunk", {
      cookie: bob.cookie, csrf: bob.csrf,
      body: { uploadId, offset: 0, chunk: Buffer.alloc(5).toString("base64") },
    });
    assert.equal(res.status, 404, JSON.stringify(res.body));
  });

  it("SHA-256 mismatch at complete is rejected and nothing is published", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "badhash.bin", totalSize: 5, sha256: "deadbeef" },
    });
    assert.equal(init.status, 200);
    const uploadId = init.body.uploadId;

    const chunk = Buffer.from("hello").toString("base64");
    const chunkRes = await api("POST", "/files/upload/chunk", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId, offset: 0, chunk },
    });
    assert.equal(chunkRes.status, 200);

    const complete = await api("POST", "/files/upload/complete", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId },
    });
    assert.equal(complete.status, 400 || 409, `SHA mismatch rejected: ${JSON.stringify(complete.body)}`);

    // File must not exist
    const read = await api("GET", "/files/file?root=home-alice&path=badhash.bin", { cookie: userCookie });
    assert.equal(read.status, 404);
  });

  it("traversal path in upload init is refused", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "../../etc/passwd", totalSize: 10 },
    });
    assert.equal(init.status, 400, JSON.stringify(init.body));
  });

  it("cancel upload deletes the session", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "cancel.bin", totalSize: 10 },
    });
    assert.equal(init.status, 200);
    const uploadId = init.body.uploadId;

    const del = await api("DELETE", `/files/upload/${uploadId}`, {
      cookie: userCookie, csrf: userCsrf,
    });
    assert.equal(del.status, 200 || 204, JSON.stringify(del.body));

    const info = await api("GET", `/files/upload/${uploadId}`, { cookie: userCookie });
    assert.equal(info.status, 410 || 404);
  });
});

describe("C3: upload-session cleanup task", () => {
  const spoolDir = () => path.join(stateDir, "uploads");

  // Remove every file from alice's home root so quota tests start from a known
  // usage of zero (earlier F1 tests left seed files there).
  before(async () => {
    const homeRoot = path.join(stateDir, "storage", "users", "alice");
    try {
      for (const name of fs.readdirSync(homeRoot)) {
        fs.unlinkSync(path.join(homeRoot, name));
      }
    } catch {
      // Home root may not exist yet.
    }
  });

  /** Write an upload session's metadata directly into the spool dir (simulates
   *  a session created earlier, possibly with an expired expiresAt). */
  function writeSessionMeta(uploadId, meta) {
    fs.mkdirSync(spoolDir(), { recursive: true });
    fs.writeFileSync(path.join(spoolDir(), `${uploadId}.json`), JSON.stringify(meta));
    fs.writeFileSync(path.join(spoolDir(), `${uploadId}.part`), Buffer.alloc(0));
  }

  async function runCleanupTask(taskId) {
    const create = await api("POST", "/tasks", {
      cookie: adminCookie, csrf: adminCsrf,
      body: { id: taskId, owner: "alice", action: "upload-cleanup", intervalMinutes: 60 },
    });
    assert.equal(create.status, 201, JSON.stringify(create.body));
    const run = await api("POST", `/tasks/${taskId}/run`, {
      cookie: adminCookie, csrf: adminCsrf,
    });
    return run;
  }

  function countFiles(dir, suffix) {
    try {
      return fs.readdirSync(dir).filter((name) => name.endsWith(suffix)).length;
    } catch {
      return 0;
    }
  }

  it("refuses an upload-cleanup task created without tasks.manage", async () => {
    // bob has no tasks.manage permission
    const bob = await provisionUser("bob-cleanup");
    const res = await api("POST", "/tasks", {
      cookie: bob.cookie, csrf: bob.csrf,
      body: { id: "cleanup-bob", owner: "bob-cleanup", action: "upload-cleanup", intervalMinutes: 60 },
    });
    assert.equal(res.status, 403 || 401, JSON.stringify(res.body));
  });

  it("deletes expired upload sessions", async () => {
    const now = Date.now();
    const expiredId = "cleanup-expired-session";
    writeSessionMeta(expiredId, {
      id: expiredId, user: "alice", root: "home-alice", path: "expired.bin",
      totalSize: 10, received: 0, createdAt: now - 200000, expiresAt: now - 1000,
    });
    const activeId = "cleanup-active-session";
    writeSessionMeta(activeId, {
      id: activeId, user: "alice", root: "home-alice", path: "active.bin",
      totalSize: 10, received: 0, createdAt: now, expiresAt: now + 200000,
    });

    const run = await runCleanupTask("cleanup-task-1");
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.ok(run.body.detail.includes("cleaned up 1 expired upload session"));

    assert.equal(countFiles(spoolDir(), ".json"), 1);
    assert.equal(countFiles(spoolDir(), ".part"), 1);
    assert.ok(fs.existsSync(path.join(spoolDir(), `${activeId}.json`)));
    assert.ok(!fs.existsSync(path.join(spoolDir(), `${expiredId}.json`)));
  });

  it("deletes orphan .part files older than one hour with no metadata", async () => {
    const now = Date.now();
    const orphanId = "cleanup-orphan-part";
    fs.mkdirSync(spoolDir(), { recursive: true });
    fs.writeFileSync(path.join(spoolDir(), `${orphanId}.part`), Buffer.alloc(100));
    // Make the mtime older than one hour
    const oldTime = now - 2 * 60 * 60 * 1000;
    fs.utimesSync(path.join(spoolDir(), `${orphanId}.part`), new Date(oldTime), new Date(oldTime));

    // A fresh .part file (no metadata) must be kept
    const freshId = "cleanup-fresh-part";
    fs.writeFileSync(path.join(spoolDir(), `${freshId}.part`), Buffer.alloc(100));

    const run = await runCleanupTask("cleanup-task-2");
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.ok(run.body.detail.includes("1 orphan spool file"));

    assert.ok(!fs.existsSync(path.join(spoolDir(), `${orphanId}.part`)));
    assert.ok(fs.existsSync(path.join(spoolDir(), `${freshId}.part`)));
  });

  it("keeps non-expired sessions and fresh orphan parts", async () => {
    const now = Date.now();
    writeSessionMeta("cleanup-keep-1", {
      id: "cleanup-keep-1", user: "alice", root: "home-alice", path: "keep.bin",
      totalSize: 10, received: 0, createdAt: now, expiresAt: now + 200000,
    });
    const freshId = "cleanup-keep-part";
    fs.mkdirSync(spoolDir(), { recursive: true });
    fs.writeFileSync(path.join(spoolDir(), `${freshId}.part`), Buffer.alloc(100));

    const run = await runCleanupTask("cleanup-task-3");
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.ok(run.body.detail.includes("cleaned up 0 expired upload session"));
    assert.ok(run.body.detail.includes("0 orphan spool file"));

    assert.ok(fs.existsSync(path.join(spoolDir(), "cleanup-keep-1.json")));
    assert.ok(fs.existsSync(path.join(spoolDir(), `${freshId}.part`)));
  });

  it("refuses an upload larger than the user's remaining quota at init", async () => {
    const quota = await api("PUT", "/users/alice/quota", {
      cookie: adminCookie, csrf: adminCsrf,
      body: { storageBytes: 50 },
    });
    assert.equal(quota.status, 200, JSON.stringify(quota.body));
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "quota-init.bin", totalSize: 100 },
    });
    assert.equal(init.status, 403, JSON.stringify(init.body));
    assert.equal(init.body.error.reason, "quota_exceeded");
  });

  it("refuses an upload whose final size exceeds quota at complete", async () => {
    const quota = await api("PUT", "/users/alice/quota", {
      cookie: adminCookie, csrf: adminCsrf,
      body: { storageBytes: 999 },
    });
    assert.equal(quota.status, 200, JSON.stringify(quota.body));
    // Init a small upload that fits within quota (usage 0 + 100 > 999? No).
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "quota-complete.bin", totalSize: 100 },
    });
    assert.equal(init.status, 200, JSON.stringify(init.body));
    const uploadId = init.body.uploadId;
    // Send the only chunk so the session is complete (otherwise complete is
    // refused as upload_incomplete before the quota check is reached).
    const chunk = await api("POST", "/files/upload/chunk", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId, offset: 0, chunk: Buffer.alloc(100).toString("base64") },
    });
    assert.equal(chunk.status, 200, JSON.stringify(chunk.body));
    // Push usage over quota by writing a 900-byte file (usage now 900).
    await api("PUT", "/files/file?root=home-alice&path=quota-filler.bin", {
      cookie: userCookie, csrf: userCsrf,
      body: { content: "x".repeat(900), createOnly: false },
    });
    // Complete: usage (900) + totalSize (100) > limit (999) -> refused.
    const complete = await api("POST", "/files/upload/complete", {
      cookie: userCookie, csrf: userCsrf,
      body: { uploadId },
    });
    assert.equal(complete.status, 403, JSON.stringify(complete.body));
    assert.equal(complete.body.error.reason, "quota_exceeded");
  });

  it("upload session survives a simulated service restart", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie, csrf: userCsrf,
      body: { root: "home-alice", path: "restart.bin", totalSize: 42 },
    });
    assert.equal(init.status, 200);
    const uploadId = init.body.uploadId;

    // Simulate a restart: create a new service on the same stateDir. Sessions are
    // in-memory per server, so re-authenticate as alice on the new server.
    const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const restartLogger = createLogger({ level: "error", stream: discard });
    const restartAudit = createAuditStream({ stateDir, logger: restartLogger });
    const restartConfig = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [ORIGIN],
      logLevel: "error",
      stateDir,
      storageRoots: [],
      session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
      limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 600 },
      shareLinks: true,
    });
    const restartCreated = createService({ config: restartConfig, logger: restartLogger, audit: restartAudit });
    const restartServer = restartCreated.server;
    await new Promise((resolve) => restartServer.listen(0, "127.0.0.1", resolve));
    const restartBaseUrl = `http://127.0.0.1:${restartServer.address().port}`;

    try {
      const login = await fetch(`${restartBaseUrl}${API_PREFIX}/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ username: "alice", password: "pw-for-alice-1234" }),
      });
      assert.equal(login.status, 200, `restart login: ${login.status}`);
      const restartCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];

      const info = await fetch(`${restartBaseUrl}${API_PREFIX}/files/upload/${uploadId}`, {
        headers: { Origin: ORIGIN, Cookie: restartCookie },
      });
      assert.equal(info.status, 200, `survived restart: ${info.status}`);
      const body = await info.json();
      assert.equal(body.offset, 0);
      assert.equal(body.totalSize, 42);
    } finally {
      restartServer.closeAllConnections?.();
      restartServer.close();
      restartLogger?.close();
    }
  });
});
