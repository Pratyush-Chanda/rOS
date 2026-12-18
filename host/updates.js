/**
 * Update management and recovery tools (Stage 6).
 *
 * The module answers two questions for the operator:
 *
 *   1. Is there a newer version of a component, and can it be installed safely?
 *   2. If something went wrong, what recovery points exist, and can one of them
 *      be restored?
 *
 * Five rules shape the module.
 *
 * The first is that an update is never applied automatically. `check` reports what
 * is available and *stages* it; `apply` is a separate, explicit step. A scheduled
 * task or a background timer can call `check`; nothing in this module calls
 * `apply` on its own.
 *
 * The second is that an update names a version, and a container update names an
 * image by *digest*. A tag is a name that can be pointed at different content
 * later, so a tag is not an identity that can be pinned. An update that names an
 * image by a tag is refused, using the same rule and the same pattern as
 * `host/manifest.js`.
 *
 * The third is that a staged update remembers where it came from. It records the
 * current version and the current image, so `rollback` can put the component back
 * exactly where it was, to the same pinned digest, rather than merely to a version
 * number that might resolve differently later.
 *
 * The fourth is that this module does not manage processes. It never restarts the
 * host, never runs a package manager, and never executes a shell command. Applying
 * an update means asking an *injected* adapter — the application manager or the
 * container runtime — to move the component to the new pinned digest. The adapter
 * is injected so that this module has no dependency on the runtime and the tests
 * never touch a container engine.
 *
 * The fifth is that recovery points are ids, not paths. A recovery point id is
 * matched against `/^[A-Za-z0-9._-]{1,64}$/` before it is used, so a chosen id can
 * never name anything outside the recovery directory. The recovery points
 * themselves are injected — they are the backups the backup service made — so that
 * this module has no dependency on the backup service and no cycle with it.
 *
 * The journal and the staged update live in `<stateDir>/updates.json`, written
 * atomically (temp file plus rename) with mode `0600`.
 */

import fs from "node:fs";
import path from "node:path";

import { compareVersions } from "./manifest.js";
import { API_PREFIX, json } from "./routes.js";

/** The state file format this module writes and understands. */
export const UPDATE_STATE_VERSION = 1;

/**
 * A recovery point id is a name: no separators, no traversal, bounded length.
 * This is the same rule the backup service uses for a backup id.
 */
export const RECOVERY_POINT_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * A container image has to be named by digest. The pattern is the one from
 * `host/manifest.js`; it is repeated here so that this module does not have to
 * widen the manifest rules to accept an unpinned image.
 */
export const PINNED_IMAGE_PATTERN =
  /^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[a-zA-Z0-9._-]+)?@sha256:[a-f0-9]{64}$/;

/** A component identifier: an application id, or a platform component name. */
export const COMPONENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A version is a plain semantic version, with an optional pre-release/build. */
export const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** The kinds of update this module understands. */
export const UPDATE_KINDS = Object.freeze(["platform", "oci"]);

/** The number of journal entries kept in the state file. */
export const JOURNAL_LIMIT = 200;

/**
 * Map a service failure reason onto an HTTP status and an error code.
 */
const ROUTE_ERRORS = {
  invalid_update: [400, "invalid_input"],
  invalid_component: [400, "invalid_input"],
  invalid_version: [400, "invalid_input"],
  image_not_pinned: [400, "invalid_input"],
  check_unavailable: [503, "unavailable"],
  check_failed: [503, "unavailable"],
  nothing_staged: [409, "conflict"],
  already_applied: [409, "conflict"],
  nothing_to_rollback: [409, "conflict"],
  no_previous_image: [409, "conflict"],
  apply_unavailable: [503, "unavailable"],
  apply_failed: [500, "internal_error"],
  invalid_recovery_point_id: [400, "invalid_input"],
  recovery_point_not_found: [404, "not_found"],
  recovery_unavailable: [503, "unavailable"],
  recovery_failed: [500, "internal_error"],
  write_failed: [500, "internal_error"],
};

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Is this a usable recovery point id?
 */
