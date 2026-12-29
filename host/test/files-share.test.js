import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { Writable } from "node:stream";
import { createStorage } from "../storage.js";
import { createGrantStore } from "../grants.js";
import { ensureCredentialsFile } from "../auth.js";
import { validateConfig } from "../config.js";
import { createAuditStream } from "../audit.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";
import { shareRoutes } from "../files-share.js";

const ORIGIN = "http://localhost:8000";

let enabledStateDir, enabledServer, enabledBaseUrl, enabledLogger;
let disabledStateDir, disabledServer, disabledBaseUrl, disabledLogger;

let aliceCookie, aliceCsrf;
let bobCookie, bobCsrf;

function makeConfig(stateDir, shareLinks, storageRoots = []) {
  return validateConfig({
    host: "127.0.0.1",
    port: 0,
    allowedOrigins: [ORIGIN],
    logLevel: "error",
    stateDir,
    storageRoots,
    session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
    limits: { maxRequestBytes: 8388608, maxResponseBytes: 8388608, ratePerMinute: 600 },
    shareLinks,
    shareLinkMaxDays: 30,
  });
}

async function startServer(shareLinks, options = {}) {
  const dir = options.stateDir || fs.mkdtempSync(path.join(os.tmpdir(), `ros-share-c2-${shareLinks ? "on" : "off"}-`));
  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const logger = createLogger({ level: "error", stream: discard });
  const audit = createAuditStream({ stateDir: dir, logger });

  const bootstrap = ensureCredentialsFile(dir, { logger });
  let credentials;
  if (bootstrap.created) {
    credentials = bootstrap.users[0];
    credentials.password = bootstrap.password;
    credentials.permissions.push("users.manage", "system.admin", "storage.read", "storage.write", "storage.list", "grants.read", "grants.write");
    fs.writeFileSync(
      path.join(dir, "credentials.json"),
      JSON.stringify({ users: [credentials] }, null, 2),
      { mode: 0o600 },
    );
  } else {
    // The credentials file already exists (e.g. a service restart): the password
    // was recorded on the previous run, so read it back instead of regenerating.
    const stored = JSON.parse(await fsPromises.readFile(path.join(dir, "credentials.json"), "utf8"));
    credentials = stored.users[0];
  }

  const config = makeConfig(dir, shareLinks, options.storageRoots);
  const created = createService({ config, logger, audit });
  const server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { stateDir: dir, server, baseUrl, logger, audit, bootstrapPassword: bootstrap.password };
}

async function stopServer({ server, stateDir, logger, remove = true }) {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (remove && stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
}

async function login(baseUrl, name, password, cookie, csrf) {
  const reqHeaders = { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie || "" };
  if (csrf) reqHeaders["X-CSRF-Token"] = csrf;
  const res = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify({ username: name, password }),
  });
  assert.equal(res.status, 200, `login ${name}: ${res.status}`);
  const body = await res.json();
  const c = (res.headers.get("set-cookie") ?? "").split(";")[0];
  return { cookie: c, csrf: body.csrfToken };
}

async function provisionAndLogin(baseUrl, adminCookie, adminCsrf, name, password) {
  const create = await api(baseUrl, adminCookie, adminCsrf, "POST", "/users", {
    name, password, roles: ["user"],
  });
  assert.ok(create.status === 201 || create.status === 409, `provision ${name}: ${create.status}`);
  return login(baseUrl, name, password);
}

function api(baseUrl, cookie, csrf, method, endpoint, body) {
  const reqHeaders = { Origin: ORIGIN, Cookie: cookie };
  if (csrf) reqHeaders["X-CSRF-Token"] = csrf;
  let payload = undefined;
  if (body !== undefined) {
    reqHeaders["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  return fetch(`${baseUrl}/api/v1${endpoint}`, { method, headers: reqHeaders, body: payload }).then(async (res) => {
    let out = null;
    const ct = res.headers.get("content-type") ?? "";
    out = ct.includes("application/json") ? await res.json().catch(() => null) : await res.text().catch(() => null);
    return { status: res.status, headers: res.headers, body: out };
  });
}

