/**
 * Multi-user administration and role management for the host service (Stage 6).
 *
 * The role definitions live here. A role is a named bundle of permissions from the
 * policy vocabulary, and the permissions stored on a user record are the union of the
 * permissions of that user's roles. A user with no role has no permission: the
 * default is deny.
 *
 * The user records are the same records the authentication path already uses. They
 * live in <stateDir>/credentials.json and are written here, so this module reuses
 * the readers, the password hashing, and the password verification of ./auth.js
 * rather than implementing a second credential format.
 *
 * Two rules are enforced without exception:
 *
 *   - The last administrator can never be removed, demoted, or disabled. Without an
 *     administrator the service could not be administered again.
 *   - A password is never returned, logged, or written in clear text. Only the salt
 *     and the scrypt hash produced by ./auth.js are stored.
 */

import fs from "node:fs";
import path from "node:path";

import { findUser, hashPassword, readCredentials, verifyPassword } from "./auth.js";
import { PERMISSIONS } from "./policy.js";
import { API_PREFIX, json } from "./routes.js";

/** A role identifier is a lower-case word, optionally with digits, dashes, or underscores. */
export const ROLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/** A user name is a lower-case word that may also carry dots, dashes, and underscores. */
export const USER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

const OPERATOR_PERMISSIONS = Object.freeze([
  "host.info.read",
  "host.logs.read",
  "storage.read",
  "storage.list",
  "storage.write",
  "grants.read",
  "apps.read",
  "apps.manage",
  "apps.launch",
  "backups.manage",
  "tasks.manage",
]);

const USER_PERMISSIONS = Object.freeze([
  "host.info.read",
  "storage.read",
  "storage.list",
  "storage.write",
  "grants.read",
  "apps.read",
  "apps.manage",
  "apps.launch",
]);

/**
 * The roles the service knows about.
 *
 * The administrator role holds every permission in the policy vocabulary. The
 * operator role manages applications, storage, and scheduled work but cannot change
 * users. The user role is the ordinary desktop account.
 */
export const ROLES = Object.freeze([
  Object.freeze({
    id: "admin",
    label: "Administrator",
    permissions: Object.freeze([...PERMISSIONS]),
  }),
  Object.freeze({
    id: "operator",
    label: "Operator",
    permissions: Object.freeze([...OPERATOR_PERMISSIONS]),
  }),
  Object.freeze({
    id: "user",
    label: "User",
    permissions: Object.freeze([...USER_PERMISSIONS]),
  }),
]);

const ROLE_BY_ID = new Map(ROLES.map((role) => [role.id, role]));

/** The union of the permissions of the given roles, in policy order. */
function unionPermissions(roleIds) {
  const wanted = new Set();
  for (const id of roleIds) {
    const role = ROLE_BY_ID.get(id);
    if (!role) continue;
    for (const permission of role.permissions) wanted.add(permission);
  }
  return PERMISSIONS.filter((permission) => wanted.has(permission));
}

function sameSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  const wanted = new Set(right);
  return left.every((value) => wanted.has(value));
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a list of role identifiers.
 *
 * Returns { ok: true, roles } with the roles de-duplicated and in the order they
 * were given, or { ok: false, reason: "unknown_role" }. Anything that is not an
 * array of known role identifiers is refused; there is no implicit role.
 */
export function validateRoles(raw) {
  if (!Array.isArray(raw)) return { ok: false, reason: "unknown_role" };
  const roles = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !ROLE_ID_PATTERN.test(entry) || !ROLE_BY_ID.has(entry)) {
      return { ok: false, reason: "unknown_role" };
    }
    if (!roles.includes(entry)) roles.push(entry);
  }
  return { ok: true, roles };
}

/** The role list as it is exposed over the API. */
export function describeRoles() {
  return ROLES.map((role) => ({
    id: role.id,
    label: role.label,
    permissions: [...role.permissions],
  }));
}

/**
 * The roles of a stored record.
 *
 * A record written by this module carries an explicit `roles` array. A record from
 * an older credentials file may not: for those the role is inferred from the
 * permissions that were stored, so that the bootstrap administrator is still
 * recognised as the administrator.
 */
function rolesOf(record) {
  if (Array.isArray(record.roles)) {
    return record.roles.filter((id) => typeof id === "string" && ROLE_BY_ID.has(id));
  }
  const permissions = Array.isArray(record.permissions) ? record.permissions : [];
  if (permissions.includes("system.admin")) return ["admin"];
  for (const role of ROLES) {
    if (role.id === "admin") continue;
    if (sameSet(permissions, role.permissions)) return [role.id];
  }
  return [];
}

