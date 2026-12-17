/**
 * Stage 4 adversarial checks: the application manager under two users.
 *
 * These are the cases where a mistake would let one user reach another user's
 * data, or let an application receive more than it asked for. They run against a
 * real service over HTTP, because the route layer and the manager layer must
 * agree about who may do what.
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
import { hashPassword } from "../auth.js";
import { createAppManager } from "../apps.js";
import { createCatalogue } from "../catalogue.js";
import { validateConfig } from "../config.js";
import { createGrantStore } from "../grants.js";
import { createLogger } from "../log.js";
import { parseManifest } from "../manifest.js";
import { createNoneAdapter, createRuntimeRegistry } from "../runtime.js";
import { createService } from "../server.js";
import { createStorage } from "../storage.js";

const ORIGIN = "http://localhost:8000";
const ADMIN = "alice";
const MEMBER = "bob";

let workspace;
let stateDir;
let catalogueDir;
let baseUrl;
let server;
let logger;
let admin;
let member;

/** A manifest that asks for one storage root at one access level. */
function manifest(id, root, access = "read-only", path = "") {
  return {
    schemaVersion: 1,
    id,
    name: id,
    version: "1.0.0",
    publisher: "rOS",
    summary: `The ${id} application.`,
    runtime: { kind: "none" },
    permissions: { storage: [{ root, path, access }] },
  };
}

function writeManifest(name, value) {
  fs.writeFileSync(path.join(catalogueDir, name), JSON.stringify(value, null, 2));
}

before(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage4sec-"));
  stateDir = path.join(workspace, "state");
  catalogueDir = path.join(workspace, "catalogue");
  const aliceDir = path.join(workspace, "alice");
  const bobDir = path.join(workspace, "bob");
  const systemDir = path.join(workspace, "system");
  for (const dir of [aliceDir, bobDir, systemDir, catalogueDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(aliceDir, "secret.txt"), "alice's private note");
  fs.writeFileSync(path.join(bobDir, "note.txt"), "bob's private note");

  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });

  // Two accounts with different authority.
  const alice = hashPassword("alice-password");
  const bob = hashPassword("bob-password");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(stateDir, "credentials.json"),
    `${JSON.stringify({
      users: [
        {
          name: ADMIN,
          salt: alice.salt,
          passwordHash: alice.hash,
          permissions: [
            "host.info.read", "host.logs.read",
            "storage.read", "storage.list", "storage.write",
            "grants.read", "grants.write",
            "apps.read", "apps.manage", "apps.launch",
            "system.admin",
          ],
        },
        {
          name: MEMBER,
          salt: bob.salt,
          passwordHash: bob.hash,
          permissions: [
            "host.info.read",
            "storage.read", "storage.list",
            "grants.read",
            "apps.read", "apps.manage", "apps.launch",
          ],
        },
      ],
    }, null, 2)}\n`,
    { mode: 0o600 },
  );

  writeManifest("alice-app.json", manifest("alice-app", "alice"));
  writeManifest("bob-app.json", manifest("bob-app", "bob"));
  writeManifest("foreign-app.json", manifest("foreign-app", "alice"));
  writeManifest("system-app.json", manifest("system-app", "system"));

  const config = validateConfig({
    host: "127.0.0.1",
    port: 0,
    allowedOrigins: [ORIGIN],
    logLevel: "error",
    stateDir,
    catalogueDir,
    storageRoots: [
      { id: "alice", path: aliceDir, kind: "user", owner: ADMIN },
      { id: "bob", path: bobDir, kind: "user", owner: MEMBER },
      { id: "system", path: systemDir, kind: "system" },
    ],
    session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
    limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
  });

  const created = createService({ config, logger });
  server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  admin = await signIn(ADMIN, "alice-password");
  member = await signIn(MEMBER, "bob-password");
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
});

async function signIn(username, password) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { cookie, csrf: body?.csrfToken ?? null, user: username };
}

