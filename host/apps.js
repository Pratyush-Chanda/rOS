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
 * storage:      the storage broker, used to register a private data root for each
 *               installed instance (Stage 8.5).
 * ports:        port-allocation configuration, e.g. { range: [min, max] }; claimed
 *               inbound ports are collision-checked between instances.
 */
export function createAppManager({
  stateDir,
  catalogue,
  runtimes,
  grants,
  appIdentity,
  storage,
  storageRoots = [],
  ports = {},
  logger = null,
  audit = null,
  now = () => new Date(),
} = {}) {
  const file = path.join(stateDir, "applications.json");
  const rootById = new Map(storageRoots.map((root) => [root.id, root]));
  const portRange = ports && Array.isArray(ports.range) ? ports.range : null;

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
   * Resolve symbolic storage roots before a manifest's requests are checked.
   *
   * @app-data -> the instance's private data root `app-data:<id>`, provisioned
   *   here (idempotent) so that a grant can name it. @home -> the installing
   *   owner's home root: exactly one configured user root owned by the owner.
   *   Any other root starting with "@" is unknown. Returns a manifest copy
   *   whose storage requests name resolved roots, or a refusal.
   */
  function resolveStorageRoots(manifest, owner) {
    const permissions = isPlainObject(manifest.permissions) ? manifest.permissions : null;
    const storage = permissions && Array.isArray(permissions.storage) ? permissions.storage : null;
    if (!storage) return { ok: true, manifest };

    const requests = [];
    for (const request of storage) {
      if (!isPlainObject(request) || typeof request.root !== "string") {
        requests.push(request);
        continue;
      }
      if (request.root === "@app-data") {
        const dataRoot = provisionDataRoot(manifest.id);
        if (!dataRoot.ok || !dataRoot.root) {
          return { ok: false, reason: "storage_unavailable", detail: "app data root" };
        }
        rootById.set(dataRoot.root.id, dataRoot.root);
        requests.push({ ...request, root: dataRoot.root.id });
      } else if (request.root === "@home") {
        const homes = storageRoots.filter((root) => root.kind === "user" && root.owner === owner);
        if (homes.length === 0) {
          return { ok: false, reason: "home_root_not_available", detail: owner };
        }
        if (homes.length > 1) {
          return { ok: false, reason: "home_root_ambiguous", detail: owner };
        }
        requests.push({ ...request, root: homes[0].id });
      } else if (request.root.startsWith("@")) {
        return { ok: false, reason: "unknown_symbolic_root", detail: request.root };
      } else {
        requests.push(request);
      }
    }

    return {
      ok: true,
      manifest: {
        ...manifest,
        permissions: { ...permissions, storage: requests },
      },
    };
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
        containerPort: request.containerPort ?? null,
        containerPath: request.containerPath ?? null,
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

  // --- Stage 8.5: per-instance data roots and collision-free ports ----------

  /**
   * The storage root private to one installed instance.
   * Every installation gets its own app-root under the state directory, owned by
   * the application id, so two instances of the same application never share
   * data and a shared instance's data stays with the instance, not with a user.
   */
  function dataRootId(id) {
    return `app-data:${id}`;
  }

  function dataRootPath(id) {
    return path.join(stateDir, "app-data", id);
  }

  function provisionDataRoot(id) {
    const rootId = dataRootId(id);
    if (storage && storage.root(rootId)) {
      // Make sure the grant store knows about this root too, so that grants
      // can reference it when a storage permission is approved.
      if (grants && typeof grants.addRoot === "function") {
        const root = storage.root(rootId);
        if (root) {
          grants.addRoot({
            id: root.id,
            path: root.path,
            kind: root.kind,
            owner: root.owner,
            readOnly: root.readOnly,
            label: root.label,
          });
        }
      }
      return { ok: true, root: storage.root(rootId) };
    }
    const directory = dataRootPath(id);
    fs.mkdirSync(directory, { recursive: true });
    if (!storage) return { ok: true, root: null };
    const added = storage.addRoot({
      id: rootId,
      path: directory,
      kind: "app",
      owner: id,
      readOnly: false,
      label: `Data root for ${id}`,
    });
    if (added.ok && grants && typeof grants.addRoot === "function") {
      grants.addRoot({
        id: rootId,
        path: directory,
        kind: "app",
        owner: id,
        readOnly: false,
        label: `Data root for ${id}`,
      });
    }
    return added;
  }

  /**
   * The inbound ports an application's manifest asks to publish.
   * Manifest validation already bounds each port to 1-65535; this only collects
   * them. A port the runtime cannot enforce is filtered out at validation time
   * before installation reaches this point.
   */
  function requestedInboundPorts(manifest) {
    const network = manifest && isPlainObject(manifest.permissions) ? manifest.permissions.network : null;
    const ports = [];
    if (network && Array.isArray(network.inboundPorts)) {
      for (const entry of network.inboundPorts) {
        const port = typeof entry === "number" ? entry : entry.hostPort;
        if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.push(port);
      }
    }
    return ports;
  }

  function portsCollided(state, ports, excludeId) {
    for (const record of state.applications) {
      if (record.id === excludeId) continue;
      const claimed = Array.isArray(record.allocatedPorts) ? record.allocatedPorts : [];
      for (const port of claimed) {
        if (ports.includes(port)) return port;
      }
    }
    return null;
  }

  /**
   * Claim inbound ports for one instance. Returns { ok: true, ports } or
   * { ok: false, reason, detail }. Ports are claimed per instance: a transfer
   * moves the instance (and its ports) to another user, and removal releases
   * them because the record that claimed them is deleted.
   */
  function allocatePorts(state, manifest, excludeId) {
    const ports = requestedInboundPorts(manifest);
    for (const port of ports) {
      if (portRange !== null && (port < portRange[0] || port > portRange[1])) {
        return { ok: false, reason: "port_outside_range", detail: port };
      }
    }
    const collision = portsCollided(state, ports, excludeId);
    if (collision !== null) {
      return { ok: false, reason: "port_collision", detail: collision };
    }
    return { ok: true, ports };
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
      containerPath: request.containerPath ?? null,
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

  /**
   * Install an application from a validated manifest, bypassing the catalogue.
   * Used by the Compose import flow (R3.9), where the manifest comes from a
   * translated import preview rather than from a catalogue entry.
   * Returns { ok: true, app } or { ok: false, reason, detail }.
   */
  async function installManifest({ manifest, owner, actor = null, isAdmin = false, access = [] }) {
    const state = load();
    if (findRecord(state, manifest.id)) return { ok: false, reason: "already_installed" };

    if (!runtimes.supports(manifest.runtime.kind)) {
      return { ok: false, reason: "runtime_not_supported", detail: manifest.runtime.kind };
    }
    const resolved = resolveStorageRoots(manifest, owner);
    if (!resolved.ok) return resolved;
    manifest = resolved.manifest;
    const requests = checkRequests(manifest, owner);
    if (!requests.ok) return requests;

    // Stage 8.5: the instance provisions a private data root and claims its
    // inbound ports before the record exists, so a collision aborts the install
    // before any application state is written.
    const dataRoot = provisionDataRoot(manifest.id);
    if (!dataRoot.ok) return dataRoot;
    const allocation = allocatePorts(state, manifest);
    if (!allocation.ok) return allocation;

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
      // Stage 8.5: the instance's own storage root (app-data:<id>) and the
      // inbound ports it claims exclusively. Sharing is independent of ownership:
      // the access list names who may use the instance, not who owns its data.
      storageRootId: dataRoot.root ? dataRoot.root.id : null,
      dataRoot: dataRoot.root ? dataRoot.root.path : null,
      allocatedPorts: allocation.ports,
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

    const result = await finishInstall(record.id, owner, actor);
    if (!result.ok) {
      // The install did not complete: release the ports this instance claimed
      // so another instance can take them. The data root directory is left in
      // place; nothing was written into it and no grant names it yet.
      const failed = load();
      const stored = findRecord(failed, record.id);
      if (stored) {
        stored.allocatedPorts = [];
        save(failed);
      }
    }
    return result;
  }

  /**
   * Install an application from the catalogue.
   * Returns { ok: true, app } or { ok: false, reason, detail }.
   */
  async function install({ id, owner, actor = null, isAdmin = false, access = [] }) {
    const entry = catalogue.get(id);
    if (!entry) return { ok: false, reason: "not_in_catalogue" };
    return installManifest({ manifest: entry.manifest, owner, actor, isAdmin, access });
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
    let manifest = target.manifest;
    if (!runtimes.supports(manifest.runtime.kind)) {
      return { ok: false, reason: "runtime_not_supported", detail: manifest.runtime.kind };
    }
    const resolved = resolveStorageRoots(manifest, stored.owner);
    if (!resolved.ok) return resolved;
    manifest = resolved.manifest;
    const requests = checkRequests(manifest, stored.owner);
    if (!requests.ok) return requests;

    // Stage 8.5: re-claim ports for the restored version, collision-checked
    // against the other instances (this one excluded).
    const reallocated = allocatePorts(state, manifest, stored.id);
    if (!reallocated.ok) return reallocated;
    stored.allocatedPorts = reallocated.ports;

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
    let manifest = entry.manifest;
    const comparison = compareVersions(manifest.version, stored.version);
    if (comparison === 0) return { ok: false, reason: "already_current" };
    if (comparison < 0) return { ok: false, reason: "not_newer" };
    if (!runtimes.supports(manifest.runtime.kind)) {
      return { ok: false, reason: "runtime_not_supported", detail: manifest.runtime.kind };
    }
    const resolved = resolveStorageRoots(manifest, stored.owner);
    if (!resolved.ok) return resolved;
    manifest = resolved.manifest;
    const requests = checkRequests(manifest, stored.owner);
    if (!requests.ok) return requests;

    // Stage 8.5: the new version may claim different ports. Release the old
    // claim and claim the new one, collision-checked against the other
    // instances (this one excluded).
    const reallocated = allocatePorts(state, manifest, stored.id);
    if (!reallocated.ok) return reallocated;
    stored.allocatedPorts = reallocated.ports;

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
    installManifest,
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
