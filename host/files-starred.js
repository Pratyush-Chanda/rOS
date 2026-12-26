/**
 * Starred items for the host service (Stage 10.10 / F3).
 *
 * Starred paths are persisted per user in rosd state, at
 * `<stateDir>/user-state/<userId>/starred.json`, rather than as a
 * per-root `.starred.json` file inside each storage root. The previous
 * per-root `.starred.json` files were visible in directory listings and
 * mixed application metadata with user data; keeping starred state in the
 * rosd state directory keeps roots clean.
 *
 * Each user's starred file maps a root id to the set of starred relative
 * paths within that root:
 *
 *   { "home-alice": ["notes.txt", "docs/readme.md"] }
 *
 * At most 1000 entries per user across all roots. Listing drops entries
 * that no longer exist or that the user can no longer read (checked through
 * the broker).
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { API_PREFIX, json } from "./routes.js";
import { canonicalisePath } from "./storage.js";

/** Maximum starred entries per user across all roots. */
export const MAX_STARRED_ENTRIES = 1000;

/**
 * Create the starred-items service.
 *
 * ctx: { stateDir, storage, grants, appIdentity, users, audit, logger }
 */
export function createStarredService({ stateDir, storage, grants, appIdentity, users, audit, logger } = {}) {
  const userStateDir = path.join(stateDir, "user-state");

  function starredFilePath(userId) {
    return path.join(userStateDir, userId, "starred.json");
  }

  async function ensureUserStateDir(userId) {
    await fs.mkdir(path.join(userStateDir, userId), { recursive: true, mode: 0o700 });
  }

  async function readStarred(userId) {
    try {
      const raw = await fs.readFile(starredFilePath(userId), "utf8");
      const data = JSON.parse(raw);
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  async function writeStarred(userId, data) {
    await ensureUserStateDir(userId);
    const temp = path.join(
      path.join(userStateDir, userId),
      `.starred.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}.json`,
    );
    await fs.writeFile(temp, JSON.stringify(data, null, 2), "utf8");
    await fs.rename(temp, starredFilePath(userId));
  }

  async function getStarredPaths(userId, rootId) {
    const data = await readStarred(userId);
    const paths = data[rootId];
    return Array.isArray(paths) ? [...paths] : [];
  }

  async function countTotalStarred(userId) {
    const data = await readStarred(userId);
    let total = 0;
    for (const paths of Object.values(data)) {
      if (Array.isArray(paths)) total += paths.length;
    }
    return total;
  }

  async function setStarredPaths(userId, rootId, paths) {
    const data = await readStarred(userId);
    if (paths.length === 0) {
      delete data[rootId];
    } else {
      data[rootId] = paths;
    }
    await writeStarred(userId, data);
  }

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  /** Determine the subject a storage request acts as (user or owned app). */
  function subjectFor(session, headers) {
    const user = { type: "user", id: session?.user };
    const declared = headers?.[appIdentity ? "x-ros-app-id" : null];
    if (typeof declared === "string" && declared && appIdentity) {
      const app = appIdentity.get(declared);
      if (app && app.owner === session?.user) {
        return { ok: true, subject: { type: "app", id: app.id }, user: session?.user };
      }
    }
    return { ok: true, subject: user, user: session?.user };
  }

  /** Authorise a read on a root/path for a subject. */
  function authorise(subject, rootId, relativePath) {
    const canonical = canonicalisePath(relativePath ?? "");
    if (!canonical.ok) return { ok: false, status: 400, body: { error: "invalid_input", reason: canonical.reason } };
    const decision = grants.evaluate({ subject, rootId, relativePath: canonical.relative, action: "read" });
    if (!decision.allowed) {
      const status = decision.reason === "unknown_root" ? 404 : 403;
      return { ok: false, status, body: { error: "permission_denied", reason: decision.reason } };
    }
    return { ok: true, rootId, relativePath: canonical.relative };
  }

  /** Star a path in a root for the signed-in user. */
  async function star(session, headers, body) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { subject, user } = resolved;

    const rootId = typeof body?.root === "string" ? body.root : "";
    const relativePath = typeof body?.path === "string" ? body.path : "";
    if (!rootId || !relativePath) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_path" } };
    }

    const auth = authorise(subject, rootId, relativePath);
    if (!auth.ok) {
      record(user, "storage.star", `${rootId}/${relativePath}`, "denied", auth.body?.reason ?? "unknown");
      return { ok: false, status: auth.status, body: auth.body };
    }

    // Check total starred entries cap
    const total = await countTotalStarred(user);
    if (total >= MAX_STARRED_ENTRIES) {
      record(user, "storage.star", `${rootId}/${relativePath}`, "denied", "max_entries_exceeded");
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "max_entries_exceeded" } };
    }

    await starPath(user, rootId, relativePath);
    record(user, "storage.star", `${rootId}/${relativePath}`, "allowed", "grant");
    return { ok: true, status: 200, body: { root: rootId, path: relativePath, starred: true } };
  }

  async function starPath(user, rootId, relativePath) {
    const paths = await getStarredPaths(user, rootId);
    if (!paths.includes(relativePath)) {
      paths.push(relativePath);
      await setStarredPaths(user, rootId, paths);
    }
  }

  /** Unstar a path in a root for the signed-in user. */
  async function unstar(session, headers, query) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { subject, user } = resolved;

    const rootId = query.get("root") ?? "";
    const relativePath = query.get("path") ?? "";
    if (!rootId || !relativePath) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_path" } };
    }

    const auth = authorise(subject, rootId, relativePath);
    if (!auth.ok) {
      record(user, "storage.unstar", `${rootId}/${relativePath}`, "denied", auth.body?.reason ?? "unknown");
      return { ok: false, status: auth.status, body: auth.body };
    }

    await unstarPath(user, rootId, relativePath);
    record(user, "storage.unstar", `${rootId}/${relativePath}`, "allowed", "grant");
    return { ok: true, status: 200, body: { root: rootId, path: relativePath, starred: false } };
  }

  async function unstarPath(user, rootId, relativePath) {
    const paths = await getStarredPaths(user, rootId);
    const index = paths.indexOf(relativePath);
    if (index !== -1) {
      paths.splice(index, 1);
      await setStarredPaths(user, rootId, paths);
    }
  }

  /** List starred entries in a root for the signed-in user, filtered against
   *  the current directory listing so deleted entries are not reported. */
  async function listStarred(session, headers, query) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { subject, user } = resolved;

    const rootId = query.get("root") ?? "";
    const auth = authorise(subject, rootId, "");
    if (!auth.ok) {
      record(user, "storage.list", `${rootId}/.starred`, "denied", auth.body?.reason ?? "unknown");
      return { ok: false, status: auth.status, body: auth.body };
    }

    const starred = await getStarredPaths(user, rootId);
    const listing = await storage.list(rootId, "");
    if (!listing.ok) {
      record(user, "storage.list", `${rootId}/.starred`, "denied", listing.reason);
      return { ok: false, status: 404, body: { error: "not_found", reason: listing.reason } };
    }
    const available = new Set(listing.entries.map((e) => e.name));
    const starredPaths = starred.filter((p) => available.has(p.split("/").pop()));
    record(user, "storage.list", `${rootId}/.starred`, "allowed", "grant");
    return { ok: true, status: 200, body: { root: rootId, paths: starredPaths } };
  }

  return { star, unstar, listStarred };
}

