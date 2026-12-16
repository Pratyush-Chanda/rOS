/**
 * Route table and request handlers for the host service.
 *
 * The endpoint catalogue is defined in docs/API.md. This module implements the Stage 2
 * part of it: the session endpoints, the read-only host information endpoints, and the
 * audit event stream. Every route declares its permission explicitly; a route with no
 * declared permission is either public (health, session establishment) or unreachable.
 */

import { findUser, readCredentials, verifyPassword } from "./auth.js";
import {
  hostCpu,
  hostDisk,
  hostIdentity,
  hostMemory,
  hostUptime,
  serviceHealth,
} from "./sysinfo.js";

export const API_PREFIX = "/api/v1";

function json(body, status = 200, extra = {}) {
  const { headers, ...rest } = extra ?? {};
  return { status, body, headers: headers ?? {}, extra: rest };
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
 * Build the route table.
 *
 * ctx: { config, sessions, audit, logger, startedAt, version }
 */
export function createRoutes(ctx) {
  const { config, sessions, audit, logger, startedAt, version } = ctx;

  return [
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
      handler: ({ query }) => {
        const limit = Number.parseInt(query.get("limit") ?? "200", 10);
        const since = query.get("since");
        const events = audit.read({
          limit: Number.isFinite(limit) ? limit : 200,
          since: since && /^\d{4}-\d{2}-\d{2}T/.test(since) ? since : null,
        });
        return json({ events });
      },
    },
  ];
}
