/**
 * Route table and request handlers for the host service.
 *
 * The endpoint catalogue is defined in docs/API.md. This module implements the Stage 2
 * part of it: the session endpoints, the read-only host information endpoints, and the
 * audit event stream. Every route declares its permission explicitly; a route with no
 * declared permission is either public (health, session establishment) or unreachable.
 */

import fs from "node:fs";
import path from "node:path";

import { findUser, readCredentials, verifyPassword } from "./auth.js";
import { APP_ID_HEADER } from "./appidentity.js";
import { canonicalisePath } from "./storage.js";
import {
  hostCpu,
  hostDisk,
  hostIdentity,
  hostMemory,
  hostUptime,
  serviceHealth,
} from "./sysinfo.js";
import { backupRoutes } from "./backup.js";
import { deviceRoutes } from "./devices.js";
import { portabilityRoutes } from "./portability.js";
import { translateCompose } from "./compose.js";
import { remoteRoutes } from "./remote.js";
import { repositoryRoutes } from "./repository.js";
import { tasksRoutes } from "./tasks.js";
import { updatesRoutes } from "./updates.js";
import { userRoutes } from "./users.js";
import { fileRoutes } from "./files.js";
import { uploadRoutes } from "./files-upload.js";
import { bulkRoutes } from "./files-bulk.js";
import { starredRoutes } from "./files-starred.js";
import { shareRoutes } from "./files-share.js";

export const API_PREFIX = "/api/v1";

