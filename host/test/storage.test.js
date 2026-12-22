/**
 * Stage 3 tests: storage broker and permission model.
 *
 * These checks are deliberately adversarial. They cover path traversal, symlink
 * escapes, races between the check and the operation, unusual path encodings, nested
 * grant scopes, revocation, and the separation of system, user and application data.
 *
 * Built-in node:test only - the service has no npm dependencies.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { API_PREFIX } from "../api.js";
import { ensureCredentialsFile } from "../auth.js";
import { validateConfig } from "../config.js";
import { createGrantStore } from "../grants.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";
import { canonicalisePath, createStorage } from "../storage.js";

const ORIGIN = "http://localhost:8000";

let workspace;
let rootDir;
let userDir;
let outsideDir;
let stateDir;
let baseUrl;
let server;
let logger;
let credentials;

before(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage3-"));
  rootDir = path.join(workspace, "root");
  userDir = path.join(rootDir, "user");
  outsideDir = path.join(workspace, "outside");
  stateDir = path.join(workspace, "state");
  fs.mkdirSync(userDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, "note.txt"), "hello");
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "secret");

  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });

  const bootstrap = ensureCredentialsFile(stateDir, { logger });
  credentials = bootstrap.users[0];
  credentials.password = bootstrap.password;

  const config = validateConfig({
    host: "127.0.0.1",
    port: 0,
    allowedOrigins: [ORIGIN],
    logLevel: "error",
    stateDir,
    storageRoots: [
      { id: "user", path: userDir, kind: "user", owner: "admin" },
      { id: "system", path: path.join(workspace, "system"), kind: "system" },
    ],
    session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
    limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
  });
  fs.mkdirSync(path.join(workspace, "system"), { recursive: true });

  const created = createService({ config, logger });
  server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
});

async function login(username, password) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { response, body, cookie };
}

describe("path canonicalisation", () => {
  it("rejects traversal segments", () => {
    assert.deepEqual(canonicalisePath("../etc/passwd"), { ok: false, reason: "path_traversal" });
    assert.deepEqual(canonicalisePath("a/../../b"), { ok: false, reason: "path_traversal" });
    assert.deepEqual(canonicalisePath("a/.."), { ok: false, reason: "path_traversal" });
  });

  it("rejects absolute paths", () => {
    assert.deepEqual(canonicalisePath("/etc/passwd"), { ok: false, reason: "absolute_path" });
  });

  it("rejects control characters and backslashes", () => {
    assert.equal(canonicalisePath("a\u0000b").ok, false);
    assert.equal(canonicalisePath("a\\b").ok, false);
    assert.equal(canonicalisePath("a\nb").ok, false);
  });

  it("treats percent-encoded traversal as a literal name", () => {
    const result = canonicalisePath("%2e%2e/%2e%2e/etc/passwd");
    assert.equal(result.ok, true);
    assert.equal(result.relative, "%2e%2e/%2e%2e/etc/passwd");
  });

  it("normalises redundant separators and dot segments", () => {
    const result = canonicalisePath("./a//b/./c");
    assert.equal(result.ok, true);
    assert.equal(result.relative, "a/b/c");
  });

  it("rejects excessively deep paths", () => {
    const deep = Array.from({ length: 40 }, () => "d").join("/");
    assert.equal(canonicalisePath(deep).reason, "path_too_deep");
  });

  it("rejects a non-string path", () => {
    assert.equal(canonicalisePath(null).ok, false);
    assert.equal(canonicalisePath(42).ok, false);
  });
});

describe("storage broker", () => {
  const storage = createStorage({
    roots: [
      { id: "user", path: userDir, kind: "user", owner: "admin", readOnly: false },
      { id: "ro", path: path.join(workspace, "ro"), kind: "user", owner: "admin", readOnly: true },
    ],
  });

  before(() => {
    fs.mkdirSync(path.join(workspace, "ro"), { recursive: true });
  });

  it("lists a directory inside the root", async () => {
    const result = await storage.list("user", "");
    assert.equal(result.ok, true);
    assert.ok(result.entries.some((entry) => entry.name === "note.txt" && entry.type === "file"));
  });

  it("reads a file inside the root", async () => {
    const result = await storage.readText("user", "note.txt");
    assert.equal(result.ok, true);
    assert.equal(result.content, "hello");
  });

  it("refuses to traverse out of the root", async () => {
    const result = await storage.readText("user", "../outside/secret.txt");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_traversal");
  });

  it("refuses a symlink that points outside the root", async () => {
    const link = path.join(userDir, "escape");
    fs.symlinkSync(outsideDir, link);
    try {
      // The final component is a symlink, so it is never followed.
      const listed = await storage.list("user", "escape");
      assert.equal(listed.ok, false);
      assert.equal(listed.reason, "symlink_not_allowed");

      // A symlinked directory in the middle of a path is refused as an escape.
      const read = await storage.readText("user", "escape/secret.txt");
      assert.equal(read.ok, false);
      assert.equal(read.reason, "symlink_escape");
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("refuses to write through a symlink", async () => {
    const link = path.join(userDir, "link.txt");
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), link);
    try {
      const result = await storage.writeText("user", "link.txt", "overwritten");
      assert.equal(result.ok, false);
      assert.equal(result.reason, "symlink_not_allowed");
      assert.equal(fs.readFileSync(path.join(outsideDir, "secret.txt"), "utf8"), "secret");
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("refuses to delete a symlink", async () => {
    const link = path.join(userDir, "victim");
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), link);
    try {
      const result = await storage.remove("user", "victim");
      assert.equal(result.ok, false);
      assert.equal(result.reason, "symlink_not_allowed");
      assert.ok(fs.existsSync(path.join(outsideDir, "secret.txt")));
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("container symlink non-following (Stage 10.18)", async () => {
    // Simulate a container scenario: a symlink is mounted into the root's
    // filesystem pointing at a host path outside the root. The storage broker
    // must never follow it, even when the symlink name looks innocuous.
    const link = path.join(userDir, "container-mount");
    fs.symlinkSync(outsideDir, link);
    try {
      // Listing through the symlink must be refused.
      const listed = await storage.list("user", "container-mount");
      assert.equal(listed.ok, false);
      assert.equal(listed.reason, "symlink_not_allowed");

      // Reading a file through the symlink must be refused.
      const read = await storage.readText("user", "container-mount/secret.txt");
      assert.equal(read.ok, false);
      assert.equal(read.reason, "symlink_escape");

      // Writing through the symlinked directory must be refused as an escape.
      const write = await storage.writeText("user", "container-mount/evil.txt", "pwned");
      assert.equal(write.ok, false);
      assert.equal(write.reason, "symlink_escape");

      // The outside file must be untouched.
      assert.equal(fs.readFileSync(path.join(outsideDir, "secret.txt"), "utf8"), "secret");
      assert.ok(!fs.existsSync(path.join(outsideDir, "evil.txt")));
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("refuses to write into a read-only root", async () => {
    const result = await storage.writeText("ro", "x.txt", "nope");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "root_read_only");
  });

  it("writes and deletes a file inside a writable root", async () => {
    fs.mkdirSync(path.join(userDir, "sub"), { recursive: true });
    const written = await storage.writeText("user", "sub/file.txt", "content");
    assert.equal(written.ok, true);
    assert.equal(fs.readFileSync(path.join(userDir, "sub", "file.txt"), "utf8"), "content");

    const removed = await storage.remove("user", "sub/file.txt");
    assert.equal(removed.ok, true);
    assert.equal(fs.existsSync(path.join(userDir, "sub", "file.txt")), false);
  });

  it("does not create a file twice when createOnly is set", async () => {
    await storage.writeText("user", "once.txt", "first");
    const second = await storage.writeText("user", "once.txt", "second", { createOnly: true });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "already_exists");
    assert.equal(fs.readFileSync(path.join(userDir, "once.txt"), "utf8"), "first");
  });

  it("reports an unknown root", async () => {
    const result = await storage.list("nope", "");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_root");
  });
});

describe("grant store", () => {
  let grantStateDir;
  let grants;

  before(() => {
    grantStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-grants-"));
    grants = createGrantStore({
      stateDir: grantStateDir,
      roots: [
        { id: "user", path: userDir, kind: "user", owner: "admin" },
        { id: "app", path: path.join(workspace, "appdata"), kind: "app", owner: "demo-app" },
        { id: "system", path: path.join(workspace, "system"), kind: "system" },
        { id: "scoped", path: userDir, kind: "user", owner: "admin" },
        { id: "revocable", path: userDir, kind: "user", owner: "admin" },
        { id: "twice", path: userDir, kind: "user", owner: "admin" },
      ],
    });
  });

  after(() => {
    fs.rmSync(grantStateDir, { recursive: true, force: true });
  });

  it("denies by default when no grant exists", () => {
    const decision = grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "user", action: "read" });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "no_grant");
  });

  it("allows a granted action and refuses the others", () => {
    const created = grants.create({
      subject: { type: "user", id: "admin" },
      object: { rootId: "user" },
      actions: ["read", "list"],
      mode: "read-only",
    });
    assert.equal(created.ok, true);

    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "user", action: "read" }).allowed,
      true,
    );
    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "user", action: "write" }).allowed,
      false,
    );
  });

  it("refuses a write grant that is declared read-only", () => {
    const created = grants.create({
      subject: { type: "user", id: "admin" },
      object: { rootId: "user" },
      actions: ["write"],
      mode: "read-only",
    });
    assert.equal(created.ok, false);
    assert.equal(created.reason, "write_requires_read_write_mode");
  });

  it("refuses a write grant on a read-only root", () => {
    const created = grants.create({
      subject: { type: "user", id: "admin" },
      object: { rootId: "system" },
      actions: ["write"],
      mode: "read-write",
    });
    assert.equal(created.ok, false);
    assert.equal(created.reason, "root_read_only");
  });

  it("refuses an unknown action, mode, root and subject", () => {
    const base = { subject: { type: "user", id: "admin" }, object: { rootId: "user" }, actions: ["read"], mode: "read-only" };
    assert.equal(grants.create({ ...base, actions: ["exec"] }).reason, "invalid_actions");
    assert.equal(grants.create({ ...base, mode: "root" }).reason, "invalid_mode");
    assert.equal(grants.create({ ...base, object: { rootId: "nope" } }).reason, "unknown_root");
    assert.equal(grants.create({ ...base, subject: { type: "robot", id: "x" } }).reason, "invalid_subject");
    assert.equal(grants.create({ ...base, actions: [] }).reason, "invalid_actions");
  });

  it("scopes a grant to a subdirectory", () => {
    const created = grants.create({
      subject: { type: "user", id: "admin" },
      object: { rootId: "scoped", path: "nested" },
      actions: ["read", "list"],
      mode: "read-only",
    });
    assert.equal(created.ok, true);
    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "scoped", relativePath: "nested/file", action: "read" }).allowed,
      true,
    );
    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "scoped", relativePath: "other/file", action: "read" }).allowed,
      false,
    );
    // A sibling directory with a shared prefix is not inside the scope.
    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "scoped", relativePath: "nested-other/file", action: "read" }).allowed,
      false,
    );
  });

  it("rejects a traversal path in a grant scope", () => {
    const created = grants.create({
      subject: { type: "user", id: "admin" },
      object: { rootId: "user", path: "../outside" },
      actions: ["read"],
      mode: "read-only",
    });
    assert.equal(created.ok, false);
    assert.equal(created.reason, "path_traversal");
  });

  it("keeps user, application and system data apart", () => {
    grants.create({
      subject: { type: "app", id: "demo-app" },
      object: { rootId: "app" },
      actions: ["read", "write"],
      mode: "read-write",
    });
    // The application cannot use a user root.
    assert.equal(
      grants.evaluate({ subject: { type: "app", id: "demo-app" }, rootId: "user", action: "read" }).reason,
      "wrong_owner",
    );
    // The user cannot use an application root.
    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "app", action: "read" }).reason,
      "wrong_owner",
    );
    // A system root is never writable.
    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "system", action: "write" }).reason,
      "root_read_only",
    );
  });

  it("stops honouring a revoked grant and keeps it in the history", () => {
    const created = grants.create({
      subject: { type: "user", id: "admin" },
      object: { rootId: "revocable", path: "revoked" },
      actions: ["read"],
      mode: "read-only",
    });
    assert.equal(created.ok, true);
    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "revocable", relativePath: "revoked/x", action: "read" }).allowed,
      true,
    );

    const revoked = grants.revoke({ id: created.grant.id, actor: "admin", reason: "test" });
    assert.equal(revoked.ok, true);
    assert.equal(
      grants.evaluate({ subject: { type: "user", id: "admin" }, rootId: "revocable", relativePath: "revoked/x", action: "read" }).allowed,
      false,
    );

    const history = grants.list({ includeRevoked: true });
    assert.ok(history.some((grant) => grant.id === created.grant.id && grant.revokedAt));
    assert.equal(grants.list({ includeRevoked: false }).some((grant) => grant.id === created.grant.id), false);
  });

  it("refuses to revoke a grant twice", () => {
    const created = grants.create({
      subject: { type: "user", id: "admin" },
      object: { rootId: "twice", path: "twice" },
      actions: ["read"],
      mode: "read-only",
    });
    assert.equal(grants.revoke({ id: created.grant.id }).ok, true);
    assert.equal(grants.revoke({ id: created.grant.id }).reason, "already_revoked");
  });

  it("writes the grant file with owner-only permissions", () => {
    const stat = fs.statSync(grants.file);
    assert.equal(stat.mode & 0o777, 0o600);
  });
});

describe("storage and grant API", () => {
  let cookie;
  let csrf;

  before(async () => {
    const session = await login(credentials.name, credentials.password);
    cookie = session.cookie;
    csrf = session.body.csrfToken;
  });

  it("refuses a storage request without a grant", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=user&path=`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.error.code, "permission_denied");
  });

  it("creates a grant and then lists a directory", async () => {
    const created = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({
        subject: { type: "user", id: "admin" },
        rootId: "user",
        actions: ["read", "list"],
        mode: "read-only",
      }),
    });
    assert.equal(created.status, 201);

    const listed = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=user&path=`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(listed.status, 200);
    const body = await listed.json();
    assert.ok(body.entries.some((entry) => entry.name === "note.txt"));
  });

  it("shows only the roots the caller has a grant for", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/roots`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.roots.some((root) => root.id === "user"));
    assert.equal(body.roots.some((root) => root.id === "system"), false);
  });

  it("reads a file through the api", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=user&path=note.txt`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.content, "hello");
  });

  it("refuses a traversal through the api", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=user&path=../outside/secret.txt`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, "invalid_input");
  });

  it("refuses a write when the grant is read-only", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=user&path=new.txt`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ content: "nope" }),
    });
    assert.equal(response.status, 403);
    assert.equal(fs.existsSync(path.join(userDir, "new.txt")), false);
  });

  it("allows a write after a read-write grant is created", async () => {
    const created = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({
        subject: { type: "user", id: "admin" },
        rootId: "user",
        actions: ["read", "list", "write"],
        mode: "read-write",
      }),
    });
    assert.equal(created.status, 201);

    const written = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=user&path=written.txt`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ content: "written by the test" }),
    });
    assert.equal(written.status, 200);
    assert.equal(fs.readFileSync(path.join(userDir, "written.txt"), "utf8"), "written by the test");
  });

  it("refuses the write again once the grant is revoked", async () => {
    const listed = await fetch(`${baseUrl}${API_PREFIX}/grants?subject=user:admin`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    const body = await listed.json();
    const grant = body.grants.find((entry) => entry.mode === "read-write" && !entry.revokedAt);
    assert.ok(grant);

    const revoked = await fetch(`${baseUrl}${API_PREFIX}/grants?id=${encodeURIComponent(grant.id)}`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ORIGIN, "X-CSRF-Token": csrf },
    });
    assert.equal(revoked.status, 200);

    const written = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=user&path=after-revoke.txt`, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ content: "should not be written" }),
    });
    assert.equal(written.status, 403);
    assert.equal(fs.existsSync(path.join(userDir, "after-revoke.txt")), false);
  });

  it("keeps a grant history that includes revoked grants", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    const body = await response.json();
    assert.ok(body.grants.length > 0);
    assert.ok(body.grants.some((grant) => grant.revokedAt));
  });

  it("registers an application identity and lists it", async () => {
    const created = await fetch(`${baseUrl}${API_PREFIX}/app-identities`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ id: "demo-app", label: "Demo" }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.app.id, "demo-app");
    assert.equal(createdBody.app.owner, "admin");

    const listed = await fetch(`${baseUrl}${API_PREFIX}/app-identities`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.ok(listedBody.apps.some((app) => app.id === "demo-app"));
  });

  it("keeps the identity registry separate from the Stage 4 application list", async () => {
    // /api/v1/apps is the Stage 4 application list now. The identity registry stays
    // on /api/v1/app-identities, and the two never answer for each other.
    const response = await fetch(`${baseUrl}${API_PREFIX}/apps`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.apps, []);

    const identities = await fetch(`${baseUrl}${API_PREFIX}/app-identities`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    const identitiesBody = await identities.json();
    assert.ok(identitiesBody.apps.some((app) => app.id === "demo-app"));
  });

  it("refuses a grant for an unknown application", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({
        subject: { type: "app", id: "not-registered" },
        rootId: "user",
        actions: ["read"],
        mode: "read-only",
      }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, "unknown_app");
  });

  it("refuses a grant for another user when the caller is not an administrator", async () => {
    const otherState = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage3-user-"));
    const { hashPassword } = await import("../auth.js");
    const { salt, hash } = hashPassword("other-password");
    fs.writeFileSync(
      path.join(otherState, "credentials.json"),
      JSON.stringify({ users: [{ name: "reader", salt, passwordHash: hash, permissions: ["storage.read", "storage.list", "grants.write"] }] }),
      { mode: 0o600 },
    );
    const config = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [ORIGIN],
      logLevel: "error",
      stateDir: otherState,
      storageRoots: [{ id: "user", path: userDir, kind: "user", owner: "reader" }],
      limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
    });
    const service = createService({ config, logger });
    await new Promise((resolve) => service.server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${service.server.address().port}`;

    const session = await fetch(`${url}${API_PREFIX}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ username: "reader", password: "other-password" }),
    });
    const readerCookie = (session.headers.get("set-cookie") ?? "").split(";")[0];
    const readerBody = await session.json();

    const response = await fetch(`${url}${API_PREFIX}/grants`, {
      method: "POST",
      headers: {
        Cookie: readerCookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": readerBody.csrfToken,
      },
      body: JSON.stringify({
        subject: { type: "user", id: "admin" },
        rootId: "user",
        actions: ["read"],
        mode: "read-only",
      }),
    });
    assert.equal(response.status, 403);
    const error = await response.json();
    assert.equal(error.error.code, "permission_denied");

    await new Promise((resolve) => service.server.close(resolve));
    fs.rmSync(otherState, { recursive: true, force: true });
  });

  it("records storage decisions in the audit stream", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/audit/events?limit=500`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    const body = await response.json();
    assert.ok(body.events.some((event) => event.action === "grant.create"));
    assert.ok(body.events.some((event) => event.action === "grant.revoke"));
    assert.ok(body.events.some((event) => event.action === "storage.read"));
  });

  it("matches the grant scope against the canonical path", async () => {
    // The grant above covers the whole "user" root. A path that only differs from the
    // canonical form by "." and doubled separators must still be inside the scope.
    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=user&path=./note.txt`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.path, "note.txt");
    assert.equal(body.content, "hello");
  });

  it("refuses a request that declares an unknown application identity", async () => {
    // The caller has a user grant. Declaring an identity the service does not know
    // must fail instead of quietly acting as the user.
    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=user&path=`, {
      headers: { Cookie: cookie, Origin: ORIGIN, "X-Ros-App-Id": "no-such-app" },
    });
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.error.code, "permission_denied");
    assert.equal(body.error.reason, "unknown_app");
  });

  it("lets a registered application use the user root of its owner", async () => {
    const registered = await fetch(`${baseUrl}${API_PREFIX}/app-identities`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ id: "owner-app", label: "Owner app" }),
    });
    assert.equal(registered.status, 201);

    const granted = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({
        subject: { type: "app", id: "owner-app" },
        rootId: "user",
        actions: ["read", "list"],
        mode: "read-only",
      }),
    });
    assert.equal(granted.status, 201);

    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=user&path=`, {
      headers: { Cookie: cookie, Origin: ORIGIN, "X-Ros-App-Id": "owner-app" },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.entries.some((entry) => entry.name === "note.txt"));
  });
});

describe("grant authority for non-administrators", () => {
  let readerState;
  let readerService;
  let readerUrl;
  let readerCookie;
  let readerCsrf;
  let adminUserDir;
  let readerUserDir;

  before(async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage3-reader-"));
    readerState = state;
    const { hashPassword } = await import("../auth.js");
    const { salt, hash } = hashPassword("reader-password");
    fs.writeFileSync(
      path.join(state, "credentials.json"),
      JSON.stringify({
        users: [
          {
            name: "reader",
            salt,
            passwordHash: hash,
            permissions: [
              "storage.read",
              "storage.list",
              "storage.write",
              "grants.read",
              "grants.write",
              "apps.read",
              "apps.manage",
            ],
          },
        ],
      }),
      { mode: 0o600 },
    );
    // An application that belongs to somebody else. The reader may not act as it.
    fs.writeFileSync(
      path.join(state, "apps.json"),
      JSON.stringify([
        { id: "admin-app", owner: "admin", label: "Admin app", registeredAt: new Date().toISOString() },
      ]),
      { mode: 0o600 },
    );

    adminUserDir = path.join(workspace, "admin-home");
    readerUserDir = path.join(workspace, "reader-home");
    const systemDir = path.join(workspace, "reader-system");
    for (const dir of [adminUserDir, readerUserDir, systemDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(adminUserDir, "private.txt"), "admin only");
    fs.writeFileSync(path.join(systemDir, "config.json"), "{}");

    const config = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [ORIGIN],
      logLevel: "error",
      stateDir: state,
      storageRoots: [
        { id: "admin-home", path: adminUserDir, kind: "user", owner: "admin" },
        { id: "reader-home", path: readerUserDir, kind: "user", owner: "reader" },
        { id: "system", path: systemDir, kind: "system" },
      ],
      limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
    });

    readerService = createService({ config, logger });
    await new Promise((resolve) => readerService.server.listen(0, "127.0.0.1", resolve));
    readerUrl = `http://127.0.0.1:${readerService.server.address().port}`;

    const session = await fetch(`${readerUrl}${API_PREFIX}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ username: "reader", password: "reader-password" }),
    });
    readerCookie = (session.headers.get("set-cookie") ?? "").split(";")[0];
    readerCsrf = (await session.json()).csrfToken;
  });

  after(async () => {
    await new Promise((resolve) => readerService.server.close(resolve));
    if (readerState) fs.rmSync(readerState, { recursive: true, force: true });
  });

  async function createGrant(body) {
    const response = await fetch(`${readerUrl}${API_PREFIX}/grants`, {
      method: "POST",
      headers: {
        Cookie: readerCookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": readerCsrf,
      },
      body: JSON.stringify(body),
    });
    return { response, body: await response.json().catch(() => null) };
  }

  it("refuses a self-grant over a system root", async () => {
    const { response, body } = await createGrant({
      subject: { type: "user", id: "reader" },
      rootId: "system",
      actions: ["read", "list"],
      mode: "read-only",
    });
    assert.equal(response.status, 403);
    assert.equal(body.error.reason, "system_root_requires_admin");
  });

  it("refuses a grant over a root the caller does not own", async () => {
    const { response, body } = await createGrant({
      subject: { type: "user", id: "reader" },
      rootId: "admin-home",
      actions: ["read"],
      mode: "read-only",
    });
    assert.equal(response.status, 403);
    assert.equal(body.error.reason, "not_root_owner");
  });

  it("refuses to read the system root after a refused self-grant", async () => {
    const response = await fetch(`${readerUrl}${API_PREFIX}/storage/file?root=system&path=config.json`, {
      headers: { Cookie: readerCookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 403);
  });

  it("lets the owner of an application use it and revoke that application's grant", async () => {
    const registered = await fetch(`${readerUrl}${API_PREFIX}/app-identities`, {
      method: "POST",
      headers: {
        Cookie: readerCookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": readerCsrf,
      },
      body: JSON.stringify({ id: "reader-app" }),
    });
    assert.equal(registered.status, 201);

    const { response, body } = await createGrant({
      subject: { type: "app", id: "reader-app" },
      rootId: "reader-home",
      actions: ["read", "list"],
      mode: "read-only",
    });
    assert.equal(response.status, 201);
    assert.equal(body.grant.subject.type, "app");

    // The application acts on behalf of its owner and uses the owner's root.
    const used = await fetch(`${readerUrl}${API_PREFIX}/storage/entries?root=reader-home&path=`, {
      headers: { Cookie: readerCookie, Origin: ORIGIN, "X-Ros-App-Id": "reader-app" },
    });
    assert.equal(used.status, 200);

    const revoked = await fetch(
      `${readerUrl}${API_PREFIX}/grants?id=${encodeURIComponent(body.grant.id)}`,
      { method: "DELETE", headers: { Cookie: readerCookie, Origin: ORIGIN, "X-CSRF-Token": readerCsrf } },
    );
    assert.equal(revoked.status, 200);
    const revokedBody = await revoked.json();
    assert.ok(revokedBody.grant.revokedAt);

    const afterRevoke = await fetch(`${readerUrl}${API_PREFIX}/storage/entries?root=reader-home&path=`, {
      headers: { Cookie: readerCookie, Origin: ORIGIN, "X-Ros-App-Id": "reader-app" },
    });
    assert.equal(afterRevoke.status, 403);
    const afterBody = await afterRevoke.json();
    assert.equal(afterBody.error.reason, "no_grant");
  });

  it("refuses a request that declares an application owned by somebody else", async () => {
    const response = await fetch(`${readerUrl}${API_PREFIX}/storage/entries?root=reader-home&path=`, {
      headers: { Cookie: readerCookie, Origin: ORIGIN, "X-Ros-App-Id": "admin-app" },
    });
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.error.reason, "app_not_owned");
  });
});
