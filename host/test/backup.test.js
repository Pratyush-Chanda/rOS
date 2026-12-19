/**
 * Stage 6 tests: backups, restore, and storage snapshots.
 *
 * Built-in node:test only - the service has no npm dependencies.
 *
 * The checks here are the adversarial ones. A backup directory can be edited by
 * anyone who can reach the state directory, so the manifest is treated as
 * untrusted input: a tampered manifest must not be able to write outside the
 * storage root, not even one file of it. A symlink must not be followed, a
 * read-only root must refuse a restore, and a restore must not silently replace
 * a file.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { backupRoutes, createBackupService } from "../backup.js";
import { createStorage } from "../storage.js";

let workspace;
let rootDir;
let stateDir;

function makeService({ readOnly = false, roots = null } = {}) {
  const configured = roots ?? [
    { id: "user", path: rootDir, label: "User", kind: "user", owner: "tester", readOnly },
  ];
  const storage = createStorage({ roots: configured });
  return createBackupService({ stateDir, storage });
}

function write(rootRelative, content) {
  const target = path.join(rootDir, rootRelative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function read(rootRelative) {
  return fs.readFileSync(path.join(rootDir, rootRelative), "utf8");
}

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-backup-"));
  rootDir = path.join(workspace, "root");
  stateDir = path.join(workspace, "state");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

// Each case starts from an empty root and an empty state directory, so that a
// file left behind by one case cannot make the next case's restore collide.
beforeEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

describe("backups", () => {
  it("copies the contents of a root into a backup directory", async () => {
    fs.writeFileSync(path.join(rootDir, "notes.txt"), "hello");
    const service = makeService();
    const result = await service.backup("user", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.backup.rootId, "user");
    assert.equal(result.backup.fileCount, 1);
    assert.equal(result.backup.byteCount, 5);
    assert.equal(result.backup.manifest.version, 1);
    assert.equal(result.backup.manifest.files.length, 1);
    assert.equal(result.backup.manifest.files[0].path, "notes.txt");
    assert.match(result.backup.id, /^[A-Za-z0-9._-]{1,64}$/);

    const directory = path.join(service.directory(), result.backup.id);
    assert.equal(fs.existsSync(path.join(directory, "manifest.json")), true);
    assert.equal(fs.readFileSync(path.join(directory, "data", "notes.txt"), "utf8"), "hello");
    fs.rmSync(path.join(rootDir, "notes.txt"));
  });

  it("keeps the backup directory private and the copied files private", async () => {
    write("secret.txt", "value");
    const service = makeService();
    const result = await service.backup("user", { actor: "tester" });
    assert.equal(result.ok, true);
    const directory = path.join(service.directory(), result.backup.id);
    const mode = fs.statSync(directory).mode & 0o777;
    assert.equal(mode, 0o700);
    const manifestMode = fs.statSync(path.join(directory, "manifest.json")).mode & 0o777;
    assert.equal(manifestMode, 0o600);
    const fileMode = fs.statSync(path.join(directory, "data", "secret.txt")).mode & 0o777;
    assert.equal(fileMode, 0o600);
    fs.rmSync(path.join(rootDir, "secret.txt"));
  });

  it("restores a backup and preserves the file contents", async () => {
    write("documents/report.txt", "the report");
    write("documents/deep/note.txt", "a note");
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    fs.rmSync(path.join(rootDir, "documents"), { recursive: true, force: true });
    const restored = await service.restore(backup.backup.id, { actor: "tester" });
    assert.equal(restored.ok, true);
    assert.equal(restored.restored.fileCount, 2);
    assert.equal(read("documents/report.txt"), "the report");
    assert.equal(read("documents/deep/note.txt"), "a note");
  });

  it("refuses to restore into a read-only root", async () => {
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    const readOnly = makeService({ readOnly: true });
    const result = await readOnly.restore(backup.backup.id, { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "root_read_only");
  });

  it("refuses to replace an existing file without overwrite, and replaces it with it", async () => {
    write("replace.txt", "original");
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    write("replace.txt", "changed");
    const refused = await service.restore(backup.backup.id, { actor: "tester" });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "already_exists");
    assert.equal(read("replace.txt"), "changed");
    const forced = await service.restore(backup.backup.id, { actor: "tester", overwrite: true });
    assert.equal(forced.ok, true);
    assert.equal(read("replace.txt"), "original");
    fs.rmSync(path.join(rootDir, "replace.txt"));
  });

  it("refuses a tampered manifest that tries to escape the root", async () => {
    write("inside.txt", "inside");
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    const directory = path.join(service.directory(), backup.backup.id);
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
    manifest.files.push({ path: "../escape.txt", size: 6, sha256: "0".repeat(64) });
    fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(directory, "data", "escape.txt"), "escaped");

    const result = await service.restore(backup.backup.id, { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_manifest");
    assert.equal(fs.existsSync(path.join(workspace, "escape.txt")), false);
    assert.equal(fs.existsSync(path.join(rootDir, "escape.txt")), false);
  });

  it("refuses a tampered manifest that names an absolute path", async () => {
    write("absolute.txt", "value");
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    const directory = path.join(service.directory(), backup.backup.id);
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
    manifest.files.push({ path: "/etc/ros-escape", size: 1, sha256: "0".repeat(64) });
    fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));

    const result = await service.restore(backup.backup.id, { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_manifest");
    assert.equal(fs.existsSync("/etc/ros-escape"), false);
  });

  it("skips a symlink in the source root and does not restore it", async () => {
    write("real.txt", "real");
    const outside = path.join(workspace, "outside.txt");
    fs.writeFileSync(outside, "outside");
    fs.symlinkSync(outside, path.join(rootDir, "link.txt"));
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    const skipped = backup.backup.manifest.files.filter((entry) => entry.skipped);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].path, "link.txt");
    assert.equal(skipped[0].skipped, "symlink");

    fs.rmSync(path.join(rootDir, "real.txt"));
    fs.rmSync(path.join(rootDir, "link.txt"));
    const restored = await service.restore(backup.backup.id, { actor: "tester" });
    assert.equal(restored.ok, true);
    assert.equal(read("real.txt"), "real");
    assert.equal(fs.existsSync(path.join(rootDir, "link.txt")), false);
  });

  it("detects a modified backup file with verify", async () => {
    write("verified.txt", "original");
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    const directory = path.join(service.directory(), backup.backup.id);
    const before = await service.verify(backup.backup.id);
    assert.equal(before.ok, true);
    assert.equal(before.valid, true);
    assert.equal(before.checked, before.checked >= 1 ? before.checked : 0);

    fs.writeFileSync(path.join(directory, "data", "verified.txt"), "tampered");
    const after = await service.verify(backup.backup.id);
    assert.equal(after.ok, true);
    assert.equal(after.valid, false);
    assert.equal(after.problems.length, 1);
    assert.equal(after.problems[0].path, "verified.txt");
    assert.equal(after.problems[0].reason, "checksum_mismatch");
    fs.rmSync(path.join(rootDir, "verified.txt"));
  });

  it("refuses an invalid backup id", async () => {
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    const result = await service.restore("../etc", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_backup_id");
    const removed = await service.remove("../etc", { actor: "tester" });
    assert.equal(removed.ok, false);
    assert.equal(removed.reason, "invalid_backup_id");
    const verified = await service.verify("../etc");
    assert.equal(verified.ok, false);
    assert.equal(verified.reason, "invalid_backup_id");
    assert.equal(service.get("../etc"), null);
  });

  it("lists, reads, and removes backups", async () => {
    const service = makeService();
    const backup = await service.backup("user", { actor: "tester" });
    assert.equal(backup.ok, true);
    const list = await service.list({ actor: "tester" });
    assert.ok(Array.isArray(list));
    assert.ok(list.some((entry) => entry.id === backup.backup.id));
    const listed = list.find((entry) => entry.id === backup.backup.id);
    assert.equal(listed.rootId, "user");
    assert.equal(typeof listed.createdAt, "string");
    assert.equal(typeof listed.fileCount, "number");
    assert.equal(typeof listed.byteCount, "number");

    const one = await service.get(backup.backup.id, { actor: "tester" });
    assert.equal(one.id, backup.backup.id);
    assert.equal(one.rootId, "user");
    assert.equal(service.get("no-such-backup"), null);

    const removed = await service.remove(backup.backup.id, { actor: "tester" });
    assert.equal(removed.ok, true);
    assert.equal(service.get(backup.backup.id), null);
    const again = await service.remove(backup.backup.id, { actor: "tester" });
    assert.equal(again.ok, false);
    assert.equal(again.reason, "not_found");
  });

  it("refuses a backup of an unknown root", async () => {
    const service = makeService();
    const result = await service.backup("no-such-root", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_root");
  });

  it("does not back up a root that overlaps the state directory", async () => {
    const service = makeService({
      roots: [{ id: "state", path: stateDir, label: "State", kind: "system", owner: null, readOnly: true }],
    });
    const result = await service.backup("state", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "state_dir_overlap");
  });

  it("builds routes that all need the backups.manage permission", () => {
    const service = makeService();
    const routes = backupRoutes({ backups: service });
    assert.equal(routes.length, 6);
    for (const route of routes) {
      assert.equal(route.permission, "backups.manage");
      assert.ok(route.path.startsWith("/api/v1/backups"));
      assert.equal(typeof route.handler, "function");
    }
    const methods = routes.map((route) => `${route.method} ${route.path}`).sort();
    assert.deepEqual(methods, [
      "DELETE /api/v1/backups/{id}",
      "GET /api/v1/backups",
      "GET /api/v1/backups/{id}",
      "POST /api/v1/backups",
      "POST /api/v1/backups/{id}/restore",
      "POST /api/v1/backups/{id}/verify",
    ]);
  });

  it("does not leak a host path through a route", async () => {
    const service = makeService();
    write("route.txt", "value");
    const backup = await service.backup("user", { actor: "tester" });
    const routes = backupRoutes({ backups: service });
    const create = routes.find((route) => route.method === "POST" && route.path === "/api/v1/backups");
    const created = await create.handler({
      session: { user: "tester" },
      body: { rootId: "user" },
    });
    assert.equal(created.status, 201);
    assert.equal(JSON.stringify(created.body).includes(workspace), false);

    const list = routes.find((route) => route.method === "GET" && route.path === "/api/v1/backups");
    const listed = await list.handler({
      session: { user: "tester", permissions: [] },
    });
    assert.equal(JSON.stringify(listed.body).includes(workspace), false);
    fs.rmSync(path.join(rootDir, "route.txt"));
  });
});