/** Is the record an administrator? */
function isAdministrator(record) {
  return rolesOf(record).includes("admin");
}

/** The public view of a user record. It never carries the salt or the hash. */
function publicView(record) {
  return {
    name: record.name,
    permissions: Array.isArray(record.permissions) ? [...record.permissions] : [],
    roles: rolesOf(record),
    createdAt: typeof record.createdAt === "string" ? record.createdAt : null,
    disabled: record.disabled === true,
    quota: isPlainObject(record.quota) ? { ...record.quota } : { storageBytes: null, appCount: null },
  };
}

/**
 * Create the user store.
 *
 * The store owns the credentials file. It reads and writes the same records the
 * login path uses, so a change made here is a change the service sees at the next
 * login.
 *
 * storage, sessions, apps, and grants are optional runtime collaborators. When
 * storage is given, a per-user home root is created when a user is created. When
 * sessions is given, disabling or removing a user revokes their sessions. When apps
 * is given, disabling a user stops their running applications. When grants is
 * given, removing a user can revoke or reassign their grants.
 */
export function createUserStore({
  stateDir,
  logger = null,
  storage = null,
  sessions = null,
  apps = null,
  grants = null,
  now = () => new Date(),
} = {}) {
  const file = path.join(stateDir, "credentials.json");

  /** Read the records and any unknown top-level fields of the credentials file. */
  function load() {
    let users;
    try {
      users = readCredentials(stateDir);
    } catch (error) {
      if (error.code === "ENOENT") users = [];
      else throw error;
    }
    const extras = {};
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const [key, value] of Object.entries(raw)) {
        if (key !== "users") extras[key] = value;
      }
    } catch (error) {
      if (error.code !== "ENOENT") logger?.error("Credentials file could not be read", { file });
    }
    return { users, extras };
  }

  /**
   * Write the records.
   *
   * The write is atomic: the new content goes to a temporary file in the same
   * directory and is then renamed over the old one, so a crash cannot leave a
   * half-written credentials file behind. The file is owner-readable only and the
   * state directory is owner-only.
   */
  function save(users, extras) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(stateDir, 0o700);
    } catch {
      // Best effort: the directory was created with mode 0700 above.
    }
    const payload = { ...extras, users };
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(temporary, 0o600);
    } catch {
      // Best effort: the file was created with mode 0600 above.
    }
    fs.renameSync(temporary, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort: the file was created with mode 0600 above.
    }
  }

  /** The number of administrators that are enabled, optionally leaving one out. */
  function activeAdministrators(users, exceptName = null) {
    return users.filter(
      (record) => record.name !== exceptName && isAdministrator(record) && record.disabled !== true,
    ).length;
  }

  /** Is the password acceptable? */
  function validPassword(password) {
    return (
      typeof password === "string" &&
      password.length >= MIN_PASSWORD_LENGTH &&
      password.length <= MAX_PASSWORD_LENGTH
    );
  }

  function timestamp() {
    const value = now();
    if (value instanceof Date) return value.toISOString();
    return new Date(value).toISOString();
  }

  function audit(action, actor, target, extra = {}) {
    logger?.info("User administration", { action, actor: actor ?? null, target: target ?? null, ...extra });
  }

  /** The public list of users. */
  function list() {
    const { users } = load();
    return users.map(publicView);
  }

  /** One public user record, or null. */
  function get(name) {
    const { users } = load();
    const record = findUser(users, name);
    return record ? publicView(record) : null;
  }

  /**
   * Create a user.
   *
   * Returns { ok: true, user } or { ok: false, reason }.
   */
  function create({ name, password, roles, actor = null } = {}) {
    if (typeof name !== "string" || !name || !USER_NAME_PATTERN.test(name)) {
      return { ok: false, reason: "invalid_name" };
    }
    if (!validPassword(password)) {
      return { ok: false, reason: "invalid_password" };
    }
    const validated = validateRoles(roles ?? []);
    if (!validated.ok) return { ok: false, reason: "unknown_role" };

    const { users, extras } = load();
    if (findUser(users, name)) return { ok: false, reason: "already_exists" };

    const { salt, hash } = hashPassword(password);
    const record = {
      name,
      salt,
      passwordHash: hash,
      permissions: unionPermissions(validated.roles),
      roles: validated.roles,
      createdAt: timestamp(),
      disabled: false,
      quota: { storageBytes: null, appCount: null },
    };
    users.push(record);
    save(users, extras);

    // Stage 7: give every user a private, writable home root. The root is owned by
    // the new user and lives under the state directory. Creating the directory
    // here (and registering it with the storage broker) means a user always has a
    // place to store their own files, grants, and application data.
    if (storage) {
      const homeRootId = `home-${name}`;
      const homeRootPath = path.join(stateDir, "storage", "users", name);
      try {
        fs.mkdirSync(homeRootPath, { recursive: true, mode: 0o700 });
      } catch {
        // Directory creation is best effort at record-creation time; the root is
        // still registered so the broker can create it lazily on first use.
      }
      const added = storage.addRoot({
        id: homeRootId,
        path: homeRootPath,
        kind: "user",
        owner: name,
        readOnly: false,
        label: `${name}'s home`,
      });
      if (!added.ok) {
        logger?.error("Home root could not be registered", { user: name, reason: added.reason });
      }
      if (grants && typeof grants.addRoot === "function") {
        const granted = grants.addRoot({
          id: homeRootId,
          path: homeRootPath,
          kind: "user",
          owner: name,
          readOnly: false,
          label: `${name}'s home`,
        });
        if (!granted.ok) {
          logger?.error("Home root could not be registered with the grant store", {
            user: name,
            reason: granted.reason,
          });
        }
        // Give the owner an active grant on their own home root so they can read,
        // write, and list files through the files/storage API. Default deny means
        // no access exists without an explicit grant.
        const ownerGrant = grants.create({
          subject: { type: "user", id: name },
          object: { rootId: homeRootId, path: "" },
          actions: ["read", "write", "list"],
          mode: "read-write",
          reason: "home root owner access",
          actor,
        });
        if (!ownerGrant.ok) {
          logger?.error("Home root owner grant could not be created", {
            user: name,
            root: homeRootId,
            reason: ownerGrant.reason,
          });
        }
      }
    }

    audit("user.create", actor, name, { roles: validated.roles });
    return { ok: true, user: publicView(record) };
  }

  /**
   * Remove a user.
   *
   * The last administrator cannot be removed. Data handling follows the preserve-by-
   * default rule: removal refuses while the user has data unless the caller explicitly
   * chooses delete or reassign.
   *
   * dataHandling:
   *   - "preserve" (default): refuse removal if the user has any data.
   *   - "delete": remove the user's home directory, owned applications, and grants.
   *   - "reassign": transfer owned applications and grants to reassignTo.
   */
  async function remove(name, { actor = null, dataHandling = "preserve", reassignTo = null } = {}) {
    const { users, extras } = load();
    const record = findUser(users, name);
    if (!record) return { ok: false, reason: "not_found" };
    if (isAdministrator(record) && activeAdministrators(users, name) === 0) {
      return { ok: false, reason: "last_administrator" };
    }
    if (dataHandling !== "preserve" && dataHandling !== "delete" && dataHandling !== "reassign") {
      return { ok: false, reason: "invalid_input" };
    }
    if (dataHandling === "reassign") {
      if (typeof reassignTo !== "string" || !reassignTo || reassignTo === name) {
        return { ok: false, reason: "invalid_input" };
      }
      if (!findUser(users, reassignTo)) {
        return { ok: false, reason: "not_found" };
      }
    }

    if (await userHasData(name)) {
      if (dataHandling === "preserve") {
        return { ok: false, reason: "user_has_data" };
      }
      if (dataHandling === "delete") {
        await deleteUserData(name);
      } else {
        await reassignUserData(name, reassignTo);
      }
    }

    if (sessions) {
      for (const session of sessions.listForUser(name)) {
        sessions.revoke(session.id);
      }
    }

    const index = users.indexOf(record);
    users.splice(index, 1);
    save(users, extras);
    audit("user.remove", actor, name, { dataHandling, reassignTo: reassignTo ?? null });
    return { ok: true, removed: true, name, dataHandling };
  }

  /**
   * Does the user have any data that must be handled before removal?
   *
   * A user has data when their home directory is non-empty, they own an installed
   * application, or they hold a grant (as a user subject).
   */
  async function userHasData(name) {
    if (storage) {
      const root = storage.root(`home-${name}`);
      if (root) {
        const listing = await storage.list(root.id, "");
        if (listing.ok && listing.entries && listing.entries.length > 0) return true;
      }
    }
    if (apps) {
      for (const app of apps.list()) {
        if (app && app.owner === name) return true;
      }
    }
    if (grants) {
      for (const grant of grants.list({ subject: { type: "user", id: name } })) {
        if (!grant.revokedAt) return true;
      }
    }
    return false;
  }

  /**
   * Delete all data belonging to a user being removed.
   */
  async function deleteUserData(name) {
    if (storage) {
      const root = storage.root(`home-${name}`);
      if (root) {
        // Remove every file in the home directory. Directories are left in place;
        // only files are deleted through the broker's file-only removal.
        const listing = await storage.list(root.id, "");
        if (listing.ok) {
          for (const entry of listing.entries) {
            if (entry.type === "file") await storage.remove(root.id, entry.name);
          }
        }
      }
    }
    if (apps) {
      for (const app of apps.list()) {
        if (app && app.owner === name) {
          await apps.remove({ id: app.id, owner: name, actor: "system", isAdmin: true });
        }
      }
    }
    if (grants) {
      for (const grant of grants.list({ subject: { type: "user", id: name }, includeRevoked: false })) {
        grants.revoke({ id: grant.id, actor: "system", reason: "subject removed" });
      }
    }
  }

  /**
   * Reassign a user's data to another user before removal.
   *
   * Owned applications are transferred to the target user. Active grants whose
   * subject is the removed user are re-pointed at the target user where the target
   * root ownership allows it; otherwise they are revoked.
   */
  function reassignUserData(name, reassignTo) {
    if (apps) {
      for (const app of apps.list()) {
        if (app && app.owner === name) {
          // Transfer ownership; permission requests keyed by root:path:access are
          // re-evaluated against the new owner's roots by the application manager.
          const stored = apps.get(app.id);
          if (stored) stored.owner = reassignTo;
        }
      }
      // Persist the ownership transfer.
      try {
        const state = { version: APP_FILE_VERSION, applications: [] };
        // Re-read and rewrite with transferred owners.
        const current = loadAppsState();
        state.applications = current.applications.map((entry) => {
          if (entry.owner === name) entry.owner = reassignTo;
          return entry;
        });
        saveAppsState(state);
      } catch {
        // Best effort: in-memory transfer above already applies for this session.
      }
    }
    if (grants) {
      for (const grant of grants.list({ subject: { type: "user", id: name }, includeRevoked: false })) {
        const root = storage ? storage.root(grant.object.rootId) : null;
        const mayReassign = root && root.kind === "user" && root.owner === reassignTo;
        if (mayReassign) {
          // Re-point the grant at the target user. Revoke and recreate is the
          // simplest consistent path.
          grants.revoke({ id: grant.id, actor: "system", reason: "subject reassigned" });
          grants.create({
            subject: { type: "user", id: reassignTo },
            object: { rootId: grant.object.rootId, path: grant.object.path },
            actions: grant.actions,
            mode: grant.mode,
            reason: grant.reason ?? "reassigned from removed user",
            actor: "system",
          });
        } else {
          grants.revoke({ id: grant.id, actor: "system", reason: "subject reassigned" });
        }
      }
    }
  }

  function loadAppsState() {
    const file = path.join(stateDir, "applications.json");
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
      return { version: APP_FILE_VERSION, applications: [] };
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.applications)) {
      return { version: APP_FILE_VERSION, applications: [] };
    }
    return parsed;
  }

  function saveAppsState(state) {
    const file = path.join(stateDir, "applications.json");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort.
    }
  }

  /**
   * Replace the roles of a user.
   *
   * The stored permissions become the union of the permissions of the new roles.
   * The last administrator cannot be demoted.
   */
  function setRoles(name, roles, { actor = null } = {}) {
    const validated = validateRoles(roles);
    if (!validated.ok) return { ok: false, reason: "unknown_role" };

    const { users, extras } = load();
    const record = findUser(users, name);
    if (!record) return { ok: false, reason: "not_found" };
    if (
      isAdministrator(record) &&
      !validated.roles.includes("admin") &&
      activeAdministrators(users, name) === 0
    ) {
      return { ok: false, reason: "last_administrator" };
    }
    record.roles = validated.roles;
    record.permissions = unionPermissions(validated.roles);
    save(users, extras);
    audit("user.set_roles", actor, name, { roles: validated.roles });
    return { ok: true, user: publicView(record) };
  }

  /**
   * Enable or disable a user.
   *
   * A disabled user does not verify, so it cannot sign in. The last administrator
   * cannot be disabled.
   */
  async function setDisabled(name, disabled, { actor = null } = {}) {
    if (typeof disabled !== "boolean") return { ok: false, reason: "invalid_input" };
    const { users, extras } = load();
    const record = findUser(users, name);
    if (!record) return { ok: false, reason: "not_found" };
    const next = disabled;
    if (
      next &&
      isAdministrator(record) &&
      record.disabled !== true &&
      activeAdministrators(users, name) === 0
    ) {
      return { ok: false, reason: "last_administrator" };
    }
    record.disabled = next;
    save(users, extras);

    // Stage 7: disabling a user is an immediate lockdown. Revoke their sessions so
    // existing cookies stop working, and stop their running applications so their
    // containers no longer execute. Data is preserved.
    if (next) {
      if (sessions) {
        for (const session of sessions.listForUser(name)) {
          sessions.revoke(session.id);
        }
      }
      if (apps) {
        for (const app of apps.list()) {
          // A user's running applications include the ones they own and the shared
          // instances they have access to; disabling the user stops them all.
          if (
            app &&
            app.state === "running" &&
            (app.owner === name || (Array.isArray(app.access) && app.access.includes(name)))
          ) {
            apps.stop({ id: app.id, actor: "system", isAdmin: true }).catch(() => {});
          }
        }
      }
    }

    audit("user.set_disabled", actor, name, { disabled: next });
    return { ok: true, user: publicView(record) };
  }

  /**
   * Verify a password.
   *
   * A disabled user never verifies, even with the right password.
   */
  function verify(name, password) {
    if (typeof password !== "string" || !password) return false;
    let users;
    try {
      users = readCredentials(stateDir);
    } catch {
      return false;
    }
    const record = findUser(users, name);
    if (!record) return false;
    if (record.disabled === true) return false;
    return verifyPassword(password, record.salt ?? "", record.passwordHash ?? "");
  }

  /**
   * Change the password of a user.
   *
   * The current password must be given and must be correct. The new password must
   * satisfy the same rules as at creation time.
   */
  function changePassword(name, { currentPassword, newPassword, actor = null } = {}) {
    const { users, extras } = load();
    const record = findUser(users, name);
    if (!record) return { ok: false, reason: "not_found" };
    if (!validPassword(newPassword)) return { ok: false, reason: "invalid_password" };
    const current =
      typeof currentPassword === "string" && verifyPassword(currentPassword, record.salt ?? "", record.passwordHash ?? "");
    if (!current) return { ok: false, reason: "wrong_password" };

    const { salt, hash } = hashPassword(newPassword);
    record.salt = salt;
    record.passwordHash = hash;
    save(users, extras);
    audit("user.change_password", actor, name);
    return { ok: true, user: publicView(record) };
  }

  /**
   * Set per-user quota limits.
   *
   * storageBytes and appCount are limits, not guarantees: null means no limit. A
   * limit is checked at operation time (storage writes, application installs) and
   * reported alongside current usage.
   */
  function setQuota(name, quota, { actor = null } = {}) {
    if (!isPlainObject(quota)) return { ok: false, reason: "invalid_input" };
    const { storageBytes, appCount } = quota;
    if (storageBytes !== undefined && storageBytes !== null) {
      if (!Number.isInteger(storageBytes) || storageBytes < 0) {
        return { ok: false, reason: "invalid_input" };
      }
    }
    if (appCount !== undefined && appCount !== null) {
      if (!Number.isInteger(appCount) || appCount < 0) {
        return { ok: false, reason: "invalid_input" };
      }
    }
    const { users, extras } = load();
    const record = findUser(users, name);
    if (!record) return { ok: false, reason: "not_found" };
    record.quota = record.quota || {};
    if (storageBytes !== undefined) record.quota.storageBytes = storageBytes;
    if (appCount !== undefined) record.quota.appCount = appCount;
    save(users, extras);
    audit("user.set_quota", actor, name, { quota: record.quota });
    return { ok: true, user: publicView(record) };
  }

  /**
   * Current storage usage (bytes) of a user's home root, for quota enforcement.
   */
  async function quotaUsage(name) {
    if (!storage) return { ok: false, reason: "storage_unavailable" };
    const root = storage.root(`home-${name}`);
    if (!root) return { ok: true, bytes: 0 };
    let bytes = 0;
    const listing = await storage.list(root.id, "");
    if (listing.ok && Array.isArray(listing.entries)) {
      for (const entry of listing.entries) {
        if (entry.type === "file" && typeof entry.size === "number") bytes += entry.size;
      }
    }
    return { ok: true, bytes };
  }

  return {
    file,
    list,
    get,
    create,
    remove,
    setRoles,
    setDisabled,
    setQuota,
    quotaUsage,
    verify,
    changePassword,
  };
}

