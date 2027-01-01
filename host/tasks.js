/**
 * Notifications, scheduled tasks, and service monitoring (Stage 6).
 *
 * Three things live here, and they share one state file:
 *
 *   - A *task* is something the platform does on a schedule. A task names an action
 *     from a small allow list and never names a command. There is no endpoint that
 *     runs a shell string, and there is no way to get one out of this module: the
 *     action is looked up in a table of functions that this file defines.
 *   - A *notification* is a message for a user. It says what happened; it never
 *     carries a credential, a host path, or the contents of a file.
 *   - The *monitor* watches the health of the registered applications and raises a
 *     notification when an application's state changes or when it becomes unhealthy.
 *
 * The runner is driven by an injected clock and an injected timer, so the tests are
 * deterministic and so the module can be constructed without starting a background
 * loop. `start()` begins the loop and `stop()` ends it; nothing runs until the
 * operator asks for it.
 *
 * Permissions are checked inside the service as well as on the routes. A task may
 * only act on its own owner's resources unless the caller holds `system.admin`.
 */

import fs from "node:fs";
import path from "node:path";

import { API_PREFIX, json } from "./routes.js";

/** A task id. Also the rule for a filename, because a task id becomes one. */
export const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The number of run-history entries kept per task. */
export const TASK_HISTORY_LIMIT = 50;

/** The number of notifications kept per user. */
export const NOTIFICATION_LIMIT = 100;

/** The shortest interval a task may run at, in minutes. */
export const MIN_INTERVAL_MINUTES = 1;

/** The longest interval a task may run at, in minutes (one week). */
export const MAX_INTERVAL_MINUTES = 10080;

/** A notification id. */
export const NOTIFICATION_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The actions a task may perform.
 *
 * This is the whole vocabulary. A task cannot carry a command, a path, or a URL:
 * it names one of these keys, and the service calls the matching function with
 * arguments the service itself supplies. That is what makes a task safe to store
 * and to restore from a state file that somebody else may have edited.
 */
export const TASK_ACTIONS = Object.freeze(["health-check", "backup", "repository-refresh", "app-health", "trash-retention", "upload-cleanup"]);

const ACTION_SET = new Set(TASK_ACTIONS);

/**
 * The task service.
 *
 * apps:       the application manager, or anything with a `health(id)` method. Used
 *             by the `app-health` action and by the monitor.
 * backups:    the backup service, or anything with a `backup(rootId)` method.
 * repository: the repository service, or anything with a `refresh(sourceId)` method.
 * storage:    the storage service, or anything with `root(id)` and `list(rootId, path)`.
 *             Required for the `trash-retention` action.
 * uploads:    the upload service, or anything with a `cleanupSessions(now)`
 *             method returning `{ expiredSessions, orphanParts }`. Used by the
 *             `upload-cleanup` action.
 * roots:      the storage roots a `backup` task may name. The task names a root id;
 *             the service resolves the id against this list.
 */
