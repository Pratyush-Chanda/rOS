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

const ORIGIN = "http://localhost:8000";
const TOKEN_HEX = /^[0-9a-f]{48}$/;

function discardLogger() {
  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  return createLogger({ level: "error", stream: discard });
}

async function bootstrapService(stateDir, extraConfig) {
  const logger = discardLogger();
  const audit = createAuditStream({ stateDir, logger });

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
    ...extraConfig,
  });

  const created = createService({ config, logger, audit });
  const server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const login = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: credentials.name, password: credentials.password }),
  });
  assert.equal(login.status, 200);
  const body = await login.json();
  const csrf = body.csrfToken;
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];

  const createdUser = await fetch(`${baseUrl}${API_PREFIX}/users`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({ name: "alice", password: "password-for-alice-3456", roles: ["user"] }),
  });
  assert.equal(createdUser.status, 201);

  const aliceLogin = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "alice", password: "password-for-alice-3456" }),
  });
  assert.equal(aliceLogin.status, 200);
  const aliceBody = await aliceLogin.json();
  const aliceCsrf = aliceBody.csrfToken;
  const aliceCookie = (aliceLogin.headers.get("set-cookie") ?? "").split(";")[0];

  return { server, baseUrl, logger, cookie: aliceCookie, csrf: aliceCsrf };
}

async function api(baseUrl, method, endpoint, { body, cookie, csrf, headers = {} } = {}) {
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Stage 10.15: share links (F4)", () => {
  let enabled;
  let disabled;

  before(async () => {
    enabled = await bootstrapService(fs.mkdtempSync(path.join(os.tmpdir(), "rosd-share-enabled-")), {
      shareLinks: true,
    });
    disabled = await bootstrapService(fs.mkdtempSync(path.join(os.tmpdir(), "rosd-share-disabled-")), {});
  });

  after(() => {
    enabled?.server?.closeAllConnections?.();
    enabled?.server?.close();
    disabled?.server?.closeAllConnections?.();
    disabled?.server?.close();
    enabled?.logger?.close();
    disabled?.logger?.close();
  });

  it("provisions alice and writes a file she may read", async () => {
    const roots = await api(enabled.baseUrl, "GET", "/files/roots", {
      cookie: enabled.cookie,
    });
    assert.equal(roots.status, 200);
    assert.ok(roots.body.roots.find((r) => r.id === "home-alice"));

    const res = await api(enabled.baseUrl, "PUT", "/files/file?root=home-alice&path=shared.txt", {
      cookie: enabled.cookie,
      csrf: enabled.csrf,
      body: { content: "share me", createOnly: false },
    });
    assert.equal(res.status, 200);
  });

  it("creates a password-protected share link", async () => {
    const res = await api(enabled.baseUrl, "POST", "/files/share", {
      cookie: enabled.cookie,
      csrf: enabled.csrf,
      body: { root: "home-alice", path: "shared.txt", password: "p4ssw0rd" },
    });
    assert.equal(res.status, 200);
    assert.ok(TOKEN_HEX.test(res.body.token), `token must be 24 random bytes as hex, got ${res.body.token}`);
    assert.ok(res.body.expiresAt);
    assert.equal(res.body.passwordProtected, true);
    enabled.token = res.body.token;
  });

  it("creates an unprotected share link", async () => {
    const res = await api(enabled.baseUrl, "POST", "/files/share", {
      cookie: enabled.cookie,
      csrf: enabled.csrf,
      body: { root: "home-alice", path: "shared.txt" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.passwordProtected, false);
    enabled.tokenUnprotected = res.body.token;
  });

  it("resolves a share link without a session", async () => {
    const res = await api(enabled.baseUrl, "GET", `/files/share/${enabled.token}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.root, "home-alice");
    assert.equal(res.body.path, "shared.txt");
    assert.equal(res.body.passwordProtected, true);
  });

  it("rejects a wrong share password", async () => {
    const res = await api(enabled.baseUrl, "POST", `/files/share/${enabled.token}/verify`, {
      body: { password: "wrong" },
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "permission_denied");
    assert.equal(res.body.error.reason, "share_password_mismatch");
  });

  it("accepts the correct share password", async () => {
    const res = await api(enabled.baseUrl, "POST", `/files/share/${enabled.token}/verify`, {
      body: { password: "p4ssw0rd" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.root, "home-alice");
    assert.equal(res.body.path, "shared.txt");
  });

  it("verifies an unprotected link without a password", async () => {
    const resolveRes = await api(enabled.baseUrl, "GET", `/files/share/${enabled.tokenUnprotected}`);
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.body.passwordProtected, false);

    const verifyRes = await api(enabled.baseUrl, "POST", `/files/share/${enabled.tokenUnprotected}/verify`, {
      body: {},
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.root, "home-alice");
  });

  it("returns 404 for an unknown share token", async () => {
    const res = await api(enabled.baseUrl, "GET", "/files/share/00000000000000000000000000000000000000000000000000000000");
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, "not_found");
    assert.equal(res.body.error.reason, "unknown_share");
  });

  it("expires a share link shortly after creation", async () => {
    const res = await api(enabled.baseUrl, "POST", "/files/share", {
      cookie: enabled.cookie,
      csrf: enabled.csrf,
      body: { root: "home-alice", path: "shared.txt", expiresInMs: 1 },
    });
    assert.equal(res.status, 200);
    const shortLived = res.body.token;

    await sleep(30);

    const gone = await api(enabled.baseUrl, "GET", `/files/share/${shortLived}`);
    assert.equal(gone.status, 410);
    assert.equal(gone.body.error.code, "gone");
    assert.equal(gone.body.error.reason, "share_expired");
  });

  it("does not register share-link routes when shareLinks is disabled", async () => {
    const res = await api(disabled.baseUrl, "POST", "/files/share", {
      cookie: disabled.cookie,
      csrf: disabled.csrf,
      body: { root: "home-alice", path: "shared.txt" },
    });
    assert.equal(res.status, 404);
  });
});