/**
 * The user administration routes.
 *
 * Every route requires `users.manage`, which only the administrator role holds.
 * A user can read their own record without the permission, but cannot change it:
 * changing a user's roles or disabling a user is an administrative act.
 */
export function userRoutes(ctx) {
  const service = ctx.users ?? ctx.userStore ?? ctx.service;
  if (!service) throw new Error("The user routes need a user store");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  function failure(reason) {
    const status = reason === "not_found" ? 404 : reason === "already_exists" ? 409 : 400;
    const code =
      reason === "not_found"
        ? "not_found"
        : reason === "already_exists"
          ? "conflict"
          : "invalid_input";
    return json({ error: code, reason }, status);
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/roles`,
      permission: "users.manage",
      handler: () => json({ roles: describeRoles() }),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/users`,
      permission: "users.manage",
      handler: () => json({ users: service.list() }),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/users/{name}`,
      permission: "users.manage",
      handler: ({ params }) => {
        const user = service.get(params.name);
        if (!user) return failure("not_found");
        return json({ user });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/users`,
      permission: "users.manage",
      handler: ({ session, body }) => {
        const result = service.create(
          { name: body?.name, password: body?.password, roles: body?.roles },
          { actor: session.user },
        );
        if (!result.ok) {
          record(session.user, "user.create", String(body?.name ?? ""), "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "user.create", result.user.name, "allowed", "created");
        return json({ user: result.user }, 201);
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/users/{name}/roles`,
      permission: "users.manage",
      handler: ({ session, params, body }) => {
        const result = service.setRoles(params.name, body?.roles, { actor: session.user });
        if (!result.ok) {
          record(session.user, "user.set_roles", params.name, "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "user.set_roles", params.name, "allowed", "roles changed");
        return json({ user: result.user });
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/users/{name}/disabled`,
      permission: "users.manage",
      handler: async ({ session, params, body }) => {
        const result = await service.setDisabled(params.name, body?.disabled === true, {
          actor: session.user,
        });
        if (!result.ok) {
          record(session.user, "user.set_disabled", params.name, "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "user.set_disabled", params.name, "allowed", "disabled changed");
        return json({ user: result.user });
      },
    },
    {
      // R4.4/R5.6: a signed-in user may read their own quota without users.manage.
      // Placed before the {name} route so /users/me/quota matches literally first.
      method: "GET",
      path: `${API_PREFIX}/users/me/quota`,
      requiresSession: true,
      permission: "storage.read",
      handler: async ({ session }) => {
        const user = service.get(session.user);
        if (!user) return failure("not_found");
        const usage = await service.quotaUsage(session.user);
        return json({
          name: session.user,
          quota: user.quota,
          usage: usage.ok ? { storageBytes: usage.bytes } : null,
        });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/users/{name}/quota`,
      permission: "users.manage",
      handler: async ({ params }) => {
        const user = service.get(params.name);
        if (!user) return failure("not_found");
        const usage = await service.quotaUsage(params.name);
        return json({
          name: params.name,
          quota: user.quota,
          usage: usage.ok ? { storageBytes: usage.bytes } : null,
        });
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/users/{name}/quota`,
      permission: "users.manage",
      handler: async ({ session, params, body }) => {
        const quota = isPlainObject(body) ? body : {};
        const result = await service.setQuota(params.name, quota, { actor: session.user });
        if (!result.ok) {
          record(session.user, "user.set_quota", params.name, "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "user.set_quota", params.name, "allowed", "quota changed");
        return json({ user: result.user });
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/users/{name}/password`,
      permission: "users.manage",
      handler: ({ session, params, body }) => {
        const result = service.changePassword(params.name, {
          currentPassword: body?.currentPassword,
          newPassword: body?.newPassword,
          actor: session.user,
        });
        if (!result.ok) {
          record(session.user, "user.change_password", params.name, "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "user.change_password", params.name, "allowed", "password changed");
        return json({ user: result.user });
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/users/{name}`,
      permission: "users.manage",
      handler: async ({ session, params }) => {
        const result = await service.remove(params.name, { actor: session.user });
        if (!result.ok) {
          record(session.user, "user.remove", params.name, "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "user.remove", params.name, "allowed", "removed");
        return json({ removed: true, name: params.name });
      },
    },
  ];
}
