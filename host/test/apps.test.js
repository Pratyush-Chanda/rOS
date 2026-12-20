/**
 * Stage 4 tests: manifest, catalogue, runtime contract, and the application manager.
 *
 * Built-in node:test only - the service has no npm dependencies.
 *
 * The checks here are the ones that matter for the permission story: nothing is
 * granted before the owner decides, a pending request blocks a start, a removal
 * takes the grants with it, and an interrupted operation is recovered rather than
 * left half applied.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { API_PREFIX } from "../api.js";
import { ensureCredentialsFile } from "../auth.js";
import { createAppManager } from "../apps.js";
import { createCatalogue } from "../catalogue.js";
import { validateConfig } from "../config.js";
import { createGrantStore } from "../grants.js";
import { createLogger } from "../log.js";
import { compareVersions, parseManifest, permissionRequests } from "../manifest.js";
import { createNoneAdapter, createRuntimeRegistry, validateAdapter } from "../runtime.js";
import { createService } from "../server.js";
import { createStorage } from "../storage.js";

const ORIGIN = "http://localhost:8000";

let workspace;
let rootDir;
let userDir;
let catalogueDir;
let stateDir;
let baseUrl;
let server;
let logger;
let credentials;

function manifest(overrides = {}) {
  return {
    schemaVersion: 1,
    id: "notes",
    name: "Notes",
    version: "1.0.0",
    publisher: "rOS",
    summary: "A small notes application.",
    runtime: { kind: "none" },
    permissions: {
      storage: [{ root: "user", path: "", access: "read-only" }],
    },
    ...overrides,
  };
}

function writeManifest(name, value) {
  fs.writeFileSync(path.join(catalogueDir, name), JSON.stringify(value, null, 2));
}

before(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage4-"));
  rootDir = path.join(workspace, "root");
  userDir = path.join(rootDir, "user");
  catalogueDir = path.join(workspace, "catalogue");
  stateDir = path.join(workspace, "state");
  fs.mkdirSync(userDir, { recursive: true });
  fs.mkdirSync(catalogueDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, "note.txt"), "hello");

  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });

  const bootstrap = ensureCredentialsFile(stateDir, { logger });
  credentials = bootstrap.users[0];
  credentials.password = bootstrap.password;

  writeManifest("notes.json", manifest());

  const config = validateConfig({
    host: "127.0.0.1",
    port: 0,
    allowedOrigins: [ORIGIN],
    logLevel: "error",
    stateDir,
    catalogueDir,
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

// --- manifest ------------------------------------------------------------------

describe("manifest validation", () => {
  it("accepts a well formed manifest", () => {
    const result = parseManifest(JSON.stringify(manifest()));
    assert.equal(result.ok, true);
    assert.equal(result.manifest.id, "notes");
    assert.equal(result.manifest.runtime.kind, "none");
  });

  it("refuses an unknown schema version", () => {
    const result = parseManifest(JSON.stringify(manifest({ schemaVersion: 2 })));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_schema_version");
  });

  it("refuses a missing schema version", () => {
    const raw = manifest();
    delete raw.schemaVersion;
    const result = parseManifest(JSON.stringify(raw));
    assert.equal(result.reason, "missing_schema_version");
  });

  it("refuses an invalid id and an invalid version", () => {
    assert.equal(parseManifest(JSON.stringify(manifest({ id: "Not Valid" }))).reason, "invalid_id");
    assert.equal(parseManifest(JSON.stringify(manifest({ version: "one" }))).reason, "invalid_version");
  });

  it("refuses text that is not JSON", () => {
    const result = parseManifest("not json");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_json");
  });

  it("refuses network and device permissions for a runtime that runs no code", () => {
    const withNetwork = manifest({
      permissions: { storage: [], network: { outbound: true } },
    });
    const result = parseManifest(JSON.stringify(withNetwork));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "permission_not_enforceable");
    assert.equal(result.detail, "network");

    const withDevice = manifest({ permissions: { storage: [], devices: ["camera"] } });
    assert.equal(parseManifest(JSON.stringify(withDevice)).reason, "permission_not_enforceable");
  });

  it("refuses resource limits that no runtime can enforce", () => {
    const result = parseManifest(JSON.stringify(manifest({ resources: { memory: "128M" } })));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "resource_limits_not_enforceable");
  });

  it("refuses a traversal path in a storage permission", () => {
    const result = parseManifest(
      JSON.stringify(manifest({ permissions: { storage: [{ root: "user", path: "../outside" }] } })),
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_traversal");
  });

  it("gives every request a stable key", () => {
    const parsed = parseManifest(JSON.stringify(manifest()));
    const requests = permissionRequests(parsed.manifest);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].key, "storage:user:");
    assert.equal(requests[0].root, "user");
    assert.equal(requests[0].access, "read-only");
  });

  it("compares versions", () => {
    assert.ok(compareVersions("1.2.0", "1.1.9") > 0);
    assert.ok(compareVersions("1.0.0", "1.0.0") === 0);
    assert.ok(compareVersions("0.9.0", "1.0.0") < 0);
    assert.ok(compareVersions("2.0.0", "10.0.0") < 0);
  });
});

// --- catalogue -----------------------------------------------------------------

describe("catalogue", () => {
  it("reads a valid manifest", () => {
    const catalogue = createCatalogue({ directory: catalogueDir });
    const result = catalogue.read();
    assert.equal(result.errors.length, 0);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].manifest.id, "notes");
  });

  it("skips a broken manifest and records why", () => {
    const brokenDir = fs.mkdtempSync(path.join(workspace, "broken-"));
    fs.writeFileSync(path.join(brokenDir, "bad.json"), "{ not json");
    const catalogue = createCatalogue({ directory: brokenDir });
    const result = catalogue.read();
    assert.equal(result.entries.length, 0);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].reason, "invalid_json");
  });

  it("refuses a duplicate id and keeps the first one", () => {
    const duplicateDir = fs.mkdtempSync(path.join(workspace, "duplicate-"));
    fs.writeFileSync(path.join(duplicateDir, "a.json"), JSON.stringify(manifest({ name: "First" })));
    fs.writeFileSync(path.join(duplicateDir, "b.json"), JSON.stringify(manifest({ name: "Second" })));
    const catalogue = createCatalogue({ directory: duplicateDir });
    const result = catalogue.read();
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].manifest.name, "First");
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].reason, "duplicate_id");
  });

  it("returns nothing for a directory that does not exist", () => {
    const catalogue = createCatalogue({ directory: path.join(workspace, "missing") });
    assert.deepEqual(catalogue.read().entries, []);
  });
});

// --- runtime contract ----------------------------------------------------------

describe("runtime contract", () => {
  it("refuses an adapter that does not declare a boundary", () => {
    const result = validateAdapter({
      kind: "none",
      create() {}, start() {}, stop() {}, status() {}, health() {}, remove() {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "missing_isolation_boundary");
  });

  it("refuses an adapter whose boundary is not enforced", () => {
    const result = validateAdapter({
      kind: "none",
      isolation: { boundary: "process", description: "x", enforced: false },
      create() {}, start() {}, stop() {}, status() {}, health() {}, remove() {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unenforced_isolation_boundary");
  });

  it("refuses an incomplete adapter", () => {
    const result = validateAdapter({
      kind: "none",
      isolation: { boundary: "no-code", description: "x", enforced: true },
      create() {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "incomplete_adapter");
  });

  it("does not register a refused adapter", () => {
    const registry = createRuntimeRegistry({
      adapters: [{ kind: "oci", isolation: { boundary: "container", description: "x", enforced: false } }],
      logger,
    });
    assert.equal(registry.supports("oci"), false);
    assert.deepEqual(registry.kinds(), []);
  });

  it("reports the boundary of a registered adapter", () => {
    const registry = createRuntimeRegistry({ adapters: [], logger });
    const withNone = createRuntimeRegistry({ adapters: [createNoneAdapter()], logger });
    assert.deepEqual(registry.kinds(), []);
    assert.equal(withNone.supports("none"), true);
    const described = withNone.describe();
    assert.equal(described.length, 1);
    assert.equal(described[0].isolation.boundary, "no-code");
    assert.equal(described[0].isolation.enforced, true);
  });
});

// --- application manager --------------------------------------------------------

describe("application manager", () => {
  let managerState;
  let managerRoot;
  let managerCatalogue;
  let manager;

  before(() => {
    managerState = fs.mkdtempSync(path.join(workspace, "mgr-state-"));
    managerRoot = path.join(workspace, "mgr-root");
    const cataloguePath = fs.mkdtempSync(path.join(workspace, "mgr-cat-"));
    fs.mkdirSync(managerRoot, { recursive: true });
    fs.mkdirSync(path.join(managerRoot, "data"), { recursive: true });
    fs.writeFileSync(
      path.join(cataloguePath, "app.json"),
      JSON.stringify(
        manifest({
          id: "demo",
          name: "Demo",
          version: "1.0.0",
          permissions: { storage: [{ root: "user", path: "data", access: "read-write" }] },
        }),
      ),
    );
    managerCatalogue = createCatalogue({ directory: cataloguePath });
    const roots = [{ id: "user", path: managerRoot, kind: "user", owner: "admin", readOnly: false }];
    const identity = createIdentity(managerState);
    const grants = createGrantStore({
      stateDir: managerState,
      roots,
      logger,
      appIdentity: identity,
    });
    manager = createAppManager({
      stateDir: managerState,
      catalogue: managerCatalogue,
      runtimes: createRuntimeRegistry({ adapters: [createNoneAdapter()], logger }),
      grants,
      appIdentity: identity,
      storageRoots: roots,
      logger,
    });
  });

  it("installs an application and leaves its permissions pending", async () => {
    const result = await manager.install({ id: "demo", owner: "admin" });
    assert.equal(result.ok, true);
    assert.equal(result.app.state, "installed");
    assert.equal(result.app.permissions.length, 1);
    assert.equal(result.app.permissions[0].decision, "pending");
    assert.equal(result.app.permissions[0].grantId, null);
  });

  it("refuses to install the same application twice", async () => {
    const result = await manager.install({ id: "demo", owner: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "already_installed");
  });

  it("refuses to install an application that is not in the catalogue", async () => {
    const result = await manager.install({ id: "missing", owner: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_in_catalogue");
  });

  it("creates no grant until the request is approved", async () => {
    const grants = readGrants(managerState);
    assert.equal(grants.filter((grant) => grant.subject.type === "app").length, 0);
  });

  it("refuses to start while a request is pending", async () => {
    const result = await manager.start({ id: "demo", actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "permissions_pending");
  });

  it("creates a grant when the request is approved", async () => {
    const app = manager.get("demo");
    const key = app.permissions[0].key;
    const result = manager.decidePermissions({
      id: "demo",
      decisions: [{ key, decision: "approved" }],
      actor: "admin",
    });
    assert.equal(result.ok, true);
    assert.equal(result.results[0].ok, true);
    const grants = readGrants(managerState);
    const grant = grants.find((entry) => entry.subject.type === "app");
    assert.ok(grant);
    assert.equal(grant.object.rootId, "user");
    assert.equal(grant.object.path, "data");
    assert.deepEqual([...grant.actions].sort(), ["list", "read", "write"]);
    assert.equal(grant.mode, "read-write");
  });

  it("refuses to decide the same request twice", async () => {
    const app = manager.get("demo");
    const result = manager.decidePermissions({
      id: "demo",
      decisions: [{ key: app.permissions[0].key, decision: "denied" }],
      actor: "admin",
    });
    assert.equal(result.ok, true);
    assert.equal(result.results[0].ok, false);
    assert.equal(result.results[0].reason, "already_decided");
  });

  it("refuses an invalid decision", () => {
    assert.equal(
      manager.decidePermissions({ id: "demo", decisions: [{ key: "x", decision: "maybe" }] }).reason,
      "invalid_decision",
    );
    assert.equal(manager.decidePermissions({ id: "demo", decisions: [] }).reason, "no_decisions");
  });

  it("refuses to start a runtime that runs no code", async () => {
    const result = await manager.start({ id: "demo", actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "runtime_not_startable");
  });

  it("reports the health of an application that runs no code", async () => {
    const result = await manager.health("demo");
    assert.equal(result.ok, true);
    assert.equal(result.health.status, "not_applicable");
  });

  it("removes the application and takes its grant with it", async () => {
    const result = await manager.remove({ id: "demo", owner: "admin" });
    assert.equal(result.ok, true);
    assert.equal(manager.get("demo"), null);
    const grants = readGrants(managerState);
    const grant = grants.find((entry) => entry.subject.type === "app");
    assert.ok(grant);
    assert.ok(grant.revokedAt, "the grant must be revoked, not deleted");
  });

  it("replays an interrupted install", async () => {
    const interruptedState = fs.mkdtempSync(path.join(workspace, "interrupted-"));
    const cataloguePath = fs.mkdtempSync(path.join(workspace, "interrupted-cat-"));
    fs.writeFileSync(
      path.join(cataloguePath, "half.json"),
      JSON.stringify(manifest({ id: "half", name: "Half" })),
    );
    const roots = [{ id: "user", path: managerRoot, kind: "user", owner: "admin", readOnly: false }];
    const identity = createIdentity(interruptedState);
    const grants = createGrantStore({ stateDir: interruptedState, roots, logger, appIdentity: identity });
    const appManager = createAppManager({
      stateDir: interruptedState,
      catalogue: createCatalogue({ directory: cataloguePath }),
      runtimes: createRuntimeRegistry({ adapters: [createNoneAdapter()], logger }),
      grants,
      appIdentity: identity,
      storageRoots: roots,
      logger,
    });
    // A record left behind by an install that was interrupted after the first step.
    fs.writeFileSync(
      path.join(interruptedState, "applications.json"),
      JSON.stringify({
        version: 1,
        applications: [
          {
            id: "half",
            name: "Half",
            version: "1.0.0",
            runtime: { kind: "none" },
            manifest: manifest({ id: "half", name: "Half" }),
            state: "installing",
            owner: "admin",
            identityId: "half",
            installedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            permissions: [],
            journal: { operation: "install", startedAt: "2026-01-01T00:00:00.000Z" },
          },
        ],
      }),
    );

    const recovered = await appManager.recover();
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].result, "completed");
    const app = appManager.get("half");
    assert.equal(app.state, "installed");
    assert.equal(app.journal, null);
    assert.equal(app.permissions[0].decision, "pending");
  });

  it("refuses an application that asks for a root it does not own", async () => {
    const otherState = fs.mkdtempSync(path.join(workspace, "other-state-"));
    const cataloguePath = fs.mkdtempSync(path.join(workspace, "other-cat-"));
    fs.writeFileSync(
      path.join(cataloguePath, "foreign.json"),
      JSON.stringify(
        manifest({
          id: "foreign",
          name: "Foreign",
          permissions: { storage: [{ root: "system", path: "", access: "read-only" }] },
        }),
      ),
    );
    const roots = [
      { id: "user", path: managerRoot, kind: "user", owner: "admin", readOnly: false },
      { id: "system", path: path.join(workspace, "system"), kind: "system" },
    ];
    const identity = createIdentity(otherState);
    const grants = createGrantStore({ stateDir: otherState, roots, logger, appIdentity: identity });
    const appManager = createAppManager({
      stateDir: otherState,
      catalogue: createCatalogue({ directory: cataloguePath }),
      runtimes: createRuntimeRegistry({ adapters: [createNoneAdapter()], logger }),
      grants,
      appIdentity: identity,
      storageRoots: roots,
      logger,
    });
    const result = await appManager.install({ id: "foreign", owner: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "system_root_not_grantable");
  });

  it("refuses an application that asks for an unknown root", async () => {
    const otherState = fs.mkdtempSync(path.join(workspace, "unknown-root-"));
    const cataloguePath = fs.mkdtempSync(path.join(workspace, "unknown-cat-"));
    fs.writeFileSync(
      path.join(cataloguePath, "nowhere.json"),
      JSON.stringify(
        manifest({
          id: "nowhere",
          name: "Nowhere",
          permissions: { storage: [{ root: "missing", path: "", access: "read-only" }] },
        }),
      ),
    );
    const roots = [{ id: "user", path: managerRoot, kind: "user", owner: "admin", readOnly: false }];
    const identity = createIdentity(otherState);
    const grants = createGrantStore({ stateDir: otherState, roots, logger, appIdentity: identity });
    const appManager = createAppManager({
      stateDir: otherState,
      catalogue: createCatalogue({ directory: cataloguePath }),
      runtimes: createRuntimeRegistry({ adapters: [createNoneAdapter()], logger }),
      grants,
      appIdentity: identity,
      storageRoots: roots,
      logger,
    });
    const result = await appManager.install({ id: "nowhere", owner: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_root");
  });
});

function readGrants(stateDir) {
  const file = path.join(stateDir, "grants.json");
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function createIdentity(stateDir) {
  const file = path.join(stateDir, "apps.json");
  const entries = [];
  return {
    file,
    register({ id, owner, label }) {
      if (entries.some((entry) => entry.id === id)) return { ok: false, reason: "already_registered" };
      const app = { id, owner, label: label ?? id, registeredAt: new Date().toISOString() };
      entries.push(app);
      return { ok: true, app };
    },
    unregister({ id }) {
      const index = entries.findIndex((entry) => entry.id === id);
      if (index === -1) return { ok: false, reason: "not_found" };
      const [removed] = entries.splice(index, 1);
      return { ok: true, app: removed };
    },
    list() {
      return [...entries];
    },
    get(id) {
      return entries.find((entry) => entry.id === id) ?? null;
    },
  };
}

// --- application API -------------------------------------------------------------

describe("application API", () => {
  let cookie;
  let csrf;

  before(async () => {
    const session = await login(credentials.name, credentials.password);
    cookie = session.cookie;
    csrf = session.body.csrfToken;
  });

  it("lists the catalogue", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/catalogue`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.entries.some((entry) => entry.manifest.id === "notes"));
  });

  it("lists the supported runtimes with their isolation boundary", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/runtimes`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.runtimes.length, 1);
    assert.equal(body.runtimes[0].kind, "none");
    assert.equal(body.runtimes[0].isolation.boundary, "no-code");
    assert.equal(body.runtimes[0].isolation.enforced, true);
  });

  it("installs an application and reports pending permissions", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/apps/notes/install`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.app.id, "notes");
    assert.equal(body.app.state, "installed");
    assert.equal(body.app.permissions[0].decision, "pending");
  });

  it("refuses to install the same application twice", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/apps/notes/install`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 409);
  });

  it("refuses to start while a permission request is pending", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/apps/notes/start`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.error.reason, "permissions_pending");
  });

  it("approves a permission request and creates the grant", async () => {
    const listed = await fetch(`${baseUrl}${API_PREFIX}/apps/notes/permissions`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    const body = await listed.json();
    const key = body.permissions[0].key;

    const response = await fetch(`${baseUrl}${API_PREFIX}/apps/notes/permissions`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ decisions: [{ key, decision: "approved" }] }),
    });
    assert.equal(response.status, 200);
    const decided = await response.json();
    assert.equal(decided.results[0].ok, true);
    assert.equal(decided.permissions[0].decision, "approved");
  });

  it("lets the application use the granted storage", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=user&path=`, {
      headers: { Cookie: cookie, Origin: ORIGIN, "X-Ros-App-Id": "notes" },
    });
    assert.equal(response.status, 200);
  });

  it("reports the health of the application", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/apps/notes/health`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.health.status, "not_applicable");
  });

  it("refuses a start for a runtime that runs no code", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/apps/notes/start`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.reason, "runtime_not_startable");
  });

  it("removes the application and revokes the grant", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/apps/notes`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ORIGIN, "X-CSRF-Token": csrf },
    });
    assert.equal(response.status, 200);

    const storage = await fetch(`${baseUrl}${API_PREFIX}/storage/entries?root=user&path=`, {
      headers: { Cookie: cookie, Origin: ORIGIN, "X-Ros-App-Id": "notes" },
    });
    assert.equal(storage.status, 403);
  });

  it("records the application operations in the audit stream", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/audit/events?limit=500`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    const body = await response.json();
    assert.ok(body.events.some((event) => event.action === "app.install"));
    assert.ok(body.events.some((event) => event.action === "app.permissions.decide"));
    assert.ok(body.events.some((event) => event.action === "app.remove"));
  });
});
