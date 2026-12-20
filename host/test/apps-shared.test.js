/**
 * Stage 8.2: administrator-installed shared instances with per-user access.
 *
 * These checks run against a real service over HTTP, because the route layer and
 * the manager layer must agree about who may use, see, and manage a shared
 * instance. Built-in node:test only - the service has no npm dependencies.
 *
 * Default deny is preserved: an access-listed user may start, stop, and view the
 * instance, but may not manage it (no permission decisions, updates, rollback, or
 * removal), and everyone else cannot even see that it exists.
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
const CARA = "cara";
const DAN = "dan";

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

async function call(baseUrl, session, method, path, body = null, extraHeaders = {}) {
  const headers = { Cookie: session.cookie, Origin: ORIGIN, "X-CSRF-Token": session.csrf, ...extraHeaders };
  if (body !== null) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${API_PREFIX}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  const parsed = await response.json().catch(() => null);
  return { status: response.status, body: parsed };
}

describe("Stage 8.2: shared instances with per-user access", () => {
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
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage82-"));
    stateDir = path.join(workspace, "state");
    catalogueDir = path.join(workspace, "catalogue");
    const aliceDir = path.join(workspace, "alice");
    const caraDir = path.join(workspace, "cara");
    const danDir = path.join(workspace, "dan");
    const sharedDir = path.join(workspace, "shared");
    const systemDir = path.join(workspace, "system");
    for (const dir of [aliceDir, caraDir, danDir, sharedDir, systemDir, catalogueDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(aliceDir, "secret.txt"), "alice's private note");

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
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(stateDir, "credentials.json"),
      `${JSON.stringify({
        users: [
          {
            name: ADMIN,
            salt: adminHash.salt,
            passwordHash: adminHash.hash,
            permissions: [...PERMISSIONS],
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

    // shared-app is installed by the administrator over the shared root.
    writeManifest(catalogueDir, "shared-app.json", manifest("shared-app", "shared"));
    writeManifest(catalogueDir, "cara-app.json", manifest("cara-app", "cara"));
    writeManifest(catalogueDir, "dan-app.json", manifest("dan-app", "dan"));
    writeManifest(catalogueDir, "alice-app.json", manifest("alice-app", "alice"));

    const config = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [ORIGIN],
      logLevel: "error",
      stateDir,
      catalogueDir,
      storageRoots: [
        { id: "alice", path: aliceDir, kind: "user", owner: ADMIN },
        { id: "cara", path: caraDir, kind: "user", owner: CARA },
        { id: "dan", path: danDir, kind: "user", owner: DAN },
        { id: "shared", path: sharedDir, kind: "user", owner: ADMIN },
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

  it("installs a shared instance owned by the administrator", async () => {
    const result = await call(baseUrl, admin, "POST", "/apps/shared-app/install", {});
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.app.owner, ADMIN);
    assert.deepEqual(result.body.app.access, []);
    assert.equal(result.body.app.permissions[0].decision, "pending");
  });

  it("refuses to install a shared instance a second time as another user", async () => {
    const result = await call(baseUrl, cara, "POST", "/apps/shared-app/install", {});
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error.reason, "already_installed");
    const listed = await call(baseUrl, admin, "GET", "/apps/shared-app");
    assert.equal(listed.body.app.owner, ADMIN);
  });

  it("hides the shared instance from users who are not on its access list", async () => {
    const listed = await call(baseUrl, cara, "GET", "/apps");
    assert.ok(!listed.body.apps.map((app) => app.id).includes("shared-app"));

    const result = await call(baseUrl, dan, "GET", "/apps/shared-app");
    assert.equal(result.status, 403);
  });

  it("refuses to use the shared instance before it is shared", async () => {
    const read = await call(baseUrl, cara, "GET", "/apps/shared-app");
    assert.equal(read.status, 403);

    const started = await call(baseUrl, cara, "POST", "/apps/shared-app/start", {});
    assert.equal(started.status, 403);

    const stopped = await call(baseUrl, cara, "POST", "/apps/shared-app/stop", {});
    assert.equal(stopped.status, 403);

    const danStarted = await call(baseUrl, dan, "POST", "/apps/shared-app/start", {});
    assert.equal(danStarted.status, 403);
  });

  it("shares the instance with cara, and normalizes the access list", async () => {
    const shared = await call(baseUrl, admin, "POST", "/apps/shared-app/access", {
      add: ["cara", "cara", "", 7, null],
    });
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    assert.deepEqual(shared.body.app.access, ["cara"]);

    const notOwner = await call(baseUrl, cara, "POST", "/apps/shared-app/access", {
      add: [DAN],
    });
    assert.equal(notOwner.status, 403);
  });

  it("lets the shared user see and use the shared instance", async () => {
    // The administrator decides the shared instance's permission request first.
    const listed = await call(baseUrl, admin, "GET", "/apps/shared-app/permissions");
    const key = listed.body.permissions[0].key;
    const decided = await call(baseUrl, admin, "POST", "/apps/shared-app/permissions", {
      decisions: [{ key, decision: "approved" }],
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.results[0].ok, true);

    const view = await call(baseUrl, cara, "GET", "/apps/shared-app");
    assert.equal(view.status, 200);
    assert.equal(view.body.app.owner, ADMIN);
    assert.ok(view.body.app.access.includes(CARA));

    const mine = await call(baseUrl, cara, "GET", "/apps");
    assert.ok(mine.body.apps.map((app) => app.id).includes("shared-app"));

    // The "none" runtime carries no code, so start reaches the adapter and is
    // refused there rather than by the ownership check.
    const started = await call(baseUrl, cara, "POST", "/apps/shared-app/start", {});
    assert.equal(started.status, 400, JSON.stringify(started.body));
    assert.equal(started.body.error.reason, "runtime_not_startable");

    const stopped = await call(baseUrl, cara, "POST", "/apps/shared-app/stop", {});
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.app.state, "stopped");
  });

  it("lists owned apps with ?mine and shared apps with ?shared", async () => {
    // cara installs her own application over her own root.
    const installed = await call(baseUrl, cara, "POST", "/apps/cara-app/install", {});
    assert.equal(installed.status, 201, JSON.stringify(installed.body));
    assert.equal(installed.body.app.owner, CARA);

    const mine = await call(baseUrl, cara, "GET", "/apps?mine=1");
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    const mineIds = mine.body.apps.map((app) => app.id);
    assert.ok(mineIds.includes("cara-app"));
    assert.ok(!mineIds.includes("shared-app"));

    const shared = await call(baseUrl, cara, "GET", "/apps?shared=1");
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    const sharedIds = shared.body.apps.map((app) => app.id);
    assert.ok(sharedIds.includes("shared-app"));
    assert.ok(!sharedIds.includes("cara-app"));

    const all = await call(baseUrl, cara, "GET", "/apps");
    assert.equal(all.status, 200, JSON.stringify(all.body));
    const allIds = all.body.apps.map((app) => app.id);
    assert.ok(allIds.includes("cara-app"));
    assert.ok(allIds.includes("shared-app"));

    // dan owns nothing and was never shared an application.
    const danMine = await call(baseUrl, dan, "GET", "/apps?mine=1");
    assert.equal(danMine.status, 200);
    assert.deepEqual(danMine.body.apps, []);

    const danShared = await call(baseUrl, dan, "GET", "/apps?shared=1");
    assert.equal(danShared.status, 200);
    assert.deepEqual(danShared.body.apps, []);
  });

  it("does not let the shared user manage the shared instance", async () => {
    const decided = await call(baseUrl, cara, "POST", "/apps/shared-app/permissions", {
      decisions: [{ key: "storage:shared::read-only", decision: "approved" }],
    });
    assert.equal(decided.status, 403);

    const updated = await call(baseUrl, cara, "POST", "/apps/shared-app/update", {});
    assert.equal(updated.status, 403);

    const rolled = await call(baseUrl, cara, "POST", "/apps/shared-app/rollback", {});
    assert.equal(rolled.status, 403);

    const removed = await call(baseUrl, cara, "DELETE", "/apps/shared-app", {});
    assert.equal(removed.status, 403);

    const danShared = await call(baseUrl, dan, "POST", "/apps/shared-app/access", {
      add: [DAN],
    });
    assert.equal(danShared.status, 403);
  });

  it("serves the shared root through the application's grant, not through a user grant", async () => {
    // The administrator approved the shared instance's storage request in an
    // earlier test. The manifest asked for read-only access, so the grant covers
    // read and list only: the administrator, acting through the application
    // identity she owns, can list the shared root...
    const listed = await call(
      baseUrl,
      admin,
      "GET",
      "/storage/entries?root=shared&path=",
      null,
      { "X-Ros-App-Id": "shared-app" },
    );
    assert.equal(listed.status, 200);

    // ...but cannot write through it, because nothing write-like was approved.
    const wrote = await call(
      baseUrl,
      admin,
      "PUT",
      "/storage/file?root=shared&path=app-note.txt",
      { content: "from the shared instance" },
      { "X-Ros-App-Id": "shared-app" },
    );
    assert.equal(wrote.status, 403);
    assert.equal(wrote.body.error.reason, "no_grant");

    // cara does not own the application, so she cannot act as it...
    const asCara = await call(
      baseUrl,
      cara,
      "GET",
      "/storage/entries?root=shared&path=",
      null,
      { "X-Ros-App-Id": "shared-app" },
    );
    assert.equal(asCara.status, 403);

    // ...and she has no user grant on the shared root herself (a user grant on a
    // user root may only name the root's owner, so none can be created for her).
    const asUser = await call(baseUrl, cara, "GET", "/storage/entries?root=shared&path=");
    assert.equal(asUser.status, 403);

    // dan cannot reach it either way.
    const asDan = await call(
      baseUrl,
      dan,
      "GET",
      "/storage/entries?root=shared&path=",
      null,
      { "X-Ros-App-Id": "shared-app" },
    );
    assert.equal(asDan.status, 403);
    const asDanUser = await call(baseUrl, dan, "GET", "/storage/entries?root=shared&path=");
    assert.equal(asDanUser.status, 403);
  });

  it("revokes access from the shared instance", async () => {
    const revoked = await call(baseUrl, admin, "POST", "/apps/shared-app/access", {
      remove: [CARA],
    });
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.deepEqual(revoked.body.app.access, []);

    const read = await call(baseUrl, cara, "GET", "/apps/shared-app");
    assert.equal(read.status, 403);

    const listed = await call(baseUrl, cara, "GET", "/apps");
    assert.ok(!listed.body.apps.map((app) => app.id).includes("shared-app"));

    // dan was never on the list: removing him changes nothing.
    const noop = await call(baseUrl, admin, "POST", "/apps/shared-app/access", {
      remove: [DAN],
    });
    assert.equal(noop.status, 200);
  });

  it("removes the shared instance for everyone", async () => {
    const removed = await call(baseUrl, admin, "DELETE", "/apps/shared-app", {});
    assert.equal(removed.status, 200, JSON.stringify(removed.body));

    const gone = await call(baseUrl, cara, "GET", "/apps/shared-app");
    assert.equal(gone.status, 404);

    const listed = await call(baseUrl, cara, "GET", "/apps");
    assert.ok(!listed.body.apps.map((app) => app.id).includes("shared-app"));
  });

  it("counts a shared instance toward the installer's app quota", async () => {
    // The previous test removed the shared instance, so reinstall it first: the
    // quota is checked at operation time, so the install itself still succeeds
    // while alice owns nothing yet.
    const reinstalled = await call(baseUrl, admin, "POST", "/apps/shared-app/install", {});
    assert.equal(reinstalled.status, 201, JSON.stringify(reinstalled.body));

    const limited = await call(baseUrl, admin, "PUT", "/users/alice/quota", {
      storageBytes: null,
      appCount: 1,
    });
    assert.equal(limited.status, 200, JSON.stringify(limited.body));

    const over = await call(baseUrl, admin, "POST", "/apps/alice-app/install", {});
    assert.equal(over.status, 403, JSON.stringify(over.body));
    assert.equal(over.body.error.reason, "quota_exceeded");

    await call(baseUrl, admin, "PUT", "/users/alice/quota", {
      storageBytes: null,
      appCount: null,
    });
  });

  describe("Stage 8.4: ownership transfer", () => {
    const TARGET = "cara-app";

    before(async () => {
      // Ensure cara-app exists and is owned by cara. The list-views test installs
      // it earlier in this file, but make this block robust to ordering anyway.
      const existing = await call(baseUrl, cara, "GET", `/apps/${TARGET}`);
      if (existing.status !== 200 || existing.body.app.owner !== CARA) {
        const installed = await call(baseUrl, cara, "POST", `/apps/${TARGET}/install`, {});
        assert.equal(installed.status, 201, JSON.stringify(installed.body));
        assert.equal(installed.body.app.owner, CARA);
      }
    });

    it("lets the owner transfer their application to another user", async () => {
      const before = await call(baseUrl, cara, "GET", `/apps/${TARGET}`);
      assert.equal(before.status, 200);
      assert.equal(before.body.app.owner, CARA);

      const transferred = await call(baseUrl, cara, "POST", `/apps/${TARGET}/owner`, {
        owner: DAN,
      });
      assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
      assert.equal(transferred.body.app.owner, DAN);

      const after = await call(baseUrl, dan, "GET", `/apps/${TARGET}`);
      assert.equal(after.status, 200);
      assert.equal(after.body.app.owner, DAN);
    });

    it("lets an administrator transfer any application", async () => {
      // cara-app is owned by dan; alice is an administrator and may reassign it.
      const transferred = await call(baseUrl, admin, "POST", `/apps/${TARGET}/owner`, {
        owner: CARA,
      });
      assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
      assert.equal(transferred.body.app.owner, CARA);
    });

    it("refuses a non-owner from transferring", async () => {
      // cara-app is owned by cara; dan is neither the owner nor an administrator.
      const result = await call(baseUrl, dan, "POST", `/apps/${TARGET}/owner`, {
        owner: ADMIN,
      });
      assert.equal(result.status, 403);
      assert.equal(result.body.error.code, "permission_denied");
    });

    it("refuses transfer to an unknown user", async () => {
      // cara-app is owned by cara; no user named "no-such-user" exists.
      const result = await call(baseUrl, cara, "POST", `/apps/${TARGET}/owner`, {
        owner: "no-such-user",
      });
      assert.equal(result.status, 404);
      assert.equal(result.body.error.reason, "unknown_user");
    });

    it("refuses transfer when the new owner is at their app-count quota", async () => {
      // cara-app is owned by cara; dan installs dan-app, so dan owns one app.
      const installed = await call(baseUrl, dan, "POST", "/apps/dan-app/install", {});
      assert.equal(installed.status, 201, JSON.stringify(installed.body));

      // Limit dan to one application. dan already owns dan-app, so she is at it.
      const limited = await call(baseUrl, admin, "PUT", "/users/dan/quota", {
        storageBytes: null,
        appCount: 1,
      });
      assert.equal(limited.status, 200, JSON.stringify(limited.body));

      // cara transfers cara-app to dan: dan would own two, over the limit.
      const result = await call(baseUrl, cara, "POST", `/apps/${TARGET}/owner`, {
        owner: DAN,
      });
      assert.equal(result.status, 403, JSON.stringify(result.body));
      assert.equal(result.body.error.code, "permission_denied");
      assert.equal(result.body.error.reason, "quota_exceeded");

      // Ownership did not change.
      const still = await call(baseUrl, cara, "GET", `/apps/${TARGET}`);
      assert.equal(still.status, 200);
      assert.equal(still.body.app.owner, CARA);

      await call(baseUrl, admin, "PUT", "/users/dan/quota", {
        storageBytes: null,
        appCount: null,
      });
    });
  });
});