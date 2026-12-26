/**
 * Grant store for the host service (Stage 3).
 *
 * A grant says: subject (a user or an application) may perform actions (read, write,
 * list) on a path inside a configured storage root. Nothing is granted by default; a
 * request without a matching active grant is refused.
 *
 * Grants are persisted to <stateDir>/grants.json with mode 0600. Revoked grants are
 * kept in the file so that the review view can show history, and every create/revoke
 * is written to the audit stream.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { canonicalisePath } from "./storage.js";

export const GRANT_ACTIONS = Object.freeze(["read", "write", "list"]);
export const GRANT_MODES = Object.freeze(["read-only", "read-write"]);
export const SUBJECT_TYPES = Object.freeze(["user", "app"]);

/** The storage root kinds the grant store knows how to validate. */
export const ROOT_KINDS = Object.freeze(["system", "user", "shared", "app"]);

const WRITE_ACTIONS = new Set(["write"]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Create the grant store.
 *
 * roots: the validated storage roots [{ id, path, readOnly, kind, owner }].
 * appIdentity: the application identity registry, used to resolve which user an
 * application acts for. It may be null, in which case application subjects cannot use
 * user roots.
 */
export function createGrantStore({
  stateDir,
  roots = [],
  logger = null,
  audit = null,
  appIdentity = null,
  now = () => new Date(),
} = {}) {
  const file = path.join(stateDir, "grants.json");
  const rootById = new Map(roots.map((root) => [root.id, root]));

  function load() {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      logger?.error("Grant file is not valid JSON; starting from an empty grant list", { file });
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPlainObject);
  }

  function save(grants) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(grants, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort: the file was created with mode 0600 above.
    }
  }

  /**
   * Validate and create a grant.
   * Returns { ok: true, grant } or { ok: false, reason }.
   */
  function create({ subject, object, actions, mode, containerPath = null, reason = null, actor = null }) {
    if (!isPlainObject(subject) || !SUBJECT_TYPES.includes(subject.type)) {
      return { ok: false, reason: "invalid_subject" };
    }
    if (typeof subject.id !== "string" || !subject.id) {
      return { ok: false, reason: "invalid_subject" };
    }
    if (!isPlainObject(object) || typeof object.rootId !== "string") {
      return { ok: false, reason: "invalid_object" };
    }
    const root = rootById.get(object.rootId);
    if (!root) return { ok: false, reason: "unknown_root" };

    if (!Array.isArray(actions) || actions.length === 0) {
      return { ok: false, reason: "invalid_actions" };
    }
    const unique = [...new Set(actions)];
    for (const action of unique) {
      if (!GRANT_ACTIONS.includes(action)) return { ok: false, reason: "invalid_actions" };
    }

    if (!GRANT_MODES.includes(mode)) return { ok: false, reason: "invalid_mode" };
    if (unique.some((action) => WRITE_ACTIONS.has(action)) && mode !== "read-write") {
      return { ok: false, reason: "write_requires_read_write_mode" };
    }
    if (mode === "read-write" && (root.readOnly || root.kind === "system")) {
      return { ok: false, reason: "root_read_only" };
    }

    // A grant that could never be honoured is refused at creation time rather than
    // left in the list as an unusable entry.
    if (root.kind === "user" && subject.type === "user" && subject.id !== root.owner) {
      return { ok: false, reason: "wrong_owner" };
    }
    if (root.kind === "app" && subject.type === "app" && subject.id !== root.owner) {
      return { ok: false, reason: "wrong_owner" };
    }
    if (appIdentity && subject.type === "app") {
      const app = appIdentity.get(subject.id);
      if (!app) return { ok: false, reason: "unknown_app" };
      if (root.kind === "user" && app.owner !== root.owner) {
        return { ok: false, reason: "wrong_owner" };
      }
    }

    let scope = "";
    if (object.path !== undefined && object.path !== null && object.path !== "") {
      const canonical = canonicalisePath(object.path);
      if (!canonical.ok) return { ok: false, reason: canonical.reason };
      scope = canonical.relative;
    }

    const grant = {
      id: randomUUID(),
      subject: { type: subject.type, id: subject.id },
      object: { rootId: root.id, path: scope, containerPath },
      actions: unique,
      mode,
      reason: typeof reason === "string" && reason ? reason : null,
      createdAt: now().toISOString(),
      createdBy: actor,
      revokedAt: null,
      revokedBy: null,
    };

    const grants = load();
    grants.push(grant);
    save(grants);
    audit?.record({
      actor,
      action: "grant.create",
      object: `grant:${grant.id}`,
      decision: "allowed",
      reason: `subject=${grant.subject.type}:${grant.subject.id} root=${grant.object.rootId} path=${grant.object.path || "."} mode=${grant.mode}`,
    });
    return { ok: true, grant };
  }

  /** List grants. Revoked grants are included when includeRevoked is true. */
  function list({ subject = null, includeRevoked = true, rootId = null } = {}) {
    const grants = load();
    return grants.filter((grant) => {
      if (!includeRevoked && grant.revokedAt) return false;
      if (subject) {
        if (grant.subject.type !== subject.type || grant.subject.id !== subject.id) return false;
      }
      if (rootId && grant.object.rootId !== rootId) return false;
      return true;
    });
  }

  /** Revoke a grant. Returns { ok: true, grant } or { ok: false, reason }. */
  function revoke({ id, actor = null, reason = null } = {}) {
    if (typeof id !== "string" || !id) return { ok: false, reason: "invalid_grant" };
    const grants = load();
    const grant = grants.find((entry) => entry.id === id);
    if (!grant) return { ok: false, reason: "not_found" };
    if (grant.revokedAt) return { ok: false, reason: "already_revoked" };
    grant.revokedAt = now().toISOString();
    grant.revokedBy = actor;
    grant.revokedReason = typeof reason === "string" && reason ? reason : null;
    save(grants);
    audit?.record({
      actor,
      action: "grant.revoke",
      object: `grant:${grant.id}`,
      decision: "allowed",
      reason: grant.revokedReason ?? "revoked",
    });
    return { ok: true, grant };
  }

  /**
   * Register a storage root at runtime so that grants can reference it.
   *
   * Used for per-user home roots created after the service has started. The root is
   * validated the same way as configured roots. Returns { ok: true, root } or
   * { ok: false, reason }.
   */
  function addRoot(raw) {
    if (!isPlainObject(raw)) return { ok: false, reason: "invalid_root" };
    if (typeof raw.path !== "string" || !path.isAbsolute(raw.path)) {
      return { ok: false, reason: "invalid_root" };
    }
    const kind = raw.kind ?? "system";
    if (!ROOT_KINDS.includes(kind)) {
      return { ok: false, reason: "invalid_root" };
    }
    const owner = typeof raw.owner === "string" && raw.owner ? raw.owner : null;
    if ((kind === "user" || kind === "app") && !owner) {
      return { ok: false, reason: "invalid_root" };
    }
    if (kind === "system") {
      const root = {
        id: typeof raw.id === "string" && raw.id ? raw.id : `root-${roots.length}`,
        path: path.resolve(raw.path),
        readOnly: true,
        kind,
        owner,
        label: typeof raw.label === "string" ? raw.label : raw.id ?? `root-${roots.length}`,
      };
      roots.push(root);
      rootById.set(root.id, root);
      return { ok: true, root };
    }
    const root = {
      id: typeof raw.id === "string" && raw.id ? raw.id : `root-${roots.length}`,
      path: path.resolve(raw.path),
      readOnly: raw.readOnly === true,
      kind,
      owner,
      label: typeof raw.label === "string" ? raw.label : raw.id ?? `root-${roots.length}`,
    };
    roots.push(root);
    rootById.set(root.id, root);
    return { ok: true, root };
  }

  /**
   * Does this subject act for the given owner?
   *
   * A user acts for itself. An application acts for the user that owns it, but only
   * when the application is registered; an unknown application acts for nobody.
   */
  function subjectActsForOwner(subject, owner) {
    if (typeof owner !== "string" || !owner) return false;
    if (subject.type === "user") return subject.id === owner;
    if (subject.type === "app") {
      const app = appIdentity?.get(subject.id);
      return Boolean(app) && app.owner === owner;
    }
    return false;
  }

  /**
   * Evaluate a request against the active grants.
   *
   * subject: { type: 'user' | 'app', id }
   * action: 'read' | 'write' | 'list'
   *
   * Returns { allowed, reason, grant }.
   */
  function evaluate({ subject, rootId, relativePath = "", action }) {
    if (!isPlainObject(subject) || !SUBJECT_TYPES.includes(subject.type)) {
      return { allowed: false, reason: "invalid_subject", grant: null };
    }
    if (!GRANT_ACTIONS.includes(action)) {
      return { allowed: false, reason: "invalid_action", grant: null };
    }
    const root = rootById.get(rootId);
    if (!root) return { allowed: false, reason: "unknown_root", grant: null };

    // Ownership rules keep application data, user data and system configuration apart.
    // An application acts on behalf of the user that owns it, so an application may use
    // a user root when the root owner is the application's owner. It never gets access
    // to another user's root, and a user never gets direct access to an app root.
    if (root.kind === "user" && !subjectActsForOwner(subject, root.owner)) {
      return { allowed: false, reason: "wrong_owner", grant: null };
    }
    if (root.kind === "app" && !(subject.type === "app" && subject.id === root.owner)) {
      return { allowed: false, reason: "wrong_owner", grant: null };
    }
    if (root.kind === "system" && WRITE_ACTIONS.has(action)) {
      return { allowed: false, reason: "root_read_only", grant: null };
    }

    const grants = load();
    for (const grant of grants) {
      if (grant.revokedAt) continue;
      if (grant.subject.type !== subject.type || grant.subject.id !== subject.id) continue;
      if (grant.object.rootId !== root.id) continue;
      if (!Array.isArray(grant.actions) || !grant.actions.includes(action)) continue;
      if (WRITE_ACTIONS.has(action) && grant.mode !== "read-write") continue;

      const scope = typeof grant.object.path === "string" ? grant.object.path : "";
      if (scope) {
        const prefix = `${scope}/`;
        if (relativePath !== scope && !relativePath.startsWith(prefix)) continue;
      }
      return { allowed: true, reason: "granted", grant };
    }
    return { allowed: false, reason: "no_grant", grant: null };
  }

  return { create, list, revoke, evaluate, file, addRoot };
}
