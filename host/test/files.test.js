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
    const res = await api("GET", "/files/file?root=home-alice&path=hello.txt", {
      cookie: userCookie,
      headers: { Range: "bytes=0-4" },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), "bytes 0-4/21");
    assert.equal(res.body.content, "Hello");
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
});
