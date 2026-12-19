/**
 * Tests for multi-user administration and role management.
 *
 * Built-in node:test only - the service has no npm dependencies.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { ensureCredentialsFile, verifyPassword } from "../auth.js";
import { PERMISSIONS } from "../policy.js";
import { createUserStore, describeRoles, ROLES, validateRoles } from "../users.js";
import { createStorage } from "../storage.js";
import { createGrantStore } from "../grants.js";

const PASSWORD = "correct horse battery staple";

let stateDir;
let store;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-users-"));
  ensureCredentialsFile(stateDir);
  store = createUserStore({ stateDir });
});

afterEach(() => {
  if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
});

function readFile() {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "credentials.json"), "utf8"));
}

describe("roles", () => {
  it("defines admin, operator, and user", () => {
    const ids = ROLES.map((role) => role.id);
    assert.deepEqual(ids, ["admin", "operator", "user"]);
  });

  it("freezes the role list", () => {
    assert.equal(Object.isFrozen(ROLES), true);
  });

  it("gives every role a label and a permission list", () => {
    for (const role of ROLES) {
      assert.equal(typeof role.id, "string");
      assert.equal(typeof role.label, "string");
      assert.ok(role.label.length > 0);
      assert.ok(Array.isArray(role.permissions));
    }
  });

  it("uses role identifiers that match the role id pattern", () => {
    for (const role of ROLES) {
      assert.match(role.id, /^[a-z][a-z0-9_-]{0,31}$/);
    }
  });

  it("uses only permissions from the policy vocabulary", () => {
    for (const role of ROLES) {
      for (const permission of role.permissions) {
        assert.ok(PERMISSIONS.includes(permission), `${permission} is not a known permission`);
      }
    }
  });

  it("gives the administrator every policy permission", () => {
    const admin = ROLES.find((role) => role.id === "admin");
    for (const permission of PERMISSIONS) {
      assert.ok(admin.permissions.includes(permission), `${permission} is missing from admin`);
    }
  });

  it("gives the operator the documented permissions", () => {
    const operator = ROLES.find((role) => role.id === "operator");
    assert.deepEqual([...operator.permissions].sort(), [
      "apps.launch",
      "apps.manage",
      "apps.read",
      "backups.manage",
      "grants.read",
      "host.info.read",
      "host.logs.read",
      "storage.list",
      "storage.read",
      "storage.write",
      "tasks.manage",
    ]);
  });

  it("gives the ordinary user the documented permissions", () => {
    const user = ROLES.find((role) => role.id === "user");
    assert.deepEqual([...user.permissions].sort(), [
      "apps.launch",
      "apps.manage",
      "apps.read",
      "grants.read",
      "host.info.read",
      "storage.list",
      "storage.read",
      "storage.write",
    ]);
  });

  it("does not let the operator or the user manage users", () => {
    for (const id of ["operator", "user"]) {
      const role = ROLES.find((entry) => entry.id === id);
      assert.equal(role.permissions.includes("users.manage"), false);
      assert.equal(role.permissions.includes("system.admin"), false);
    }
  });

  it("validates a list of role identifiers", () => {
    const result = validateRoles(["user", "operator"]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.roles, ["user", "operator"]);
  });

  it("refuses an unknown role", () => {
    const result = validateRoles(["wizard"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_role");
  });

  it("refuses a value that is not a list of roles", () => {
    for (const raw of ["admin", null, undefined, 42, [null], [{}]]) {
      const result = validateRoles(raw);
      assert.equal(result.ok, false);
      assert.equal(result.reason, "unknown_role");
    }
  });

  it("describes the roles for an API response", () => {
    const described = describeRoles();
    assert.equal(described.length, ROLES.length);
    for (const role of described) {
      assert.deepEqual(Object.keys(role).sort(), ["id", "label", "permissions"]);
    }
  });
});

describe("user records", () => {
  it("creates, lists, and reads a user back", () => {
    const created = store.create({ name: "alice", password: PASSWORD, roles: ["user"], actor: "admin" });
    assert.equal(created.ok, true);
    assert.equal(created.user.name, "alice");
    assert.deepEqual(created.user.roles, ["user"]);
    assert.equal(created.user.disabled, false);

    const listed = store.list();
    const alice = listed.find((user) => user.name === "alice");
    assert.ok(alice);
    assert.deepEqual(alice.roles, ["user"]);

    const fetched = store.get("alice");
    assert.equal(fetched.name, "alice");
    assert.equal(store.get("nobody"), null);
  });

  it("never exposes the salt or the password hash", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const raw = JSON.stringify(store.get("alice"));
    assert.equal(raw.includes("salt"), false);
    assert.equal(raw.includes("passwordHash"), false);
    assert.equal(raw.includes(PASSWORD), false);
  });

  it("stores the union of the permissions of the roles", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user", "operator"] });
    const expected = [...new Set([...ROLES[1].permissions, ...ROLES[2].permissions])].sort();
    assert.deepEqual([...store.get("alice").permissions].sort(), expected);
  });

  it("grants nothing to a user without a role", () => {
    store.create({ name: "alice", password: PASSWORD, roles: [] });
    assert.deepEqual(store.get("alice").permissions, []);
  });

  it("refuses an invalid name", () => {
    for (const name of ["", "Alice", "-alice", ".alice", "a".repeat(33), "al ice"]) {
      const result = store.create({ name, password: PASSWORD, roles: ["user"] });
      assert.equal(result.ok, false, `${name} should be refused`);
      assert.equal(result.reason, "invalid_name");
    }
  });

  it("refuses an invalid password", () => {
    const short = store.create({ name: "alice", password: "short", roles: ["user"] });
    assert.equal(short.ok, false);
    assert.equal(short.reason, "invalid_password");

    const long = store.create({ name: "alice", password: "x".repeat(257), roles: ["user"] });
    assert.equal(long.ok, false);
    assert.equal(long.reason, "invalid_password");

    const missing = store.create({ name: "alice", roles: ["user"] });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "invalid_password");
  });

  it("refuses an unknown role", () => {
    const result = store.create({ name: "alice", password: PASSWORD, roles: ["wizard"] });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_role");
  });

  it("refuses a duplicate name", () => {
    assert.equal(store.create({ name: "alice", password: PASSWORD, roles: ["user"] }).ok, true);
    const again = store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    assert.equal(again.ok, false);
    assert.equal(again.reason, "already_exists");
  });

  it("removes a user", async () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const removed = await store.remove("alice", { actor: "admin" });
    assert.equal(removed.ok, true);
    assert.equal(store.get("alice"), null);
  });

  it("refuses to remove an unknown user", async () => {
    const removed = await store.remove("nobody", { actor: "admin" });
    assert.equal(removed.ok, false);
    assert.equal(removed.reason, "not_found");
  });
});

describe("verification", () => {
  it("verifies the right password and rejects a wrong one", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    assert.equal(store.verify("alice", PASSWORD), true);
    assert.equal(store.verify("alice", "wrong password"), false);
    assert.equal(store.verify("nobody", PASSWORD), false);
  });

  it("does not verify a disabled user", async () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    assert.equal(store.verify("alice", PASSWORD), true);
    const disabled = await store.setDisabled("alice", true, { actor: "admin" });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.user.disabled, true);
    assert.equal(store.verify("alice", PASSWORD), false);
  });
});

describe("the last administrator", () => {
  it("refuses to remove the last administrator", async () => {
    const removed = await store.remove("admin", { actor: "admin" });
    assert.equal(removed.ok, false);
    assert.equal(removed.reason, "last_administrator");
  });

  it("refuses to demote the last administrator", () => {
    const result = store.setRoles("admin", ["user"], { actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "last_administrator");
  });

  it("refuses to disable the last administrator", async () => {
    const result = await store.setDisabled("admin", true, { actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "last_administrator");
  });

  it("allows the change once a second administrator exists", async () => {
    store.create({ name: "root", password: PASSWORD, roles: ["admin"], actor: "admin" });
    const disabled = await store.setDisabled("admin", true, { actor: "root" });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.user.disabled, true);

    // A disabled administrator does not count, so the remaining administrator is
    // now the last one and cannot be removed.
    const removed = await store.remove("root", { actor: "root" });
    assert.equal(removed.ok, false);
    assert.equal(removed.reason, "last_administrator");
  });

  it("allows the removal of a disabled administrator while another one is enabled", async () => {
    store.create({ name: "root", password: PASSWORD, roles: ["admin"], actor: "admin" });
    assert.equal((await store.setDisabled("admin", true, { actor: "root" })).ok, true);
    assert.equal((await store.remove("admin", { actor: "root" })).ok, true);
    assert.equal(store.get("admin"), null);
  });
});

describe("roles and state changes", () => {
  it("replaces the roles and the permissions of a user", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const result = store.setRoles("alice", ["operator"], { actor: "admin" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.user.roles, ["operator"]);
    assert.deepEqual([...result.user.permissions].sort(), [...ROLES[1].permissions].sort());
  });

  it("refuses to set an unknown role", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const result = store.setRoles("alice", ["wizard"], { actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_role");
  });

  it("refuses to change the roles of an unknown user", () => {
    const result = store.setRoles("nobody", ["user"], { actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });

  it("refuses to disable an unknown user", async () => {
    const result = await store.setDisabled("nobody", true, { actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });

  it("enables a disabled user again", async () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    await store.setDisabled("alice", true, { actor: "admin" });
    const enabled = await store.setDisabled("alice", false, { actor: "admin" });
    assert.equal(enabled.ok, true);
    assert.equal(enabled.user.disabled, false);
    assert.equal(store.verify("alice", PASSWORD), true);
  });
});

describe("passwords", () => {
  it("refuses a change with the wrong current password", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const result = store.changePassword("alice", {
      currentPassword: "not the password",
      newPassword: "another long password",
      actor: "alice",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "wrong_password");
    assert.equal(store.verify("alice", PASSWORD), true);
  });

  it("changes the password with the right current password", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const result = store.changePassword("alice", {
      currentPassword: PASSWORD,
      newPassword: "another long password",
      actor: "alice",
    });
    assert.equal(result.ok, true);
    assert.equal(store.verify("alice", PASSWORD), false);
    assert.equal(store.verify("alice", "another long password"), true);
  });

  it("refuses an invalid new password", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const result = store.changePassword("alice", {
      currentPassword: PASSWORD,
      newPassword: "short",
      actor: "alice",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_password");
  });

  it("refuses a change for an unknown user", () => {
    const result = store.changePassword("nobody", {
      currentPassword: PASSWORD,
      newPassword: "another long password",
      actor: "nobody",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });

  it("does not store the clear text password", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const raw = fs.readFileSync(path.join(stateDir, "credentials.json"), "utf8");
    assert.equal(raw.includes(PASSWORD), false);
  });
});

describe("the credentials file", () => {
  it("writes the file with mode 0600 and the state directory with mode 0700", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const fileMode = fs.statSync(path.join(stateDir, "credentials.json")).mode & 0o777;
    const dirMode = fs.statSync(stateDir).mode & 0o777;
    assert.equal(fileMode, 0o600);
    assert.equal(dirMode, 0o700);
  });

  it("writes atomically and leaves no temporary file behind", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const entries = fs.readdirSync(stateDir);
    assert.deepEqual(entries, ["credentials.json"]);
  });

  it("keeps the file readable after a change", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const parsed = readFile();
    assert.ok(Array.isArray(parsed.users));
    assert.ok(parsed.users.some((user) => user.name === "alice"));
    assert.equal(parsed.users.some((user) => user.name === "admin"), true);
  });

  it("preserves unknown fields on an existing user record", () => {
    const file = path.join(stateDir, "credentials.json");
    const parsed = readFile();
    parsed.users[0].displayName = "The Administrator";
    parsed.users[0].futureField = { kept: true };
    fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });

    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });

    const rewritten = readFile();
    const admin = rewritten.users.find((user) => user.name === "admin");
    assert.equal(admin.displayName, "The Administrator");
    assert.deepEqual(admin.futureField, { kept: true });
  });

  it("preserves unknown top-level fields of the credentials file", () => {
    const file = path.join(stateDir, "credentials.json");
    const parsed = readFile();
    parsed.futureTopLevel = "keep me";
    fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });

    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });

    assert.equal(readFile().futureTopLevel, "keep me");
  });

  it("keeps the password hash usable by the shared authentication path", () => {
    store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    const parsed = readFile();
    const alice = parsed.users.find((user) => user.name === "alice");
    assert.equal(typeof alice.salt, "string");
    assert.equal(typeof alice.passwordHash, "string");
    assert.notEqual(alice.salt, alice.passwordHash);
    assert.equal(verifyPassword(PASSWORD, alice.salt, alice.passwordHash), true);
  });
});

describe("Stage 7: per-user storage and quotas", () => {
  const PASSWORD = "correct horse battery staple";

  let homeStateDir;
  let storage;
  let store;

  beforeEach(() => {
    homeStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage7-home-"));
    fs.mkdirSync(path.join(homeStateDir, "storage"), { recursive: true });
    storage = createStorage({
      roots: [
        { id: "system", path: path.join(homeStateDir, "system"), kind: "system" },
      ],
      logger: null,
    });
    store = createUserStore({
      stateDir: homeStateDir,
      logger: null,
      storage,
      grants: grantsStoreCreate(),
    });
  });

  afterEach(() => {
    if (homeStateDir) fs.rmSync(homeStateDir, { recursive: true, force: true });
  });

  it("auto-creates a private home root when a user is created", () => {
    const result = store.create({ name: "alice", password: PASSWORD, roles: ["user"] });
    assert.equal(result.ok, true);
    const root = storage.root("home-alice");
    assert.ok(root, "home root should be registered");
    assert.equal(root.kind, "user");
    assert.equal(root.owner, "alice");
    assert.equal(root.readOnly, false);
    assert.ok(fs.existsSync(path.join(homeStateDir, "storage", "users", "alice")));
  });

  it("reports quota fields in the public view", () => {
    store.create({ name: "bob", password: PASSWORD, roles: ["user"] });
    const view = store.get("bob");
    assert.deepEqual(view.quota, { storageBytes: null, appCount: null });
  });

  it("sets and reads per-user quota limits", () => {
    store.create({ name: "carol", password: PASSWORD, roles: ["user"] });
    const result = store.setQuota("carol", { storageBytes: 1024, appCount: 2 });
    assert.equal(result.ok, true);
    const view = store.get("carol");
    assert.deepEqual(view.quota, { storageBytes: 1024, appCount: 2 });
  });

  it("refuses an invalid quota", () => {
    store.create({ name: "carol", password: PASSWORD, roles: ["user"] });
    assert.equal(store.setQuota("carol", { storageBytes: -1 }).ok, false);
    assert.equal(store.setQuota("carol", { appCount: -1 }).ok, false);
    assert.equal(store.setQuota("nobody", { storageBytes: 1024 }).ok, false);
  });

  it("reports current storage usage of a user's home root", async () => {
    store.create({ name: "dave", password: PASSWORD, roles: ["user"] });
    const usage = await store.quotaUsage("dave");
    assert.equal(usage.ok, true);
    assert.equal(usage.bytes, 0);

    const root = storage.root("home-dave");
    await storage.writeText(root.id, "note.txt", "hello world");
    assert.equal((await store.quotaUsage("dave")).bytes, 11);
  });

  it("refuses removal when the user has data (preserve by default)", async () => {
    store.create({ name: "erin", password: PASSWORD, roles: ["user"] });
    const root = storage.root("home-erin");
    await storage.writeText(root.id, "note.txt", "content");
    const result = await store.remove("erin", { actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "user_has_data");
    assert.ok(store.get("erin"));
  });

  it("deletes user data when removal chooses delete", async () => {
    store.create({ name: "frank", password: PASSWORD, roles: ["user"] });
    const root = storage.root("home-frank");
    await storage.writeText(root.id, "note.txt", "content");
    const result = await store.remove("frank", { actor: "admin", dataHandling: "delete" });
    assert.equal(result.ok, true);
    assert.equal(result.dataHandling, "delete");
    assert.equal(store.get("frank"), null);
  });

  it("refuses removal with an invalid data handling choice", async () => {
    store.create({ name: "grace", password: PASSWORD, roles: ["user"] });
    assert.equal(
      (await store.remove("grace", { actor: "admin", dataHandling: "burn" })).ok,
      false,
    );
    assert.equal(
      (await store.remove("grace", { actor: "admin", dataHandling: "reassign" })).ok,
      false,
    );
  });

  it("reassigns owned applications and grants on removal", async () => {
    store.create({ name: "heidi", password: PASSWORD, roles: ["user"] });
    store.create({ name: "ivan", password: PASSWORD, roles: ["user"] });
    const root = storage.root("home-heidi");
    await storage.writeText(root.id, "note.txt", "content");
    const grant = grantsStoreCreate();
    grant.create({
      subject: { type: "user", id: "heidi" },
      object: { rootId: "system", path: "" },
      actions: ["read"],
      mode: "read-only",
      actor: "admin",
    });
    const result = await store.remove("heidi", {
      actor: "admin",
      dataHandling: "reassign",
      reassignTo: "ivan",
    });
    assert.equal(result.ok, true);
    assert.equal(store.get("heidi"), null);
    // Heidi's grant should be gone (system root cannot be reassigned to ivan's user root).
    // Revoked grants are retained in the grant file as history, so count only active ones.
    assert.equal(
      grant.list({ subject: { type: "user", id: "heidi" }, includeRevoked: false }).length,
      0,
    );
  });

  function grantsStoreCreate() {
    return createGrantStore({
      stateDir: homeStateDir,
      roots: storage.roots(),
      logger: null,
      audit: null,
      appIdentity: null,
    });
  }
});

describe("Stage 7: disabling a user", () => {
  const PASSWORD = "correct horse battery staple";

  let stateDir;
  let store;
  let revoked;
  let stopped;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-stage7-disable-"));
    revoked = [];
    stopped = [];
    const sessions = {
      listForUser: (user) => [{ id: `sess-${user}-1` }, { id: `sess-${user}-2` }],
      revoke: (id) => {
        revoked.push(id);
        return true;
      },
    };
    const apps = {
      list: () => [
        { id: "app-a", owner: "mallory", state: "running" },
        { id: "app-b", owner: "mallory", state: "stopped" },
        { id: "app-c", owner: "other", state: "running" },
      ],
      stop: async ({ id, actor, isAdmin }) => {
        stopped.push({ id, actor, isAdmin });
        return { ok: true };
      },
    };
    store = createUserStore({ stateDir, logger: null, sessions, apps });
    store.create({ name: "mallory", password: PASSWORD, roles: ["user"] });
    store.create({ name: "other", password: PASSWORD, roles: ["user"] });
  });

  afterEach(() => {
    if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("revokes the disabled user's sessions and stops their running apps", async () => {
    const result = await store.setDisabled("mallory", true, { actor: "admin" });
    assert.equal(result.ok, true);
    assert.equal(revoked.length, 2);
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].id, "app-a");
    assert.equal(stopped[0].actor, "system");
    assert.equal(stopped[0].isAdmin, true);
    assert.equal(store.verify("mallory", PASSWORD), false);
  });

  it("does not touch other users' apps or sessions", async () => {
    await store.setDisabled("mallory", true, { actor: "admin" });
    assert.equal(revoked.length, 2);
    assert.equal(stopped.length, 1);
    assert.equal(store.verify("other", PASSWORD), true);
  });

  it("re-enabling restores sign-in", async () => {
    await store.setDisabled("mallory", true, { actor: "admin" });
    const result = await store.setDisabled("mallory", false, { actor: "admin" });
    assert.equal(result.ok, true);
    assert.equal(store.verify("mallory", PASSWORD), true);
  });

  it("refuses to disable the last administrator", async () => {
    store.create({ name: "root", password: PASSWORD, roles: ["admin"] });
    const disabled = await store.setDisabled("root", true, { actor: "root" });
    assert.equal(disabled.ok, false);
    assert.equal(disabled.reason, "last_administrator");
    // The last administrator can still sign in.
    assert.equal(store.verify("root", PASSWORD), true);
  });
});
