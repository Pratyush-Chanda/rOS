/**
 * Tests for the starred-items service (F3 / Stage 10.10).
 *
 * Verifies:
 * - Stored outside roots at <stateDir>/user-state/<userId>/starred.json
 * - User's starred list invisible to other users
 * - Entry cap of 1000 per user
 * - Stale entries (deleted files) are dropped from listing
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { createStorage } from "../storage.js";
import { createGrantStore } from "../grants.js";
import { createAuditStream } from "../audit.js";
import { createStarredService, starredRoutes } from "../files-starred.js";

const FIXTURE_ROOT = path.join("/tmp", "ros-starred-test", crypto.randomBytes(6).toString("hex"));
const STATE_DIR = path.join(FIXTURE_ROOT, "state");

async function makeStorage() {
  const storage = createStorage({
    roots: [
      { id: "home-alice", path: path.join(FIXTURE_ROOT, "home-alice"), readOnly: false, kind: "user", owner: "alice" },
      { id: "home-bob", path: path.join(FIXTURE_ROOT, "home-bob"), readOnly: false, kind: "user", owner: "bob" },
    ],
  });
  // Create the root directories
  await fs.mkdir(storage.root("home-alice").path, { recursive: true });
  await fs.mkdir(storage.root("home-bob").path, { recursive: true });
  // Add some test files
  await fs.mkdir(path.join(storage.root("home-alice").path, "docs"), { recursive: true });
  await fs.writeFile(path.join(storage.root("home-alice").path, "notes.txt"), "alice notes");
  await fs.writeFile(path.join(storage.root("home-alice").path, "docs/readme.md"), "alice readme");
  await fs.writeFile(path.join(storage.root("home-bob").path, "report.pdf"), "bob report");
  return storage;
}

async function makeGrants() {
  const grants = createGrantStore({
    stateDir: STATE_DIR,
    roots: [
      { id: "home-alice", path: path.join(FIXTURE_ROOT, "home-alice"), readOnly: false, kind: "user", owner: "alice" },
      { id: "home-bob", path: path.join(FIXTURE_ROOT, "home-bob"), readOnly: false, kind: "user", owner: "bob" },
    ],
  });
  // Create grants for alice and bob
  grants.create({ subject: { type: "user", id: "alice" }, object: { rootId: "home-alice", path: "" }, actions: ["read", "write", "list"], mode: "read-write", actor: "test" });
  grants.create({ subject: { type: "user", id: "alice" }, object: { rootId: "home-alice", path: "docs" }, actions: ["read", "list"], mode: "read-only", actor: "test" });
  grants.create({ subject: { type: "user", id: "bob" }, object: { rootId: "home-bob", path: "" }, actions: ["read", "write", "list"], mode: "read-write", actor: "test" });
  return grants;
}

function makeUserChecker() {
  return { hasUser: async (u) => ["alice", "bob", "charlie"].includes(u) };
}

describe("files-starred (F3): starred items per user in state dir", () => {
  let storage, grants, audit, starred, users;

  beforeEach(async () => {
    await fs.rm(FIXTURE_ROOT, { recursive: true, force: true });
    storage = await makeStorage();
    grants = await makeGrants();
    audit = createAuditStream({ stateDir: path.join(STATE_DIR, "audit") });
    users = makeUserChecker();
    starred = createStarredService({
      stateDir: STATE_DIR,
      storage,
      grants,
      appIdentity: null,
      users,
      audit,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
  });

  afterEach(async () => {
    await fs.rm(FIXTURE_ROOT, { recursive: true, force: true });
  });

  it("stores starred items in state dir, not inside roots", async () => {
    await starred.star({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    // Verify no .starred.json in the root
    const rootFiles = await fs.readdir(path.join(FIXTURE_ROOT, "home-alice"));
    assert.ok(!rootFiles.includes(".starred.json"), "should not create .starred.json in root");
    // Verify state file exists
    const statePath = path.join(STATE_DIR, "user-state", "alice", "starred.json");
    const exists = await fs.stat(statePath).then(() => true).catch(() => false);
    assert.ok(exists, "starred.json should exist in state dir");
  });

  it("starred list is per-user (alice's stars invisible to bob)", async () => {
    await starred.star({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    // Alice can see her star
    const aliceList = await starred.listStarred({ user: "alice" }, {}, new URLSearchParams({ root: "home-alice" }));
    assert.ok(aliceList.ok, "alice list should succeed");
    assert.deepEqual(aliceList.body.paths, ["notes.txt"]);
    // Bob cannot see alice's star - bob has no grants on home-alice
    const bobList = await starred.listStarred({ user: "bob" }, {}, new URLSearchParams({ root: "home-alice" }));
    assert.ok(!bobList.ok, "bob should be denied listing alice's root");
    assert.equal(bobList.status, 403);
  });

  it("entry cap of 1000 per user across all roots", async () => {
    // Star 1000 items in one root
    for (let i = 0; i < 1000; i++) {
      const result = await starred.star({ user: "alice" }, {}, { root: "home-alice", path: `file${i}.txt` });
      assert.ok(result.ok, `star ${i} should succeed`);
    }
    // 1001st should fail
    const result = await starred.star({ user: "alice" }, {}, { root: "home-alice", path: "extra.txt" });
    assert.ok(!result.ok, "should reject 1001st entry");
    assert.equal(result.body?.error, "invalid_input");
    assert.equal(result.body?.reason, "max_entries_exceeded");
  });

  it("stale entries (deleted files) are dropped from listing", async () => {
    await starred.star({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    // Delete the file from storage
    await fs.unlink(path.join(storage.root("home-alice").path, "notes.txt"));
    // List should not include the deleted file
    const list = await starred.listStarred({ user: "alice" }, {}, new URLSearchParams({ root: "home-alice" }));
    assert.ok(list.ok);
    assert.deepEqual(list.body.paths, [], "stale entry should be dropped");
  });

  it("unstar removes entry", async () => {
    await starred.star({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    const unstar = await starred.unstar({ user: "alice" }, {}, new URLSearchParams({ root: "home-alice", path: "notes.txt" }));
    assert.ok(unstar.ok);
    assert.equal(unstar.body.starred, false);
    const list = await starred.listStarred({ user: "alice" }, {}, new URLSearchParams({ root: "home-alice" }));
    assert.deepEqual(list.body.paths, []);
  });

  it("star requires read permission on the path", async () => {
    // charlie has no grants
    const result = await starred.star({ user: "charlie" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(!result.ok);
    assert.equal(result.status, 403);
  });

  it("list requires list permission on the root", async () => {
    // charlie has no grants
    const result = await starred.listStarred({ user: "charlie" }, {}, new URLSearchParams({ root: "home-alice" }));
    assert.ok(!result.ok);
    assert.equal(result.status, 403);
  });

  it("unstar requires read permission on the path", async () => {
    await starred.star({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    // charlie tries to unstar
    const result = await starred.unstar({ user: "charlie" }, {}, new URLSearchParams({ root: "home-alice", path: "notes.txt" }));
    assert.ok(!result.ok);
    assert.equal(result.status, 403);
  });
});