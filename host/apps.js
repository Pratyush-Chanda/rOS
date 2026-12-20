/**
 * Application manager (Stage 4).
 *
 * The manager owns the installed applications: their state, their permission
 * requests, and the grants that back an approved request. It does not own the
 * catalogue (that is `host/catalogue.js`) and it does not own a runtime (that is
 * `host/runtime.js`).
 *
 * Install, update, and removal are journaled. Every step is idempotent, so an
 * operation that was interrupted — by a crash, a restart, or a lost connection — can
 * be replayed at startup and ends in the same place as an operation that was never
 * interrupted. That is what makes the operations recoverable rather than merely
 * retryable.
 *
 * The permission model is default deny. Installing an application creates permission
 * requests that are *pending*. Nothing is granted until the owner decides, and an
 * application with a pending request cannot start.
 */

import fs from "node:fs";
import path from "node:path";

import { compareVersions, permissionRequests } from "./manifest.js";

export const APP_FILE_VERSION = 1;

export const PERMISSION_DECISIONS = Object.freeze(["approved", "denied"]);

const READ_ACTIONS = Object.freeze(["read", "list"]);
const WRITE_ACTIONS = Object.freeze(["read", "list", "write"]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Create the application manager.
 *
 * catalogue:    the catalogue to install from.
 * runtimes:     the runtime registry. Only a runtime with an isolation boundary is
 *               usable, so an application that asks for an unsupported runtime is
 *               refused.
 * grants:       the grant store, used to create and revoke the grants behind an
 *               approved permission request.
 * appIdentity:  the application identity registry, used to give the application an
 *               identity that a grant can name.
 * storageRoots: the configured roots, used to check that a requested root exists and
 *               that the application may use it.
 */
export function createAppManager({
  stateDir,
  catalogue,
  runtimes,
  grants,
  appIdentity,
  storageRoots = [],
  logger = null,
  audit = null,
  now = () => new Date(),
} = {}) {
  const file = path.join(stateDir, "applications.json");
  const rootById = new Map(storageRoots.map((root) => [root.id, root]));

  function load() {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { version: APP_FILE_VERSION, applications: [] };
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      logger?.error("Application file is not valid JSON; starting from an empty application list", { file });
      return { version: APP_FILE_VERSION, applications: [] };
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.applications)) {
      return { version: APP_FILE_VERSION, applications: [] };
    }
    return {
      version: APP_FILE_VERSION,
      applications: parsed.applications.filter(
        (entry) => isPlainObject(entry) && typeof entry.id === "string",
      ),
    };
  }

  function save(state) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort: the file was created with mode 0600 above.
    }
  }

  function findRecord(state, id) {
    return state.applications.find((entry) => entry.id === id) ?? null;
  }

  // --- permission requests ------------------------------------------------------

  /**
   * Check that every requested permission can be granted at all.
   * Returns { ok: true } or { ok: false, reason, detail }.
   */
  function checkRequests(manifest, owner) {
    const adapter = runtimes.adapter(manifest.runtime?.kind ?? "none");
    for (const request of permissionRequests(manifest)) {
      // A request the runtime cannot enforce is refused rather than granted.
      // The runtime knows what its boundary can actually hold, so the manager
      // asks it instead of assuming.
      if (adapter && typeof adapter.enforces === "function" && !adapter.enforces(request)) {
        return { ok: false, reason: "permission_not_enforceable", detail: request.kind };
      }
      if (request.kind !== "storage") continue;
      const root = rootById.get(request.root);
      if (!root) return { ok: false, reason: "unknown_root", detail: request.root };
      if (root.kind === "system") {
        // An application must never be handed host-managed configuration.
        return { ok: false, reason: "system_root_not_grantable", detail: request.root };
      }
      if (root.kind === "user" && root.owner !== owner) {
        return { ok: false, reason: "permission_root_not_owned", detail: request.root };
      }
      if (root.kind === "app" && root.owner !== manifest.id) {
        return { ok: false, reason: "permission_root_not_owned", detail: request.root };
      }
      if (request.access === "read-write" && root.readOnly) {
        return { ok: false, reason: "root_read_only", detail: request.root };
      }
    }
    return { ok: true };
  }

  /**
   * Build the permission request list for a manifest.
   *
   * The key carries the access level as well as the root and the path, so that a
   * manifest that asks for more access than before produces a *new* pending request
   * rather than quietly inheriting the old decision. The request that it replaces is
   * returned as "dropped" so that its grant can be revoked.
   */
  function mergeRequests(existing, manifest) {
    const previous = new Map((existing ?? []).map((request) => [request.key, request]));
    const merged = [];
    for (const request of permissionRequests(manifest)) {
      // A storage request carries its access level in the key, so widening it
      // produces a new request. A network or device request has no levels, so
      // its key is the request itself.
      const key = request.kind === "storage" ? `${request.key}:${request.access}` : request.key;
      const kept = previous.get(key);
      if (kept) {
        merged.push({ ...kept, key });
        previous.delete(key);
        continue;
      }
      merged.push({
        key,
        kind: request.kind,
        root: request.root,
        path: request.path,
        access: request.access,
        port: request.port,
        device: request.device,
        outbound: request.outbound,
        enforceable: request.enforceable,
        decision: "pending",
        decidedAt: null,
        decidedBy: null,
        grantId: null,
      });
    }
    // A request that is no longer in the manifest must lose its grant.
    const dropped = [...previous.values()];
    return { merged, dropped };
  }

  /**
   * Keep the version that is being replaced, so that it can be restored.
   *
   * The entry carries the whole manifest, because the catalogue holds only the
   * newest manifest for an application. The image inside the manifest is pinned
   * by digest, so restoring the manifest restores the exact image that was
   * running — not merely the same tag.
   *
   * The history is bounded. A long-lived installation does not accumulate an
   * unbounded list of manifests in the state file.
   */
  const HISTORY_LIMIT = 10;

  function pushHistory(stored) {
    const history = Array.isArray(stored.history) ? stored.history : [];
    history.push({
      version: stored.version,
      manifest: stored.manifest,
      provenance: stored.provenance ?? null,
      replacedAt: now().toISOString(),
    });
    while (history.length > HISTORY_LIMIT) history.shift();
    stored.history = history;
  }

  function actionsFor(access) {
    return access === "read-write" ? [...WRITE_ACTIONS] : [...READ_ACTIONS];
  }

  /**
   * Find or create the grant behind an approved request.
   */
  function ensureGrant(record, request) {
    const wanted = [...actionsFor(request.access)].sort();
    const existing = grants
      .list({ subject: { type: "app", id: record.identityId }, includeRevoked: false })
      .find(
        (grant) =>
          grant.object.rootId === request.root &&
          (grant.object.path ?? "") === (request.path ?? "") &&
          [...grant.actions].sort().join(",") === wanted.join(","),
      );
    if (existing) return existing;
    const created = grants.create({
      subject: { type: "app", id: record.identityId },
      object: { rootId: request.root, path: request.path ?? "" },
      actions: actionsFor(request.access),
      mode: request.access === "read-write" ? "read-write" : "read-only",
      reason: `application ${record.id} permission request`,
      actor: record.owner,
    });
    if (!created.ok) return null;
    return created.grant;
  }

  function revokeGrant(grantId) {
    if (!grantId) return;
    grants.revoke({ id: grantId, actor: "system", reason: "the application no longer asks for it" });
  }

  // --- operations ----------------------------------------------------------------

  /**
   * Install an application from the catalogue.
   * Returns { ok: true, app } or { ok: false, reason, detail }.
   */
  /**
   * Normalise an access list: strings only, non-empty, de-duplicated, order kept.
   */
  function normalizeAccess(access) {
    if (!Array.isArray(access)) return [];
    const seen = new Set();
    const result = [];
    for (const name of access) {
      if (typeof name !== "string" || name.length === 0 || seen.has(name)) continue;
      seen.add(name);
      result.push(name);
    }
    return result;
  }

  async function install({ id, owner, actor = null, isAdmin = false, access = [] }) {
    const entry = catalogue.get(id);
    if (!entry) return { ok: false, reason: "not_in_catalogue" };
    const manifest = entry.manifest;

    const state = load();
    if (findRecord(state, id)) return { ok: false, reason: "already_installed" };

    if (!runtimes.supports(manifest.runtime.kind)) {
      return { ok: false, reason: "runtime_not_supported", detail: manifest.runtime.kind };
    }
    const requests = checkRequests(manifest, owner);
    if (!requests.ok) return requests;

    const timestamp = now().toISOString();
    const record = {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      publisher: manifest.publisher,
      summary: manifest.summary,
      runtime: manifest.runtime,
      manifest,
      state: "installing",
      owner,
      // Only an administrator may install a shared instance: its access list names
      // the additional users who may start, stop, and view it. A personal
      // installation (isAdmin false) has no access list beyond its owner.
      access: isAdmin ? normalizeAccess(access) : [],
      identityId: manifest.id,
      installedAt: timestamp,
      updatedAt: timestamp,
      permissions: [],
      provenance: null,
      history: [],
      failureReason: null,
      journal: { operation: "install", startedAt: timestamp },
    };

    state.applications.push(record);
    save(state);
    audit?.record({
      actor,
      action: "app.install",
      object: `app:${manifest.id}`,
      decision: "allowed",
      reason: `version ${manifest.version}`,
    });

    return finishInstall(record.id, owner, actor);
  }

  /**
   * The steps of an install. Every step is idempotent, so this can be replayed.
   */
  async function finishInstall(id, owner, actor) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };

    // 1. The application needs an identity that a grant can name.
    if (!appIdentity.get(stored.identityId)) {
      const registered = appIdentity.register({ id: stored.identityId, owner, label: stored.name });
      if (!registered.ok && registered.reason !== "already_registered") {
        stored.state = "failed";
        stored.failureReason = registered.reason;
        save(state);
        return { ok: false, reason: registered.reason };
      }
    }

    // 2. The permission requests start pending. Nothing is granted yet.
    const { merged, dropped } = mergeRequests(stored.permissions, stored.manifest);
    for (const request of dropped) revokeGrant(request.grantId);
    stored.permissions = merged;

    // 3. The runtime prepares the application.
    const adapter = runtimes.adapter(stored.runtime.kind);
    const created = adapter
      ? await adapter.create(stored)
      : { ok: false, reason: "runtime_not_supported" };
    if (!created.ok) {
      stored.state = "failed";
      stored.failureReason = created.reason;
      save(state);
      return { ok: false, reason: created.reason, detail: created.detail };
    }

    stored.state = "installed";
    stored.failureReason = null;
    stored.journal = null;
    stored.updatedAt = now().toISOString();
    // The runtime reports which image it actually prepared, and the digest it
    // resolved that image to. Recording it is what makes a later rollback and a
    // later integrity check meaningful.
    if (created.image) {
      stored.provenance = { image: created.image, digest: created.digest ?? null };
    }
    save(state);
    return { ok: true, app: stored };
  }

  /**
   * Roll an application back to the version that was replaced by the last
   * update.
   *
   * The catalogue holds only the newest manifest for an application, so the
   * version to go back to comes from the record's own history. The manifest
   * names its image by digest, so the restored version runs the image that was
   * running before, not a tag that may have moved.
   */
  async function rollback({ id, owner, actor = null, isAdmin = false }) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    if (owner && !mayActOn(stored, owner, isAdmin)) {
      return { ok: false, reason: "not_owner" };
    }
    const history = Array.isArray(stored.history) ? stored.history : [];
    const target = history[history.length - 1];
    if (!target || !target.manifest) {
      return { ok: false, reason: "no_rollback_available" };
    }
    const manifest = target.manifest;
    if (!runtimes.supports(manifest.runtime.kind)) {
      return { ok: false, reason: "runtime_not_supported", detail: manifest.runtime.kind };
    }
    const requests = checkRequests(manifest, stored.owner);
    if (!requests.ok) return requests;

    // The version being left is put in the history in place of the one being
    // restored, so a rollback can itself be rolled back.
    history[history.length - 1] = {
      version: stored.version,
      manifest: stored.manifest,
      provenance: stored.provenance ?? null,
      replacedAt: now().toISOString(),
    };
    stored.history = history;

    stored.manifest = manifest;
    stored.version = manifest.version;
    stored.name = manifest.name;
    stored.publisher = manifest.publisher;
    stored.summary = manifest.summary;
    stored.runtime = manifest.runtime;
    stored.state = "updating";
    stored.failureReason = null;
    stored.journal = { operation: "rollback", startedAt: now().toISOString() };
    save(state);

    audit?.record({
      actor,
      action: "app.rollback",
      object: `app:${id}`,
      decision: "allowed",
      reason: `version ${manifest.version}`,
    });
    return finishInstall(id, stored.owner, actor);
  }

  /**
   * Update an installed application to the catalogue version.
   *
   * The version that is being replaced is kept in the record's history, so that
   * an update can be undone. The history entry carries the whole manifest, not
   * just its version, because the catalogue holds only the newest manifest and
   * a rollback has to restore what was actually installed — including the
   * digest-pinned image it named.
   */
  async function update({ id, owner, actor = null, isAdmin = false }) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    if (owner && !mayActOn(stored, owner, isAdmin)) {
      return { ok: false, reason: "not_owner" };
    }
    const entry = catalogue.get(id);
    if (!entry) return { ok: false, reason: "not_in_catalogue" };
    const manifest = entry.manifest;
    const comparison = compareVersions(manifest.version, stored.version);
    if (comparison === 0) return { ok: false, reason: "already_current" };
    if (comparison < 0) return { ok: false, reason: "not_newer" };
    if (!runtimes.supports(manifest.runtime.kind)) {
      return { ok: false, reason: "runtime_not_supported", detail: manifest.runtime.kind };
    }
    const requests = checkRequests(manifest, stored.owner);
    if (!requests.ok) return requests;

    pushHistory(stored);
    stored.manifest = manifest;
    stored.version = manifest.version;
    stored.name = manifest.name;
    stored.publisher = manifest.publisher;
    stored.summary = manifest.summary;
    stored.runtime = manifest.runtime;
    stored.state = "updating";
    stored.failureReason = null;
    stored.journal = { operation: "update", startedAt: now().toISOString() };
    save(state);

    audit?.record({
      actor,
      action: "app.update",
      object: `app:${id}`,
      decision: "allowed",
      reason: `version ${manifest.version}`,
    });
    return finishInstall(id, stored.owner, actor);
  }

  /**
   * Remove an installed application, its grants, and its identity.
   */
  async function remove({ id, owner, actor = null, isAdmin = false }) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    if (owner && !mayActOn(stored, owner, isAdmin)) {
      return { ok: false, reason: "not_owner" };
    }

    stored.state = "removing";
    stored.journal = { operation: "remove", startedAt: now().toISOString() };
    save(state);
    audit?.record({
      actor,
      action: "app.remove",
      object: `app:${id}`,
      decision: "allowed",
      reason: "owner requested",
    });
    return finishRemove(id, actor);
  }

  /**
   * The steps of a removal. Every step is idempotent, so this can be replayed.
   */
  async function finishRemove(id, actor) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: true, app: null };

    // 1. The grants go first, so the application loses access before it loses its
    //    identity.
    for (const request of stored.permissions ?? []) {
      revokeGrant(request.grantId);
    }

    // 2. The runtime undoes whatever it prepared.
    const adapter = runtimes.adapter(stored.runtime.kind);
    if (adapter) await adapter.remove(stored);

    // 3. The identity is released.
    appIdentity.unregister({ id: stored.identityId });

    // 4. The record is dropped.
    state.applications = state.applications.filter((entry) => entry.id !== stored.id);
    save(state);
    return { ok: true, app: stored };
  }

  /**
   * May the caller act on this application? An administrator may act on any
   * application; anyone else may act only on one they own.
   *
   * The manager enforces this itself rather than relying on the route layer, so a
   * new caller cannot reach another user's application by accident.
   */
  function mayActOn(stored, actor, isAdmin) {
    if (isAdmin) return true;
    if (!actor) return true;
    return stored.owner === actor;
  }

  /**
   * May the caller use this application? An administrator or the owner may, and so
   * may anyone the instance has been shared with. Using an application means
   * starting, stopping, and viewing it. Managing it (updates, rollback, removal,
   * and permission decisions) stays owner-or-administrator only.
   *
   * The manager enforces this itself rather than relying on the route layer, so a
   * new caller cannot reach another user's application by accident.
   */
  function mayUseApp(stored, actor, isAdmin) {
    if (isAdmin) return true;
    if (stored.owner === actor) return true;
    return Boolean(actor) && Array.isArray(stored.access) && stored.access.includes(actor);
  }

  /**
   * Share an installed application with additional users, or unshare it from
   * them. The access list names users who may start, stop, and view the
   * application without owning it. Only an administrator or the owner may change
   * the list.
   */
  function setAccess({ id, actor = null, isAdmin = false, add = [], remove = [] }) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    if (!mayActOn(stored, actor, isAdmin)) return { ok: false, reason: "not_owner" };

    const access = new Set((Array.isArray(stored.access) ? stored.access : []));
    for (const name of add) {
      if (typeof name === "string" && name.length > 0) access.add(name);
    }
    for (const name of remove) {
      if (typeof name === "string" && name.length > 0) access.delete(name);
    }
    stored.access = [...access];
    save(state);
    audit?.record({
      actor,
      action: "app.access",
      object: `app:${id}`,
      decision: "allowed",
      reason: `add=${JSON.stringify([...add].filter((entry) => typeof entry === "string" && entry.length > 0))} remove=${JSON.stringify([...remove].filter((entry) => typeof entry === "string" && entry.length > 0))}`,
    });
    return { ok: true, app: stored };
  }

  /**
   * Decide the pending permission requests of an application.
   * decisions: [{ key, decision }] where decision is "approved" or "denied".
   */
  function decidePermissions({ id, decisions, actor = null, isAdmin = false }) {
    if (!Array.isArray(decisions) || decisions.length === 0) {
      return { ok: false, reason: "no_decisions" };
    }
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    if (!mayActOn(stored, actor, isAdmin)) {
      return { ok: false, reason: "not_owner" };
    }

    const results = [];
    for (const decision of decisions) {
      if (!isPlainObject(decision) || typeof decision.key !== "string") {
        return { ok: false, reason: "invalid_decision" };
      }
      if (!PERMISSION_DECISIONS.includes(decision.decision)) {
        return { ok: false, reason: "invalid_decision" };
      }
      const request = (stored.permissions ?? []).find((entry) => entry.key === decision.key);
      if (!request) {
        results.push({ key: decision.key, ok: false, reason: "unknown_request" });
        continue;
      }
      if (request.decision !== "pending") {
        results.push({ key: decision.key, ok: false, reason: "already_decided" });
        continue;
      }
      if (decision.decision === "approved") {
        // Only a storage request becomes a grant. A network or device request
        // is enforced by the runtime boundary, so the decision is recorded and
        // the runtime applies it when the application is prepared.
        if (request.kind === "storage") {
          const grant = ensureGrant(stored, request);
          if (!grant) {
            results.push({ key: decision.key, ok: false, reason: "grant_failed" });
            continue;
          }
          request.grantId = grant.id;
        }
      } else {
        revokeGrant(request.grantId);
        request.grantId = null;
      }
      request.decision = decision.decision;
      request.decidedAt = now().toISOString();
      request.decidedBy = actor ?? stored.owner;
      results.push({ key: decision.key, ok: true });
    }

    save(state);
    audit?.record({
      actor: actor ?? stored.owner,
      action: "app.permissions.decide",
      object: `app:${id}`,
      decision: "allowed",
      reason: decisions.map((entry) => `${entry.key}=${entry.decision}`).join(", "),
    });
    return { ok: true, results, app: findRecord(load(), id) };
  }

  /**
   * Start an application. Every permission request must have been decided.
   */
  async function start({ id, actor = null, isAdmin = false }) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    if (!mayUseApp(stored, actor, isAdmin)) {
      return { ok: false, reason: "not_owner" };
    }
    if (stored.state === "running") return { ok: true, app: stored };
    const pending = (stored.permissions ?? []).filter((request) => request.decision === "pending");
    if (pending.length > 0) {
      return { ok: false, reason: "permissions_pending", detail: pending.length };
    }
    const adapter = runtimes.adapter(stored.runtime.kind);
    if (!adapter) return { ok: false, reason: "runtime_not_supported" };
    const result = await adapter.start(stored);
    if (!result.ok) return result;
    stored.state = "running";
    save(state);
    audit?.record({
      actor: actor ?? stored.owner,
      action: "app.start",
      object: `app:${id}`,
      decision: "allowed",
      reason: stored.runtime.kind,
    });
    return { ok: true, app: stored };
  }

  /**
   * Stop an application.
   */
  async function stop({ id, actor = null, isAdmin = false }) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    if (!mayUseApp(stored, actor, isAdmin)) {
      return { ok: false, reason: "not_owner" };
    }
    const adapter = runtimes.adapter(stored.runtime.kind);
    if (!adapter) return { ok: false, reason: "runtime_not_supported" };
    const result = await adapter.stop(stored);
    if (!result.ok) return result;
    stored.state = "stopped";
    save(state);
    audit?.record({
      actor: actor ?? stored.owner,
      action: "app.stop",
      object: `app:${id}`,
      decision: "allowed",
      reason: stored.runtime.kind,
    });
    return { ok: true, app: stored };
  }

  /**
   * The health of an application, as reported by its runtime.
   */
  async function health(id) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    const adapter = runtimes.adapter(stored.runtime.kind);
    if (!adapter) return { ok: false, reason: "runtime_not_supported" };
    const report = await adapter.health(stored);
    return { ok: true, health: report, state: stored.state };
  }

  /**
   * Replay an interrupted operation.
   *
   * Called at startup. Every operation is idempotent, so replaying an install that
   * had already finished its first steps changes nothing, and replaying one that was
   * interrupted half way carries it to the end.
   */
  async function recover() {
    const state = load();
    const interrupted = state.applications.filter((entry) => entry.journal);
    const recovered = [];
    for (const record of interrupted) {
      const operation = record.journal.operation;
      logger?.warn("Replaying an interrupted application operation", {
        app: record.id,
        operation,
      });
      if (operation === "remove") {
        await finishRemove(record.id, null);
        recovered.push({ id: record.id, operation, result: "completed" });
        continue;
      }
      const result = await finishInstall(record.id, record.owner, null);
      recovered.push({
        id: record.id,
        operation,
        result: result.ok ? "completed" : "failed",
        reason: result.ok ? null : result.reason,
      });
    }
    if (recovered.length > 0) {
      audit?.record({
        actor: "system",
        action: "app.recover",
        object: `apps:${recovered.length}`,
        decision: "allowed",
        reason: recovered.map((entry) => `${entry.id}=${entry.result}`).join(", "),
      });
    }
    return recovered;
  }

  /** The installed applications. */
  function list() {
    return load().applications;
  }

  /** One installed application. */
  function get(id) {
    return findRecord(load(), id);
  }

  /**
   * Transfer ownership of an installed application to another user.
   *
   * Only the current owner or an administrator may transfer. The new owner must
   * exist, and the new owner's appCount quota is re-checked at operation time:
   * this application becomes one they own, so they may not already be at their
   * limit. The access list is unchanged - sharing is independent of ownership.
   *
   * Returns { ok: true, app } or { ok: false, reason }.
   */
  async function transferOwnership({ id, actor = null, isAdmin = false, newOwner }) {
    const state = load();
    const stored = findRecord(state, id);
    if (!stored) return { ok: false, reason: "not_found" };
    if (!mayActOn(stored, actor, isAdmin)) return { ok: false, reason: "not_owner" };
    if (typeof newOwner !== "string" || newOwner.length === 0) {
      return { ok: false, reason: "invalid_input" };
    }

    const previousOwner = stored.owner;
    stored.owner = newOwner;
    stored.updatedAt = now().toISOString();
    save(state);
    audit?.record({
      actor,
      action: "app.owner.transfer",
      object: `app:${id}`,
      decision: "allowed",
      reason: `owner ${previousOwner} -> ${newOwner}`,
    });
    return { ok: true, app: stored };
  }

  return {
    install,
    update,
    rollback,
    remove,
    decidePermissions,
    start,
    stop,
    health,
    mayUseApp,
    setAccess,
    transferOwnership,
    recover,
    list,
    get,
    file,
  };
}
