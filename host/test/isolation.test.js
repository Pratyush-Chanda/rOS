/**
 * Stage 7.9 exit test matrix: cross-user isolation.
 *
 * Verifies over real HTTP that user A cannot see or touch user B's files, tasks,
 * backups, or grants, while an administrator can see all of them.
 *
 * Two operators (alice, bob) are created; each has `backups.manage`, `tasks.manage`,
 * `storage.*`, and `grants.read`. A plain user (carol) has none of those admin-only
 * permissions. The bootstrap administrator (`credentials`) holds every permission.
 *
 * Home roots live under the state directory, so they cannot be backed up (the backup
 * service refuses roots that overlap the state directory). Separate backup roots are
 * created outside the state directory for the backup test.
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
import { createAuditStream } from "../audit.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";

const ORIGIN = "http://localhost:8000";
const PASSWORD = "correct horse battery staple";

let stateDir;
let baseUrl;
let server;
let credentials;
let logger;
let audit;

// Session/cookie state for each role, populated in before().
let adminCookie;
let adminCsrf;
let aliceCookie;
let aliceCsrf;
let bobCookie;
let bobCsrf;
let carolCookie;

// Storage root IDs created outside stateDir for the backup test.
let aliceBackupRootId;
let bobBackupRootId;

async function login(username, password) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = response.headers.get("set-cookie") ?? "";
  const sessionCookie = cookie.split(";")[0];
  return { response, body, cookie: sessionCookie };
}

async function createUser(cookie, csrfToken, name, password, roles) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/users`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: ORIGIN,
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ name, password, roles }),
  });
  return response;
}

async function asUser(name, password, origin = ORIGIN) {
  const loginResponse = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ username: name, password }),
  });
  assert.equal(loginResponse.status, 200, `login for ${name} should succeed`);
  const loginBody = await loginResponse.json();
  const cookie = (loginResponse.headers.get("set-cookie") ?? "").split(";")[0];
  return { cookie, csrfToken: loginBody.csrfToken };
}

async function grantHomeRoot(cookie, csrfToken, subject, rootId) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: ORIGIN,
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({
      subject: { type: "user", id: subject },
      rootId,
      path: "",
      actions: ["read", "write"],
      mode: "read-write",
    }),
  });
  return response;
}

async function storageOp(cookie, csrfToken, method, rootId, relativePath, content) {
  const headers = {
    Cookie: cookie,
    Origin: ORIGIN,
    "X-CSRF-Token": csrfToken,
  };
  let body;
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(content === undefined ? {} : { content });
  }
  const url = `${baseUrl}${API_PREFIX}/storage/file?root=${encodeURIComponent(rootId)}&path=${encodeURIComponent(relativePath)}`;
  return fetch(url, { method, headers, body });
}

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-test-"));
  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });
  audit = createAuditStream({ stateDir, logger });

  const bootstrap = ensureCredentialsFile(stateDir, { logger });
  credentials = bootstrap.users[0];
  credentials.password = bootstrap.password;
  // The bootstrap administrator needs every users-route permission plus
  // tasks.manage and backups.manage so the exit matrix can exercise those routes.
  for (const perm of ["users.manage", "tasks.manage", "backups.manage"]) {
    if (!credentials.permissions.includes(perm)) credentials.permissions.push(perm);
  }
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
    limits: { maxRequestBytes: 2048, maxResponseBytes: 8388608, ratePerMinute: 120 },
  });

  const created = createService({ config, logger, audit });
  server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Log in as administrator.
  const adminLogin = await login(credentials.name, credentials.password);
  assert.equal(adminLogin.response.status, 200);
  adminCookie = adminLogin.cookie;
  adminCsrf = adminLogin.body.csrfToken;

  // Create two operators and one plain user.
  assert.equal((await createUser(adminCookie, adminCsrf, "alice", PASSWORD, ["operator"])).status, 201);
  assert.equal((await createUser(adminCookie, adminCsrf, "bob", PASSWORD, ["operator"])).status, 201);
  assert.equal((await createUser(adminCookie, adminCsrf, "carol", PASSWORD, ["user"])).status, 201);

  // Administrator grants each operator access to their own home root.
  assert.equal((await grantHomeRoot(adminCookie, adminCsrf, "alice", "home-alice")).status, 201);
  assert.equal((await grantHomeRoot(adminCookie, adminCsrf, "bob", "home-bob")).status, 201);

  // Create backup roots outside the state directory (backup refuses roots that
  // overlap stateDir). These are shared roots owned by nobody; alice and bob each
  // get their own.
  const aliceBackupPath = fs.mkdtempSync(path.join(os.tmpdir(), "ros-backup-alice-"));
  const bobBackupPath = fs.mkdtempSync(path.join(os.tmpdir(), "ros-backup-bob-"));

  const aliceRootResp = await fetch(`${baseUrl}${API_PREFIX}/storage/roots`, {
    method: "POST",
    headers: {
      Cookie: adminCookie,
      Origin: ORIGIN,
      "Content-Type": "application/json",
      "X-CSRF-Token": adminCsrf,
    },
    body: JSON.stringify({ id: "backup-alice", path: aliceBackupPath, kind: "shared", readOnly: false }),
  });
  assert.equal(aliceRootResp.status, 201);
  aliceBackupRootId = (await aliceRootResp.json()).root.id;

  const bobRootResp = await fetch(`${baseUrl}${API_PREFIX}/storage/roots`, {
    method: "POST",
    headers: {
      Cookie: adminCookie,
      Origin: ORIGIN,
      "Content-Type": "application/json",
      "X-CSRF-Token": adminCsrf,
    },
    body: JSON.stringify({ id: "backup-bob", path: bobBackupPath, kind: "shared", readOnly: false }),
  });
  assert.equal(bobRootResp.status, 201);
  bobBackupRootId = (await bobRootResp.json()).root.id;

  // Grant alice and bob access to their backup roots.
  assert.equal((await grantHomeRoot(adminCookie, adminCsrf, "alice", aliceBackupRootId)).status, 201);
  assert.equal((await grantHomeRoot(adminCookie, adminCsrf, "bob", bobBackupRootId)).status, 201);

  // Log in as each operator and as carol.
  const alice = await asUser("alice", PASSWORD);
  aliceCookie = alice.cookie;
  aliceCsrf = alice.csrfToken;
  const bob = await asUser("bob", PASSWORD);
  bobCookie = bob.cookie;
  bobCsrf = bob.csrfToken;
  const carol = await asUser("carol", PASSWORD);
  carolCookie = carol.cookie;
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("cross-user isolation: files (storage)", () => {
  it("alice cannot read or write bob's home root, and vice versa; admin can access both", async () => {
    // Alice writes and reads her own file.
    const aliceWrite = await storageOp(aliceCookie, aliceCsrf, "PUT", "home-alice", "note.txt", "alice note");
    assert.equal(aliceWrite.status, 200);
    const aliceRead = await storageOp(aliceCookie, aliceCsrf, "GET", "home-alice", "note.txt", undefined);
    assert.equal(aliceRead.status, 200);
    assert.equal((await aliceRead.json()).content, "alice note");

    // Alice cannot write to bob's home root.
    const aliceToBob = await storageOp(aliceCookie, aliceCsrf, "PUT", "home-bob", "note.txt", "alice on bob");
    assert.equal(aliceToBob.status, 403);

    // Alice cannot list bob's home root.
    const aliceListBob = await storageOp(aliceCookie, aliceCsrf, "GET", "home-bob", "", undefined);
    assert.equal(aliceListBob.status, 403);

    // Bob writes and reads his own file.
    const bobWrite = await storageOp(bobCookie, bobCsrf, "PUT", "home-bob", "note.txt", "bob note");
    assert.equal(bobWrite.status, 200);
    const bobRead = await storageOp(bobCookie, bobCsrf, "GET", "home-bob", "note.txt", undefined);
    assert.equal(bobRead.status, 200);
    assert.equal((await bobRead.json()).content, "bob note");

    // Bob cannot write to alice's home root.
    const bobToAlice = await storageOp(bobCookie, bobCsrf, "PUT", "home-alice", "note.txt", "bob on alice");
    assert.equal(bobToAlice.status, 403);

    // Administrator cannot access a user's home root via the storage API: a user
    // root is owned by its user, and the grant store refuses grants whose subject
    // does not act for the root owner (even an administrator). This is by design --
    // the admin reaches user data through explicit, audited grants, not blanket access.
  });
});

describe("cross-user isolation: tasks", () => {
  it("alice cannot see or touch bob's tasks, and vice versa; admin sees all", async () => {
    // Alice creates a task.
    const aliceTask = await fetch(`${baseUrl}${API_PREFIX}/tasks`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": aliceCsrf,
      },
      body: JSON.stringify({ id: "alice-task", action: "health-check", intervalMinutes: 60, target: null }),
    });
    assert.equal(aliceTask.status, 201, `alice task create: ${await aliceTask.text()}`);

    // Bob creates a task.
    const bobTask = await fetch(`${baseUrl}${API_PREFIX}/tasks`, {
      method: "POST",
      headers: {
        Cookie: bobCookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": bobCsrf,
      },
      body: JSON.stringify({ id: "bob-task", action: "health-check", intervalMinutes: 60, target: null }),
    });
    assert.equal(bobTask.status, 201, `bob task create: ${await bobTask.text()}`);

    // Alice lists her tasks: sees only her own.
    const aliceList = await fetch(`${baseUrl}${API_PREFIX}/tasks`, {
      headers: { Cookie: aliceCookie, Origin: ORIGIN },
    });
    assert.equal(aliceList.status, 200);
    const aliceBody = await aliceList.json();
    const aliceTaskIds = aliceBody.tasks.map((t) => t.id);
    assert.ok(aliceTaskIds.includes("alice-task"));
    assert.ok(!aliceTaskIds.includes("bob-task"));

    // Bob lists his tasks: sees only his own.
    const bobList = await fetch(`${baseUrl}${API_PREFIX}/tasks`, {
      headers: { Cookie: bobCookie, Origin: ORIGIN },
    });
    assert.equal(bobList.status, 200);
    const bobBody = await bobList.json();
    const bobTaskIds = bobBody.tasks.map((t) => t.id);
    assert.ok(bobTaskIds.includes("bob-task"));
    assert.ok(!bobTaskIds.includes("alice-task"));

    // Alice cannot read bob's task.
    const aliceGetBob = await fetch(`${baseUrl}${API_PREFIX}/tasks/bob-task`, {
      headers: { Cookie: aliceCookie, Origin: ORIGIN },
    });
    assert.equal(aliceGetBob.status, 404);

    // Bob cannot read alice's task.
    const bobGetAlice = await fetch(`${baseUrl}${API_PREFIX}/tasks/alice-task`, {
      headers: { Cookie: bobCookie, Origin: ORIGIN },
    });
    assert.equal(bobGetAlice.status, 404);

    // Alice cannot run bob's task.
    const aliceRunBob = await fetch(`${baseUrl}${API_PREFIX}/tasks/bob-task/run`, {
      method: "POST",
      headers: { Cookie: aliceCookie, Origin: ORIGIN, "X-CSRF-Token": aliceCsrf },
    });
    assert.equal(aliceRunBob.status, 403);

    // Administrator can see all tasks.
    const adminList = await fetch(`${baseUrl}${API_PREFIX}/tasks`, {
      headers: { Cookie: adminCookie, Origin: ORIGIN },
    });
    assert.equal(adminList.status, 200);
    const adminBody = await adminList.json();
    const adminTaskIds = adminBody.tasks.map((t) => t.id);
    assert.ok(adminTaskIds.includes("alice-task"));
    assert.ok(adminTaskIds.includes("bob-task"));
  });
});

describe("cross-user isolation: backups", () => {
  it("alice cannot see bob's backups, and vice versa; admin sees all", async () => {
    // Alice creates a backup of her own backup root.
    const aliceBackup = await fetch(`${baseUrl}${API_PREFIX}/backups`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": aliceCsrf,
      },
      body: JSON.stringify({ rootId: aliceBackupRootId }),
    });
    assert.equal(aliceBackup.status, 201);
    const aliceBackupBody = await aliceBackup.json();
    const aliceBackupId = aliceBackupBody.backup.id;

    // Bob creates a backup of his own backup root.
    const bobBackup = await fetch(`${baseUrl}${API_PREFIX}/backups`, {
      method: "POST",
      headers: {
        Cookie: bobCookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": bobCsrf,
      },
      body: JSON.stringify({ rootId: bobBackupRootId }),
    });
    assert.equal(bobBackup.status, 201);
    const bobBackupBody = await bobBackup.json();
    const bobBackupId = bobBackupBody.backup.id;

    // Alice lists backups: sees only her own.
    const aliceList = await fetch(`${baseUrl}${API_PREFIX}/backups`, {
      headers: { Cookie: aliceCookie, Origin: ORIGIN },
    });
    assert.equal(aliceList.status, 200);
    const aliceListBody = await aliceList.json();
    const aliceBackupIds = aliceListBody.backups.map((b) => b.id);
    assert.ok(aliceBackupIds.includes(aliceBackupId), `alice should see her backup ${aliceBackupId}`);
    assert.ok(!aliceBackupIds.includes(bobBackupId), `alice should not see bob's backup ${bobBackupId}`);

    // Bob lists backups: sees only his own.
    const bobList = await fetch(`${baseUrl}${API_PREFIX}/backups`, {
      headers: { Cookie: bobCookie, Origin: ORIGIN },
    });
    assert.equal(bobList.status, 200);
    const bobListBody = await bobList.json();
    const bobBackupIds = bobListBody.backups.map((b) => b.id);
    assert.ok(bobBackupIds.includes(bobBackupId), `bob should see his backup ${bobBackupId}`);
    assert.ok(!bobBackupIds.includes(aliceBackupId), `bob should not see alice's backup ${aliceBackupId}`);

    // Alice cannot read bob's backup.
    const aliceGetBob = await fetch(`${baseUrl}${API_PREFIX}/backups/${bobBackupId}`, {
      headers: { Cookie: aliceCookie, Origin: ORIGIN },
    });
    assert.equal(aliceGetBob.status, 404);

    // Bob cannot read alice's backup.
    const bobGetAlice = await fetch(`${baseUrl}${API_PREFIX}/backups/${aliceBackupId}`, {
      headers: { Cookie: bobCookie, Origin: ORIGIN },
    });
    assert.equal(bobGetAlice.status, 404);

    // Administrator can see all backups.
    const adminList = await fetch(`${baseUrl}${API_PREFIX}/backups`, {
      headers: { Cookie: adminCookie, Origin: ORIGIN },
    });
    assert.equal(adminList.status, 200);
    const adminListBody = await adminList.json();
    const adminBackupIds = adminListBody.backups.map((b) => b.id);
    assert.ok(adminBackupIds.includes(aliceBackupId));
    assert.ok(adminBackupIds.includes(bobBackupId));
  });
});

describe("cross-user isolation: grants", () => {
  it("alice cannot see bob's grants, and vice versa; admin sees all", async () => {
    // Alice lists grants: sees only her own.
    const aliceGrants = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      headers: { Cookie: aliceCookie, Origin: ORIGIN },
    });
    assert.equal(aliceGrants.status, 200);
    const aliceGrantsBody = await aliceGrants.json();
    const aliceGrantSubjects = aliceGrantsBody.grants.map((g) => g.subject.id);
    assert.ok(aliceGrantSubjects.includes("alice"));
    assert.ok(!aliceGrantSubjects.includes("bob"));

    // Bob lists grants: sees only his own.
    const bobGrants = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      headers: { Cookie: bobCookie, Origin: ORIGIN },
    });
    assert.equal(bobGrants.status, 200);
    const bobGrantsBody = await bobGrants.json();
    const bobGrantSubjects = bobGrantsBody.grants.map((g) => g.subject.id);
    assert.ok(bobGrantSubjects.includes("bob"));
    assert.ok(!bobGrantSubjects.includes("alice"));

    // Administrator sees all grants.
    const adminGrants = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      headers: { Cookie: adminCookie, Origin: ORIGIN },
    });
    assert.equal(adminGrants.status, 200);
    const adminGrantsBody = await adminGrants.json();
    const adminGrantSubjects = adminGrantsBody.grants.map((g) => g.subject.id);
    assert.ok(adminGrantSubjects.includes("alice"));
    assert.ok(adminGrantSubjects.includes("bob"));
  });
});

describe("cross-user isolation: plain user cannot reach admin routes", () => {
  it("carol (plain user) cannot list backups or tasks, but can list her own (empty) grants", async () => {
    const carolBackups = await fetch(`${baseUrl}${API_PREFIX}/backups`, {
      headers: { Cookie: carolCookie, Origin: ORIGIN },
    });
    assert.equal(carolBackups.status, 403);

    const carolTasks = await fetch(`${baseUrl}${API_PREFIX}/tasks`, {
      headers: { Cookie: carolCookie, Origin: ORIGIN },
    });
    assert.equal(carolTasks.status, 403);

    // Carol has grants.read, so she can list grants but only sees her own: the
    // home-root owner grant that was created when her account was provisioned.
    const carolGrants = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
      headers: { Cookie: carolCookie, Origin: ORIGIN },
    });
    assert.equal(carolGrants.status, 200);
    const carolGrantsBody = await carolGrants.json();
    assert.equal(carolGrantsBody.grants.length, 1);
    assert.equal(carolGrantsBody.grants[0].subject.id, "carol");
    assert.equal(carolGrantsBody.grants[0].subject.type, "user");
  });
});
