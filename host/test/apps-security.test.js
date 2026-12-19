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
import { PERMISSIONS } from "../policy.js";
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

function writeManifest(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
}

async function signIn(baseUrl, username, password) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { status: response.status, cookie, csrf: body?.csrfToken ?? null, user: username };
}

async function call(baseUrl, session, method, path, body = null) {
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

  writeManifest(catalogueDir, "alice-app.json", manifest("alice-app", "alice"));
  writeManifest(catalogueDir, "bob-app.json", manifest("bob-app", "bob"));
  writeManifest(catalogueDir, "foreign-app.json", manifest("foreign-app", "alice"));
  writeManifest(catalogueDir, "system-app.json", manifest("system-app", "system"));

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

  admin = (await signIn(baseUrl, ADMIN, "alice-password"));
  member = (await signIn(baseUrl, MEMBER, "bob-password"));
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
});

// --- cross-user isolation --------------------------------------------------------

describe("application manager isolation", () => {
  it("refuses to install an application that asks for another user's root", async () => {
    const result = await call(baseUrl, member, "POST", "/apps/foreign-app/install", {});
    assert.equal(result.status, 403);
    assert.equal(result.body.error.reason, "permission_root_not_owned");
  });

  it("refuses to install an application that asks for a system root", async () => {
    const result = await call(baseUrl, member, "POST", "/apps/system-app/install", {});
    assert.equal(result.status, 403);
    assert.equal(result.body.error.reason, "system_root_not_grantable");
  });

  it("installs an application that asks for the caller's own root", async () => {
    const result = await call(baseUrl, member, "POST", "/apps/bob-app/install", {});
    assert.equal(result.status, 201);
    assert.equal(result.body.app.owner, MEMBER);
    assert.equal(result.body.app.permissions[0].decision, "pending");
  });

  it("does not list another user's application", async () => {
    await call(baseUrl, admin, "POST", "/apps/alice-app/install", {});
    const listed = await call(baseUrl, member, "GET", "/apps");
    const ids = listed.body.apps.map((app) => app.id);
    assert.ok(ids.includes("bob-app"));
    assert.ok(!ids.includes("alice-app"));
  });

  it("refuses to read another user's application", async () => {
    const result = await call(baseUrl, member, "GET", "/apps/alice-app");
    assert.equal(result.status, 403);
  });

  it("refuses to decide another user's permission requests", async () => {
    const result = await call(baseUrl, member, "POST", "/apps/alice-app/permissions", {
      decisions: [{ key: "storage:alice::read-only", decision: "approved" }],
    });
    assert.equal(result.status, 403);
    const listed = await call(baseUrl, admin, "GET", "/apps/alice-app/permissions");
    assert.equal(listed.body.permissions[0].decision, "pending");
  });

  it("refuses to remove another user's application", async () => {
    const result = await call(baseUrl, member, "DELETE", "/apps/alice-app");
    assert.equal(result.status, 403);
    const listed = await call(baseUrl, admin, "GET", "/apps/alice-app");
    assert.equal(listed.status, 200);
  });

  it("refuses to start another user's application", async () => {
    const result = await call(baseUrl, member, "POST", "/apps/alice-app/start", {});
    assert.equal(result.status, 403);
  });

  it("refuses to update another user's application", async () => {
    writeManifest(catalogueDir, "alice-app.json", manifest("alice-app", "alice", "read-only", ""));
    const result = await call(baseUrl, member, "POST", "/apps/alice-app/update", {});
    assert.equal(result.status, 403);
  });

  it("refuses to take over an application that another user installed", async () => {
    const result = await call(baseUrl, member, "POST", "/apps/alice-app/install", {});
    assert.equal(result.status, 409);
    assert.equal(result.body.error.reason, "already_installed");
    const listed = await call(baseUrl, admin, "GET", "/apps/alice-app");
    assert.equal(listed.body.app.owner, ADMIN);
  });

  it("lets an administrator manage another user's application", async () => {
    const listed = await call(baseUrl, admin, "GET", "/apps/alice-app/permissions");
    const key = listed.body.permissions[0].key;
    const decided = await call(baseUrl, admin, "POST", "/apps/alice-app/permissions", {
      decisions: [{ key, decision: "approved" }],
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.results[0].ok, true);
    const removed = await call(baseUrl, admin, "DELETE", "/apps/alice-app");
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
  });
});

// --- the grant that approval produces --------------------------------------------

describe("approved grants", () => {
  it("grants only what the manifest asked for", async () => {
    const listed = await call(baseUrl, member, "GET", "/apps/bob-app/permissions");
    const key = listed.body.permissions[0].key;
    await call(baseUrl, member, "POST", "/apps/bob-app/permissions", {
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
    writeManifest(catalogueDir, "bob-app.json", newer);
    const updated = await call(baseUrl, member, "POST", "/apps/bob-app/update", {});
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
    const removed = await call(baseUrl, member, "DELETE", "/apps/bob-app");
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
    const result = await call(baseUrl, admin, "GET", "/catalogue");
    assert.equal(result.status, 200);
    const errors = result.body.errors ?? [];
    assert.ok(errors.length >= 1);
    for (const error of errors) {
      assert.equal(error.file.includes("/"), false, `the file name leaked a path: ${error.file}`);
      assert.equal(error.file.includes(workspace), false);
    }
  });

  it("keeps a broken catalogue file from hiding the valid ones", async () => {
    const result = await call(baseUrl, admin, "GET", "/catalogue");
    const ids = result.body.entries.map((entry) => entry.manifest.id);
    assert.ok(ids.includes("bob-app"));
  });
});

// --- Stage 8: an ordinary user manages their own applications ---------------

describe("ordinary user application management", () => {
  const CARA = "cara";
  const DAN = "dan";

  let workspace;
  let stateDir;
  let catalogueDir;
  let baseUrl;
  let server;
  let logger;
  let admin;
  let cara;
  let dan;

  before(async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage8-"));
    stateDir = path.join(workspace, "state");
    catalogueDir = path.join(workspace, "catalogue");
    const aliceDir = path.join(workspace, "alice");
    const bobDir = path.join(workspace, "bob");
    const caraDir = path.join(workspace, "cara");
    const danDir = path.join(workspace, "dan");
    const systemDir = path.join(workspace, "system");
    for (const dir of [aliceDir, bobDir, caraDir, danDir, systemDir, catalogueDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(aliceDir, "secret.txt"), "alice's private note");
    fs.writeFileSync(path.join(bobDir, "note.txt"), "bob's private note");

    const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    logger = createLogger({ level: "error", stream: discard });

    const adminHash = hashPassword("alice-password");
    const caraHash = hashPassword("cara-password");
    const danHash = hashPassword("dan-password");
    const userPermissions = [
      "host.info.read",
      "storage.read",
      "storage.list",
      "storage.write",
      "grants.read",
      "apps.read",
      "apps.manage",
      "apps.launch",
    ];
    const adminPermissions = [...PERMISSIONS];
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(stateDir, "credentials.json"),
      `${JSON.stringify({
        users: [
          {
            name: ADMIN,
            salt: adminHash.salt,
            passwordHash: adminHash.hash,
            permissions: adminPermissions,
            roles: ["admin"],
          },
          {
            name: CARA,
            salt: caraHash.salt,
            passwordHash: caraHash.hash,
            permissions: userPermissions,
            roles: ["user"],
          },
          {
            name: DAN,
            salt: danHash.salt,
            passwordHash: danHash.hash,
            permissions: userPermissions,
            roles: ["user"],
          },
        ],
      }, null, 2)}\n`,
      { mode: 0o600 },
    );

    writeManifest(catalogueDir, "cara-app.json", manifest("cara-app", "cara"));
    writeManifest(catalogueDir, "cara-app-2.json", manifest("cara-app-2", "cara"));
    writeManifest(catalogueDir, "dan-app.json", manifest("dan-app", "dan"));
    writeManifest(catalogueDir, "foreign-app.json", manifest("foreign-app", "alice"));
    writeManifest(catalogueDir, "system-app.json", manifest("system-app", "system"));

    const config = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [ORIGIN],
      logLevel: "error",
      stateDir,
      catalogueDir,
      storageRoots: [
        { id: "alice", path: aliceDir, kind: "user", owner: ADMIN },
        { id: "bob", path: bobDir, kind: "user", owner: DAN },
        { id: "cara", path: caraDir, kind: "user", owner: CARA },
        { id: "dan", path: danDir, kind: "user", owner: DAN },
        { id: "system", path: systemDir, kind: "system" },
      ],
      session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
      limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
    });

    const created = createService({ config, logger });
    server = created.server;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    admin = (await signIn(baseUrl, ADMIN, "alice-password"));
    cara = (await signIn(baseUrl, CARA, "cara-password"));
    dan = (await signIn(baseUrl, DAN, "dan-password"));
  });

  after(() => {
    server?.closeAllConnections?.();
    server?.close();
    logger?.close();
    if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
  });

  it("installs an application over the caller's own home root", async () => {
    const result = await call(baseUrl, cara, "POST", "/apps/cara-app/install", {});
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.app.owner, CARA);
    assert.equal(result.body.app.permissions[0].decision, "pending");
  });

  it("refuses an application that asks for another user's root", async () => {
    const result = await call(baseUrl, cara, "POST", "/apps/foreign-app/install", {});
    assert.equal(result.status, 403);
    assert.equal(result.body.error.reason, "permission_root_not_owned");
  });

  it("refuses an application that asks for a system root", async () => {
    const result = await call(baseUrl, cara, "POST", "/apps/system-app/install", {});
    assert.equal(result.status, 403);
    assert.equal(result.body.error.reason, "system_root_not_grantable");
  });

  it("approves its own permission requests, then starts and stops the application", async () => {
    const listed = await call(baseUrl, cara, "GET", "/apps/cara-app/permissions");
    const key = listed.body.permissions[0].key;
    const decided = await call(baseUrl, cara, "POST", "/apps/cara-app/permissions", {
      decisions: [{ key, decision: "approved" }],
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.results[0].ok, true);

    // The "none" runtime carries no code, so there is nothing to start: start is
    // refused, while stop is a no-op that reports the application as stopped.
    const started = await call(baseUrl, cara, "POST", "/apps/cara-app/start", {});
    assert.equal(started.status, 400, JSON.stringify(started.body));
    assert.equal(started.body.error.reason, "runtime_not_startable");

    const stopped = await call(baseUrl, cara, "POST", "/apps/cara-app/stop", {});
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.app.state, "stopped");

    // The application can read its own root through its own identity.
    const read = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=cara&path=`, {
      headers: {
        Cookie: cara.cookie,
        Origin: ORIGIN,
        "X-Ros-App-Id": "cara-app",
      },
    });
    assert.equal(read.status, 200);
  });

  it("updates and rolls back its own application", async () => {
    const installed = await call(baseUrl, cara, "POST", "/apps/cara-app-2/install", {});
    assert.equal(installed.status, 201, JSON.stringify(installed.body));

    const newer = manifest("cara-app-2", "cara", "read-write");
    newer.version = "2.0.0";
    writeManifest(catalogueDir, "cara-app-2.json", newer);
    const updated = await call(baseUrl, cara, "POST", "/apps/cara-app-2/update", {});
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.app.permissions[0].decision, "pending");

    const listed = await call(baseUrl, cara, "GET", "/apps/cara-app-2/permissions");
    const key = listed.body.permissions[0].key;
    const decided = await call(baseUrl, cara, "POST", "/apps/cara-app-2/permissions", {
      decisions: [{ key, decision: "approved" }],
    });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.results[0].ok, true);

    const rolled = await call(baseUrl, cara, "POST", "/apps/cara-app-2/rollback", {});
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
    assert.equal(rolled.body.app.version, "1.0.0");
  });

  it("removes its own application", async () => {
    const removed = await call(baseUrl, cara, "DELETE", "/apps/cara-app-2", {});
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
  });

  it("refuses to let another user touch its application", async () => {
    const listed = await call(baseUrl, dan, "GET", "/apps");
    const ids = listed.body.apps.map((app) => app.id);
    assert.ok(!ids.includes("cara-app"));

    const read = await call(baseUrl, dan, "GET", "/apps/cara-app");
    assert.equal(read.status, 403);

    const decided = await call(baseUrl, dan, "POST", "/apps/cara-app/permissions", {
      decisions: [{ key: "storage:cara::read-only", decision: "approved" }],
    });
    assert.equal(decided.status, 403);

    const started = await call(baseUrl, dan, "POST", "/apps/cara-app/start", {});
    assert.equal(started.status, 403);

    const removed = await call(baseUrl, dan, "DELETE", "/apps/cara-app", {});
    assert.equal(removed.status, 403);

    // dan installs their own application over their own root.
    const mine = await call(baseUrl, dan, "POST", "/apps/dan-app/install", {});
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    assert.equal(mine.body.app.owner, DAN);

    const listedAgain = await call(baseUrl, dan, "GET", "/apps");
    assert.ok(listedAgain.body.apps.map((app) => app.id).includes("dan-app"));
  });

  it("enforces the app count quota for a non-admin user", async () => {
    const limited = await call(baseUrl, admin, "PUT", "/users/cara/quota", {
      storageBytes: null,
      appCount: 1,
    });
    assert.equal(limited.status, 200, JSON.stringify(limited.body));

    const over = await call(baseUrl, cara, "POST", "/apps/cara-app-2/install", {});
    assert.equal(over.status, 403, JSON.stringify(over.body));
    assert.equal(over.body.error.reason, "quota_exceeded");

    await call(baseUrl, admin, "PUT", "/users/cara/quota", {
      storageBytes: null,
      appCount: null,
    });
  });
});
