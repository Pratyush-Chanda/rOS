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
let logger;
let audit;
let cookie;
let csrf;

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-files-starred-test-"));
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
    body: JSON.stringify({ name: "bob", password: "password-for-bob-9012", roles: ["user"] }),
  });
  assert.equal(createdUser.status, 201);

  const login = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "bob", password: "password-for-bob-9012" }),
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

async function writeFile(root, path, content) {
  const res = await api("PUT", `/files/file?root=${root}&path=${path}`, {
    body: { content, createOnly: false },
  });
  assert.equal(res.status, 200);
}

async function listEntries(root) {
  const res = await api("GET", `/files/entries?root=${root}&path=`);
  assert.equal(res.status, 200);
  return res.body.entries;
}

describe("Stage 10.10: starred items (F3)", () => {
  it("provisions bob with a home root and seed files", async () => {
    const roots = await api("GET", "/files/roots");
    assert.equal(roots.status, 200);
    assert.ok(roots.body.roots.find((r) => r.id === "home-bob"), "home-bob root must be visible");

    await writeFile("home-bob", "notes.txt", "notes");
    await writeFile("home-bob", "draft.txt", "draft");
    const entries = await listEntries("home-bob");
    assert.ok(entries.some((e) => e.name === "notes.txt"));
    assert.ok(entries.some((e) => e.name === "draft.txt"));
    assert.ok(!entries.some((e) => e.name === ".starred.json"));
  });

  it("stars a path", async () => {
    const res = await api("POST", "/files/star", {
      body: { root: "home-bob", path: "notes.txt" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.root, "home-bob");
    assert.equal(res.body.path, "notes.txt");
    assert.equal(res.body.starred, true);
  });

  it("is idempotent when starring the same path twice", async () => {
    const first = await api("POST", "/files/star", {
      body: { root: "home-bob", path: "notes.txt" },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.starred, true);
  });

  it("lists starred paths filtered against the current directory", async () => {
    await api("POST", "/files/star", {
      body: { root: "home-bob", path: "draft.txt" },
    });

    const res = await api("GET", "/files/starred?root=home-bob");
    assert.equal(res.status, 200);
    assert.equal(res.body.root, "home-bob");
    assert.ok(Array.isArray(res.body.paths));
    assert.ok(res.body.paths.includes("notes.txt"));
    assert.ok(res.body.paths.includes("draft.txt"));

    // Starred but deleted entries are filtered out.
    await writeFile("home-bob", "gone.txt", "gone");
    await api("POST", "/files/star", {
      body: { root: "home-bob", path: "gone.txt" },
    });
    await api("DELETE", "/files/file?root=home-bob&path=gone.txt");

    const afterDelete = await api("GET", "/files/starred?root=home-bob");
    assert.equal(afterDelete.status, 200);
    assert.ok(!afterDelete.body.paths.includes("gone.txt"));
  });

  it("unstars a path", async () => {
    const res = await api("DELETE", "/files/star?root=home-bob&path=notes.txt");
    assert.equal(res.status, 200);
    assert.equal(res.body.root, "home-bob");
    assert.equal(res.body.path, "notes.txt");
    assert.equal(res.body.starred, false);

    const listed = await api("GET", "/files/starred?root=home-bob");
    assert.equal(listed.status, 200);
    assert.ok(!listed.body.paths.includes("notes.txt"));
    assert.ok(listed.body.paths.includes("draft.txt"));
  });

  it("persists starred state per user in rosd state, not inside the root", async () => {
    const starredPath = path.join(stateDir, "user-state", "bob.starred.json");
    assert.ok(fs.existsSync(starredPath), "user-state/<userId>.starred.json must exist");
    const data = JSON.parse(fs.readFileSync(starredPath, "utf8"));
    assert.ok(Array.isArray(data["home-bob"]));
    assert.ok(data["home-bob"].includes("draft.txt"));
    assert.ok(!data["home-bob"].includes("notes.txt"));

    const entries = await listEntries("home-bob");
    assert.ok(!entries.some((e) => e.name === ".starred.json"));
  });

  it("rejects a star with missing fields", async () => {
    const res = await api("POST", "/files/star", { body: { root: "home-bob" } });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "invalid_input");
    assert.equal(res.body.error.reason, "invalid_path");
  });

  it("returns 404 for an unknown root", async () => {
    const res = await api("GET", "/files/starred?root=does-not-exist");
    assert.equal(res.status, 404);
  });
});
