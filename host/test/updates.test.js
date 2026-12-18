/**
 * Stage 6 tests: update management and recovery tools.
 *
 * Built-in node:test only - the service has no npm dependencies.
 *
 * The checks here are the adversarial ones. An update source is remote input, so
 * an update that names a container image by a tag must be refused rather than
 * resolved. Applying an update must be explicit: a check stages, it does not
 * apply. A rollback must return to the version *and the pinned digest* that were
 * running before. A recovery point id is a name, not a path, so a path-like id
 * must be refused before it is ever used.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { createUpdateService, updatesRoutes } from "../updates.js";

const OLD_IMAGE = "alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc";
const NEW_IMAGE = "alpine@sha256:1111111111111111111111111111111111111111111111111111111111111111";
const TAG_IMAGE = "alpine:3.20";

let workspace;
let stateDir;

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-updates-"));
  stateDir = path.join(workspace, "state");
  fs.mkdirSync(stateDir, { recursive: true });
});

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

/** A descriptor for a container update. */
function ociUpdate(overrides = {}) {
  return {
    component: "notes",
    kind: "oci",
    currentVersion: "1.0.0",
    targetVersion: "1.1.0",
    image: NEW_IMAGE,
    currentImage: OLD_IMAGE,
    ...overrides,
  };
}

/** An apply adapter that records what it was asked to do. */
function fakeAdapter({ ok = true, reason = "apply_failed" } = {}) {
  const calls = [];
  const adapter = {
    calls,
    async apply(request) {
      calls.push(request);
      if (!ok) return { ok: false, reason };
      return { ok: true, image: request.image ?? null, digest: request.image ?? null };
    },
  };
  return adapter;
}

/** A recovery source that records what it was asked to do. */
function fakeRecovery({ points = [], ok = true, reason = "restore_failed" } = {}) {
  const calls = [];
  const recovery = {
    calls,
    list() {
      return points;
    },
    async restore(id, options) {
      calls.push({ id, options });
      if (!ok) return { ok: false, reason };
      return { ok: true, restored: { id } };
    },
  };
  return recovery;
}

function makeService({ checkImpl = null, adapter = fakeAdapter(), recovery = null, now } = {}) {
  return createUpdateService({
    stateDir,
    checkImpl,
    adapter,
    recovery,
    now: now ?? (() => new Date("2026-12-18T00:00:00.000Z")),
  });
}

describe("updates — the check", () => {
  it("refuses an update that names a container image by a tag", async () => {
    const service = makeService({ checkImpl: async () => [ociUpdate({ image: TAG_IMAGE })] });
    const result = await service.check({ actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "image_not_pinned");
    // Nothing is staged, and nothing was written.
    assert.equal(service.status().staged, null);
  });

  it("refuses an update whose current image is named by a tag", async () => {
    const service = makeService({ checkImpl: async () => [ociUpdate({ currentImage: TAG_IMAGE })] });
    const result = await service.check({ actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "image_not_pinned");
  });

  it("refuses a descriptor with an invalid component or version", async () => {
    const badComponent = makeService({
      checkImpl: async () => [ociUpdate({ component: "../etc" })],
    });
    const first = await badComponent.check({ actor: "tester" });
    assert.equal(first.ok, false);
    assert.equal(first.reason, "invalid_component");

    const badVersion = makeService({
      checkImpl: async () => [ociUpdate({ targetVersion: "latest" })],
    });
    const second = await badVersion.check({ actor: "tester" });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "invalid_version");
  });

  it("holds a staged update without applying it", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    const result = await service.check({ actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.available.length, 1);
    assert.equal(result.available[0].targetVersion, "1.1.0");

    const staged = service.status().staged;
    assert.equal(staged.component, "notes");
    assert.equal(staged.currentVersion, "1.0.0");
    assert.equal(staged.targetVersion, "1.1.0");
    assert.equal(staged.targetImage, NEW_IMAGE);
    assert.equal(staged.status, "staged");

    // The check does not apply anything: the adapter was never called.
    assert.equal(adapter.calls.length, 0);
    assert.equal(service.status().components.notes.version, "1.0.0");
  });

  it("reports an update that is not newer as not available", async () => {
    const service = makeService({
      checkImpl: async () => [ociUpdate({ targetVersion: "1.0.0" })],
    });
    const result = await service.check({ actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.available.length, 0);
    assert.equal(service.status().staged, null);
  });

  it("refuses a check when no update source is configured", async () => {
    const service = makeService({ checkImpl: null });
    const result = await service.check({ actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "check_unavailable");
  });
});

describe("updates — applying and rolling back", () => {
  it("moves to the new pinned digest through the injected adapter", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    await service.check({ actor: "tester" });

    const applied = await service.apply({ actor: "tester" });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied.targetVersion, "1.1.0");

    assert.equal(adapter.calls.length, 1);
    assert.equal(adapter.calls[0].component, "notes");
    assert.equal(adapter.calls[0].version, "1.1.0");
    assert.equal(adapter.calls[0].image, NEW_IMAGE);
    assert.equal(adapter.calls[0].rollback, false);

    assert.equal(service.status().components.notes.version, "1.1.0");
    assert.equal(service.status().components.notes.image, NEW_IMAGE);
  });

  it("refuses to apply when nothing is staged", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    const result = await service.apply({ actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "nothing_staged");
    assert.equal(adapter.calls.length, 0);
  });

  it("refuses to apply the same staged update twice", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    await service.check({ actor: "tester" });
    await service.apply({ actor: "tester" });
    const again = await service.apply({ actor: "tester" });
    assert.equal(again.ok, false);
    assert.equal(again.reason, "already_applied");
    assert.equal(adapter.calls.length, 1);
  });

  it("rolls back to the previous version and digest", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    await service.check({ actor: "tester" });
    await service.apply({ actor: "tester" });

    const rolled = await service.rollback({ actor: "tester" });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.rolledBack.currentVersion, "1.0.0");

    assert.equal(adapter.calls.length, 2);
    assert.equal(adapter.calls[1].version, "1.0.0");
    assert.equal(adapter.calls[1].image, OLD_IMAGE);
    assert.equal(adapter.calls[1].rollback, true);

    assert.equal(service.status().components.notes.version, "1.0.0");
    assert.equal(service.status().components.notes.image, OLD_IMAGE);
  });

  it("refuses a rollback with nothing staged", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    const result = await service.rollback({ actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "nothing_to_rollback");
    assert.equal(adapter.calls.length, 0);
  });

  it("refuses a rollback of an update that was staged but never applied", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    await service.check({ actor: "tester" });
    const result = await service.rollback({ actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "nothing_to_rollback");
    assert.equal(adapter.calls.length, 0);
  });
});