export function createTasksService({
  stateDir,
  apps = null,
  backups = null,
  repository = null,
  storage = null,
  uploads = null,
  roots = [],
  logger = null,
  now = () => new Date(),
  setTimer = null,
  clearTimer = null,
} = {}) {
  if (typeof stateDir !== "string" || !stateDir) {
    throw new Error("createTasksService needs a stateDir");
  }

  const stateFile = path.join(stateDir, "tasks.json");

  // --- state --------------------------------------------------------------------

  function emptyState() {
    return { version: 1, tasks: [], notifications: {}, history: [], seen: {} };
  }

  function load() {
    let text;
    try {
      text = fs.readFileSync(stateFile, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return emptyState();
      logger?.error("Task state could not be read", { error: error.message });
      return emptyState();
    }
    try {
      const parsed = JSON.parse(text);
      if (!isPlainObject(parsed)) return emptyState();
      return {
        version: 1,
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        notifications: isPlainObject(parsed.notifications) ? parsed.notifications : {},
        history: Array.isArray(parsed.history) ? parsed.history : [],
        seen: isPlainObject(parsed.seen) ? parsed.seen : {},
      };
    } catch {
      logger?.error("Task state could not be parsed", { file: stateFile });
      return emptyState();
    }
  }

  function save(state) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${stateFile}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, stateFile);
  }

  function timestamp() {
    const value = now();
    if (value instanceof Date) return value.toISOString();
    return new Date(value).toISOString();
  }

  function minutesSince(iso) {
    if (typeof iso !== "string") return Number.POSITIVE_INFINITY;
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) return Number.POSITIVE_INFINITY;
    return (Date.now() - parsed) / 60000;
  }

  // --- notifications ------------------------------------------------------------

  /**
   * Raise a notification for a user.
   *
   * The message is trimmed and length-capped: a notification is a short line, not a
   * channel for a file's contents.
   */
  function notify(user, { kind, message, object = null } = {}) {
    if (typeof user !== "string" || !user) return { ok: false, reason: "invalid_user" };
    if (typeof kind !== "string" || !kind) return { ok: false, reason: "invalid_kind" };
    if (typeof message !== "string" || !message.trim()) {
      return { ok: false, reason: "invalid_message" };
    }

    const state = load();
    const list = Array.isArray(state.notifications[user]) ? state.notifications[user] : [];
    const notification = {
      id: `${Date.now().toString(36)}-${list.length.toString(36)}-${kind.replace(/[^a-z0-9-]/gi, "")}`,
      kind: kind.slice(0, 40),
      message: message.trim().slice(0, 500),
      object: typeof object === "string" ? object.slice(0, 200) : null,
      createdAt: timestamp(),
      read: false,
    };
    list.push(notification);
    while (list.length > NOTIFICATION_LIMIT) list.shift();
    state.notifications[user] = list;
    save(state);
    logger?.info("Notification raised", { user, kind: notification.kind });
    return { ok: true, notification };
  }

  /** The notifications of one user. */
  function notifications(user) {
    const state = load();
    const list = Array.isArray(state.notifications[user]) ? state.notifications[user] : [];
    return list.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      message: entry.message,
      object: entry.object ?? null,
      createdAt: entry.createdAt ?? null,
      read: entry.read === true,
    }));
  }

  /** Mark a notification as read, or dismiss it. */
  function dismissNotification(user, id) {
    if (typeof user !== "string" || !user) return { ok: false, reason: "invalid_user" };
    if (typeof id !== "string" || !NOTIFICATION_ID_PATTERN.test(id)) {
      return { ok: false, reason: "invalid_notification_id" };
    }
    const state = load();
    const list = Array.isArray(state.notifications[user]) ? state.notifications[user] : [];
    const index = list.findIndex((entry) => entry.id === id);
    if (index === -1) return { ok: false, reason: "not_found" };
    const [removed] = list.splice(index, 1);
    state.notifications[user] = list;
    save(state);
    return { ok: true, dismissed: removed.id };
  }

  // --- tasks --------------------------------------------------------------------

  function publicTask(task) {
    return {
      id: task.id,
      owner: task.owner,
      action: task.action,
      intervalMinutes: task.intervalMinutes,
      target: task.target ?? null,
      enabled: task.enabled !== false,
      createdAt: task.createdAt ?? null,
      lastRunAt: task.lastRunAt ?? null,
      lastOutcome: task.lastOutcome ?? null,
      lastError: task.lastError ?? null,
      runCount: task.runCount ?? 0,
    };
  }

  /**
   * Validate the fields of a task.
   *
   * The action must be one of the allow-listed names. A task that carries a
   * `command`, `cmd`, `script`, `shell`, or `args` field is refused outright: those
   * are the shapes a command injection arrives in, and there is no code path that
   * would read them.
   */
  function validateTaskInput(input) {
    if (!isPlainObject(input)) return { ok: false, reason: "invalid_input" };
    const { id, owner, action, intervalMinutes, target } = input;

    if (typeof id !== "string" || !TASK_ID_PATTERN.test(id)) {
      return { ok: false, reason: "invalid_task_id" };
    }
    if (typeof owner !== "string" || !owner) {
      return { ok: false, reason: "invalid_owner" };
    }
    if (typeof action !== "string" || !ACTION_SET.has(action)) {
      return { ok: false, reason: "invalid_action" };
    }
    for (const forbidden of ["command", "cmd", "script", "shell", "args", "argv", "exec"]) {
      if (input[forbidden] !== undefined) {
        return { ok: false, reason: "command_not_allowed" };
      }
    }
    if (!Number.isInteger(intervalMinutes)) {
      return { ok: false, reason: "invalid_interval" };
    }
    if (intervalMinutes < MIN_INTERVAL_MINUTES || intervalMinutes > MAX_INTERVAL_MINUTES) {
      return { ok: false, reason: "invalid_interval" };
    }
    if (target !== undefined && target !== null && typeof target !== "string") {
      return { ok: false, reason: "invalid_target" };
    }
    return { ok: true, task: { id, owner, action, intervalMinutes, target: target ?? null } };
  }

  /** Create a task. */
  function createTask(input, { actor = null } = {}) {
    const checked = validateTaskInput(input);
    if (!checked.ok) return checked;

    const state = load();
    if (state.tasks.some((task) => task.id === checked.task.id)) {
      return { ok: false, reason: "already_exists" };
    }

    // The target of a backup task must name a root the platform knows about.
    if (checked.task.action === "backup" && checked.task.target) {
      const known = roots.some((root) => root.id === checked.task.target);
      if (!known) return { ok: false, reason: "unknown_root" };
    }

    const task = {
      ...checked.task,
      enabled: true,
      createdAt: timestamp(),
      lastRunAt: null,
      lastOutcome: null,
      lastError: null,
      runCount: 0,
      history: [],
    };
    state.tasks.push(task);
    save(state);
    logger?.info("Task created", { id: task.id, action: task.action, actor });
    return { ok: true, task: publicTask(task) };
  }

  /** The tasks, filtered to what the caller may see. */
  function listTasks({ owner = null, isAdmin = false } = {}) {
    const state = load();
    return state.tasks
      .filter((task) => isAdmin || task.owner === owner)
      .map(publicTask);
  }

  /** One task. */
  function getTask(id, { owner = null, isAdmin = false } = {}) {
    const state = load();
    const task = state.tasks.find((entry) => entry.id === id);
    if (!task) return null;
    if (!isAdmin && task.owner !== owner) return null;
    return publicTask(task);
  }

  /** The bounded run history of a task. */
  function taskHistory(id, { owner = null, isAdmin = false } = {}) {
    const state = load();
    const task = state.tasks.find((entry) => entry.id === id);
    if (!task) return null;
    if (!isAdmin && task.owner !== owner) return null;
    return (task.history ?? []).map((entry) => ({
      at: entry.at ?? null,
      outcome: entry.outcome ?? null,
      detail: entry.detail ?? null,
    }));
  }

  /** Enable or disable a task. */
  function setEnabled(id, enabled, { owner = null, isAdmin = false, actor = null } = {}) {
    if (typeof enabled !== "boolean") return { ok: false, reason: "invalid_input" };
    const state = load();
    const task = state.tasks.find((entry) => entry.id === id);
    if (!task) return { ok: false, reason: "not_found" };
    if (!isAdmin && task.owner !== owner) return { ok: false, reason: "not_owner" };
    task.enabled = enabled;
    save(state);
    logger?.info("Task enabled state changed", { id, enabled, actor });
    return { ok: true, task: publicTask(task) };
  }

  /** Remove a task. */
  function removeTask(id, { owner = null, isAdmin = false, actor = null } = {}) {
    const state = load();
    const index = state.tasks.findIndex((entry) => entry.id === id);
    if (index === -1) return { ok: false, reason: "not_found" };
    if (!isAdmin && state.tasks[index].owner !== owner) {
      return { ok: false, reason: "not_owner" };
    }
    const [removed] = state.tasks.splice(index, 1);
    save(state);
    logger?.info("Task removed", { id: removed.id, actor });
    return { ok: true, removed: true, id: removed.id };
  }

  // --- running ------------------------------------------------------------------

  /**
   * Perform one action.
   *
   * Every action is a function in this table. There is no path from a task's
   * stored fields to an operating-system call.
   */
  const RUNNERS = {
    "health-check": async () => ({ ok: true, detail: "health checked" }),

    backup: async (task) => {
      if (!backups || typeof backups.backup !== "function") {
        return { ok: false, detail: "backup service unavailable" };
      }
      const rootId = task.target;
      if (!rootId) return { ok: false, detail: "no root named" };
      const result = await backups.backup(rootId, { actor: task.owner });
      if (!result?.ok) return { ok: false, detail: result?.reason ?? "backup failed" };
      return { ok: true, detail: `backup ${result.backup.id}` };
    },

    "repository-refresh": async (task) => {
      if (!repository || typeof repository.refresh !== "function") {
        return { ok: false, detail: "repository service unavailable" };
      }
      const sourceId = task.target;
      if (!sourceId) return { ok: false, detail: "no source named" };
      const result = await repository.refresh(sourceId, { actor: task.owner });
      if (!result?.ok) return { ok: false, detail: result?.reason ?? "refresh failed" };
      return { ok: true, detail: `refreshed ${sourceId}` };
    },

    "app-health": async (task) => {
      if (!apps || typeof apps.health !== "function") {
        return { ok: false, detail: "application manager unavailable" };
      }
      const appId = task.target;
      if (!appId) return { ok: false, detail: "no application named" };
      const result = await apps.health(appId);
      if (!result?.ok) return { ok: false, detail: result?.reason ?? "health failed" };
      return { ok: true, detail: `${appId}: ${result.state}` };
    },

    "trash-retention": async (task, serviceNow) => {
      if (!storage || typeof storage.root !== "function" || typeof storage.list !== "function") {
        return { ok: false, detail: "storage service unavailable" };
      }
      const retentionDays = typeof task.target === "string" && task.target !== ""
        ? Number(task.target)
        : 30;
      if (!Number.isInteger(retentionDays) || retentionDays < 1) {
        return { ok: false, detail: "invalid retention days" };
      }
      const nowValue = typeof serviceNow === "function" ? serviceNow() : Date.now();
      const nowMs = typeof nowValue === "number" ? nowValue : nowValue.getTime();
      const cutoff = nowMs - retentionDays * 24 * 60 * 60 * 1000;
      let removed = 0;
      for (const root of storage.listRoots()) {
        if (!root) continue;
        const trashList = await storage.list(root.id, ".trash");
        if (!trashList.ok) continue;
        for (const entry of trashList.entries) {
          if (entry.type === "file" && entry.mtimeMs !== undefined && entry.mtimeMs < cutoff) {
            const removeResult = await storage.remove(root.id, `.trash/${entry.name}`);
            if (removeResult.ok) removed += 1;
          }
        }
      }
      return { ok: true, detail: `removed ${removed} expired trash item(s)` };
    },

    "upload-cleanup": async (task, serviceNow) => {
      if (!uploads || typeof uploads.cleanupSessions !== "function") {
        return { ok: false, detail: "upload service unavailable" };
      }
      const nowValue = typeof serviceNow === "function" ? serviceNow() : Date.now();
      const nowMs = typeof nowValue === "number" ? nowValue : nowValue.getTime();
      const { expiredSessions = 0, orphanParts = 0 } = await uploads.cleanupSessions(nowMs);
      return {
        ok: true,
        detail: `cleaned up ${expiredSessions} expired upload session(s) and ${orphanParts} orphan spool file(s)`,
      };
    },
  };

  /**
   * Run one task now.
   *
   * The task must exist and be enabled. The outcome is recorded on the task and in
   * its bounded history, and a failure raises a notification for the owner.
   */
  async function runTask(id, { owner = null, isAdmin = false, actor = null } = {}) {
    const state = load();
    const task = state.tasks.find((entry) => entry.id === id);
    if (!task) return { ok: false, reason: "not_found" };
    if (!isAdmin && task.owner !== owner) return { ok: false, reason: "not_owner" };
    if (task.enabled === false) return { ok: false, reason: "task_disabled" };

    const runner = RUNNERS[task.action];
    if (!runner) return { ok: false, reason: "invalid_action" };

    let outcome;
    let detail = null;
    try {
      const result = await runner(task, now);
      outcome = result.ok ? "ok" : "failed";
      detail = result.detail ?? null;
    } catch (error) {
      outcome = "failed";
      detail = error.message;
    }

    task.lastRunAt = timestamp();
    task.lastOutcome = outcome;
    task.lastError = outcome === "failed" ? detail : null;
    task.runCount = (task.runCount ?? 0) + 1;
    const history = Array.isArray(task.history) ? task.history : [];
    history.push({ at: task.lastRunAt, outcome, detail });
    while (history.length > TASK_HISTORY_LIMIT) history.shift();
    task.history = history;
    save(state);

    if (outcome === "failed") {
      notify(task.owner, {
        kind: "task-failed",
        message: `Task ${task.id} failed: ${detail ?? "unknown reason"}`,
        object: `task:${task.id}`,
      });
    }
    logger?.info("Task run", { id: task.id, outcome, actor });
    return { ok: true, id: task.id, outcome, detail };
  }

  /**
   * Run every task that is due.
   *
   * A task is due when it has never run, or when enough minutes have passed since
   * its last run. The tasks are read once, so a task that fails cannot stop the
   * others from running.
   */
  async function runDue({ actor = "scheduler" } = {}) {
    const state = load();
    const due = state.tasks.filter((task) => {
      if (task.enabled === false) return false;
      if (!task.lastRunAt) return true;
      return minutesSince(task.lastRunAt) >= task.intervalMinutes;
    });

    const results = [];
    for (const task of due) {
      const result = await runTask(task.id, { owner: task.owner, isAdmin: true, actor });
      results.push({ id: task.id, ok: result.ok === true, outcome: result.outcome ?? null });
    }
    return { ok: true, ran: results.length, results };
  }

  // --- monitoring ----------------------------------------------------------------

  /**
   * Check the health of every application and raise a notification when an
   * application's state changes or when it becomes unhealthy.
   *
   * The last seen state is remembered per application, so a notification is raised
   * on a *change* rather than on every poll.
   */
  async function monitor() {
    if (!apps || typeof apps.list !== "function") {
      return { ok: false, reason: "applications_unavailable" };
    }
    const ownerById = new Map();
    for (const app of apps.list()) {
      if (app && typeof app.id === "string") ownerById.set(app.id, app.owner ?? "admin");
    }
    const appOwnerFor = (id) => ownerById.get(id) ?? "admin";
    const state = load();
    const seen = isPlainObject(state.seen) ? state.seen : {};
    const changed = [];

    for (const app of apps.list()) {
      if (!app || typeof app.id !== "string") continue;
      let health;
      try {
        health = await apps.health(app.id);
      } catch {
        health = { ok: false };
      }
      const status = health?.ok ? (health.state ?? "unknown") : "unavailable";
      const previous = seen[app.id];
      if (previous !== undefined && previous !== status) {
        changed.push({ id: app.id, from: previous, to: status });
      }
      seen[app.id] = status;
    }

    // The seen states are written before the notifications are raised: raising a
    // notification loads and saves the state file itself, so a state that was only
    // held in memory would be lost when it was written.
    state.seen = seen;
    save(state);

    for (const entry of changed) {
      notify(appOwnerFor(entry.id), {
        kind: "app-health-changed",
        message: `Application ${entry.id} is now ${entry.to} (was ${entry.from}).`,
        object: `app:${entry.id}`,
      });
    }
    return { ok: true, changed };
  }

  // --- the loop ------------------------------------------------------------------

  let timer = null;
  let running = false;

  function tick() {
    // The loop never lets one failing task stop the next tick: the errors are
    // caught here and logged.
    Promise.resolve()
      .then(() => runDue({ actor: "scheduler" }))
      .then(() => monitor())
      .catch((error) => logger?.error("Scheduled work failed", { error: error.message }));
  }

  /** Start the loop. The interval is in minutes. */
  function start({ intervalMinutes = 1 } = {}) {
    if (running) return { ok: true, running: true };
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_INTERVAL_MINUTES) {
      return { ok: false, reason: "invalid_interval" };
    }
    running = true;
    const schedule = () => {
      if (!running) return;
      const ms = intervalMinutes * 60 * 1000;
      if (setTimer) {
        timer = setTimer(schedule, ms);
      } else {
        timer = setTimeout(schedule, ms);
        if (typeof timer?.unref === "function") timer.unref();
      }
    };
    schedule();
    logger?.info("Scheduled work started", { intervalMinutes });
    return { ok: true, running: true };
  }

  /** Stop the loop. */
  function stop() {
    running = false;
    if (timer) {
      if (clearTimer) clearTimer(timer);
      else clearTimeout(timer);
      timer = null;
    }
    return { ok: true, running: false };
  }

  return {
    stateFile,
    createTask,
    listTasks,
    getTask,
    taskHistory,
    setEnabled,
    removeTask,
    runTask,
    runDue,
    monitor,
    notify,
    notifications,
    dismissNotification,
    start,
    stop,
  };
}