function json(body, status = 200, extra = {}) {
  const { headers, ...rest } = extra ?? {};
  return { status, body, headers: headers ?? {}, extra: rest };
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Map a storage failure reason onto an HTTP status and error code. */
const STORAGE_ERRORS = {
  unknown_root: [404, "not_found"],
  not_found: [404, "not_found"],
  not_a_directory: [400, "invalid_input"],
  not_a_file: [400, "invalid_input"],
  is_a_directory: [400, "invalid_input"],
  path_traversal: [400, "invalid_input"],
  absolute_path: [400, "invalid_input"],
  invalid_path: [400, "invalid_input"],
  path_too_deep: [400, "invalid_input"],
  symlink_escape: [403, "permission_denied"],
  symlink_not_allowed: [403, "permission_denied"],
  root_read_only: [403, "permission_denied"],
  root_unavailable: [503, "unavailable"],
  parent_unavailable: [404, "not_found"],
  already_exists: [409, "conflict"],
  entry_changed: [409, "conflict"],
  too_large: [413, "too_large"],
  permission_denied: [403, "permission_denied"],
  write_failed: [500, "internal_error"],
  delete_failed: [500, "internal_error"],
};

function storageError(reason) {
  const [status, code] = STORAGE_ERRORS[reason] ?? [400, "invalid_input"];
  return json({ error: code, reason }, status);
}

/**
 * Map an application-manager failure reason onto an HTTP status and error code.
 */
const APP_ERRORS = {
  not_found: [404, "not_found"],
  not_in_catalogue: [404, "not_found"],
  already_installed: [409, "conflict"],
  already_current: [409, "conflict"],
  not_newer: [409, "conflict"],
  already_decided: [409, "conflict"],
  unknown_request: [404, "not_found"],
  unknown_root: [400, "invalid_input"],
  quota_exceeded: [403, "permission_denied"],
  system_root_not_grantable: [403, "permission_denied"],
  permission_root_not_owned: [403, "permission_denied"],
  root_read_only: [403, "permission_denied"],
  runtime_not_supported: [400, "invalid_input"],
  runtime_not_startable: [400, "invalid_input"],
  permissions_pending: [409, "conflict"],
  not_owner: [403, "permission_denied"],
  no_decisions: [400, "invalid_input"],
  invalid_decision: [400, "invalid_input"],
  grant_failed: [400, "invalid_input"],
  no_rollback_available: [409, "conflict"],
  permission_not_enforceable: [400, "invalid_input"],
  image_not_pinned: [400, "invalid_input"],
  missing_image: [400, "invalid_input"],
  isolation_not_enforced: [500, "internal_error"],
  engine_not_rootless: [500, "internal_error"],
  refusing_root_privilege: [500, "internal_error"],
  unsupported_mount_path: [400, "invalid_input"],
};

function appError(reason, detail) {
  const [status, code] = APP_ERRORS[reason] ?? [400, "invalid_input"];
  const body = { error: code, reason };
  if (detail !== undefined && detail !== null) body.detail = detail;
  return json(body, status);
}

/**
 * The public view of an installed application.
 *
 * The manifest is not returned whole: the caller gets the fields it needs to show
 * the application, and the runtime kind, which tells it whether the application
 * carries code at all.
 */
function appView(app) {
  return {
    id: app.id,
    name: app.name,
    version: app.version,
    publisher: app.publisher ?? null,
    summary: app.summary ?? null,
    state: app.state,
    owner: app.owner,
    // Users the instance is shared with, beyond its owner. An empty list means a
    // personal installation: only its owner (and an administrator) may use it.
    access: app.access ?? [],
    runtime: { kind: app.runtime?.kind ?? "none", image: app.runtime?.image ?? null },
    // Stage 8.5: the instance's private storage root (app-data:<id>) and the
    // inbound ports it claims exclusively. Both travel with the instance on
    // ownership transfer and are released when the instance is removed.
    storageRootId: app.storageRootId ?? null,
    dataRoot: app.dataRoot ?? null,
    allocatedPorts: app.allocatedPorts ?? [],
    installedAt: app.installedAt ?? null,
    updatedAt: app.updatedAt ?? null,
    failureReason: app.failureReason ?? null,
    provenance: app.provenance ?? null,
    // Stage 9: how the application definition entered the platform (for example
    // "compose" for a translated CasaOS/Compose document). Informational only:
    // never an authorization boundary.
    source: app.manifest?.source ?? null,
    rollbackAvailable: Array.isArray(app.history) && app.history.length > 0,
    previousVersion: Array.isArray(app.history) && app.history.length > 0
      ? app.history[app.history.length - 1].version
      : null,
    permissions: (app.permissions ?? []).map((request) => ({
      key: request.key,
      kind: request.kind,
      root: request.root ?? null,
      path: request.path ?? "",
      access: request.access,
      port: request.port ?? null,
      device: request.device ?? null,
      outbound: request.outbound ?? false,
      enforceable: request.enforceable !== false,
      decision: request.decision,
      decidedAt: request.decidedAt ?? null,
    })),
  };
}

/**
 * May the caller manage this application? An administrator may; otherwise the
 * application must belong to the caller.
 */
function mayManageApp(session, app) {
  if (isAdmin(session)) return true;
  return app.owner === session.user;
}

/** May the caller use this application? Owner, administrator, or anyone it is shared with. */
function mayUseApp(session, app) {
  if (mayManageApp(session, app)) return true;
  return Array.isArray(app.access) && app.access.includes(session.user);
}

/** Does the session carry the administrator permission? */
function isAdmin(session) {
  return session.permissions.includes("system.admin");
}


/** Split a path into segments, ignoring empty ones. */
function segments(pathname) {
  return pathname.split("/").filter((part) => part.length > 0);
}

/**
 * Match a method and path against the route table.
 * Returns { route, params } or null.
 */
export function matchRoute(routes, method, pathname) {
  const pathParts = segments(pathname);
  for (const route of routes) {
    if (route.method !== method) continue;
    const routeParts = segments(route.path);
    if (routeParts.length !== pathParts.length) continue;
    const params = {};
    let matched = true;
    for (let index = 0; index < routeParts.length; index += 1) {
      const routePart = routeParts[index];
      if (routePart.startsWith("{") && routePart.endsWith("}")) {
        params[routePart.slice(1, -1)] = decodeURIComponent(pathParts[index]);
      } else if (routePart !== pathParts[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return { route, params };
  }
  return null;
}

/**
 * Build the Stage 6 route groups.
 *
 * Each Stage 6 feature module builds its own routes and declares its own
 * permissions. A track whose service is not wired into the context contributes no
 * routes at all, so an unconfigured feature is simply not reachable.
 */
function stage6Routes(ctx) {
  const groups = [];
  if (ctx.users) groups.push(userRoutes(ctx));
  if (ctx.files) groups.push(fileRoutes(ctx));
  if (ctx.uploads) groups.push(uploadRoutes(ctx));
  if (ctx.bulk) groups.push(bulkRoutes(ctx));
  if (ctx.starred) groups.push(starredRoutes(ctx));
  if (ctx.shareLinks) groups.push(shareRoutes(ctx));
  if (ctx.backups) groups.push(backupRoutes(ctx));
  if (ctx.repository) groups.push(repositoryRoutes(ctx));
  if (ctx.tasks) groups.push(tasksRoutes(ctx));
  if (ctx.remote) groups.push(remoteRoutes(ctx));
  if (ctx.devices) groups.push(deviceRoutes(ctx));
  if (ctx.updates) groups.push(updatesRoutes(ctx));
  if (ctx.apps || ctx.config) groups.push(portabilityRoutes(ctx));
  return groups.flat();
}

/**
 * Build the route table.
 *
 * ctx: { config, sessions, audit, logger, startedAt, version }
 */
export function createRoutes(ctx) {
  const { config, sessions, audit, logger, startedAt, version } = ctx;
  const { storage, grants, appIdentity, apps, catalogue, runtimes, users, importService = null } = ctx;

  /**
   * Determine the subject a storage request acts as.
   *
   * A request may declare an application identity with the x-ros-app-id header. The
   * header is only honoured when the application is registered and owned by the
   * signed-in user. A declared identity that is unknown or owned by somebody else is
   * refused outright: falling back to the user subject would let an application
   * inherit the user's grants by misdeclaring itself.
   *
   * Returns { ok: true, subject } or { ok: false, reason }.
   */
  function subjectFor(session, headers) {
    const user = { type: "user", id: session.user };
    const declared = headers?.[APP_ID_HEADER];
    if (typeof declared !== "string" || !declared) return { ok: true, subject: user };
    const app = appIdentity?.get(declared);
    if (!app) return { ok: false, reason: "unknown_app" };
    if (app.owner !== session.user) return { ok: false, reason: "app_not_owned" };
    return { ok: true, subject: { type: "app", id: app.id } };
  }

  /**
   * Resolve a root + path and check the grant.
   *
   * The path is canonicalised first, so the string that is matched against the grant
   * scope is exactly the string that the broker will open. Otherwise a request for
   * "./docs/notes.txt" would be judged against the raw text while the broker opened
   * "docs/notes.txt".
   *
   * Returns { ok: true, relativePath } or { ok: false, response }.
   */
  function authorise(session, headers, { rootId, relativePath, action }) {
    const canonical = canonicalisePath(relativePath ?? "");
    if (!canonical.ok) return { ok: false, response: storageError(canonical.reason) };
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      audit.record({
        actor: session.user,
        action: `storage.${action}`,
        object: `${rootId}/${canonical.relative}`,
        decision: "denied",
        reason: resolved.reason,
      });
      return {
        ok: false,
        response: json({ error: "permission_denied", reason: resolved.reason }, 403),
      };
    }
    const subject = resolved.subject;
    const decision = grants.evaluate({ subject, rootId, relativePath: canonical.relative, action });
    if (!decision.allowed) {
      audit.record({
        actor: session.user,
        action: `storage.${action}`,
        object: `${rootId}/${canonical.relative}`,
        decision: "denied",
        reason: decision.reason,
      });
      const status = decision.reason === "unknown_root" ? 404 : 403;
      return {
        ok: false,
        response: json({ error: "permission_denied", reason: decision.reason }, status),
      };
    }
    return { ok: true, relativePath: canonical.relative };
  }

  return [
    ...stage6Routes(ctx),
    {
      method: "GET",
      path: `${API_PREFIX}/health`,
      public: true,
      handler: () => json({ status: "ok", version, apiVersion: "v1" }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/session`,
      public: true,
      handler: async ({ body }) => {
        const username = typeof body?.username === "string" ? body.username : "";
        const password = typeof body?.password === "string" ? body.password : "";
        if (!username || !password) {
          return json({ error: "invalid_input" }, 400);
        }
        const users = readCredentials(config.stateDir);
        const user = findUser(users, username);
        // Verify against a dummy hash when the user is unknown so that a missing user
        // and a wrong password take a similar amount of time.
        const salt = user?.salt ?? "00".repeat(16);
        const hash = user?.passwordHash ?? "00".repeat(64);
        const ok = verifyPassword(password, salt, hash) && Boolean(user);
        if (!ok) {
          audit.record({ actor: username, action: "session.create", object: "session", decision: "denied", reason: "invalid_credentials" });
          logger.warn("Session creation refused", { actor: username });
          return json({ error: "unauthenticated" }, 401);
        }
        const result = sessions.create(user.name, user.permissions ?? []);
        if (result.error) {
          return json({ error: "conflict" }, 409);
        }
        const { session } = result;
        audit.record({ actor: session.user, action: "session.create", object: "session", decision: "allowed", reason: "credentials_verified" });
        return json(
          {
            user: session.user,
            permissions: session.permissions,
            csrfToken: session.csrfToken,
            expiresAt: new Date(session.expiresAt).toISOString(),
          },
          200,
          { session },
        );
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/session`,
      requiresSession: true,
      handler: ({ session }) =>
        json({
          user: session.user,
          permissions: session.permissions,
          expiresAt: new Date(session.expiresAt).toISOString(),
        }),
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/session`,
      requiresSession: true,
      handler: ({ session }) => {
        sessions.revoke(session.id);
        audit.record({ actor: session.user, action: "session.revoke", object: "session", decision: "allowed", reason: "client_request" });
        return json({ revoked: true });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/host/identity`,
      permission: "host.info.read",
      handler: () => json(hostIdentity()),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/host/uptime`,
      permission: "host.info.read",
      handler: () => json(hostUptime()),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/host/cpu`,
      permission: "host.info.read",
      handler: () => json(hostCpu()),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/host/memory`,
      permission: "host.info.read",
      handler: () => json(hostMemory()),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/host/disk`,
      permission: "host.info.read",
      handler: async () => json(await hostDisk(config.storageRoots)),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/host/service-health`,
      permission: "host.info.read",
      handler: () =>
        json(
          serviceHealth({
            startedAt,
            version,
            configPath: ctx.configPath ?? null,
            stateDir: config.stateDir,
          }),
        ),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/audit/events`,
      permission: "host.logs.read",
      handler: ({ session, query }) => {
        const limit = Number.parseInt(query.get("limit") ?? "200", 10);
        const since = query.get("since");
        const events = audit.read({
          limit: Number.isFinite(limit) ? limit : 200,
          since: since && /^\d{4}-\d{2}-\d{2}T/.test(since) ? since : null,
        });
        // Stage 7.6: a caller who is not an administrator sees only the events
        // they caused; an administrator sees every event.
        const isAdmin = session.permissions.includes("system.admin");
        const visible = isAdmin ? events : events.filter((event) => event.actor === session.user);
        return json({ events: visible });
      },
    },

    // --- Stage 3: storage broker -------------------------------------------------

    {
      method: "GET",
      path: `${API_PREFIX}/storage/roots`,
      permission: "storage.list",
      handler: ({ session, headers }) => {
        const resolved = subjectFor(session, headers);
        if (!resolved.ok) {
          return json({ error: "permission_denied", reason: resolved.reason }, 403);
        }
        const subject = resolved.subject;
        const visible = storage.roots().filter((root) => {
          if (root.kind === "user" && root.owner !== subject.id) return false;
          if (root.kind === "app" && subject.type !== "app") return false;
          if (root.kind === "app" && root.owner !== subject.id) return false;
          return grants
            .list({ subject, rootId: root.id })
            .some((grant) => !grant.revokedAt);
        });
        return json({
          roots: visible.map((root) => ({
            id: root.id,
            label: root.label,
            kind: root.kind,
            readOnly: root.readOnly,
            owner: root.owner,
          })),
        });
      },
    },
    // Stage 7.5: register a shared (or otherwise administered) storage root at
    // runtime. Only an administrator can do this; roots are the mechanism that
    // shared spaces are built on, and access to a shared root is granted with the
    // ordinary grants API.
    {
      method: "POST",
      path: `${API_PREFIX}/storage/roots`,
      permission: "system.admin",
      handler: ({ session, body }) => {
        const raw = isPlainObject(body) ? body : {};
        // Default to a shared, writable root: any user with an active grant on it
        // may read or write, and no single user owns it.
        if (typeof raw.kind !== "string") raw.kind = "shared";
        if (typeof raw.readOnly !== "boolean") raw.readOnly = false;
        const added = storage.addRoot(raw);
        if (!added.ok) {
          return json({ error: "invalid_input", reason: added.reason }, 400);
        }
        // Make the directory so writes to the new root work immediately.
        try {
          fs.mkdirSync(added.root.path, { recursive: true, mode: 0o700 });
        } catch {
          // Best effort: writes report root_unavailable until the directory exists.
        }
        if (grants && typeof grants.addRoot === "function") {
          const granted = grants.addRoot(raw);
          if (!granted.ok) {
            logger?.error("Shared root could not be registered with the grant store", {
              root: added.root.id,
              reason: granted.reason,
            });
          }
        }
        audit.record({
          actor: session.user,
          action: "storage.root.create",
          object: `root:${added.root.id}`,
          decision: "allowed",
          reason: "created",
        });
        return json({ root: added.root }, 201);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/storage/entries`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => {
        const rootId = query.get("root") ?? "";
        const relativePath = query.get("path") ?? "";
        const auth = authorise(session, headers, { rootId, relativePath, action: "list" });
        if (!auth.ok) return auth.response;
        const result = await storage.list(rootId, auth.relativePath);
        if (!result.ok) return storageError(result.reason);
        audit.record({
          actor: session.user,
          action: "storage.list",
          object: `${rootId}/${auth.relativePath}`,
          decision: "allowed",
          reason: "grant",
        });
        return json({ root: result.root.id, path: result.path, entries: result.entries });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/storage/file`,
      permission: "storage.read",
      handler: async ({ session, headers, query }) => {
        const rootId = query.get("root") ?? "";
        const relativePath = query.get("path") ?? "";
        const auth = authorise(session, headers, { rootId, relativePath, action: "read" });
        if (!auth.ok) return auth.response;
        const result = await storage.readText(rootId, auth.relativePath);
        if (!result.ok) return storageError(result.reason);
        audit.record({
          actor: session.user,
          action: "storage.read",
          object: `${rootId}/${auth.relativePath}`,
          decision: "allowed",
          reason: "grant",
        });
        return json({
          root: result.root.id,
          path: result.path,
          content: result.content,
          size: result.size,
          modifiedAt: result.modifiedAt,
        });
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/storage/file`,
      permission: "storage.write",
      handler: async ({ session, headers, query, body }) => {
        const rootId = query.get("root") ?? "";
        const relativePath = query.get("path") ?? "";
        const content = typeof body?.content === "string" ? body.content : null;
        if (content === null) return json({ error: "invalid_input" }, 400);
        const auth = authorise(session, headers, { rootId, relativePath, action: "write" });
        if (!auth.ok) return auth.response;

        // Stage 7: enforce the caller's storageBytes quota on their home root. A
        // quota is a limit checked at operation time, not a reservation.
        if (users && rootId === `home-${session.user}`) {
          const usage = await users.quotaUsage(session.user);
          if (usage.ok) {
            const record = users.get(session.user);
            const limit = record?.quota?.storageBytes ?? null;
            if (limit !== null) {
              const size = Buffer.byteLength(content, "utf8");
              // If the file already exists, only the growth counts toward the quota.
              let existingSize = 0;
              try {
                const current = await storage.readText(rootId, auth.relativePath);
                if (current.ok) existingSize = current.size;
              } catch {
                // File does not exist yet: the whole content is new.
              }
              if (usage.bytes + size - existingSize > limit) {
                audit.record({
                  actor: session.user,
                  action: "storage.write",
                  object: `${rootId}/${auth.relativePath}`,
                  decision: "denied",
                  reason: "quota_exceeded",
                });
                return json({ error: "permission_denied", reason: "quota_exceeded" }, 403);
              }
            }
          }
        }

        const result = await storage.writeText(rootId, auth.relativePath, content, {
          createOnly: body?.createOnly === true,
        });
        if (!result.ok) return storageError(result.reason);
        audit.record({
          actor: session.user,
          action: "storage.write",
          object: `${rootId}/${auth.relativePath}`,
          decision: "allowed",
          reason: "grant",
        });
        return json({ root: result.root.id, path: result.path, size: result.size }, 200);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/storage/file`,
      permission: "storage.write",
      handler: async ({ session, headers, query }) => {
        const rootId = query.get("root") ?? "";
        const relativePath = query.get("path") ?? "";
        const auth = authorise(session, headers, { rootId, relativePath, action: "write" });
        if (!auth.ok) return auth.response;
        const result = await storage.remove(rootId, auth.relativePath);
        if (!result.ok) return storageError(result.reason);
        audit.record({
          actor: session.user,
          action: "storage.delete",
          object: `${rootId}/${auth.relativePath}`,
          decision: "allowed",
          reason: "grant",
        });
        return json({ root: result.root.id, path: result.path, deleted: true });
      },
    },

    // --- Stage 3: application identities ----------------------------------------
    // The identity registry is separate from the Stage 4 application catalogue,
    // which owns /api/v1/apps. An identity is the subject a grant can name.

    {
      method: "GET",
      path: `${API_PREFIX}/app-identities`,
      permission: "apps.read",
      handler: ({ session }) => {
        const isAdmin = session.permissions.includes("system.admin");
        const apps = appIdentity.list().filter((app) => isAdmin || app.owner === session.user);
        return json({ apps });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/app-identities`,
      permission: "apps.manage",
      handler: ({ session, body }) => {
        const result = appIdentity.register({
          id: body?.id,
          owner: session.user,
          label: body?.label ?? null,
        });
        if (!result.ok) return json({ error: "invalid_input", reason: result.reason }, 400);
        audit.record({
          actor: session.user,
          action: "app.register",
          object: `app:${result.app.id}`,
          decision: "allowed",
          reason: "identity_registered",
        });
        return json({ app: result.app }, 201);
      },
    },

    // --- Stage 3: grants ---------------------------------------------------------

    {
      method: "GET",
      path: `${API_PREFIX}/grants`,
      permission: "grants.read",
      handler: ({ session, query }) => {
        const isAdmin = session.permissions.includes("system.admin");
        const subjectFilter = query.get("subject");
        const includeRevoked = query.get("includeRevoked") !== "false";
        let visible = grants.list({ includeRevoked });
        if (!isAdmin) {
          // A non-admin only sees grants that belong to them or to their applications.
          const appIds = new Set(
            appIdentity.list().filter((app) => app.owner === session.user).map((app) => app.id),
          );
          visible = visible.filter(
            (grant) =>
              (grant.subject.type === "user" && grant.subject.id === session.user) ||
              (grant.subject.type === "app" && appIds.has(grant.subject.id)),
          );
        }
        if (subjectFilter) {
          const [type, id] = subjectFilter.split(":", 2);
          visible = visible.filter((grant) => grant.subject.type === type && grant.subject.id === id);
        }
        return json({ grants: visible });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/grants`,
      permission: "grants.write",
      handler: ({ session, body }) => {
        const isAdmin = session.permissions.includes("system.admin");
        const subject = body?.subject;
        if (!subject || typeof subject !== "object") return json({ error: "invalid_input" }, 400);
        // Only an administrator may grant access to another subject. A caller may
        // always grant to itself and to an application it owns.
        if (subject.type === "user") {
          if (!isAdmin && subject.id !== session.user) {
            audit.record({
              actor: session.user,
              action: "grant.create",
              object: `subject:${subject.type}:${subject.id}`,
              decision: "denied",
              reason: "not_subject_owner",
            });
            return json({ error: "permission_denied" }, 403);
          }
        } else if (subject.type === "app") {
          const app = appIdentity.get(subject.id);
          if (!app) return json({ error: "unknown_app" }, 400);
          if (!isAdmin && app.owner !== session.user) {
            audit.record({
              actor: session.user,
              action: "grant.create",
              object: `subject:${subject.type}:${subject.id}`,
              decision: "denied",
              reason: "not_subject_owner",
            });
            return json({ error: "permission_denied" }, 403);
          }
        } else {
          return json({ error: "invalid_input", reason: "invalid_subject" }, 400);
        }
        // The caller may only hand out access to roots it owns. A system root is
        // host-managed configuration and is reserved for administrators, so that
        // "grants.write" cannot be used to read it by self-granting.
        const root = storage.root(body?.rootId);
        if (!root) return json({ error: "invalid_input", reason: "unknown_root" }, 400);
        if (!isAdmin && root.kind !== "system" && root.owner !== session.user) {
          audit.record({
            actor: session.user,
            action: "grant.create",
            object: `subject:${subject.type}:${subject.id}`,
            decision: "denied",
            reason: "not_root_owner",
          });
          return json({ error: "permission_denied", reason: "not_root_owner" }, 403);
        }
        if (!isAdmin && root.kind === "system") {
          audit.record({
            actor: session.user,
            action: "grant.create",
            object: `subject:${subject.type}:${subject.id}`,
            decision: "denied",
            reason: "system_root_requires_admin",
          });
          return json({ error: "permission_denied", reason: "system_root_requires_admin" }, 403);
        }
        const result = grants.create({
          subject: { type: subject.type, id: subject.id },
          object: { rootId: body?.rootId, path: body?.path },
          actions: body?.actions,
          mode: body?.mode,
          reason: body?.reason ?? null,
          actor: session.user,
        });
        if (!result.ok) return json({ error: "invalid_input", reason: result.reason }, 400);
        return json({ grant: result.grant }, 201);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/grants`,
      permission: "grants.write",
      handler: ({ session, query }) => {
        const id = query.get("id") ?? "";
        const isAdmin = session.permissions.includes("system.admin");
        const existing = grants.list({ includeRevoked: true }).find((grant) => grant.id === id);
        if (!existing) return json({ error: "not_found" }, 404);
        // The caller may revoke a grant made to itself, or to an application it owns.
        const ownedAppIds = new Set(
          appIdentity.list().filter((app) => app.owner === session.user).map((app) => app.id),
        );
        const mayRevoke =
          isAdmin ||
          (existing.subject.type === "user" && existing.subject.id === session.user) ||
          (existing.subject.type === "app" && ownedAppIds.has(existing.subject.id));
        if (!mayRevoke) {
          audit.record({
            actor: session.user,
            action: "grant.revoke",
            object: `grant:${id}`,
            decision: "denied",
            reason: "not_subject_owner",
          });
          return json({ error: "permission_denied" }, 403);
        }
        const result = grants.revoke({ id, actor: session.user, reason: query.get("reason") ?? null });
        if (!result.ok) {
          const status = result.reason === "not_found" ? 404 : 400;
          return json({ error: "invalid_input", reason: result.reason }, status);
        }
        return json({ grant: result.grant });
      },
    },

    // --- Stage 4: catalogue and application management ----------------------------

    {
      method: "GET",
      path: `${API_PREFIX}/catalogue`,
      permission: "apps.read",
      handler: () => {
        const result = catalogue.read();
        return json({
          entries: result.entries.map((entry) => ({
            manifest: entry.manifest,
            installed: Boolean(apps.get(entry.manifest.id)),
          })),
          errors: result.errors.map((error) => ({
            file: path.basename(error.file),
            reason: error.reason,
            detail: error.detail ?? null,
          })),
        });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/runtimes`,
      permission: "apps.read",
      handler: () => json({ runtimes: runtimes.describe() }),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/apps`,
      permission: "apps.read",
      handler: ({ session, query }) => {
        const mine = query.get("mine") !== null;
        const shared = query.get("shared") !== null;
        const visible = apps.list().filter((app) => {
          const usable = mayUseApp(session, app);
          if (!usable) return false;
          if (mine && shared) return usable;
          if (mine) return app.owner === session.user;
          if (shared) return app.owner !== session.user;
          return usable;
        });
        return json({ apps: visible.map(appView) });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/apps/{id}`,
      permission: "apps.read",
      handler: ({ session, params }) => {
        const app = apps.get(params.id);
        if (!app) return json({ error: "not_found" }, 404);
        if (!mayUseApp(session, app)) return json({ error: "permission_denied" }, 403);
        return json({ app: appView(app) });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/apps/{id}/install`,
      permission: "apps.manage",
      handler: async ({ session, params }) => {
        // Stage 7: enforce the caller's appCount quota before installing. A quota
        // is a limit checked at operation time, not a reservation.
        if (users) {
          const record = users.get(session.user);
          const limit = record?.quota?.appCount ?? null;
          if (limit !== null) {
            const owned = apps.list().filter((app) => app && app.owner === session.user).length;
            if (owned >= limit) {
              audit.record({
                actor: session.user,
                action: "app.install",
                object: `app:${params.id}`,
                decision: "denied",
                reason: "quota_exceeded",
              });
              return appError("quota_exceeded", `app count limit of ${limit} reached`);
            }
          }
        }
        const result = await apps.install({
          id: params.id,
          owner: session.user,
          actor: session.user,
          // Only an administrator may install a shared instance with an access
          // list. A personal installation has no access list beyond its owner.
          isAdmin: isAdmin(session),
        });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ app: appView(result.app) }, 201);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/apps/{id}/update`,
      permission: "apps.manage",
      handler: async ({ session, params }) => {
        const result = await apps.update({
          id: params.id,
          owner: session.user,
          actor: session.user,
          isAdmin: isAdmin(session),
        });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ app: appView(result.app) });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/apps/{id}/rollback`,
      permission: "apps.manage",
      handler: async ({ session, params }) => {
        const result = await apps.rollback({
          id: params.id,
          owner: session.user,
          actor: session.user,
          isAdmin: isAdmin(session),
        });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ app: appView(result.app) });
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/apps/{id}`,
      permission: "apps.manage",
      handler: async ({ session, params }) => {
        const result = await apps.remove({
          id: params.id,
          owner: session.user,
          actor: session.user,
          isAdmin: isAdmin(session),
        });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ removed: true, id: params.id });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/apps/{id}/start`,
      permission: "apps.launch",
      handler: async ({ session, params }) => {
        const app = apps.get(params.id);
        if (!app) return json({ error: "not_found" }, 404);
        if (!mayUseApp(session, app)) return json({ error: "permission_denied" }, 403);
        const result = await apps.start({
          id: params.id,
          actor: session.user,
          isAdmin: isAdmin(session),
        });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ app: appView(result.app) });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/apps/{id}/stop`,
      permission: "apps.launch",
      handler: async ({ session, params }) => {
        const app = apps.get(params.id);
        if (!app) return json({ error: "not_found" }, 404);
        if (!mayUseApp(session, app)) return json({ error: "permission_denied" }, 403);
        const result = await apps.stop({
          id: params.id,
          actor: session.user,
          isAdmin: isAdmin(session),
        });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ app: appView(result.app) });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/apps/{id}/health`,
      permission: "apps.read",
      handler: async ({ session, params }) => {
        const app = apps.get(params.id);
        if (!app) return json({ error: "not_found" }, 404);
        if (!mayUseApp(session, app)) return json({ error: "permission_denied" }, 403);
        const result = await apps.health(params.id);
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ id: params.id, state: result.state, health: result.health });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/apps/{id}/permissions`,
      permission: "apps.read",
      handler: ({ session, params }) => {
        const app = apps.get(params.id);
        if (!app) return json({ error: "not_found" }, 404);
        if (!mayUseApp(session, app)) return json({ error: "permission_denied" }, 403);
        return json({ app: params.id, permissions: app.permissions ?? [] });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/apps/{id}/permissions`,
      permission: "apps.manage",
      handler: ({ session, params, body }) => {
        const app = apps.get(params.id);
        if (!app) return json({ error: "not_found" }, 404);
        if (!mayUseApp(session, app)) return json({ error: "permission_denied" }, 403);
        const result = apps.decidePermissions({
          id: params.id,
          decisions: body?.decisions,
          actor: session.user,
          isAdmin: isAdmin(session),
        });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ app: params.id, results: result.results, permissions: result.app.permissions ?? [] });
      },
    },
    {
      // Stage 8.2: share an installed application with additional users, or
      // unshare it from them. Access-listed users may start, stop, and view the
      // instance; they cannot manage it.
      method: "POST",
      path: `${API_PREFIX}/apps/{id}/access`,
      permission: "apps.manage",
      handler: ({ session, params, body }) => {
        const app = apps.get(params.id);
        if (!app) return json({ error: "not_found" }, 404);
        if (!mayManageApp(session, app)) return json({ error: "permission_denied" }, 403);
        const add = Array.isArray(body?.add) ? body.add : [];
        const remove = Array.isArray(body?.remove) ? body.remove : [];
        const result = apps.setAccess({ id: params.id, actor: session.user, isAdmin: isAdmin(session), add, remove });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ app: appView(result.app) });
      },
    },
    {
      // Stage 8.4: transfer ownership of an installed application to another
      // user. The transfer is audited and the new owner's app-count quota is
      // re-checked at operation time.
      method: "POST",
      path: `${API_PREFIX}/apps/{id}/owner`,
      permission: "apps.manage",
      handler: async ({ session, params, body }) => {
        const app = apps.get(params.id);
        if (!app) return json({ error: "not_found" }, 404);
        if (!mayManageApp(session, app)) return json({ error: "permission_denied" }, 403);
        const newOwner = typeof body?.owner === "string" ? body.owner : null;
        if (!newOwner) return json({ error: "invalid_input", reason: "invalid_owner" }, 400);
        const target = users.get(newOwner);
        if (!target) return json({ error: "not_found", reason: "unknown_user" }, 404);

        // Quota is checked at operation time: the new owner may not already be at
        // their appCount limit, because this application becomes one they own.
        if (users) {
          const limit = target.quota?.appCount ?? null;
          if (limit !== null) {
            const owned = apps.list().filter((a) => a && a.owner === newOwner).length;
            if (owned >= limit) {
              audit.record({
                actor: session.user,
                action: "app.owner.transfer",
                object: `app:${params.id}`,
                decision: "denied",
                reason: "quota_exceeded",
              });
              return json({ error: "permission_denied", reason: "quota_exceeded" }, 403);
            }
          }
        }

        const result = await apps.transferOwnership({
          id: params.id,
          actor: session.user,
          isAdmin: isAdmin(session),
          newOwner,
        });
        if (!result.ok) return appError(result.reason, result.detail);
        return json({ app: appView(result.app) });
      },
    },
    {
      // Stage 9: translate a CasaOS/Compose application definition into one or
      // more rOS application manifests. Translation only: nothing is installed,
      // and no container is started. Installing a translated manifest still
      // requires apps.manage and the ordinary installation and permission flow.
      method: "POST",
      path: `${API_PREFIX}/compose/translate`,
      permission: "apps.read",
      handler: ({ session, body }) => {
        const compose = typeof body?.compose === "string" ? body.compose : null;
        if (compose === null) {
          return json({ error: "invalid_input", reason: "invalid_compose" }, 400);
        }
        const result = translateCompose(compose, {
          storageRoots: config?.storageRoots ?? [],
        });
        if (!result.ok) {
          return json(
            { error: "invalid_input", reason: result.reason, detail: result.detail ?? null },
            400,
          );
        }
        return json({
          manifests: result.services.map((service) => ({
            name: service.name,
            manifest: service.manifest,
          })),
        });
      },
    },
    {
      // Stage 9: preview a CasaOS/Compose document as one or more rOS
      // application manifests. Nothing is installed here: translation and
      // tag-to-digest resolution only. The preview is a short-lived token bound
      // to the actor who created it; it is committed with
      // /api/v1/apps/import/commit, which walks the same installation path as
      // POST /api/v1/apps/{id}/install.
      method: "POST",
      path: `${API_PREFIX}/apps/import/preview`,
      requiresSession: true,
      permission: "apps.manage",
      handler: async ({ session, body }) => {
        if (!importService) {
          return json({ error: "unavailable", reason: "import_service_not_configured" }, 503);
        }
        const actor = session.user;
        const compose = typeof body?.compose === "string" ? body.compose : null;
        const appId = typeof body?.appId === "string" ? body.appId : null;
        const store =
          typeof body?.store === "string" && body.store.length > 0
            ? body.store
            : isPlainObject(body?.store)
              ? body.store
              : null;
        // Allow either a direct compose string OR a store source (which fetches compose server-side)
        if (compose === null && !store) {
          return json({ error: "invalid_input", reason: "invalid_compose" }, 400);
        }
        const result = await importService.preview(actor, compose, appId, store);
        if (!result.ok) {
          if (result.status === 429) {
            return json(
              { error: "rate_limited", reason: result.reason, detail: result.detail ?? null },
              429,
            );
          }
          return json(
            { error: result.error, reason: result.reason, detail: result.detail ?? null },
            result.status,
          );
        }
        return json(result.body);
      },
    },
    {
      // Stage 9: install the services selected from an import preview. Only the
      // actor who created the preview may commit it, and only before it expires;
      // a blocked preview cannot be committed.
      method: "POST",
      path: `${API_PREFIX}/apps/import/commit`,
      requiresSession: true,
      permission: "apps.manage",
      handler: async ({ session, body }) => {
        if (!importService) {
          return json({ error: "unavailable", reason: "import_service_not_configured" }, 503);
        }
        const actor = session.user;
        const previewId = typeof body?.previewId === "string" ? body.previewId : null;
        const selected = Array.isArray(body?.services) ? body.services : null;
        if (!previewId) {
          return json({ error: "invalid_input", reason: "invalid_preview" }, 400);
        }
        const result = await importService.commit(actor, previewId, selected, {
          isAdmin: isAdmin(session),
        });
        if (!result.ok) {
          if (result.status === 404) {
            return json({ error: "not_found", reason: result.reason }, 404);
          }
          if (result.status === 409) {
            return json(
              { error: "conflict", reason: result.reason, detail: result.detail ?? null },
              409,
            );
          }
          return json(
            { error: result.error, reason: result.reason, detail: result.detail ?? null },
            result.status,
          );
        }
        return json({ apps: result.apps.map(appView) }, 201);
      },
    },
  ];
}
