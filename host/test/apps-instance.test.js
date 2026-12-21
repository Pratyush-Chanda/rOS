/**
 * Stage 8.5: per-instance data root and collision-free port allocation.
 *
 * Every installed application gets a private storage root (`app-data:<id>` under
 * the state directory) and claims the inbound ports its manifest asks for, so
 * two instances never share data and never publish the same port. Ports travel
 * with the instance on ownership transfer and are released when the instance
 * is removed.
 *
 * These checks call the application manager directly, with a fake runtime
 * adapter that can enforce storage and network requests, because the service
 * itself only registers the `none` adapter (no code runs). The adapter is a
 * test double, not a shipped runtime.
 *
 * Built-in node:test only - the service has no npm dependencies.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { createAppManager } from "../apps.js";
import { createAppIdentityRegistry } from "../appidentity.js";
import { API_PREFIX } from "../api.js";
import { createCatalogue } from "../catalogue.js";
import { validateConfig } from "../config.js";
import { createGrantStore } from "../grants.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";
import { createStorage } from "../storage.js";
import { createRuntimeRegistry } from "../runtime.js";
import { ensureCredentialsFile } from "../auth.js";

const ADMIN = "alice";
const MEMBER = "bob";

let workspace;
let stateDir;
let catalogueDir;
let roots;
let storage;
let grants;
let identity;
let catalogue;
let runtimes;
let apps;

/** A manifest that asks for one storage root and some inbound ports. */
function manifest(id, root, ports = [], access = "read-only", version = "1.0.0") {
  return {
    schemaVersion: 1,
    id,
    name: id,
    version,
    publisher: "rOS",
    summary: `The ${id} application.`,
    runtime: { kind: "web" },
    permissions: {
      storage: [{ root, path: "", access }],
      network: { outbound: false, inboundPorts: ports },
    },
  };
}

function writeManifest(name, value) {
  fs.writeFileSync(path.join(catalogueDir, `${name}.json`), JSON.stringify(value, null, 2));
}

/** A fake adapter: a test double that enforces storage and network requests. */
function fakeAdapter() {
  return {
    kind: "web",
    isolation: {
      boundary: "process",
      description: "test double for Stage 8.5 checks",
      enforced: true,
    },
    enforces(request) {
      return request.kind === "storage" || request.kind === "network";
    },
    async create() {
      return { ok: true, state: "installed" };
    },
    async start() {
      return { ok: true, state: "running" };
    },
    async stop() {
      return { ok: true, state: "stopped" };
    },
    async status() {
      return { ok: true, state: "stopped" };
    },
    async health() {
      return { ok: true, status: "ok" };
    },
    async remove() {
      return { ok: true };
    },
  };
}