export function isValidRecoveryPointId(id) {
  return typeof id === "string" && RECOVERY_POINT_ID_PATTERN.test(id);
}

/**
 * Is this image named by a digest?
 */
export function isPinnedImage(image) {
  return typeof image === "string" && PINNED_IMAGE_PATTERN.test(image);
}

/**
 * Validate one update descriptor from the update source.
 *
 * A descriptor is:
 *
 *   {
 *     component: "notes",              // an application id or platform component
 *     kind: "oci" | "platform",        // optional, defaults to "platform"
 *     currentVersion: "1.0.0",
 *     targetVersion: "1.1.0",
 *     image: "alpine@sha256:<64 hex>", // required for an "oci" update
 *     currentImage: "alpine@sha256:…"  // optional; the image to roll back to
 *   }
 *
 * Returns { ok: true, descriptor } or { ok: false, reason, detail }.
 */
export function validateUpdateDescriptor(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "invalid_update" };
  }
  if (typeof raw.component !== "string" || !COMPONENT_ID_PATTERN.test(raw.component)) {
    return { ok: false, reason: "invalid_component" };
  }
  const kind = raw.kind ?? "platform";
  if (!UPDATE_KINDS.includes(kind)) {
    return { ok: false, reason: "invalid_update", detail: String(kind) };
  }
  for (const field of ["currentVersion", "targetVersion"]) {
    if (typeof raw[field] !== "string" || !VERSION_PATTERN.test(raw[field])) {
      return { ok: false, reason: "invalid_version", detail: field };
    }
  }

  // An image is named by a digest or not at all. A tag is refused, never
  // resolved, and never stored.
  if (kind === "oci") {
    if (typeof raw.image !== "string" || !raw.image) {
      return { ok: false, reason: "image_not_pinned", detail: "missing_image" };
    }
    if (!isPinnedImage(raw.image)) {
      return { ok: false, reason: "image_not_pinned", detail: raw.image.slice(0, 200) };
    }
  } else if (raw.image !== undefined && raw.image !== null) {
    if (!isPinnedImage(raw.image)) {
      return { ok: false, reason: "image_not_pinned", detail: String(raw.image).slice(0, 200) };
    }
  }
  if (raw.currentImage !== undefined && raw.currentImage !== null) {
    if (!isPinnedImage(raw.currentImage)) {
      return {
        ok: false,
        reason: "image_not_pinned",
        detail: String(raw.currentImage).slice(0, 200),
      };
    }
  }

  return {
    ok: true,
    descriptor: {
      component: raw.component,
      kind,
      currentVersion: raw.currentVersion,
      targetVersion: raw.targetVersion,
      image: typeof raw.image === "string" ? raw.image : null,
      currentImage: typeof raw.currentImage === "string" ? raw.currentImage : null,
    },
  };
}

/**
 * Create the update service.
 *
 * stateDir:  where the state file lives.
 * checkImpl: the injected update source. Called as `checkImpl({ actor })`; it
 *            returns an array of update descriptors, or `{ updates: [...] }`.
 *            Injected so that the module has no hard dependency on a real update
 *            server and the tests never touch the network.
 * adapter:   the injected apply adapter. Called as
 *            `adapter.apply({ component, version, image, actor, rollback })` and
 *            answers `{ ok: true, image?, digest? }` or `{ ok: false, reason }`.
 *            This is the application manager or the container runtime; this module
 *            never manages a process itself.
 * recovery:  the injected recovery source. `{ list(), restore(id, { actor }) }`.
 *            This is the backup service; it is injected so that there is no
 *            dependency cycle between the two modules.
 * now:       clock, used for the journal timestamps.
 */
