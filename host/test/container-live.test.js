/**
 * Stage 5 live container acceptance checks.
 *
 * These run a real rootless Podman container through the HTTP API as a
 * non-admin user: install, start, stop, update, rollback, remove, and the
 * container really stopping when that user is disabled.
 *
 * They are gated behind the ROS_LIVE_CONTAINER environment variable so the
 * normal offline suite passes without a container engine or network access.
 * Only rootless Podman is used, only temporary directories are mounted, and
 * images are pulled only by pinned digest.
 *
 * Built-in node:test only - no npm dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { API_PREFIX } from "../api.js";
import { hashPassword } from "../auth.js";
import { validateConfig } from "../config.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";
import { PERMISSIONS } from "../policy.js";

const ORIGIN = "http://localhost:8000";
const CARA = "cara";
const ALICE = "alice";
const DAN = "dan";
const APP_ID = "cara-app";
const CONTAINER_NAME = `ros-${APP_ID}-${APP_ID}`;
const SHARED_APP_ID = "shared-app";
const SHARED_CONTAINER = `ros-${SHARED_APP_ID}-${SHARED_APP_ID}`;

// Pinned by manifest digest. A tag is not an identity.
const ALPINE = "docker.io/library/alpine@sha256:4982316723c1242097cdb63f1362899011d8f95168da8a619a774453b7d9e1c1";
const BUSYBOX = "docker.io/library/busybox@sha256:60b3536cdae28c42a469bc8291dbedbf721fee7507b4ddb0f6e1b8a79e88e339";

function ociManifest(id, version, image, root = "cara") {
  return {
    schemaVersion: 1,
    id,
    name: id,
    version,
    publisher: "rOS",
    summary: `Live container test ${id} ${version}`,
    runtime: { kind: "oci", image, entrypoint: ["sleep", "300"] },
    permissions: {
      storage: [{ root, path: "", access: "read-write" }],
    },
  };
}

function writeManifest(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
}

function setCatalogue(image) {
  writeManifest(catalogueDir, `${APP_ID}.json`, ociManifest(APP_ID, "1.0.0", image));
}

function setCatalogueV2(image) {
  writeManifest(catalogueDir, `${APP_ID}.json`, ociManifest(APP_ID, "2.0.0", image));
}

function podmanInspect(name) {
  const result = spawnSync("podman", ["inspect", name], { encoding: "utf8" });
  if (result.status !== 0) return null;
  try {
    const arr = JSON.parse(result.stdout);
    return Array.isArray(arr) ? (arr[0] ?? null) : null;
  } catch {
    return null;
  }
}

function containerRunning(name) {
  const inspected = podmanInspect(name);
  return Boolean(inspected && inspected.State && inspected.State.Running === true);
}

let workspace;
let stateDir;
let catalogueDir;
let caraDir;
let sharedDir;
let baseUrl;
let server;
let logger;
let cara;
let alice;
let dan;

async function signIn(baseUrl, username, password) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { status: response.status, cookie, csrf: body?.csrfToken ?? null };
}

async function call(baseUrl, session, method, apiPath, body = null) {
  const headers = { Cookie: session.cookie, Origin: ORIGIN, "X-CSRF-Token": session.csrf };
  if (body !== null) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${API_PREFIX}${apiPath}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  const parsed = await response.json().catch(() => null);
  return { status: response.status, body: parsed };
}

if (process.env.ROS_LIVE_CONTAINER === "1") {
  before(async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-live-container-"));
    stateDir = path.join(workspace, "state");
    catalogueDir = path.join(workspace, "catalogue");
    caraDir = path.join(workspace, "cara");
    sharedDir = path.join(workspace, "shared");
    for (const d of [caraDir, sharedDir, catalogueDir]) fs.mkdirSync(d, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

    const discard = new Writable({ write(_c, _e, cb) { cb(); } });
    logger = createLogger({ level: "error", stream: discard });

    // alice: administrator (can disable users). cara and dan: ordinary users.
    const aliceHash = hashPassword("alice-password");
    const caraHash = hashPassword("cara-password");
    const danHash = hashPassword("dan-password");
    fs.writeFileSync(
      path.join(stateDir, "credentials.json"),
      JSON.stringify(
        {
          users: [
            {
              name: ALICE,
              salt: aliceHash.salt,
              passwordHash: aliceHash.hash,
              permissions: [...PERMISSIONS],
              roles: ["admin"],
            },
            {
              name: CARA,
              salt: caraHash.salt,
              passwordHash: caraHash.hash,
              permissions: [
                "host.info.read",
                "storage.read",
                "storage.list",
                "storage.write",
                "grants.read",
                "apps.read",
                "apps.manage",
                "apps.launch",
              ],
              roles: ["user"],
            },
            {
              name: DAN,
              salt: danHash.salt,
              passwordHash: danHash.hash,
              permissions: [
                "host.info.read",
                "storage.read",
                "storage.list",
                "storage.write",
                "grants.read",
                "apps.read",
                "apps.manage",
                "apps.launch",
              ],
              roles: ["user"],
            },
          ],
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    // v1 of the app runs alpine.
    setCatalogue(ALPINE);

    // Leave no container behind from an earlier interrupted run.
    spawnSync("podman", ["rm", "--force", CONTAINER_NAME]);

    const config = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [ORIGIN],
      logLevel: "error",
      stateDir,
      catalogueDir,
      storageRoots: [
        { id: "cara", path: caraDir, kind: "user", owner: CARA },
        { id: "shared", path: sharedDir, kind: "user", owner: ALICE },
      ],
      runtimes: { oci: { enabled: true, binary: "podman", endpoint: null } },
      session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
      limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
    });

    const created = createService({ config, logger });
    server = created.server;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    cara = await signIn(baseUrl, CARA, "cara-password");
    alice = await signIn(baseUrl, ALICE, "alice-password");
    dan = await signIn(baseUrl, DAN, "dan-password");
    assert.equal(cara.status, 200, "cara sign-in");
    assert.equal(alice.status, 200, "alice sign-in");
    assert.equal(dan.status, 200, "dan sign-in");
  });

  after(() => {
    // Clean up any container left behind by a failed run.
    spawnSync("podman", ["rm", "--force", CONTAINER_NAME]);
    spawnSync("podman", ["rm", "--force", SHARED_CONTAINER]);
    server?.closeAllConnections?.();
    server?.close();
    logger?.close();
    if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
  });

  describe("shared instance access for a non-admin user", () => {
    before(async () => {
      // alice installs the shared application over the shared root she owns,
      // approves its storage request, and shares it with cara.
      writeManifest(
        catalogueDir,
        `${SHARED_APP_ID}.json`,
        ociManifest(SHARED_APP_ID, "1.0.0", ALPINE, "shared"),
      );
      const installed = await call(baseUrl, alice, "POST", `/apps/${SHARED_APP_ID}/install`, {});
      assert.equal(installed.status, 201, JSON.stringify(installed.body));
      assert.equal(installed.body.app.owner, ALICE);

      const listed = await call(baseUrl, alice, "GET", `/apps/${SHARED_APP_ID}/permissions`);
      const key = listed.body.permissions[0].key;
      const decided = await call(baseUrl, alice, "POST", `/apps/${SHARED_APP_ID}/permissions`, {
        decisions: [{ key, decision: "approved" }],
      });
      assert.equal(decided.status, 200, JSON.stringify(decided.body));
      assert.equal(decided.body.results[0].ok, true);

      const shared = await call(baseUrl, alice, "POST", `/apps/${SHARED_APP_ID}/access`, {
        add: [CARA],
      });
      assert.equal(shared.status, 200, JSON.stringify(shared.body));
      assert.ok(shared.body.app.access.includes(CARA));
    });

    it("lets cara start the shared instance's container", async () => {
      const start = await call(baseUrl, cara, "POST", `/apps/${SHARED_APP_ID}/start`, {});
      assert.equal(start.status, 200, JSON.stringify(start.body));
      assert.equal(start.body.app.state, "running");
      assert.equal(containerRunning(SHARED_CONTAINER), true, "shared container is running");
    });

    it("refuses dan access to the shared instance", async () => {
      const start = await call(baseUrl, dan, "POST", `/apps/${SHARED_APP_ID}/start`, {});
      assert.equal(start.status, 403, JSON.stringify(start.body));
    });

    it("stops cara's shared container when alice disables cara", async () => {
      const result = await call(baseUrl, alice, "PUT", `/users/${CARA}/disabled`, {
        disabled: true,
      });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(containerRunning(SHARED_CONTAINER), false, "cara's shared container stopped on disable");
    });

    after(async () => {
      // Re-enable cara and refresh her session so the suites that follow in
      // this file can still sign in as her.
      await call(baseUrl, alice, "PUT", `/users/${CARA}/disabled`, { disabled: false });
      cara = await signIn(baseUrl, CARA, "cara-password");
      assert.equal(cara.status, 200, "cara re-enabled after shared-instance checks");
    });
  });

  describe("live container lifecycle as non-admin user", () => {
    it("installs the oci app and leaves the storage request pending", async () => {
      const result = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/install`, {});
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.equal(result.body.app.owner, CARA);
      assert.equal(result.body.app.permissions[0].decision, "pending");
    });

    it("approves the storage request", async () => {
      const result = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/permissions`, {
        decisions: [{ key: `storage:cara::read-write`, decision: "approved" }],
      });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.results[0].ok, true);
    });

    it("starts the container", async () => {
      const result = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/start`, {});
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.app.state, "running");
      assert.equal(containerRunning(CONTAINER_NAME), true, "container is running");
    });

    it("stops the container", async () => {
      const result = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/stop`, {});
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.app.state, "stopped");
      assert.equal(containerRunning(CONTAINER_NAME), false, "container is stopped");
    });

    it("updates to the busybox image and starts it", async () => {
      // Stop first so create() can replace the container under the same name.
      await call(baseUrl, cara, "POST", `/apps/${APP_ID}/stop`, {});
      setCatalogueV2(BUSYBOX);
      const result = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/update`, {});
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.app.version, "2.0.0");
      const start = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/start`, {});
      assert.equal(start.status, 200, JSON.stringify(start.body));
      assert.equal(containerRunning(CONTAINER_NAME), true, "updated container is running");
    });

    it("rolls back to the alpine image", async () => {
      await call(baseUrl, cara, "POST", `/apps/${APP_ID}/stop`, {});
      const result = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/rollback`, {});
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.app.version, "1.0.0");
      const start = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/start`, {});
      assert.equal(start.status, 200, JSON.stringify(start.body));
      assert.equal(containerRunning(CONTAINER_NAME), true, "rolled-back container is running");
    });

    it("removes the app and its container", async () => {
      await call(baseUrl, cara, "POST", `/apps/${APP_ID}/stop`, {});
      const result = await call(baseUrl, cara, "DELETE", `/apps/${APP_ID}`, {});
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(containerRunning(CONTAINER_NAME), false, "container is gone after removal");
      assert.equal(podmanInspect(CONTAINER_NAME), null, "container no longer exists");
    });
  });

  describe("disabling the user stops their running container", () => {
    before(async () => {
      // Re-install and start a fresh container while cara is enabled.
      await call(baseUrl, cara, "POST", `/apps/${APP_ID}/install`, {});
      await call(baseUrl, cara, "POST", `/apps/${APP_ID}/permissions`, {
        decisions: [{ key: `storage:cara::read-write`, decision: "approved" }],
      });
      const start = await call(baseUrl, cara, "POST", `/apps/${APP_ID}/start`, {});
      assert.equal(start.status, 200, JSON.stringify(start.body));
      assert.equal(containerRunning(CONTAINER_NAME), true, "container running before disable");
    });

    it("stops cara's container when alice disables cara", async () => {
      const result = await call(baseUrl, alice, "PUT", `/users/${CARA}/disabled`, {
        disabled: true,
      });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(containerRunning(CONTAINER_NAME), false, "cara's container stopped on disable");
    });
  });
}