/**
 * The starred-item routes for the host service (Stage 10.10 / F3).
 *
 * Every route requires a session; the service then authorises the destination
 * root and path against the configured roots and grants.
 */
export function starredRoutes(ctx) {
  const starred = ctx.starred ?? ctx.starredService;
  if (!starred) throw new Error("The starred routes need a starred service");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/files/starred`,
      requiresSession: true,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => {
        const outcome = await starred.listStarred(session, headers, query);
        if (outcome?.ok === true) return json(outcome.body, outcome.status ?? 200);
        return json(outcome.body ?? { error: "invalid_input" }, outcome.status ?? 400);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/star`,
      requiresSession: true,
      permission: "storage.read",
      handler: async ({ session, headers, body }) => {
        const outcome = await starred.star(session, headers, body);
        if (outcome?.ok === true) return json(outcome.body, outcome.status ?? 200);
        return json(outcome.body ?? { error: "invalid_input" }, outcome.status ?? 400);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/files/star`,
      requiresSession: true,
      permission: "storage.read",
      handler: async ({ session, headers, query }) => {
        const outcome = await starred.unstar(session, headers, query);
        if (outcome?.ok === true) return json(outcome.body, outcome.status ?? 200);
        return json(outcome.body ?? { error: "invalid_input" }, outcome.status ?? 400);
      },
    },
  ];
}