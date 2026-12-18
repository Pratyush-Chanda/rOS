/**
 * Stage 6 tests: notifications, scheduled tasks, and service monitoring.
 *
 * The checks here are the adversarial ones. A task is stored in a file that the
 * service reads back, so a task that names an action the platform does not know
 * must be refused, and a task that carries a command must never reach a runner.
 * A pending decision is not an approval, and a user must not read another user's
 * notifications.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import {
  MAX_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  NOTIFICATION_LIMIT,
  TASK_ACTIONS,
  TASK_HISTORY_LIMIT,
  createTasksService,
} from "../tasks.js";

let workspace;
let stateDir;

const APP = { id: "notes", owner: "alice", state: "running" };

function makeService(overrides = {}) {
  return createTasksService({
    stateDir,
    logger: { info() {}, warn() {}, error() {} },
    ...overrides,
  });
}

/** An application manager whose health can be changed by the test. */
function fakeApps(initial = { notes: { ok: true, state: "running" } }) {
  const state = { ...initial };
  return {
    state,
    list: () => [APP],
    health: async (id) => state[id] ?? { ok: false, reason: "not_found" },
  };
}

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-tasks-"));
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

describe("tasks — creating a task", () => {
  it("accepts an allow-listed action", () => {
    const service = makeService();
    const result = service.createTask({ id: "nightly", owner: "alice", action: "health-check", intervalMinutes: 60 });
    assert.equal(result.ok, true);
    assert.equal(result.task.action, "health-check");
    assert.equal(result.task.enabled, true);
  });

  it("refuses an action it does not know", () => {
    const service = makeService();
    const result = service.createTask({ id: "x", owner: "alice", action: "rm-rf", intervalMinutes: 60 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_action");
  });

  it("refuses a task that carries a command", () => {
    const service = makeService();
    const result = service.createTask({
      id: "x",
      owner: "alice",
      action: "health-check",
      intervalMinutes: 60,
      command: "cat /etc/passwd",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "command_not_allowed");
  });

  it("refuses a task whose shell field is filled in", () => {
    const service = makeService();
    const result = service.createTask({
      id: "x",
      owner: "alice",
      action: "health-check",
      intervalMinutes: 60,
      shell: "/bin/sh",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "command_not_allowed");
  });

  it("refuses a task id that is not a plain name", () => {
    const service = makeService();
    const result = service.createTask({ id: "../evil", owner: "alice", action: "health-check", intervalMinutes: 60 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_task_id");
  });

  it("refuses an interval that is not a whole number of minutes", () => {
    const service = makeService();
    const result = service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 1.5 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_interval");
  });

  it("refuses an interval that is zero", () => {
    const service = makeService();
    const result = service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_interval");
  });

  it("refuses an interval that is longer than the limit", () => {
    const service = makeService();
    const result = service.createTask({
      id: "x",
      owner: "alice",
      action: "health-check",
      intervalMinutes: MAX_INTERVAL_MINUTES + 1,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_interval");
  });

  it("refuses the same task id twice", () => {
    const service = makeService();
    service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const result = service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "already_exists");
  });

  it("refuses a backup task that names a root the platform does not have", () => {
    const service = makeService({ roots: [{ id: "user", path: "/srv/user" }] });
    const result = service.createTask({
      id: "x",
      owner: "alice",
      action: "backup",
      intervalMinutes: 60,
      target: "nosuchroot",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_root");
  });

  it("accepts a backup task that names a known root", () => {
    const service = makeService({ roots: [{ id: "user", path: "/srv/user" }] });
    const result = service.createTask({
      id: "x",
      owner: "alice",
      action: "backup",
      intervalMinutes: 60,
      target: "user",
    });
    assert.equal(result.ok, true);
  });

  it("knows the whole action vocabulary", () => {
    assert.deepEqual([...TASK_ACTIONS], ["health-check", "backup", "repository-refresh", "app-health"]);
  });
});

describe("tasks — running a task", () => {
  it("runs a task and records the outcome", async () => {
    const service = makeService();
    service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const result = await service.runTask("x", { owner: "alice" });
    assert.equal(result.ok, true);
    assert.equal(result.outcome, "ok");

    const task = service.getTask("x", { owner: "alice" });
    assert.equal(task.lastOutcome, "ok");
    assert.equal(task.runCount, 1);
  });

  it("refuses to run a task the caller does not own", async () => {
    const service = makeService();
    service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const result = await service.runTask("x", { owner: "bob" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_owner");
  });

  it("lets an administrator run another user's task", async () => {
    const service = makeService();
    service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const result = await service.runTask("x", { owner: "bob", isAdmin: true });
    assert.equal(result.ok, true);
  });

  it("refuses to run a task that is disabled", async () => {
    const service = makeService();
    service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    service.setEnabled("x", false, { owner: "alice" });
    const result = await service.runTask("x", { owner: "alice" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "task_disabled");
  });

  it("records a failure and raises a notification for the owner", async () => {
    const service = makeService({ apps: fakeApps({ notes: { ok: false, reason: "no_such_app" } }) });
    service.createTask({
      id: "x",
      owner: "alice",
      action: "app-health",
      intervalMinutes: 60,
      target: "missing",
    });
    const result = await service.runTask("x", { owner: "alice" });
    assert.equal(result.ok, true);
    assert.equal(result.outcome, "failed");

    const notes = service.notifications("alice");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].kind, "task-failed");
  });

  it("keeps the run history bounded", async () => {
    const service = makeService();
    service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    for (let index = 0; index < TASK_HISTORY_LIMIT + 10; index += 1) {
      await service.runTask("x", { owner: "alice" });
    }
    const history = service.taskHistory("x", { owner: "alice" });
    assert.equal(history.length, TASK_HISTORY_LIMIT);
  });

  it("runs only the tasks that are due", async () => {
    const service = makeService();
    service.createTask({ id: "a", owner: "alice", action: "health-check", intervalMinutes: 60 });
    service.createTask({ id: "b", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const first = await service.runDue();
    assert.equal(first.ran, 2);
    const second = await service.runDue();
    assert.equal(second.ran, 0);
  });

  it("does not run a disabled task when running the due tasks", async () => {
    const service = makeService();
    service.createTask({ id: "a", owner: "alice", action: "health-check", intervalMinutes: 60 });
    service.setEnabled("a", false, { owner: "alice" });
    const result = await service.runDue();
    assert.equal(result.ran, 0);
  });
});

describe("tasks — the listing and the ownership rules", () => {
  it("lists only the caller's own tasks", () => {
    const service = makeService();
    service.createTask({ id: "a", owner: "alice", action: "health-check", intervalMinutes: 60 });
    service.createTask({ id: "b", owner: "bob", action: "health-check", intervalMinutes: 60 });
    const mine = service.listTasks({ owner: "alice" });
    assert.equal(mine.length, 1);
    assert.equal(mine[0].id, "a");
  });

  it("lists every task for an administrator", () => {
    const service = makeService();
    service.createTask({ id: "a", owner: "alice", action: "health-check", intervalMinutes: 60 });
    service.createTask({ id: "b", owner: "bob", action: "health-check", intervalMinutes: 60 });
    const all = service.listTasks({ owner: "alice", isAdmin: true });
    assert.equal(all.length, 2);
  });

  it("does not show another user's task", () => {
    const service = makeService();
    service.createTask({ id: "a", owner: "alice", action: "health-check", intervalMinutes: 60 });
    assert.equal(service.getTask("a", { owner: "bob" }), null);
  });

  it("refuses to remove another user's task", () => {
    const service = makeService();
    service.createTask({ id: "a", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const result = service.removeTask("a", { owner: "bob" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_owner");
  });

  it("removes a task", () => {
    const service = makeService();
    service.createTask({ id: "a", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const result = service.removeTask("a", { owner: "alice" });
    assert.equal(result.ok, true);
    assert.equal(service.listTasks({ owner: "alice" }).length, 0);
  });
});

describe("tasks — notifications", () => {
  it("raises a notification for a user", () => {
    const service = makeService();
    const result = service.notify("alice", { kind: "info", message: "Something happened." });
    assert.equal(result.ok, true);
    const notes = service.notifications("alice");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].message, "Something happened.");
  });

  it("does not put another user's notifications in the list", () => {
    const service = makeService();
    service.notify("alice", { kind: "info", message: "For alice." });
    service.notify("bob", { kind: "info", message: "For bob." });
    assert.equal(service.notifications("alice").length, 1);
    assert.equal(service.notifications("bob")[0].message, "For bob.");
  });

  it("refuses a notification with no message", () => {
    const service = makeService();
    const result = service.notify("alice", { kind: "info", message: "   " });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_message");
  });

  it("dismisses a notification", () => {
    const service = makeService();
    const raised = service.notify("alice", { kind: "info", message: "Something." });
    const result = service.dismissNotification("alice", raised.notification.id);
    assert.equal(result.ok, true);
    assert.equal(service.notifications("alice").length, 0);
  });

  it("refuses to dismiss a notification that is not there", () => {
    const service = makeService();
    const result = service.dismissNotification("alice", "nosuch");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });

  it("refuses a notification id that is not a plain id", () => {
    const service = makeService();
    const result = service.dismissNotification("alice", "../escape");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_notification_id");
  });

  it("keeps the notification list bounded", () => {
    const service = makeService();
    for (let index = 0; index < NOTIFICATION_LIMIT + 10; index += 1) {
      service.notify("alice", { kind: "info", message: `Message ${index}.` });
    }
    const notes = service.notifications("alice");
    assert.equal(notes.length, NOTIFICATION_LIMIT);
  });

  it("truncates a very long message", () => {
    const service = makeService();
    service.notify("alice", { kind: "info", message: "x".repeat(2000) });
    assert.ok(service.notifications("alice")[0].message.length <= 500);
  });
});

describe("tasks — monitoring", () => {
  it("raises a notification when an application's state changes", async () => {
    const apps = fakeApps();
    const service = makeService({ apps });
    const first = await service.monitor();
    assert.equal(first.ok, true);
    assert.equal(first.changed.length, 0);

    apps.state.notes = { ok: true, state: "stopped" };
    const second = await service.monitor();
    assert.equal(second.changed.length, 1);
    assert.equal(second.changed[0].from, "running");
    assert.equal(second.changed[0].to, "stopped");

    const notes = service.notifications("alice");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].kind, "app-health-changed");
  });

  it("does not raise a second notification for an unchanged state", async () => {
    const apps = fakeApps();
    const service = makeService({ apps });
    await service.monitor();
    await service.monitor();
    assert.equal(service.notifications("alice").length, 0);
  });

  it("reports an application that cannot be reached as unavailable", async () => {
    const apps = fakeApps();
    const service = makeService({ apps });
    await service.monitor();
    apps.state.notes = { ok: false, reason: "engine_gone" };
    const result = await service.monitor();
    assert.equal(result.changed[0].to, "unavailable");
  });
});

describe("tasks — persistence", () => {
  it("keeps the tasks across a restart", () => {
    const service = makeService();
    service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const restarted = makeService();
    assert.equal(restarted.listTasks({ owner: "alice" }).length, 1);
  });

  it("keeps the notifications across a restart", () => {
    const service = makeService();
    service.notify("alice", { kind: "info", message: "Kept." });
    const restarted = makeService();
    assert.equal(restarted.notifications("alice").length, 1);
  });

  it("writes the state file owner-readable only", () => {
    const service = makeService();
    service.createTask({ id: "x", owner: "alice", action: "health-check", intervalMinutes: 60 });
    const mode = fs.statSync(service.stateFile).mode & 0o777;
    assert.equal(mode, 0o600);
  });

  it("starts with no tasks when the state file is not there", () => {
    const service = makeService();
    assert.equal(service.listTasks({ owner: "alice" }).length, 0);
  });

  it("refuses a task whose interval is below the minimum", () => {
    const service = makeService();
    const result = service.createTask({
      id: "x",
      owner: "alice",
      action: "health-check",
      intervalMinutes: MIN_INTERVAL_MINUTES - 1,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_interval");
  });
});