async function call(session, method, path, body = null) {
  const headers = { Cookie: session.cookie, Origin: ORIGIN, "X-CSRF-Token": session.csrf };
  if (body !== null) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${API_PREFIX}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  const parsed = await response.json().catch(() => null);
  return { status: response.status, body: parsed };
}

// --- cross-user isolation --------------------------------------------------------

describe("application manager isolation", () => {
  it("refuses to install an application that asks for another user's root", async () => {
    const result = await call(member, "POST", "/apps/foreign-app/install", {});
    assert.equal(result.status, 403);
    assert.equal(result.body.error.reason, "permission_root_not_owned");
  });

  it("refuses to install an application that asks for a system root", async () => {
    const result = await call(member, "POST", "/apps/system-app/install", {});
    assert.equal(result.status, 403);
    assert.equal(result.body.error.reason, "system_root_not_grantable");
  });

  it("installs an application that asks for the caller's own root", async () => {
    const result = await call(member, "POST", "/apps/bob-app/install", {});
    assert.equal(result.status, 201);
    assert.equal(result.body.app.owner, MEMBER);
    assert.equal(result.body.app.permissions[0].decision, "pending");
  });

  it("does not list another user's application", async () => {
    await call(admin, "POST", "/apps/alice-app/install", {});
    const listed = await call(member, "GET", "/apps");
    const ids = listed.body.apps.map((app) => app.id);
    assert.ok(ids.includes("bob-app"));
    assert.ok(!ids.includes("alice-app"));
  });

  it("refuses to read another user's application", async () => {
    const result = await call(member, "GET", "/apps/alice-app");
    assert.equal(result.status, 403);
  });

  it("refuses to decide another user's permission requests", async () => {
    const result = await call(member, "POST", "/apps/alice-app/permissions", {
      decisions: [{ key: "storage:alice::read-only", decision: "approved" }],
    });
    assert.equal(result.status, 403);
    const listed = await call(admin, "GET", "/apps/alice-app/permissions");
    assert.equal(listed.body.permissions[0].decision, "pending");
  });

  it("refuses to remove another user's application", async () => {
    const result = await call(member, "DELETE", "/apps/alice-app");
    assert.equal(result.status, 403);
    const listed = await call(admin, "GET", "/apps/alice-app");
    assert.equal(listed.status, 200);
  });

  it("refuses to start another user's application", async () => {
    const result = await call(member, "POST", "/apps/alice-app/start", {});
    assert.equal(result.status, 403);
  });

  it("refuses to update another user's application", async () => {
    writeManifest("alice-app.json", manifest("alice-app", "alice", "read-only", ""));
    const result = await call(member, "POST", "/apps/alice-app/update", {});
    assert.equal(result.status, 403);
  });

  it("refuses to take over an application that another user installed", async () => {
    const result = await call(member, "POST", "/apps/alice-app/install", {});
    assert.equal(result.status, 409);
    assert.equal(result.body.error.reason, "already_installed");
    const listed = await call(admin, "GET", "/apps/alice-app");
    assert.equal(listed.body.app.owner, ADMIN);
  });

  it("lets an administrator manage another user's application", async () => {
    const listed = await call(admin, "GET", "/apps/alice-app/permissions");
    const key = listed.body.permissions[0].key;
    const decided = await call(admin, "POST", "/apps/alice-app/permissions", {
      decisions: [{ key, decision: "approved" }],
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.results[0].ok, true);
    const removed = await call(admin, "DELETE", "/apps/alice-app");
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
  });
});

// --- the grant that approval produces --------------------------------------------

describe("approved grants", () => {
  it("grants only what the manifest asked for", async () => {
    const listed = await call(member, "GET", "/apps/bob-app/permissions");
    const key = listed.body.permissions[0].key;
    await call(member, "POST", "/apps/bob-app/permissions", {
      decisions: [{ key, decision: "approved" }],
    });

    // The application may read the owner's root...
    const read = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=bob&path=`, {
      headers: { Cookie: member.cookie, Origin: ORIGIN, "X-Ros-App-Id": "bob-app" },
    });
    assert.equal(read.status, 200);

    // ...but not the other user's root, and not a write it never asked for.
    const foreign = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=alice&path=`, {
      headers: { Cookie: member.cookie, Origin: ORIGIN, "X-Ros-App-Id": "bob-app" },
    });
    assert.equal(foreign.status, 403);

    const write = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=bob&path=new.txt`, {
      method: "PUT",
      headers: {
        Cookie: member.cookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": member.csrf,
        "X-Ros-App-Id": "bob-app",
      },
      body: JSON.stringify({ content: "x" }),
    });
    assert.equal(write.status, 403);
  });

  it("requires a new approval when the manifest asks for more access", async () => {
    // The catalogue now asks for write access to the same path.
    const newer = manifest("bob-app", "bob", "read-write");
    newer.version = "2.0.0";
    writeManifest("bob-app.json", newer);
    const updated = await call(member, "POST", "/apps/bob-app/update", {});
    assert.equal(updated.status, 200);
    assert.equal(updated.body.app.permissions.length, 1);
    assert.equal(updated.body.app.permissions[0].decision, "pending");
    assert.equal(updated.body.app.permissions[0].access, "read-write");

    // The old read-only grant is gone, so the write is still refused.
    const write = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=bob&path=new.txt`, {
      method: "PUT",
      headers: {
        Cookie: member.cookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": member.csrf,
        "X-Ros-App-Id": "bob-app",
      },
      body: JSON.stringify({ content: "x" }),
    });
    assert.equal(write.status, 403);
  });

  it("revokes the grant when the application is removed", async () => {
    const removed = await call(member, "DELETE", "/apps/bob-app");
    assert.equal(removed.status, 200);
    const read = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=bob&path=`, {
      headers: { Cookie: member.cookie, Origin: ORIGIN, "X-Ros-App-Id": "bob-app" },
    });
    assert.equal(read.status, 403);
  });
});

// --- untrusted manifest input ----------------------------------------------------

describe("untrusted manifest input", () => {
  it("refuses a manifest whose storage path escapes the root", () => {
    for (const bad of ["../outside", "/etc/passwd", "a/../../b"]) {
      const result = parseManifest(
        JSON.stringify(manifest("escape", "bob", "read-only", bad)),
      );
      assert.equal(result.ok, false, `expected ${bad} to be refused`);
    }
  });

  it("does not let a manifest reach the prototype chain", () => {
    const polluted = JSON.stringify({
      ...manifest("polluted", "bob"),
      __proto__: { polluted: true },
      constructor: { prototype: { polluted: true } },
    });
    const result = parseManifest(polluted);
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
    if (result.ok) {
      assert.equal(result.manifest.polluted, undefined);
    }
  });

  it("does not let a manifest inject a permission kind that is not declared", () => {
    const result = parseManifest(
      JSON.stringify({
        ...manifest("injected", "bob"),
        permissions: {
          storage: [{ root: "bob", path: "", access: "read-only" }],
          network: { outbound: true },
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "permission_not_enforceable");
  });

  it("does not leak the host path of a broken catalogue file", async () => {
    fs.writeFileSync(path.join(catalogueDir, "broken.json"), "{ not json");
    const result = await call(admin, "GET", "/catalogue");
    assert.equal(result.status, 200);
    const errors = result.body.errors ?? [];
    assert.ok(errors.length >= 1);
    for (const error of errors) {
      assert.equal(error.file.includes("/"), false, `the file name leaked a path: ${error.file}`);
      assert.equal(error.file.includes(workspace), false);
    }
  });

  it("keeps a broken catalogue file from hiding the valid ones", async () => {
    const result = await call(admin, "GET", "/catalogue");
    const ids = result.body.entries.map((entry) => entry.manifest.id);
    assert.ok(ids.includes("bob-app"));
  });
});