function fetchJson(baseUrl, pathname, { method = "GET", headers = {}, body } = {}) {
  const reqHeaders = { Origin: ORIGIN, ...headers };
  let payload = undefined;
  if (body !== undefined) {
    reqHeaders["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  return fetch(`${baseUrl}${pathname}`, { method, headers: reqHeaders, body: payload }).then(async (res) => {
    let out = null;
    const ct = res.headers.get("content-type") ?? "";
    out = ct.includes("application/json") ? await res.json().catch(() => null) : await res.text().catch(() => null);
    return { status: res.status, headers: res.headers, body: out };
  });
}

async function readShares(stateDir) {
  try {
    return JSON.parse(await fsPromises.readFile(path.join(stateDir, "shares.json"), "utf8"));
  } catch {
    return null;
  }
}

describe("files-share (C2): ticket-based public share access", () => {

  before(async () => {
    const enabled = await startServer(true);
    enabledStateDir = enabled.stateDir; enabledServer = enabled.server; enabledBaseUrl = enabled.baseUrl; enabledLogger = enabled.logger;
    const enabledServerBootstrapPassword = enabled.bootstrapPassword;

    const disabled = await startServer(false);
    disabledStateDir = disabled.stateDir; disabledServer = disabled.server; disabledBaseUrl = disabled.baseUrl; disabledLogger = disabled.logger;

    const admin = await login(enabledBaseUrl, "admin", enabledServerBootstrapPassword);
    const adminCookie = admin.cookie;
    const adminCsrf = admin.csrf;

    const alice = await provisionAndLogin(enabledBaseUrl, adminCookie, adminCsrf, "alice", "password-for-alice-1234");
    aliceCookie = alice.cookie; aliceCsrf = alice.csrf;
    const bob = await provisionAndLogin(enabledBaseUrl, adminCookie, adminCsrf, "bob", "password-for-bob-1234");
    bobCookie = bob.cookie; bobCsrf = bob.csrf;

    await api(enabledBaseUrl, aliceCookie, aliceCsrf, "PUT", "/files/file?root=home-alice&path=hello.txt", {
      content: "Hello, rOS Files app!", createOnly: false,
    });
  });

  after(async () => {
    await stopServer({ server: enabledServer, stateDir: enabledStateDir, logger: enabledLogger });
    await stopServer({ server: disabledServer, stateDir: disabledStateDir, logger: disabledLogger });
  });

  describe("shareLinks flag off -> every share route returns 404", () => {
    it("returns 404 for create, list, revoke, info, unlock and content", async () => {
      const create = await api(disabledBaseUrl, bobCookie, bobCsrf, "POST", "/files/shares", { root: "home-bob", path: "x.txt" });
      assert.equal(create.status, 404);
      const list = await api(disabledBaseUrl, bobCookie, bobCsrf, "GET", "/files/shares");
      assert.equal(list.status, 404);
      const revoke = await api(disabledBaseUrl, bobCookie, bobCsrf, "DELETE", "/files/shares/whatever");
      assert.equal(revoke.status, 404);
      const info = await fetchJson(disabledBaseUrl, "/s/whatever");
      assert.equal(info.status, 404);
      const unlock = await fetchJson(disabledBaseUrl, "/s/whatever/unlock", { method: "POST", body: { password: "p" } });
      assert.equal(unlock.status, 404);
      const content = await fetchJson(disabledBaseUrl, "/s/whatever/content");
      assert.equal(content.status, 404);
      const oldCreate = await api(disabledBaseUrl, bobCookie, bobCsrf, "POST", "/files/share", { root: "home-bob", path: "x.txt" });
      assert.equal(oldCreate.status, 404);
    });
  });

  describe("shareLinks flag on", () => {
    it("creates a share link and returns the bearer token once", async () => {
      const res = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", { root: "home-alice", path: "hello.txt" });
      assert.equal(res.status, 200);
      assert.ok(res.body.share);
      assert.equal(typeof res.body.share.token, "string");
      assert.ok(res.body.share.token.length >= 40, `token too short: ${res.body.share.token.length}`);
      assert.equal(res.body.share.passwordProtected, false);
      assert.ok(typeof res.body.share.expiresAt === "string");

      const stored = await readShares(enabledStateDir);
      assert.ok(Array.isArray(stored) && stored.length === 1);
      const text = JSON.stringify(stored);
      assert.ok(!text.includes(res.body.share.token), "plaintext token must not be persisted");
      const expectedHash = crypto.createHash("sha256").update(res.body.share.token).digest("hex");
      assert.equal(stored[0].tokenHash, expectedHash);
      assert.equal(stored[0].rootId, "home-alice");
      assert.equal(stored[0].relativePath, "hello.txt");
      assert.equal(stored[0].createdBy, "alice");
    });

    it("lists shares without exposing tokens", async () => {
      const res = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "GET", "/files/shares");
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.body.shares));
      const text = JSON.stringify(res.body.shares);
      assert.ok(!text.includes("token"), "list must not contain raw tokens");
      assert.ok(!text.includes("tokenHash"), "list must not contain token hashes");
      const entry = res.body.shares.find((s) => s.rootId === "home-alice" && s.relativePath === "hello.txt");
      assert.ok(entry, "created share is listed");
      assert.ok(entry.id);
      assert.equal(entry.passwordProtected, false);
    });

    it("refuses a password below the minimum length", async () => {
      const res = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "hello.txt", password: "short",
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "invalid_input");
      assert.equal(res.body.error.reason, "share_password_too_short");
    });

    it("refuses expiresInDays above the configured maximum and does not clamp", async () => {
      const res = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "hello.txt", expiresInDays: 999,
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.reason, "share_expires_invalid");
      const stored = await readShares(enabledStateDir);
      assert.equal(stored.length, 1, "refused creation must not persist a share");
    });

    it("accepts expiresInDays within the limit and defaults to shareLinkMaxDays", async () => {
      const limited = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "docs/notes.txt", expiresInDays: 5,
      });
      assert.equal(limited.status, 200);
      const limitedAt = new Date(limited.body.share.expiresAt).getTime();
      assert.ok(limitedAt - Date.now() >= 5 * 24 * 60 * 60 * 1000 - 1000);
      assert.ok(limitedAt - Date.now() <= 5 * 24 * 60 * 60 * 1000 + 1000);

      const defaults = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "docs/plain.txt",
      });
      assert.equal(defaults.status, 200);
      const defaultAt = new Date(defaults.body.share.expiresAt).getTime();
      assert.ok(defaultAt - Date.now() >= 30 * 24 * 60 * 60 * 1000 - 2000);
      assert.ok(defaultAt - Date.now() <= 30 * 24 * 60 * 60 * 1000 + 2000);
    });

    it("public info route returns metadata only and never root id or host path", async () => {
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", { root: "home-alice", path: "hello.txt" });
      assert.equal(create.status, 200);
      const token = create.body.share.token;

      const info = await fetchJson(enabledBaseUrl, `/s/${token}`);
      assert.equal(info.status, 200);
      assert.equal(info.body.name, "hello.txt");
      assert.equal(info.body.kind, "file");
      assert.equal(info.body.size, "Hello, rOS Files app!".length);
      assert.equal(info.body.passwordRequired, false);
      assert.ok(typeof info.body.expiresAt === "string");
      for (const key of ["root", "path", "rootId", "relativePath"]) {
        assert.ok(!Object.prototype.hasOwnProperty.call(info.body, key), `info must not expose ${key}`);
      }
    });

    it("returns 404 for an unknown share token", async () => {
      const info = await fetchJson(enabledBaseUrl, "/s/does-not-exist-token");
      assert.equal(info.status, 404);
    });

    it("returns 410 for an expired share and purges it", async () => {
      const token = "planted-expired-token";
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      await fsPromises.writeFile(path.join(enabledStateDir, "shares.json"), JSON.stringify([{
        id: "planted-expired",
        tokenHash,
        rootId: "home-alice",
        relativePath: "hello.txt",
        passwordHash: null,
        createdAt: Date.now() - 200000,
        expiresAt: Date.now() - 1000,
        createdBy: "alice",
      }]), "utf8");

      const info = await fetchJson(enabledBaseUrl, `/s/${token}`);
      assert.equal(info.status, 410);
      const stored = await readShares(enabledStateDir);
      assert.equal(stored.length, 0, "expired share must be purged on access");
    });

    it("rate limits failed unlock attempts (10 per token per minute, then 429)", async () => {
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "hello.txt", password: "correct-password-1234",
      });
      assert.equal(create.status, 200);
      const token = create.body.share.token;
      const unlock = (pw) => fetchJson(enabledBaseUrl, `/s/${token}/unlock`, { method: "POST", body: { password: pw } });

      const other = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "hello.txt", password: "other-password-12345",
      });
      assert.equal(other.status, 200);

      for (let i = 0; i < 10; i += 1) {
        const res = await unlock("wrong-password");
        assert.equal(res.status, 403, `attempt ${i + 1} expected 403`);
        assert.equal(res.body.error.reason, "share_password_mismatch");
      }
      const limited = await unlock("still-wrong");
      assert.equal(limited.status, 429, "11th failure expected 429");
      assert.ok(limited.headers.get("retry-after"), "429 must include Retry-After");

      const otherRes = await fetchJson(enabledBaseUrl, `/s/${other.body.share.token}/unlock`, {
        method: "POST", body: { password: "wrong" },
      });
      assert.equal(otherRes.status, 403);

      const correctWhileLimited = await unlock("correct-password-1234");
      assert.equal(correctWhileLimited.status, 429);
    });

    it("unlocks with the correct password and issues a memory-only ticket", async () => {
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "hello.txt", password: "correct-password-1234",
      });
      assert.equal(create.status, 200);
      const token = create.body.share.token;

      const res = await fetchJson(enabledBaseUrl, `/s/${token}/unlock`, {
        method: "POST", body: { password: "correct-password-1234" },
      });
      assert.equal(res.status, 200);
      assert.equal(typeof res.body.ticket, "string");
      assert.ok(res.body.ticket.length >= 20);
      assert.ok(typeof res.body.expiresAt === "string");

      const cross = await fetchJson(enabledBaseUrl, `/s/${token}/content`, {
        headers: { Authorization: "Bearer wrong-ticket-from-another-token" },
      });
      assert.equal(cross.status, 403);
    });

    it("content route requires a valid ticket bound to the token", async () => {
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", { root: "home-alice", path: "hello.txt" });
      assert.equal(create.status, 200);
      const token = create.body.share.token;

      const noTicket = await fetchJson(enabledBaseUrl, `/s/${token}/content`);
      assert.equal(noTicket.status, 401);

      const wrongTicket = await fetchJson(enabledBaseUrl, `/s/${token}/content`, {
        headers: { Authorization: "Bearer not-a-real-ticket" },
      });
      assert.equal(wrongTicket.status, 403);
    });

    it("streams the shared file's exact bytes as a download", async () => {
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "hello.txt", password: "correct-password-1234",
      });
      assert.equal(create.status, 200);
      const token = create.body.share.token;

      const unlock = await fetchJson(enabledBaseUrl, `/s/${token}/unlock`, {
        method: "POST", body: { password: "correct-password-1234" },
      });
      assert.equal(unlock.status, 200);
      const ticket = unlock.body.ticket;

      const content = await fetchJson(enabledBaseUrl, `/s/${token}/content`, {
        headers: { Authorization: `Bearer ${ticket}` },
      });
      assert.equal(content.status, 200);
      assert.equal(content.body, "Hello, rOS Files app!");
      const disposition = String(content.headers.get("content-disposition") ?? "");
      assert.ok(disposition.startsWith("attachment"), `expected attachment disposition, got: ${disposition}`);
      assert.equal(content.headers.get("x-content-type-options"), "nosniff");
    });

    it("supports Range requests and returns 416 for unsatisfiable ranges", async () => {
      const size = 2 * 1024 * 1024;
      await api(enabledBaseUrl, aliceCookie, aliceCsrf, "PUT", "/files/file?root=home-alice&path=range.bin", {
        content: "A".repeat(size), createOnly: false,
      });
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "range.bin",
      });
      assert.equal(create.status, 200);
      const token = create.body.share.token;
      const unlock = await fetchJson(enabledBaseUrl, `/s/${token}/unlock`, {
        method: "POST", body: { password: undefined },
      });
      assert.equal(unlock.status, 200);
      const ticket = unlock.body.ticket;

      const first = await fetchJson(enabledBaseUrl, `/s/${token}/content`, {
        headers: { Authorization: `Bearer ${ticket}`, Range: "bytes=0-1048575" },
      });
      assert.equal(first.status, 206);
      assert.equal(first.body, "A".repeat(1024 * 1024));
      assert.equal(first.headers.get("content-range"), "bytes 0-1048575/2097152");
      assert.equal(first.headers.get("accept-ranges"), "bytes");

      const over = await fetchJson(enabledBaseUrl, `/s/${token}/content`, {
        headers: { Authorization: `Bearer ${ticket}`, Range: "bytes=5000000-6000000" },
      });
      assert.equal(over.status, 416);
      assert.equal(over.headers.get("content-range"), "bytes */2097152");
    });

    it("lists a shared folder with a ticket and refuses without one", async () => {
      await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/mkdir?root=home-alice", { path: "shared-folder" });
      await api(enabledBaseUrl, aliceCookie, aliceCsrf, "PUT", "/files/file?root=home-alice&path=shared-folder/inner.txt", {
        content: "inner", createOnly: false,
      });
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "shared-folder",
      });
      assert.equal(create.status, 200);
      const token = create.body.share.token;
      const unlock = await fetchJson(enabledBaseUrl, `/s/${token}/unlock`, { method: "POST", body: { password: undefined } });
      assert.equal(unlock.status, 200);
      const ticket = unlock.body.ticket;

      const listed = await fetchJson(enabledBaseUrl, `/s/${token}/list`, { headers: { Authorization: `Bearer ${ticket}` } });
      assert.equal(listed.status, 200);
      assert.ok(Array.isArray(listed.body.entries));
      assert.ok(listed.body.entries.some((e) => e.name === "inner.txt" && e.kind === "file"));

      const noTicket = await fetchJson(enabledBaseUrl, `/s/${token}/list`);
      assert.equal(noTicket.status, 401);

      // Listing a file share is not supported: the target is not a directory.
      const fileShare = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "hello.txt",
      });
      assert.equal(fileShare.status, 200);
      const fileUnlock = await fetchJson(enabledBaseUrl, `/s/${fileShare.body.share.token}/unlock`, {
        method: "POST", body: { password: undefined },
      });
      assert.equal(fileUnlock.status, 200);
      const fileTicket = fileUnlock.body.ticket;
      const fileList = await fetchJson(enabledBaseUrl, `/s/${fileShare.body.share.token}/list`, {
        headers: { Authorization: `Bearer ${fileTicket}` },
      });
      assert.equal(fileList.status, 400);
    });

    it("revoking a share makes it return 404", async () => {
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", { root: "home-alice", path: "hello.txt" });
      assert.equal(create.status, 200);
      const { id, token } = create.body.share;

      const revoke = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "DELETE", `/files/shares/${id}`);
      assert.equal(revoke.status, 200);
      assert.equal(revoke.body.revoked, true);

      const info = await fetchJson(enabledBaseUrl, `/s/${token}`);
      assert.equal(info.status, 404);

      const list = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "GET", "/files/shares");
      assert.ok(!list.body.shares.some((s) => s.id === id));
    });

    it("lets the owner revoke but refuses a non-owner", async () => {
      const aliceCreate = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", { root: "home-alice", path: "hello.txt" });
      assert.equal(aliceCreate.status, 200);
      const id = aliceCreate.body.share.id;

      const bobRevoke = await api(enabledBaseUrl, bobCookie, bobCsrf, "DELETE", `/files/shares/${id}`);
      assert.equal(bobRevoke.status, 403);

      const aliceRevoke = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "DELETE", `/files/shares/${id}`);
      assert.equal(aliceRevoke.status, 200);
    });

    it("refuses a non-owner creating a share on another user's root", async () => {
      const res = await api(enabledBaseUrl, bobCookie, bobCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "hello.txt",
      });
      assert.equal(res.status, 403);
    });

    it("refuses path traversal in share targets", async () => {
      const res = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", {
        root: "home-alice", path: "../../../etc/passwd",
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.reason, "path_traversal");
    });

    it("does not follow symlinks for shared targets", async () => {
      const root = path.join(os.tmpdir(), `ros-share-c2-symlink-${crypto.randomBytes(6).toString("hex")}`);
      await fsPromises.mkdir(root, { recursive: true });
      await fsPromises.writeFile(path.join(root, "real.txt"), "real content");
      await fsPromises.symlink("/etc/hostname", path.join(root, "outside.txt"));

      const storage = createStorage({ roots: [{ id: "home-alice", path: root, readOnly: false, kind: "user", owner: "alice" }] });
      const grants = createGrantStore({
        stateDir: path.join(root, "grants"),
        roots: [{ id: "home-alice", path: root, readOnly: false, kind: "user", owner: "alice" }],
      });
      grants.create({
        subject: { type: "user", id: "alice" },
        object: { rootId: "home-alice", path: "" },
        actions: ["read", "list"],
        mode: "read-write",
        actor: "test",
      });
      const service = await createShareServiceForTest(root, storage, grants);
      const routes = shareRoutes({ shareLinks: service });
      const infoRoute = routes.find((r) => r.method === "GET" && r.path === "/s/{token}");

      const created = await service.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "outside.txt" });
      assert.ok(created.ok);
      const info = await infoRoute.handler({ params: { token: created.body.share.token }, headers: {} });
      assert.equal(info.status, 403, "symlinked target must not be resolvable through a share");
    });

    it("survives a service restart with no raw token in storage", async () => {
      const create = await api(enabledBaseUrl, aliceCookie, aliceCsrf, "POST", "/files/shares", { root: "home-alice", path: "hello.txt" });
      assert.equal(create.status, 200);
      const token = create.body.share.token;

      const aliceRoot = path.join(enabledStateDir, "storage", "users", "alice");
      const restarted = await startServer(true, {
        stateDir: enabledStateDir,
        storageRoots: [{ id: "home-alice", path: aliceRoot, readOnly: false, kind: "user", owner: "alice" }],
      });
      try {
        const info = await fetchJson(restarted.baseUrl, `/s/${token}`);
        assert.equal(info.status, 200);
        assert.equal(info.body.name, "hello.txt");
        assert.equal(info.body.kind, "file");
      } finally {
        await stopServer({ server: restarted.server, stateDir: restarted.stateDir, logger: restarted.logger, remove: false });
      }

      const stored = await readShares(enabledStateDir);
      assert.ok(stored.some((s) => s.tokenHash === crypto.createHash("sha256").update(token).digest("hex")));
      const text = JSON.stringify(stored);
      assert.ok(!text.includes(token), "raw token must not survive in storage");
    });

    it("enforces the 100 live links per user cap", async () => {
      // Bob has no live shares yet, so the count starts from zero.
      for (let i = 0; i < 101; i += 1) {
        const res = await api(enabledBaseUrl, bobCookie, bobCsrf, "POST", "/files/shares", {
          root: "home-bob", path: `cap-test-${i}.txt`,
        });
        if (i < 100) {
          assert.equal(res.status, 200, `create ${i} expected 200`);
        } else {
          assert.equal(res.status, 409, "101st share expected 409");
          assert.equal(res.body.error.reason, "share_limit_reached");
        }
      }
    });
  });

});

/** Build a share service at a known state directory for service-level tests. */
async function createShareServiceForTest(stateDir, storage, grants) {
  // Dynamically imported (ESM) so the integration tests above can use the HTTP server instead.
  const { createShareService } = await import("../files-share.js");
  return createShareService({
    stateDir,
    storage,
    grants,
    appIdentity: null,
    users: { hasUser: () => true },
    audit: null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    config: { shareLinkMaxDays: 30 },
  });
}