describe("updates — recovery tools", () => {
  it("reports the recovery points that exist", async () => {
    const recovery = fakeRecovery({
      points: [
        { id: "2026-12-18T000000000-0001", createdAt: "2026-12-18T00:00:00.000Z", rootId: "user" },
        { id: "../escape", createdAt: "2026-12-17T00:00:00.000Z" },
      ],
    });
    const service = makeService({ recovery });
    const points = service.recoveryPoints();
    assert.equal(points.length, 1);
    assert.equal(points[0].id, "2026-12-18T000000000-0001");
    assert.equal(points[0].rootId, "user");
  });

  it("refuses a recovery point id that is not a plain id", async () => {
    const recovery = fakeRecovery({ points: [{ id: "backup-1" }] });
    const service = makeService({ recovery });
    const result = await service.restoreRecoveryPoint("../etc/passwd", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_recovery_point_id");
    assert.equal(recovery.calls.length, 0);
  });

  it("refuses to restore from a recovery point that does not exist", async () => {
    const recovery = fakeRecovery({ points: [{ id: "backup-1" }] });
    const service = makeService({ recovery });
    const result = await service.restoreRecoveryPoint("backup-2", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "recovery_point_not_found");
    assert.equal(recovery.calls.length, 0);
  });

  it("restores from a recovery point that exists", async () => {
    const recovery = fakeRecovery({ points: [{ id: "backup-1" }] });
    const service = makeService({ recovery });
    const result = await service.restoreRecoveryPoint("backup-1", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.restored.id, "backup-1");
    assert.equal(recovery.calls.length, 1);
    assert.equal(recovery.calls[0].id, "backup-1");
    assert.equal(recovery.calls[0].options.actor, "tester");
  });
});

describe("updates — the journal and the state file", () => {
  it("records every action with an actor and a timestamp", async () => {
    const recovery = fakeRecovery({ points: [{ id: "backup-1" }] });
    const service = makeService({
      checkImpl: async () => [ociUpdate()],
      adapter: fakeAdapter(),
      recovery,
    });

    await service.check({ actor: "alice" });
    await service.apply({ actor: "alice" });
    await service.rollback({ actor: "bob" });
    await service.restoreRecoveryPoint("backup-1", { actor: "carol" });

    const journal = service.journal();
    assert.equal(journal.length, 4);
    assert.deepEqual(
      journal.map((entry) => entry.action),
      ["update.stage", "update.apply", "update.rollback", "recovery.restore"],
    );
    assert.deepEqual(
      journal.map((entry) => entry.actor),
      ["alice", "alice", "bob", "carol"],
    );
    for (const entry of journal) {
      assert.equal(typeof entry.at, "string");
      assert.equal(entry.at, "2026-12-18T00:00:00.000Z");
    }
    assert.equal(journal[1].from, "1.0.0");
    assert.equal(journal[1].to, "1.1.0");
    assert.equal(journal[2].from, "1.1.0");
    assert.equal(journal[2].to, "1.0.0");
    assert.equal(journal[3].to, "backup-1");
  });

  it("keeps the state across a service restart", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    await service.check({ actor: "tester" });
    await service.apply({ actor: "tester" });

    // A new service over the same state directory sees the same staged update
    // and the same journal.
    const restarted = createUpdateService({
      stateDir,
      checkImpl: async () => [ociUpdate()],
      adapter: fakeAdapter(),
      now: () => new Date("2026-12-18T00:00:00.000Z"),
    });
    const status = restarted.status();
    assert.equal(status.staged.component, "notes");
    assert.equal(status.staged.status, "applied");
    assert.equal(status.components.notes.version, "1.1.0");
    assert.equal(restarted.journal().length, 2);

    // And the rollback still works after the restart.
    const rolled = await restarted.rollback({ actor: "tester" });
    assert.equal(rolled.ok, true);
    assert.equal(restarted.status().components.notes.version, "1.0.0");
  });

  it("writes the state file privately and atomically", async () => {
    const service = makeService({ checkImpl: async () => [ociUpdate()] });
    await service.check({ actor: "tester" });
    const file = path.join(stateDir, "updates.json");
    assert.equal(fs.existsSync(file), true);
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);
    // No temporary file is left behind.
    const leftovers = fs.readdirSync(stateDir).filter((name) => name.includes(".tmp"));
    assert.deepEqual(leftovers, []);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.staged.component, "notes");
  });
});