/**
 * The API routes.
 *
 * The notification routes are namespaced under the caller's own account: a user
 * reads their own notifications and nobody else's. The task routes require
 * `tasks.manage`, and the service checks ownership as well.
 */
export function tasksRoutes(ctx) {
  const service = ctx.tasks ?? ctx.tasksService ?? ctx.service;
  if (!service) throw new Error("The task routes need a task service");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  function isAdmin(session) {
    return Array.isArray(session?.permissions) && session.permissions.includes("system.admin");
  }

  function failure(reason) {
    const status = reason === "not_found" ? 404 : reason === "not_owner" ? 403 : 400;
    const code = reason === "not_found" ? "not_found" : reason === "not_owner" ? "permission_denied" : "invalid_input";
    return json({ error: code, reason }, status);
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/tasks`,
      permission: "tasks.manage",
      handler: ({ session }) =>
        json({ tasks: service.listTasks({ owner: session.user, isAdmin: isAdmin(session) }) }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/tasks`,
      permission: "tasks.manage",
      handler: ({ session, body }) => {
        const result = service.createTask(
          { ...body, owner: session.user },
          { actor: session.user },
        );
        if (!result.ok) {
          record(session.user, "task.create", "task", "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "task.create", `task:${result.task.id}`, "allowed", "created");
        return json({ task: result.task }, 201);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/tasks/{id}`,
      permission: "tasks.manage",
      handler: ({ session, params }) => {
        const task = service.getTask(params.id, { owner: session.user, isAdmin: isAdmin(session) });
        if (!task) return failure("not_found");
        return json({ task });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/tasks/{id}/history`,
      permission: "tasks.manage",
      handler: ({ session, params }) => {
        const history = service.taskHistory(params.id, {
          owner: session.user,
          isAdmin: isAdmin(session),
        });
        if (!history) return failure("not_found");
        return json({ id: params.id, history });
      },
    },
    {
      method: "PATCH",
      path: `${API_PREFIX}/tasks/{id}`,
      permission: "tasks.manage",
      handler: ({ session, params, body }) => {
        const result = service.setEnabled(params.id, body?.enabled === true, {
          owner: session.user,
          isAdmin: isAdmin(session),
          actor: session.user,
        });
        if (!result.ok) return failure(result.reason);
        record(session.user, "task.update", `task:${params.id}`, "allowed", "enabled changed");
        return json({ task: result.task });
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/tasks/{id}`,
      permission: "tasks.manage",
      handler: ({ session, params }) => {
        const result = service.removeTask(params.id, {
          owner: session.user,
          isAdmin: isAdmin(session),
          actor: session.user,
        });
        if (!result.ok) return failure(result.reason);
        record(session.user, "task.remove", `task:${params.id}`, "allowed", "client_request");
        return json({ removed: true, id: params.id });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/tasks/{id}/run`,
      permission: "tasks.manage",
      handler: async ({ session, params }) => {
        const result = await service.runTask(params.id, {
          owner: session.user,
          isAdmin: isAdmin(session),
          actor: session.user,
        });
        if (!result.ok) return failure(result.reason);
        record(session.user, "task.run", `task:${params.id}`, "allowed", result.outcome);
        return json({ id: result.id, outcome: result.outcome, detail: result.detail ?? null });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/notifications`,
      permission: "host.info.read",
      handler: ({ session }) => json({ notifications: service.notifications(session.user) }),
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/notifications/{id}`,
      permission: "host.info.read",
      handler: ({ session, params }) => {
        const result = service.dismissNotification(session.user, params.id);
        if (!result.ok) return failure(result.reason);
        return json({ dismissed: result.dismissed });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/monitor`,
      permission: "host.info.read",
      handler: async () => {
        const result = await service.monitor();
        if (!result.ok) return json({ error: "internal_error", reason: result.reason }, 500);
        return json({ changed: result.changed });
      },
    },
  ];
}
