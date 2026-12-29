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

let stateDir;
let baseUrl;
let server;
let credentials;
let logger;
let audit;
let adminCookie;
let adminCsrf;
let storage;
let grants;
let usersStore;

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-files-test-"));
  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });
  audit = createAuditStream({ stateDir, logger });

  const bootstrap = ensureCredentialsFile(stateDir, { logger });
  credentials = bootstrap.users[0];
  credentials.password = bootstrap.password;
  credentials.permissions.push("users.manage", "system.admin", "storage.read", "storage.write", "storage.list", "grants.read", "grants.write");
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
    shareLinks: true,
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

describe("Stage 10: Files app host service endpoints", () => {
  let userCookie;
  let userCsrf;

  it("provisions a regular user with home root and permissions", async () => {
    const res = await api("POST", "/users", {
      body: {
        name: "alice",
        password: "password-for-alice-1234",
        roles: ["user"],
      },
    });
    assert.equal(res.status, 201);

    // Sign in as alice
    const login = await fetch(`${baseUrl}${API_PREFIX}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ username: "alice", password: "password-for-alice-1234" }),
    });
    assert.equal(login.status, 200);
    const body = await login.json();
    userCsrf = body.csrfToken;
    userCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  });

  it("lists roots including home root with capacity/freeSpace", async () => {
    const res = await api("GET", "/files/roots", { cookie: userCookie });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.roots));
    const home = res.body.roots.find((r) => r.id === "home-alice");
    assert.ok(home, "home-alice root must be visible");
    assert.equal(home.kind, "user");
    assert.equal(home.owner, "alice");
    assert.ok(typeof home.freeBytes === "number");
    assert.ok(typeof home.totalBytes === "number");
  });

  it("writes and reads a text file", async () => {
    // Write
    const writeRes = await api("PUT", "/files/file?root=home-alice&path=hello.txt", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { content: "Hello, rOS Files app!", createOnly: false },
    });
    assert.equal(writeRes.status, 200);
    assert.equal(writeRes.body.path, "hello.txt");

    // Read
    const readRes = await api("GET", "/files/file?root=home-alice&path=hello.txt", {
      cookie: userCookie,
    });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.body.content, "Hello, rOS Files app!");
    assert.equal(readRes.body.size, 21);
  });

  it("supports range requests returning 206 Partial Content", async () => {
    const res = await api("GET", "/files/content?root=home-alice&path=hello.txt", {
      cookie: userCookie,
      headers: { Range: "bytes=0-4" },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), "bytes 0-4/21");
    assert.equal(res.body, "Hello");
  });

  it("refuses createOnly write when file already exists (409 Conflict)", async () => {
    const res = await api("PUT", "/files/file?root=home-alice&path=hello.txt", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { content: "Overwrite attempt", createOnly: true },
    });
    assert.equal(res.status, 409);
  });

  it("creates subdirectories with mkdir", async () => {
    const res = await api("POST", "/files/mkdir?root=home-alice", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { path: "docs" },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.path, "docs");

    const res2 = await api("POST", "/files/mkdir?root=home-alice", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { path: "docs/notes" },
    });
    assert.equal(res2.status, 201);
    assert.equal(res2.body.path, "docs/notes");

    const listRes = await api("GET", "/files/entries?root=home-alice&path=docs", {
      cookie: userCookie,
    });
    assert.equal(listRes.status, 200);
    const sub = listRes.body.entries.find((e) => e.name === "notes");
    assert.ok(sub);
    assert.equal(sub.type, "directory");
  });

  it("copies and moves files", async () => {
    // Copy hello.txt to docs/notes/copied.txt
    const copyRes = await api("POST", "/files/copy", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { root: "home-alice", from: "hello.txt", to: "docs/notes/copied.txt" },
    });
    assert.equal(copyRes.status, 201);

    // Verify copy exists
    const checkCopy = await api("GET", "/files/file?root=home-alice&path=docs/notes/copied.txt", {
      cookie: userCookie,
    });
    assert.equal(checkCopy.status, 200);
    assert.equal(checkCopy.body.content, "Hello, rOS Files app!");

    // Move copied.txt to docs/notes/moved.txt
    const moveRes = await api("POST", "/files/move", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { root: "home-alice", from: "docs/notes/copied.txt", to: "docs/notes/moved.txt" },
    });
    assert.equal(moveRes.status, 200);

    // Old location gone
    const oldGone = await api("GET", "/files/file?root=home-alice&path=docs/notes/copied.txt", {
      cookie: userCookie,
    });
    assert.equal(oldGone.status, 404);

    // New location present
    const newPresent = await api("GET", "/files/file?root=home-alice&path=docs/notes/moved.txt", {
      cookie: userCookie,
    });
    assert.equal(newPresent.status, 200);
    assert.equal(newPresent.body.content, "Hello, rOS Files app!");
  });

  it("searches entries by name and content within bounds", async () => {
    const res = await api("GET", "/files/search?root=home-alice&q=Hello", {
      cookie: userCookie,
    });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.entries));
    assert.ok(res.body.entries.some((r) => r.path === "hello.txt"));
  });

  it("moves deleted file to trash instead of unlinking", async () => {
    const delRes = await api("DELETE", "/files/file?root=home-alice&path=docs/notes/moved.txt", {
      cookie: userCookie,
      csrf: userCsrf,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.trashed, true);

    // Original path 404
    const checkDel = await api("GET", "/files/file?root=home-alice&path=docs/notes/moved.txt", {
      cookie: userCookie,
    });
    assert.equal(checkDel.status, 404);

    // Appears in trash
    const trashList = await api("GET", "/files/trash?root=home-alice", {
      cookie: userCookie,
    });
    assert.equal(trashList.status, 200);
    assert.ok(Array.isArray(trashList.body.entries));
    const item = trashList.body.entries.find((i) => i.originalPath === "docs/notes/moved.txt");
    assert.ok(item, "file must be found in trash list");
    assert.equal(item.name, "moved.txt");
  });

  it("restores file from trash", async () => {
    const trashList = await api("GET", "/files/trash?root=home-alice", {
      cookie: userCookie,
    });
    const item = trashList.body.entries.find((i) => i.originalPath === "docs/notes/moved.txt");
    assert.ok(item);

    const restoreRes = await api("POST", `/files/trash/home-alice/${encodeURIComponent(item.trashName)}/restore`, {
      cookie: userCookie,
      csrf: userCsrf,
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.body.restored, true);

    // Restored file readable again
    const restored = await api("GET", "/files/file?root=home-alice&path=docs/notes/moved.txt", {
      cookie: userCookie,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.content, "Hello, rOS Files app!");
  });

  it("purges file permanently when emptyTrashItem is called", async () => {
    // Delete again
    await api("DELETE", "/files/file?root=home-alice&path=docs/notes/moved.txt", {
      cookie: userCookie,
      csrf: userCsrf,
    });

    const trashList = await api("GET", "/files/trash?root=home-alice", {
      cookie: userCookie,
    });
    const item = trashList.body.entries.find((i) => i.originalPath === "docs/notes/moved.txt");
    assert.ok(item);

    // Permanently remove from trash
    const purgeRes = await api("DELETE", `/files/trash/home-alice/${encodeURIComponent(item.trashName)}`, {
      cookie: userCookie,
      csrf: userCsrf,
    });
    assert.equal(purgeRes.status, 200);
    assert.equal(purgeRes.body.removed, true);

    // Gone from trash list
    const afterList = await api("GET", "/files/trash?root=home-alice", {
      cookie: userCookie,
    });
    assert.ok(!afterList.body.entries.some((i) => i.trashName === item.trashName));
  });

  it("reports user quota usage and limits", async () => {
    const quotaRes = await api("GET", "/files/quota?root=home-alice", {
      cookie: userCookie,
    });
    assert.equal(quotaRes.status, 200);
    assert.ok(typeof quotaRes.body.usageBytes === "number");
    assert.ok(quotaRes.body.usageBytes > 0);
  });

  it("refuses path traversal attempts (400 Bad Request)", async () => {
    const res = await api("GET", "/files/file?root=home-alice&path=../etc/passwd", {
      cookie: userCookie,
    });
    assert.equal(res.status, 400);
  });

  it("refuses access to another user's home root without grant (403/404)", async () => {
    // Admin creates bob. bob's home root is registered with the grant store, so the
    // root is known but alice holds no grant on it → 403 (not 404 unknown_root).
    const bobRes = await api("POST", "/users", {
      body: {
        name: "bob",
        password: "password-for-bob-1234",
        roles: ["user"],
      },
    });
    assert.equal(bobRes.status, 201);

    // Alice tries to list bob's root
    const res = await api("GET", "/files/entries?root=home-bob", {
      cookie: userCookie,
    });
    assert.equal(res.status, 403);
  });

  it("replaces an existing file through the atomic write path", async () => {
    const first = await api("PUT", "/files/file?root=home-alice&path=atomic.txt", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { content: "first write", createOnly: false },
    });
    assert.equal(first.status, 200);

    const replaced = await api("PUT", "/files/file?root=home-alice&path=atomic.txt", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { content: "replaced content here", createOnly: false },
    });
    assert.equal(replaced.status, 200);

    const read = await api("GET", "/files/file?root=home-alice&path=atomic.txt", {
      cookie: userCookie,
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.content, "replaced content here");
  });

  it("runs a batch of operations and continues on failure with per-item results", async () => {
    const batch = await api("POST", "/files/bulk", {
      cookie: userCookie,
      csrf: userCsrf,
      body: {
        operations: [
          { op: "write", root: "home-alice", path: "bulk-a.txt", content: "alpha" },
          { op: "write", root: "home-alice", path: "bulk-b.txt", content: "beta" },
          { op: "remove", root: "home-alice", path: "bulk-a.txt" },
          { op: "bogus", root: "home-alice", path: "bulk-c.txt" },
        ],
      },
    });
    // New F2 behavior: returns 200 with per-item results, never stops at first failure
    assert.equal(batch.status, 200);
    assert.ok(Array.isArray(batch.body.results));
    assert.equal(batch.body.results.length, 4);
    // First three succeed
    assert.equal(batch.body.results[0].ok, true);
    assert.equal(batch.body.results[1].ok, true);
    assert.equal(batch.body.results[2].ok, true);
    // Fourth fails with unknown_operation
    assert.equal(batch.body.results[3].ok, false);
    assert.equal(batch.body.results[3].reason, "unknown_operation");

    // All operations were attempted: bulk-a.txt was written then removed, bulk-b.txt exists
    const gone = await api("GET", "/files/file?root=home-alice&path=bulk-a.txt", {
      cookie: userCookie,
    });
    assert.equal(gone.status, 404);
    const kept = await api("GET", "/files/file?root=home-alice&path=bulk-b.txt", {
      cookie: userCookie,
    });
    assert.equal(kept.status, 200);
    assert.equal(kept.body.content, "beta");
  });

  it("reports the signed-in user's own quota", async () => {
    const res = await api("GET", "/users/me/quota", { cookie: userCookie });
    assert.equal(res.status, 200);
    assert.equal(res.body.name, "alice");
    assert.equal(res.body.quota.storageBytes, null);
    assert.ok(typeof res.body.usage.storageBytes === "number");
  });

  it("uploads a file in chunks and completes it", async () => {
    const text = "resumable upload content";
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { root: "home-alice", path: "chunked.txt", totalSize: text.length },
    });
    assert.equal(init.status, 200);
    assert.ok(typeof init.body.uploadId === "string");
    assert.ok(init.body.uploadId.length > 0);
    assert.equal(init.body.chunkSize, 4 * 1024 * 1024);

    const chunk1 = Buffer.from(text.slice(0, 10)).toString("base64");
    const chunk2 = Buffer.from(text.slice(10)).toString("base64");

    const c1 = await api("POST", "/files/upload/chunk", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId, offset: 0, chunk: chunk1 },
    });
    assert.equal(c1.status, 200);
    assert.equal(c1.body.received, 10);
    assert.equal(c1.body.offset, 10);

    const c2 = await api("POST", "/files/upload/chunk", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId, offset: 10, chunk: chunk2 },
    });
    assert.equal(c2.status, 200);
    assert.equal(c2.body.offset, text.length);

    const complete = await api("POST", "/files/upload/complete", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId },
    });
    assert.equal(complete.status, 200);
    assert.equal(complete.body.size, text.length);

    const read = await api("GET", "/files/file?root=home-alice&path=chunked.txt", {
      cookie: userCookie,
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.content, text);
  });

  it("resumes a chunked upload from an earlier offset", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { root: "home-alice", path: "resumed.txt", totalSize: 8 },
    });
    assert.equal(init.status, 200);

    await api("POST", "/files/upload/chunk", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId, offset: 0, chunk: Buffer.from("prefix-").toString("base64") },
    });

    // Rewind to offset 2 and overwrite from there.
    const rewind = await api("POST", "/files/upload/chunk", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId, offset: 2, chunk: Buffer.from("fixed-").toString("base64") },
    });
    assert.equal(rewind.status, 200);
    assert.equal(rewind.body.offset, 8);

    const complete = await api("POST", "/files/upload/complete", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId },
    });
    assert.equal(complete.status, 200);

    const read = await api("GET", "/files/file?root=home-alice&path=resumed.txt", {
      cookie: userCookie,
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.content, "prfixed-");
  });

  it("refuses a completed upload's upload id on a second complete", async () => {
    const init = await api("POST", "/files/upload/init", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { root: "home-alice", path: "twice.txt", totalSize: 4 },
    });
    assert.equal(init.status, 200);

    await api("POST", "/files/upload/chunk", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId, offset: 0, chunk: Buffer.from("once").toString("base64") },
    });
    const first = await api("POST", "/files/upload/complete", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId },
    });
    assert.equal(first.status, 200);

    const second = await api("POST", "/files/upload/complete", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { uploadId: init.body.uploadId },
    });
    assert.equal(second.status, 404);
  });

  it("stars and unstars items and lists starred paths", async () => {
    // Star hello.txt
    const starRes = await api("POST", "/files/star", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { root: "home-alice", path: "hello.txt" },
    });
    assert.equal(starRes.status, 200);
    assert.equal(starRes.body.starred, true);

    // List starred
    const listRes = await api("GET", "/files/starred?root=home-alice", {
      cookie: userCookie,
    });
    assert.equal(listRes.status, 200);
    assert.ok(Array.isArray(listRes.body.paths));
    assert.ok(listRes.body.paths.includes("hello.txt"));

    // Unstar hello.txt
    const unstarRes = await api("DELETE", "/files/star?root=home-alice&path=hello.txt", {
      cookie: userCookie,
      csrf: userCsrf,
    });
    assert.equal(unstarRes.status, 200);
    assert.equal(unstarRes.body.starred, false);

    // List starred again: empty
    const afterRes = await api("GET", "/files/starred?root=home-alice", {
      cookie: userCookie,
    });
    assert.equal(afterRes.status, 200);
    assert.ok(!afterRes.body.paths.includes("hello.txt"));
  });

  it("creates and resolves a share link without a password", async () => {
    // Create a share link
    const createRes = await api("POST", "/files/shares", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { root: "home-alice", path: "hello.txt" },
    });
    assert.equal(createRes.status, 200);
    assert.ok(typeof createRes.body.share.token === "string");
    assert.ok(createRes.body.share.token.length > 0);
    assert.equal(createRes.body.share.passwordProtected, false);

    // Resolve the share link (no session needed). The public info route returns
    // metadata only: never the root id or the host path.
    const resolveRes = await fetch(`${baseUrl}/s/${createRes.body.share.token}`, {
      method: "GET",
      headers: { Origin: ORIGIN },
    });
    assert.equal(resolveRes.status, 200);
    const resolveBody = await resolveRes.json();
    assert.equal(resolveBody.name, "hello.txt");
    assert.equal(resolveBody.kind, "file");
    assert.equal(resolveBody.passwordRequired, false);
    assert.ok(typeof resolveBody.expiresAt === "string");
    for (const key of ["root", "path", "rootId", "relativePath"]) {
      assert.ok(!Object.prototype.hasOwnProperty.call(resolveBody, key), `info must not expose ${key}`);
    }
  });

  it("creates and verifies a password-protected share link", async () => {
    // Create a share link with a password
    const createRes = await api("POST", "/files/shares", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { root: "home-alice", path: "hello.txt", password: "secret-share-1234" },
    });
    assert.equal(createRes.status, 200);
    assert.equal(createRes.body.share.passwordProtected, true);

    // Wrong password
    const wrongRes = await fetch(`${baseUrl}/s/${createRes.body.share.token}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ password: "wrong-password" }),
    });
    assert.equal(wrongRes.status, 403);

    // Right password issues a memory-only ticket
    const rightRes = await fetch(`${baseUrl}/s/${createRes.body.share.token}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ password: "secret-share-1234" }),
    });
    assert.equal(rightRes.status, 200);
    const rightBody = await rightRes.json();
    assert.ok(typeof rightBody.ticket === "string");
    assert.ok(rightBody.ticket.length > 0);
    assert.ok(typeof rightBody.expiresAt === "string");
  });

  it("refuses an expired share link", async () => {
    // Plant an expired share directly in storage (expiresInDays has a 1-day minimum,
    // so expiry is simulated by backdating expiresAt).
    const crypto = await import("node:crypto");
    const token = "expired-share-link-token";
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    fs.writeFileSync(
      path.join(stateDir, "shares.json"),
      JSON.stringify([{
        id: "expired-share-link",
        tokenHash,
        rootId: "home-alice",
        relativePath: "hello.txt",
        passwordHash: null,
        createdAt: Date.now() - 200000,
        expiresAt: Date.now() - 1000,
        createdBy: "alice",
      }]),
      { mode: 0o600 },
    );

    const resolveRes = await fetch(`${baseUrl}/s/${token}`, {
      method: "GET",
      headers: { Origin: ORIGIN },
    });
    assert.equal(resolveRes.status, 410);

    // The expired share must be purged from storage on access
    const remaining = JSON.parse(fs.readFileSync(path.join(stateDir, "shares.json"), "utf8"));
    assert.equal(remaining.length, 0, "expired share must be purged on access");
  });

  it("includes mime type in entries and read responses (typed paths)", async () => {
    // Write a text file and a JSON file
    await api("PUT", "/files/file?root=home-alice&path=typed.txt", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { content: "typed content", createOnly: false },
    });
    await api("PUT", "/files/file?root=home-alice&path=data.json", {
      cookie: userCookie,
      csrf: userCsrf,
      body: { content: '{"key":"value"}', createOnly: false },
    });

    // Entries include mime types
    const listRes = await api("GET", "/files/entries?root=home-alice", {
      cookie: userCookie,
    });
    assert.equal(listRes.status, 200);
    const txtEntry = listRes.body.entries.find((e) => e.name === "typed.txt");
    const jsonEntry = listRes.body.entries.find((e) => e.name === "data.json");
    assert.ok(txtEntry);
    assert.ok(jsonEntry);
    assert.equal(txtEntry.mime, "text/plain");
    assert.equal(jsonEntry.mime, "application/json");

    // Read response includes mime type
    const readRes = await api("GET", "/files/file?root=home-alice&path=typed.txt", {
      cookie: userCookie,
    });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.body.mime, "text/plain");
  });
});