describe("updates — the routes", () => {
  it("builds routes that all need the updates.manage permission", () => {
    const service = makeService();
    const routes = updatesRoutes({ updates: service });
    assert.equal(routes.length, 7);
    for (const route of routes) {
      assert.equal(route.permission, "updates.manage");
      assert.ok(route.path.startsWith("/api/v1/updates"));
      assert.equal(typeof route.handler, "function");
    }
    const methods = routes.map((route) => `${route.method} ${route.path}`).sort();
    assert.deepEqual(methods, [
      "GET /api/v1/updates",
      "GET /api/v1/updates/journal",
      "GET /api/v1/updates/recovery",
      "POST /api/v1/updates/apply",
      "POST /api/v1/updates/check",
      "POST /api/v1/updates/recovery/{id}/restore",
      "POST /api/v1/updates/rollback",
    ]);
  });

  it("drives the service through the route handlers", async () => {
    const adapter = fakeAdapter();
    const service = makeService({ checkImpl: async () => [ociUpdate()], adapter });
    const routes = updatesRoutes({ updates: service });
    const session = { user: "tester" };

    const check = routes.find((route) => route.method === "POST" && route.path === "/api/v1/updates/check");
    const checked = await check.handler({ session });
    assert.equal(checked.status, 200);
    assert.equal(checked.body.available.length, 1);
    assert.equal(checked.body.staged.status, "staged");

    const applyRoute = routes.find((route) => route.method === "POST" && route.path === "/api/v1/updates/apply");
    const applied = await applyRoute.handler({ session });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.applied.targetVersion, "1.1.0");

    const status = routes.find((route) => route.method === "GET" && route.path === "/api/v1/updates");
    const listed = await status.handler({ session });
    assert.equal(listed.body.updates.components.notes.version, "1.1.0");
  });

  it("answers a refusal with a documented reason", async () => {
    const service = makeService({ checkImpl: async () => [ociUpdate({ image: TAG_IMAGE })] });
    const routes = updatesRoutes({ updates: service });
    const check = routes.find((route) => route.method === "POST" && route.path === "/api/v1/updates/check");
    const refused = await check.handler({ session: { user: "tester" } });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.reason, "image_not_pinned");
  });

  it("does not leak a host path through a route", async () => {
    const service = makeService({ checkImpl: async () => [ociUpdate()] });
    const routes = updatesRoutes({ updates: service });
    const check = routes.find((route) => route.method === "POST" && route.path === "/api/v1/updates/check");
    const checked = await check.handler({ session: { user: "tester" } });
    assert.equal(JSON.stringify(checked.body).includes(workspace), false);
  });
});