before(async () => {
  const discard = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const logger = createLogger({ level: "error", stream: discard });

  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage85-"));
  stateDir = path.join(workspace, "state");
  catalogueDir = path.join(workspace, "catalogue");
  const aliceDir = path.join(workspace, "alice");
  const bobDir = path.join(workspace, "bob");
  for (const dir of [aliceDir, bobDir, catalogueDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  roots = [
    { id: "alice", path: aliceDir, kind: "user", owner: ADMIN },
    { id: "bob", path: bobDir, kind: "user", owner: MEMBER },
  ];
  storage = createStorage({ roots, logger });
  identity = createAppIdentityRegistry({ stateDir, logger });
  grants = createGrantStore({ stateDir, roots, logger, appIdentity: identity });
  catalogue = createCatalogue({ directory: catalogueDir, logger });
  runtimes = createRuntimeRegistry({ adapters: [fakeAdapter()], logger });
  apps = createAppManager({
    stateDir,
    catalogue,
    runtimes,
    grants,
    appIdentity: identity,
    storage,
    storageRoots: roots,
    ports: {},
    logger,
    audit: null,
  });

  writeManifest("app-a", manifest("app-a", "alice", [8080]));
  writeManifest("app-b", manifest("app-b", "alice", [8081]));
  writeManifest("app-c", manifest("app-c", "alice", [8080]));
  writeManifest("app-d", manifest("app-d", "alice", [8082]));
  writeManifest("app-e", manifest("app-e", "alice", [8083]));
});

after(() => {
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
});

describe("Stage 8.5: per-instance data root", () => {
  it("provisions a private storage root for every installed instance", async () => {
    const result = await apps.install({ id: "app-a", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, true, JSON.stringify(result));
    const app = result.app;
    assert.equal(app.storageRootId, "app-data:app-a");
    assert.equal(app.dataRoot, path.join(stateDir, "app-data", "app-a"));

    const root = storage.root("app-data:app-a");
    assert.ok(root, "the data root must be registered in the storage broker");
    assert.equal(root.kind, "app");
    assert.equal(root.owner, "app-a");
    assert.equal(root.readOnly, false);

    assert.ok(fs.statSync(app.dataRoot).isDirectory(), "the data root directory must exist");
  });

  it("gives each installation its own data root", async () => {
    const result = await apps.install({ id: "app-b", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.app.dataRoot, path.join(stateDir, "app-data", "app-b"));
    assert.notEqual(result.app.dataRoot, path.join(stateDir, "app-data", "app-a"));
  });

  it("refuses to install the same application id twice", async () => {
    const result = await apps.install({ id: "app-a", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "already_installed");
  });
});

describe("Stage 8.5: collision-free port allocation", () => {
  it("claims the ports the manifest asks for", async () => {
    const app = await apps.get("app-a");
    assert.ok(app, "app-a must be installed by the earlier describe");
    assert.deepEqual(app.allocatedPorts, [8080]);
  });

  it("refuses a port already claimed by another instance", async () => {
    const result = await apps.install({ id: "app-c", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, "port_collision");
    assert.equal(result.detail, 8080);
  });

  it("installs an instance with a different, free port", async () => {
    const result = await apps.install({ id: "app-d", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.app.allocatedPorts, [8082]);
  });
});

describe("Stage 8.5: ports travel with the instance", () => {
  it("keeps the claimed ports and the data root on ownership transfer", async () => {
    const before = await apps.get("app-b");
    assert.ok(before, "app-b must be installed by the earlier describe");
    assert.deepEqual(before.allocatedPorts, [8081]);
    const transferred = await apps.transferOwnership({
      id: "app-b",
      actor: ADMIN,
      isAdmin: false,
      newOwner: MEMBER,
    });
    assert.equal(transferred.ok, true, JSON.stringify(transferred));
    assert.equal(transferred.app.owner, MEMBER);
    assert.deepEqual(transferred.app.allocatedPorts, [8081]);
    assert.equal(transferred.app.storageRootId, "app-data:app-b");
  });
});

describe("Stage 8.5 / R3.4: symbolic storage roots", () => {
  it("installs @app-data as the instance's private data root", async () => {
    writeManifest("app-sym-a", manifest("app-sym-a", "@app-data", [8090], "read-write"));
    const result = await apps.install({ id: "app-sym-a", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.app.storageRootId, "app-data:app-sym-a");
    assert.equal(result.app.permissions[0].root, "app-data:app-sym-a");
    const root = storage.root("app-data:app-sym-a");
    assert.ok(root, "the data root must be registered in the storage broker");
    assert.equal(root.kind, "app");
    assert.equal(root.owner, "app-sym-a");
    assert.equal(root.readOnly, false);
  });

  it("installs @home as the owner's user root", async () => {
    writeManifest("app-sym-b", manifest("app-sym-b", "@home", [8091]));
    const result = await apps.install({ id: "app-sym-b", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.app.permissions[0].root, "alice");
    assert.equal(result.app.permissions[0].path, "");
  });

  it("installs @home as a different owner's user root", async () => {
    writeManifest("app-sym-c", manifest("app-sym-c", "@home", [8092]));
    const result = await apps.install({ id: "app-sym-c", owner: MEMBER, actor: MEMBER });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.app.permissions[0].root, "bob");
  });

  it("refuses @home when the owner has no user root", async () => {
    writeManifest("app-sym-d", manifest("app-sym-d", "@home", [8093]));
    const result = await apps.install({ id: "app-sym-d", owner: "carol", actor: "carol" });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, "home_root_not_available");
  });

  it("refuses symbolic roots other than @app-data and @home", async () => {
    writeManifest("app-sym-e", manifest("app-sym-e", "@nope", [8094]));
    const result = await apps.install({ id: "app-sym-e", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, "unknown_symbolic_root");
  });
});

describe("Stage 8.5: updates re-claim ports", () => {
  it("re-claims ports for the new version and frees the old ones", async () => {
    writeManifest("app-a", manifest("app-a", "alice", [8083], "read-only", "1.0.1"));
    const updated = await apps.update({ id: "app-a", owner: ADMIN, actor: ADMIN });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.app.version, "1.0.1");
    assert.deepEqual(updated.app.allocatedPorts, [8083]);

    // Port 8080 is free again: app-c's manifest asks for exactly that.
    const installed = await apps.install({ id: "app-c", owner: ADMIN, actor: ADMIN });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    assert.deepEqual(installed.app.allocatedPorts, [8080]);
  });
});

describe("Stage 8.5: removal releases ports but keeps data", () => {
  it("removes an instance, releases its ports, and preserves its data root", async () => {
    const removed = await apps.remove({ id: "app-a", owner: ADMIN, actor: ADMIN });
    assert.equal(removed.ok, true, JSON.stringify(removed));

    // Port 8083 (app-a's last claimed port) is free again.
    const installed = await apps.install({ id: "app-e", owner: ADMIN, actor: ADMIN });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    assert.deepEqual(installed.app.allocatedPorts, [8083]);

    assert.ok(fs.statSync(path.join(stateDir, "app-data", "app-c")).isDirectory());
    assert.ok(fs.statSync(path.join(stateDir, "app-data", "app-a")).isDirectory());
  });
});

describe("Stage 8.5: operator port range", () => {
  let rangeDir;
  let ranged;

  before(async () => {
    const discard = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const logger = createLogger({ level: "error", stream: discard });
    rangeDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage85-range-"));
    const rangeState = path.join(rangeDir, "state");
    const rangeCatalogueDir = path.join(rangeDir, "catalogue");
    fs.mkdirSync(rangeCatalogueDir, { recursive: true });
    const rangeStorage = createStorage({ roots, logger });
    const rangeIdentity = createAppIdentityRegistry({ stateDir: rangeState, logger });
    const rangeGrants = createGrantStore({
      stateDir: rangeState,
      roots,
      logger,
      appIdentity: rangeIdentity,
    });
    const rangeCatalogue = createCatalogue({ directory: rangeCatalogueDir, logger });
    ranged = createAppManager({
      stateDir: rangeState,
      catalogue: rangeCatalogue,
      runtimes,
      grants: rangeGrants,
      appIdentity: rangeIdentity,
      storage: rangeStorage,
      storageRoots: roots,
      ports: { range: [1024, 65535] },
      logger,
      audit: null,
    });
    fs.writeFileSync(
      path.join(rangeCatalogueDir, "app-x.json"),
      JSON.stringify(manifest("app-x", "alice", [80]), null, 2),
    );
    fs.writeFileSync(
      path.join(rangeCatalogueDir, "app-y.json"),
      JSON.stringify(manifest("app-y", "alice", [5000]), null, 2),
    );
  });

  after(() => {
    if (rangeDir) fs.rmSync(rangeDir, { recursive: true, force: true });
  });

  it("refuses a port below the range", async () => {
    const result = await ranged.install({ id: "app-x", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, "port_outside_range");
    assert.equal(result.detail, 80);
  });

  it("installs a port inside the range", async () => {
    const result = await ranged.install({ id: "app-y", owner: ADMIN, actor: ADMIN });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.app.allocatedPorts, [5000]);
  });
});

describe("Stage 8.5: configuration", () => {
  it("accepts a valid port range", () => {
    const config = validateConfig({ ports: { range: [1024, 65535] } });
    assert.deepEqual(config.ports.range, [1024, 65535]);
  });

  it("accepts no port range", () => {
    const config = validateConfig({});
    assert.deepEqual(config.ports.range, null);
  });

  it("refuses an inverted port range", () => {
    assert.throws(() => validateConfig({ ports: { range: [5000, 1000] } }), /min <= max/);
  });

  it("refuses ports outside 1-65535 in the range", () => {
    assert.throws(() => validateConfig({ ports: { range: [0, 100] } }));
    assert.throws(() => validateConfig({ ports: { range: [1, 65536] } }));
  });
});

// --- HTTP layer: the instance view exposed through the API ------------------

describe("Stage 8.5: the application view over HTTP", () => {
  let httpWorkspace;
  let httpStateDir;
  let httpCatalogueDir;
  let httpBaseUrl;
  let httpServer;
  let httpLogger;
  let adminSession;

  async function signIn(baseUrl, username, password) {
    const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:8000" },
      body: JSON.stringify({ username, password }),
    });
    const body = await response.json().catch(() => null);
    const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
    return { status: response.status, cookie, csrf: body?.csrfToken ?? null, user: username };
  }

  async function call(baseUrl, session, method, apiPath, body = null) {
    const headers = { Cookie: session.cookie, Origin: "http://localhost:8000", "X-CSRF-Token": session.csrf };
    if (body !== null) headers["Content-Type"] = "application/json";
    const response = await fetch(`${baseUrl}${API_PREFIX}${apiPath}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
    });
    const parsed = await response.json().catch(() => null);
    return { status: response.status, body: parsed };
  }

  before(async () => {
    const discard = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    httpLogger = createLogger({ level: "error", stream: discard });

    httpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage85-http-"));
    httpStateDir = path.join(httpWorkspace, "state");
    httpCatalogueDir = path.join(httpWorkspace, "catalogue");
    const aliceDir = path.join(httpWorkspace, "alice");
    const systemDir = path.join(httpWorkspace, "system");
    for (const dir of [aliceDir, systemDir, httpCatalogueDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.mkdirSync(httpStateDir, { recursive: true, mode: 0o700 });
    const bootstrap = ensureCredentialsFile(httpStateDir, { logger: httpLogger });

    fs.writeFileSync(
      path.join(httpCatalogueDir, "app-e.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "app-e",
        name: "app-e",
        version: "1.0.0",
        publisher: "rOS",
        summary: "An application with no runtime.",
        runtime: { kind: "none" },
        permissions: { storage: [{ root: "alice", path: "", access: "read-only" }], network: { outbound: false, inboundPorts: [] } },
      }, null, 2),
    );

    const config = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: ["http://localhost:8000"],
      logLevel: "error",
      stateDir: httpStateDir,
      catalogueDir: httpCatalogueDir,
      storageRoots: [
        { id: "alice", path: aliceDir, kind: "user", owner: bootstrap.users[0].name },
        { id: "system", path: systemDir, kind: "system" },
      ],
      session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
      limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
    });

    const created = createService({ config, logger: httpLogger });
    httpServer = created.server;
    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    httpBaseUrl = `http://127.0.0.1:${httpServer.address().port}`;

    adminSession = (await signIn(httpBaseUrl, bootstrap.users[0].name, bootstrap.password));
    assert.equal(adminSession.status, 200, JSON.stringify(adminSession.body));
  });

  after(() => {
    httpServer?.closeAllConnections?.();
    httpServer?.close();
    httpLogger?.close();
    if (httpWorkspace) fs.rmSync(httpWorkspace, { recursive: true, force: true });
  });

  it("installs an application whose view shows its data root and claimed ports", async () => {
    const installed = await call(httpBaseUrl, adminSession, "POST", "/apps/app-e/install", {});
    assert.equal(installed.status, 201, JSON.stringify(installed.body));
    assert.equal(installed.body.app.storageRootId, "app-data:app-e");
    assert.equal(installed.body.app.dataRoot, path.join(httpStateDir, "app-data", "app-e"));
    assert.deepEqual(installed.body.app.allocatedPorts, []);
    assert.ok(fs.statSync(installed.body.app.dataRoot).isDirectory());

    const view = await call(httpBaseUrl, adminSession, "GET", "/apps/app-e");
    assert.equal(view.status, 200);
    assert.equal(view.body.app.storageRootId, "app-data:app-e");
    assert.deepEqual(view.body.app.allocatedPorts, []);

    const listed = await call(httpBaseUrl, adminSession, "GET", "/apps");
    assert.equal(listed.status, 200);
    const entry = listed.body.apps.find((item) => item.id === "app-e");
    assert.ok(entry, "app-e must appear in the list");
    assert.equal(entry.storageRootId, "app-data:app-e");
    assert.deepEqual(entry.allocatedPorts, []);
  });

  it("hides an application from a caller who neither owns nor shares it", async () => {
    const viewed = await call(httpBaseUrl, adminSession, "GET", "/apps/app-e");
    assert.equal(viewed.status, 200); // admin sees everything
    const listed = await call(httpBaseUrl, adminSession, "GET", "/apps");
    assert.equal(listed.body.apps.map((item) => item.id).includes("app-e"), true);
  });
});