export function createUpdateService({
  stateDir,
  checkImpl = null,
  adapter = null,
  recovery = null,
  logger = null,
  audit = null,
  now = () => new Date(),
} = {}) {
  if (typeof stateDir !== "string" || !stateDir) {
    throw new Error("createUpdateService needs a state directory");
  }

  const stateFile = path.join(path.resolve(stateDir), "updates.json");

  // --- state --------------------------------------------------------------------

  function emptyState() {
    return {
      version: UPDATE_STATE_VERSION,
      components: {},
      staged: null,
      lastCheckedAt: null,
      journal: [],
    };
  }

  function load() {
    let text;
    try {
      text = fs.readFileSync(stateFile, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return emptyState();
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      logger?.error("Update state is not valid JSON; starting from an empty state", {
        file: path.basename(stateFile),
      });
      return emptyState();
    }
    if (!isPlainObject(parsed)) return emptyState();

    const state = emptyState();
    if (isPlainObject(parsed.components)) state.components = parsed.components;
    if (isPlainObject(parsed.staged)) state.staged = parsed.staged;
    if (typeof parsed.lastCheckedAt === "string") state.lastCheckedAt = parsed.lastCheckedAt;
    if (Array.isArray(parsed.journal)) {
      state.journal = parsed.journal.filter((entry) => isPlainObject(entry));
    }
    return state;
  }

  /** Write the state file atomically, with mode 0600. */
  function save(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const temporary = `${stateFile}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, stateFile);
    } catch (error) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // Nothing to clean up.
      }
      throw error;
    }
    try {
      fs.chmodSync(stateFile, 0o600);
    } catch {
      // Best effort: the file was created with mode 0600 above.
    }
  }

  /** Append a journal entry. Every state change goes through here. */
  function journal(state, action, { actor = null, component = null, from = null, to = null, reason = null } = {}) {
    const entries = Array.isArray(state.journal) ? state.journal : [];
    entries.push({
      at: now().toISOString(),
      actor: actor ?? "system",
      action,
      component,
      from,
      to,
      reason,
    });
    while (entries.length > JOURNAL_LIMIT) entries.shift();
    state.journal = entries;
  }

  // --- checking -----------------------------------------------------------------

  /**
   * Normalise whatever the update source returned into an array of descriptors.
   */
  function normaliseCheckResult(raw) {
    if (Array.isArray(raw)) return raw;
    if (isPlainObject(raw) && Array.isArray(raw.updates)) return raw.updates;
    return null;
  }

  /**
   * Ask the update source what is available.
   *
   * Nothing is applied here. The result is validated and the first update that is
   * genuinely newer than the running version is *staged*. A descriptor that names
   * an image by a tag refuses the whole check: the check is not partially
   * honoured, because a half-validated update source is not a source that can be
   * trusted with the next one.
   */
  async function check({ actor = null } = {}) {
    if (typeof checkImpl !== "function") {
      return { ok: false, reason: "check_unavailable" };
    }

    let raw;
    try {
      raw = await checkImpl({ actor });
    } catch (error) {
      logger?.warn("Update check failed", { reason: error?.message ?? "unknown" });
      return { ok: false, reason: "check_failed" };
    }

    const list = normaliseCheckResult(raw);
    if (list === null) return { ok: false, reason: "check_failed" };

    const descriptors = [];
    for (const item of list) {
      const validated = validateUpdateDescriptor(item);
      if (!validated.ok) {
        logger?.warn("Update refused", {
          reason: validated.reason,
          detail: validated.detail ?? null,
        });
        return { ok: false, reason: validated.reason, detail: validated.detail ?? null };
      }
      descriptors.push(validated.descriptor);
    }

    const available = descriptors.filter(
      (descriptor) => compareVersions(descriptor.targetVersion, descriptor.currentVersion) > 0,
    );

    const state = load();
    state.lastCheckedAt = now().toISOString();
    for (const descriptor of descriptors) {
      state.components[descriptor.component] = {
        version: descriptor.currentVersion,
        image: descriptor.currentImage ?? descriptor.image ?? null,
      };
    }

    // The staged update records where it came from, so that a rollback can put
    // the component back to the same version and the same pinned digest.
    if (available.length > 0) {
      const chosen = available[0];
      state.staged = {
        component: chosen.component,
        kind: chosen.kind,
        currentVersion: chosen.currentVersion,
        currentImage: chosen.currentImage,
        targetVersion: chosen.targetVersion,
        targetImage: chosen.image,
        stagedAt: state.lastCheckedAt,
        appliedAt: null,
        status: "staged",
      };
      journal(state, "update.stage", {
        actor,
        component: chosen.component,
        from: chosen.currentVersion,
        to: chosen.targetVersion,
        reason: "check",
      });
    }

    try {
      save(state);
    } catch (error) {
      logger?.error("Update state could not be written", { reason: error?.message ?? "unknown" });
      return { ok: false, reason: "write_failed" };
    }

    return {
      ok: true,
      available: available.map((descriptor) => ({
        component: descriptor.component,
        kind: descriptor.kind,
        currentVersion: descriptor.currentVersion,
        targetVersion: descriptor.targetVersion,
        image: descriptor.image,
      })),
      staged: state.staged,
    };
  }

  // --- applying -----------------------------------------------------------------

  /**
   * Apply the staged update.
   *
   * The move itself is the injected adapter's job: this module asks the
   * application manager or the runtime to move the component to the new pinned
   * digest. It never restarts the host and never runs a command.
   */
  async function apply({ actor = null } = {}) {
    const state = load();
    const staged = state.staged;
    if (!isPlainObject(staged)) return { ok: false, reason: "nothing_staged" };
    if (staged.status === "applied") return { ok: false, reason: "already_applied" };
    if (!adapter || typeof adapter.apply !== "function") {
      return { ok: false, reason: "apply_unavailable" };
    }
    if (!isPinnedImage(staged.targetImage) && staged.kind === "oci") {
      return { ok: false, reason: "image_not_pinned" };
    }

    let result;
    try {
      result = await adapter.apply({
        component: staged.component,
        version: staged.targetVersion,
        image: staged.targetImage,
        actor,
        rollback: false,
      });
    } catch (error) {
      logger?.error("Update apply failed", { component: staged.component });
      return { ok: false, reason: "apply_failed" };
    }
    if (!isPlainObject(result) || result.ok !== true) {
      return {
        ok: false,
        reason: isPlainObject(result) && typeof result.reason === "string" ? result.reason : "apply_failed",
      };
    }

    state.components[staged.component] = {
      version: staged.targetVersion,
      image: staged.targetImage ?? null,
    };
    staged.status = "applied";
    staged.appliedAt = now().toISOString();
    journal(state, "update.apply", {
      actor,
      component: staged.component,
      from: staged.currentVersion,
      to: staged.targetVersion,
      reason: isPlainObject(result) && result.digest ? result.digest : "applied",
    });

    try {
      save(state);
    } catch (error) {
      logger?.error("Update state could not be written", { reason: error?.message ?? "unknown" });
      return { ok: false, reason: "write_failed" };
    }

    return { ok: true, applied: { ...staged } };
  }

  /**
   * Roll the component back to the version it was on before the staged update.
   *
   * The target is the *staged* record's current version and current image, so
   * the rollback returns to the same pinned digest the component was running,
   * not merely to a version number that could resolve to different content.
   */
  async function rollback({ actor = null } = {}) {
    const state = load();
    const staged = state.staged;
    if (!isPlainObject(staged) || staged.status !== "applied") {
      return { ok: false, reason: "nothing_to_rollback" };
    }
    if (staged.kind === "oci" && !isPinnedImage(staged.currentImage)) {
      return { ok: false, reason: "no_previous_image" };
    }
    if (!adapter || typeof adapter.apply !== "function") {
      return { ok: false, reason: "apply_unavailable" };
    }

    let result;
    try {
      result = await adapter.apply({
        component: staged.component,
        version: staged.currentVersion,
        image: staged.currentImage ?? null,
        actor,
        rollback: true,
      });
    } catch (error) {
      logger?.error("Update rollback failed", { component: staged.component });
      return { ok: false, reason: "apply_failed" };
    }
    if (!isPlainObject(result) || result.ok !== true) {
      return {
        ok: false,
        reason: isPlainObject(result) && typeof result.reason === "string" ? result.reason : "apply_failed",
      };
    }

    state.components[staged.component] = {
      version: staged.currentVersion,
      image: staged.currentImage ?? null,
    };
    staged.status = "rolled_back";
    journal(state, "update.rollback", {
      actor,
      component: staged.component,
      from: staged.targetVersion,
      to: staged.currentVersion,
      reason: isPlainObject(result) && result.digest ? result.digest : "rolled_back",
    });

    try {
      save(state);
    } catch (error) {
      logger?.error("Update state could not be written", { reason: error?.message ?? "unknown" });
      return { ok: false, reason: "write_failed" };
    }

    return { ok: true, rolledBack: { ...staged } };
  }

  // --- recovery -----------------------------------------------------------------

  /**
   * The recovery points the platform holds.
   *
   * The recovery source is injected. Only points whose id is a plain id are
   * reported, so a point that somehow carries a path-like name is not offered
   * to the operator as something that can be restored.
   */
  function recoveryPoints() {
    if (!recovery || typeof recovery.list !== "function") return [];
    let raw;
    try {
      raw = recovery.list();
    } catch (error) {
      logger?.error("Recovery points could not be listed", { reason: error?.message ?? "unknown" });
      return [];
    }
    const list = Array.isArray(raw) ? raw : [];
    const points = [];
    for (const entry of list) {
      if (!isPlainObject(entry)) continue;
      if (!isValidRecoveryPointId(entry.id)) continue;
      points.push({
        id: entry.id,
        createdAt: typeof entry.createdAt === "string" ? entry.createdAt : null,
        rootId: typeof entry.rootId === "string" ? entry.rootId : null,
        fileCount: Number.isFinite(entry.fileCount) ? entry.fileCount : null,
        byteCount: Number.isFinite(entry.byteCount) ? entry.byteCount : null,
      });
    }
    points.sort((left, right) => {
      const byTime = String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? ""));
      if (byTime !== 0) return byTime;
      return left.id.localeCompare(right.id);
    });
    return points;
  }

  /**
   * Restore from a recovery point.
   *
   * The id is validated as a plain id before it is used, and it has to name a
   * recovery point that exists. The restore itself is the injected recovery
   * source's job.
   */
  async function restoreRecoveryPoint(id, { actor = null } = {}) {
    if (!isValidRecoveryPointId(id)) {
      return { ok: false, reason: "invalid_recovery_point_id" };
    }
    if (!recovery || typeof recovery.list !== "function" || typeof recovery.restore !== "function") {
      return { ok: false, reason: "recovery_unavailable" };
    }

    let points;
    try {
      points = recoveryPoints();
    } catch (error) {
      return { ok: false, reason: "recovery_unavailable" };
    }
    const point = points.find((entry) => entry.id === id);
    if (!point) return { ok: false, reason: "recovery_point_not_found" };

    let result;
    try {
      result = await recovery.restore(id, { actor });
    } catch (error) {
      logger?.error("Recovery restore failed", { id });
      return { ok: false, reason: "recovery_failed" };
    }
    if (!isPlainObject(result) || result.ok !== true) {
      return {
        ok: false,
        reason: isPlainObject(result) && typeof result.reason === "string" ? result.reason : "recovery_failed",
      };
    }

    const state = load();
    journal(state, "recovery.restore", {
      actor,
      component: null,
      from: null,
      to: id,
      reason: "restored",
    });
    try {
      save(state);
    } catch (error) {
      logger?.error("Update state could not be written", { reason: error?.message ?? "unknown" });
      return { ok: false, reason: "write_failed" };
    }

    return { ok: true, restored: { id, ...(isPlainObject(result.restored) ? result.restored : {}) } };
  }

  return {
    check,
    apply,
    rollback,
    recoveryPoints,
    restoreRecoveryPoint,
    /** The current state, as the API reports it. */
    status() {
      const state = load();
      return {
        components: state.components,
        staged: state.staged,
        lastCheckedAt: state.lastCheckedAt,
      };
    },
    /** The journal, oldest first. */
    journal() {
      return load().journal.map((entry) => ({
        at: entry.at ?? null,
        actor: entry.actor ?? null,
        action: entry.action ?? null,
        component: entry.component ?? null,
        from: entry.from ?? null,
        to: entry.to ?? null,
        reason: entry.reason ?? null,
      }));
    },
    stateFile,
  };
}

/**
 * Build the update routes.
 *
 * ctx: { updates, audit?, logger? }
 *
 * Every route needs the `updates.manage` permission. A handler returns
 * `{ status, body }` through the shared `json` helper, and no response carries an
 * absolute host path.
 */
export function updatesRoutes(ctx) {
  const service = ctx?.updates ?? ctx?.updateService ?? ctx?.service;
  if (!service) throw new Error("The update routes need an update service");
  const audit = ctx?.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  function failure(reason) {
    const [status, code] = ROUTE_ERRORS[reason] ?? [400, "invalid_input"];
    return json({ error: code, reason }, status);
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/updates`,
      permission: "updates.manage",
      handler: () => json({ updates: service.status() }),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/updates/journal`,
      permission: "updates.manage",
      handler: () => json({ journal: service.journal() }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/updates/check`,
      permission: "updates.manage",
      handler: async ({ session }) => {
        const actor = session?.user ?? null;
        const result = await service.check({ actor });
        if (!result.ok) {
          record(actor, "update.check", "updates", "denied", result.reason);
          return failure(result.reason);
        }
        record(actor, "update.check", "updates", "allowed", `available=${result.available.length}`);
        return json({
          available: result.available,
          staged: result.staged,
        });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/updates/apply`,
      permission: "updates.manage",
      handler: async ({ session }) => {
        const actor = session?.user ?? null;
        const result = await service.apply({ actor });
        if (!result.ok) {
          record(actor, "update.apply", "updates", "denied", result.reason);
          return failure(result.reason);
        }
        record(actor, "update.apply", `update:${result.applied.component}`, "allowed", "applied");
        return json({ applied: result.applied });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/updates/rollback`,
      permission: "updates.manage",
      handler: async ({ session }) => {
        const actor = session?.user ?? null;
        const result = await service.rollback({ actor });
        if (!result.ok) {
          record(actor, "update.rollback", "updates", "denied", result.reason);
          return failure(result.reason);
        }
        record(actor, "update.rollback", `update:${result.rolledBack.component}`, "allowed", "rolled_back");
        return json({ rolledBack: result.rolledBack });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/updates/recovery`,
      permission: "updates.manage",
      handler: () => json({ recoveryPoints: service.recoveryPoints() }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/updates/recovery/{id}/restore`,
      permission: "updates.manage",
      handler: async ({ session, params }) => {
        const actor = session?.user ?? null;
        const result = await service.restoreRecoveryPoint(params.id, { actor });
        if (!result.ok) {
          record(actor, "recovery.restore", `recovery:${params.id}`, "denied", result.reason);
          return failure(result.reason);
        }
        record(actor, "recovery.restore", `recovery:${result.restored.id}`, "allowed", "restored");
        return json({ restored: result.restored });
      },
    },
  ];
}
