/**
 * Share links for the host service (Stage 10 / C2).
 *
 * Share links are opt-in: the `shareLinks` config flag defaults to `false`, and
 * when it is off every share route returns 404 (the routes are simply not
 * registered). There is no in-memory-only fallback: links persist in
 * `<stateDir>/shares.json` and survive restarts.
 *
 * A share link is a bearer capability: a 32-byte base64url token is returned
 * once at creation; only SHA-256(token) is ever persisted, so a compromise of
 * the state file does not reveal valid tokens. Creation requires a session,
 * `storage.read` on the target root/path, and ownership of that root (or
 * `system.admin`). `expiresInDays` is capped at `shareLinkMaxDays` (default 30)
 * and refused above it, never clamped. At most 100 live links per user.
 *
 * Public routes (no session):
 *   GET    /s/{token}        share metadata: name, kind, size, passwordRequired,
 *                            expiresAt. Never the root id or the host path.
 *   POST   /s/{token}/unlock scrypt password check -> a memory-only 128-bit
 *                            ticket (10 min TTL, bound to the token).
 *   GET    /s/{token}/content raw bytes of the shared file, always served as a
 *                            download (attachment), with Range, ETag and safe
 *                            headers; a valid ticket bound to the token is
 *                            required.
 *   GET    /s/{token}/list   folder shares.
 *
 * Abuse limits: 10 failed unlocks per token per minute and 30 failed unlocks
 * per IP per minute (sliding window) answer 429 with Retry-After. Public
 * actions are audited with the first 12 hex of the token hash; the token
 * itself is never recorded. Expired and revoked links are purged on access.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { APP_ID_HEADER } from "./appidentity.js";
import { API_PREFIX, json, refuse } from "./routes.js";
import { canonicalisePath } from "./storage.js";

export const MAX_SHARES_PER_USER = 100;
export const TICKET_TTL_MS = 10 * 60 * 1000;
export const RATE_WINDOW_MS = 60 * 1000;
export const MAX_FAILED_PER_TOKEN = 10;
export const MAX_FAILED_PER_IP = 30;
export const DEFAULT_SHARE_LINK_DAYS = 30;
export const SHARE_LINK_PASSWORD_MIN_LENGTH = 8;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function tokenShortId(tokenHash) {
  return tokenHash.slice(0, 12);
}

function shareToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function shareId() {
  return crypto.randomBytes(16).toString("hex");
}

function unlockTicket() {
  return crypto.randomBytes(16).toString("base64url");
}

function hashSharePassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64);
  return `${salt.toString("hex")}:${derived.toString("hex")}`;
}

/** Verify a share-link password in constant time. An unprotected share
 *  accepts any (including absent) password. */
function verifySharePassword(password, stored) {
  if (!stored) return !password;
  if (!password) return false;
  const [saltHex, derivedHex] = String(stored).split(":");
  if (!saltHex || !derivedHex || derivedHex.length !== 128) return false;
  try {
    const derived = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), 64);
    return crypto.timingSafeEqual(derived, Buffer.from(derivedHex, "hex"));
  } catch {
    return false;
  }
}

/** Parse a single `Range: bytes=...` header. */
function parseRange(range) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(range ?? ""));
  if (!match) return null;
  const start = match[1].length > 0 ? Number(match[1]) : null;
  const end = match[2].length > 0 ? Number(match[2]) : null;
  if ((start !== null && !Number.isFinite(start)) || (end !== null && !Number.isFinite(end))) return null;
  return { start, end };
}

/** Map a storage resolve reason onto a status and error code. */
function resolveError(reason) {
  const map = {
    unknown_root: [404, "not_found"],
    not_found: [404, "not_found"],
    parent_unavailable: [404, "not_found"],
    root_unavailable: [503, "unavailable"],
    symlink_not_allowed: [403, "permission_denied"],
    symlink_escape: [403, "permission_denied"],
    not_a_file: [400, "invalid_input"],
    not_a_directory: [400, "invalid_input"],
    path_traversal: [400, "invalid_input"],
    absolute_path: [400, "invalid_input"],
    invalid_path: [400, "invalid_input"],
    path_too_deep: [400, "invalid_input"],
    already_exists: [409, "conflict"],
    entry_changed: [409, "conflict"],
    root_read_only: [403, "permission_denied"],
    write_failed: [500, "internal_error"],
    delete_failed: [500, "internal_error"],
    open_failed: [500, "internal_error"],
  };
  const entry = map[reason] ?? [400, "invalid_input"];
  return { status: entry[0], error: entry[1], reason };
}

function safeDownloadName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, "_") || "download";
}

function ticketFromHeaders(headers) {
  const match = /^Bearer\s+(\S+)$/i.exec(String(headers?.authorization ?? ""));
  return match ? match[1] : undefined;
}

function clientIp(headers) {
  const forwarded = String(headers?.["x-forwarded-for"] ?? "");
  const first = forwarded.split(",")[0].trim();
  return first || String(headers?.["x-real-ip"] ?? "").trim() || "unknown";
}

/**
 * Create the share-link service.
 *
 * ctx: { stateDir, storage, grants, appIdentity, users, audit, logger, config }
 */
export function createShareService({
  stateDir,
  storage,
  grants,
  appIdentity,
  users,
  audit,
  logger,
  config = {},
} = {}) {
  const sharesFile = path.join(stateDir, "shares.json");
  const maxDays =
    Number.isInteger(config.shareLinkMaxDays) && config.shareLinkMaxDays > 0
      ? config.shareLinkMaxDays
      : DEFAULT_SHARE_LINK_DAYS;
  const now = () => Date.now();

  // Tickets live in memory only: never persisted, bound to the token they
  // unlock, valid for 10 minutes.
  const tickets = new Map(); // ticket -> { tokenHash, issuedAt, expiresAt }
  // Sliding-window failure counters for unlock abuse limits.
  const failuresByToken = new Map(); // token -> timestamp[]
  const failuresByIp = new Map(); // ip -> timestamp[]

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  function isAdmin(actor) {
    return Array.isArray(actor?.permissions) && actor.permissions.includes("system.admin");
  }

  /** Subject a storage request acts as: the signed-in user, or an application
   *  the user owns, declared via x-ros-app-id. */
  function subjectFor(actor, headers) {
    const user = { type: "user", id: actor?.user };
    if (!appIdentity) return { ok: true, subject: user, user: actor?.user };
    const declared = headers?.[APP_ID_HEADER];
    if (typeof declared !== "string" || !declared) return { ok: true, subject: user, user: actor?.user };
    const app = appIdentity.get(declared);
    if (!app || app.owner !== actor?.user) return { ok: false, reason: "app_not_owned" };
    return { ok: true, subject: { type: "app", id: app.id }, user: actor?.user };
  }

  function rootOwner(rootId) {
    const root = storage.root ? storage.root(rootId) : null;
    return root ? root.owner : null;
  }

  async function loadShares() {
    try {
      const raw = await fs.readFile(sharesFile, "utf8");
      const data = JSON.parse(raw);
      return Array.isArray(data) ? data.map(normalizeShare) : [];
    } catch {
      return [];
    }
  }

  function normalizeShare(entry) {
    return {
      id: entry.id || shareId(),
      tokenHash: String(entry.tokenHash || ""),
      rootId: entry.rootId || "",
      relativePath: entry.relativePath || "",
      passwordHash: entry.passwordHash || null,
      createdAt: Number(entry.createdAt) || 0,
      expiresAt: Number(entry.expiresAt) || 0,
      createdBy: entry.createdBy || null,
    };
  }

  /** Persist shares atomically: temp file in the same directory, then rename. */
  async function saveShares(shares) {
    const temp = `${sharesFile}.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
    await fs.writeFile(temp, JSON.stringify(shares, null, 2), "utf8");
    await fs.rename(temp, sharesFile);
  }

  /** Drop expired entries, persisting only when something changed. */
  async function purgeExpired(shares) {
    const stamp = now();
    const active = shares.filter((share) => stamp <= share.expiresAt);
    if (active.length !== shares.length) {
      await saveShares(active);
    }
    return active;
  }

  function viewShare(share) {
    return {
      id: share.id,
      rootId: share.rootId,
      relativePath: share.relativePath,
      passwordProtected: !!share.passwordHash,
      createdBy: share.createdBy,
      expiresAt: new Date(share.expiresAt).toISOString(),
    };
  }

  /**
   * Authorise creating a share on rootId/relativePath for the actor.
   * Returns { ok: true, relativePath } or { ok: false, status, body }.
   */
  function authorise(actor, rootId, relativePath) {
    const canonical = canonicalisePath(relativePath ?? "");
    if (!canonical.ok) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: canonical.reason } };
    }
    const resolved = subjectFor(actor, {});
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const subject = resolved.subject;
    const decision = grants.evaluate({ subject, rootId, relativePath: canonical.relative, action: "read" });
    if (!decision.allowed && !isAdmin(actor)) {
      const status = decision.reason === "unknown_root" ? 404 : 403;
      return { ok: false, status, body: { error: "permission_denied", reason: decision.reason } };
    }
    const owner = rootOwner(rootId);
    if (!isAdmin(actor) && owner !== actor.user) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: "share_not_owner" } };
    }
    return { ok: true, relativePath: canonical.relative };
  }

  /** Create a share link. Returns { ok, status, body? }; on success body.share
   *  contains the bearer token, which is returned exactly once. */
  async function createShareLink(actor, _headers, input) {
    const user = actor?.user;
    if (!user) {
      return { ok: false, status: 401, body: { error: "unauthenticated", reason: "unauthenticated" } };
    }
    if (!isPlainObject(input)) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_input" } };
    }
    const rootId = typeof input.root === "string" ? input.root : "";
    const relativePath = typeof input.path === "string" ? input.path : "";

    const authorised = authorise(actor, rootId, relativePath);
    if (!authorised.ok) return authorised;

    const rawPassword = typeof input.password === "string" ? input.password : undefined;
    let passwordHash = null;
    if (rawPassword !== undefined) {
      if (rawPassword.length < SHARE_LINK_PASSWORD_MIN_LENGTH) {
        return refuse("share_password_too_short", 400, "invalid_input");
      }
      passwordHash = hashSharePassword(rawPassword);
    }

    let days = maxDays;
    const rawDays = input.expiresInDays;
    if (rawDays !== undefined) {
      if (!Number.isInteger(rawDays) || rawDays < 1 || rawDays > maxDays) {
        return refuse("share_expires_invalid", 400, "invalid_input");
      }
      days = rawDays;
    }

    const shares = await loadShares();
    const live = shares.filter((share) => share.createdBy === user && now() <= share.expiresAt);
    if (live.length >= MAX_SHARES_PER_USER) {
      return refuse("share_limit_reached", 409, "share_limit_reached");
    }

    const token = shareToken();
    const share = {
      id: shareId(),
      tokenHash: hashToken(token),
      rootId,
      relativePath: authorised.relativePath,
      passwordHash,
      createdAt: now(),
      expiresAt: now() + days * 24 * 60 * 60 * 1000,
      createdBy: user,
    };
    shares.push(share);
    await saveShares(shares);

    record(user, "share.create", `share:${share.id}`, "allowed", "created");
    return {
      ok: true,
      status: 200,
      body: {
        share: {
          id: share.id,
          token,
          passwordProtected: !!passwordHash,
          expiresAt: new Date(share.expiresAt).toISOString(),
        },
      },
    };
  }

  /** List the actor's live shares (all of them for an administrator). */
  async function listShares(actor) {
    const user = actor?.user;
    const shares = await purgeExpired(await loadShares());
    const visible = isAdmin(actor) ? shares : shares.filter((share) => share.createdBy === user);
    return { ok: true, status: 200, body: { shares: visible.map(viewShare) } };
  }

  /** Revoke a share by id. Owner or administrator only. */
  async function revokeShare(actor, id) {
    const user = actor?.user;
    const shares = await loadShares();
    const index = shares.findIndex((share) => share.id === id);
    if (index === -1) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "not_found" } };
    }
    const share = shares[index];
    if (!isAdmin(actor) && share.createdBy !== user) {
      record(user, "share.revoke", `share:${id}`, "denied", "share_not_owner");
      return { ok: false, status: 403, body: { error: "permission_denied", reason: "share_not_owner" } };
    }
    shares.splice(index, 1);
    await saveShares(shares);
    // Drop any still-valid tickets bound to the revoked link.
    for (const [ticket, entry] of tickets) {
      if (entry.tokenHash === share.tokenHash) tickets.delete(ticket);
    }
    record(user, "share.revoke", `share:${id}`, "allowed", "revoked");
    return { ok: true, status: 200, body: { revoked: true } };
  }

  /** Locate a share by bearer token, purging expired links on access.
   *  Returns { share } | { expired: true } | null. */
  async function locateShare(token) {
    const tokenHash = hashToken(token);
    const shares = await loadShares();
    const stamp = now();
    const planted = shares.find((candidate) => candidate.tokenHash === tokenHash);
    if (!planted) return null;
    if (stamp > planted.expiresAt) {
      // The link exists but has expired: purge every expired link, then report it
      // as gone (410) rather than unknown (404). Purge must happen after the expiry
      // check, otherwise the re-scan below would find nothing.
      await purgeExpired(shares);
      return { expired: true };
    }
    return { share: planted };
  }

  /** Public metadata for a share: never the root id or the host path. */
  async function shareInfo(share) {
    const resolved = await storage.resolve(share.rootId, share.relativePath, { mustExist: true });
    if (!resolved.ok) {
      const mapped = resolveError(resolved.reason);
      return { ok: false, status: mapped.status, body: { error: mapped.error, reason: mapped.reason } };
    }
    let stats;
    try {
      stats = await fs.stat(resolved.absolute);
    } catch {
      return { ok: false, status: 404, body: { error: "not_found", reason: "not_found" } };
    }
    return {
      ok: true,
      status: 200,
      body: {
        name: path.basename(share.relativePath) || share.relativePath,
        kind: stats.isDirectory() ? "folder" : "file",
        size: stats.size,
        passwordRequired: !!share.passwordHash,
        expiresAt: new Date(share.expiresAt).toISOString(),
      },
    };
  }

  /* Sliding-window failure bookkeeping for unlock abuse limits. */
  function windowEntries(map, key) {
    let entries = map.get(key);
    if (!entries) {
      entries = [];
      map.set(key, entries);
    }
    return entries;
  }
  function pruneWindow(entries, stamp) {
    const cutoff = stamp - RATE_WINDOW_MS;
    let index = 0;
    while (index < entries.length && entries[index] < cutoff) index += 1;
    if (index > 0) entries.splice(0, index);
    return entries;
  }
  function recordFailure(map, key, stamp) {
    return pruneWindow(windowEntries(map, key), stamp).push(stamp);
  }
  function failureCount(map, key, stamp) {
    return pruneWindow(windowEntries(map, key), stamp).length;
  }
  function retryAfterSeconds(map, key, stamp) {
    const entries = pruneWindow(windowEntries(map, key), stamp);
    if (entries.length === 0) return 1;
    return Math.max(1, Math.ceil((entries[0] + RATE_WINDOW_MS - stamp) / 1000));
  }

  /** Verify a password (or the absence of one for unprotected links) and,
   *  on success, issue a memory-only ticket bound to the token. */
  async function unlockShare(token, password, ip) {
    const tokenHash = hashToken(token);
    const located = await locateShare(token);
    if (!located) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "not_found" } };
    }
    if (located.expired) {
      return { ok: false, status: 410, body: { error: "unavailable", reason: "share_expired" } };
    }
    const share = located.share;
    const stamp = now();

    if (failureCount(failuresByToken, token, stamp) >= MAX_FAILED_PER_TOKEN) {
      record(null, "share.unlock", `share:${tokenShortId(tokenHash)}`, "denied", "share_unlock_rate_limited");
      return {
        ok: false,
        status: 429,
        body: { error: "rate_limited", reason: "share_unlock_rate_limited" },
        headers: { "Retry-After": String(retryAfterSeconds(failuresByToken, token, stamp)) },
      };
    }
    if (failureCount(failuresByIp, ip, stamp) >= MAX_FAILED_PER_IP) {
      record(null, "share.unlock", `share:${tokenShortId(tokenHash)}`, "denied", "share_unlock_rate_limited");
      return {
        ok: false,
        status: 429,
        body: { error: "rate_limited", reason: "share_unlock_rate_limited" },
        headers: { "Retry-After": String(retryAfterSeconds(failuresByIp, ip, stamp)) },
      };
    }

    if (share.passwordHash) {
      if (!verifySharePassword(password, share.passwordHash)) {
        recordFailure(failuresByToken, token, stamp);
        recordFailure(failuresByIp, ip, stamp);
        record(null, "share.unlock", `share:${tokenShortId(tokenHash)}`, "denied", "share_password_mismatch");
        return { ok: false, status: 403, body: { error: "permission_denied", reason: "share_password_mismatch" } };
      }
      failuresByToken.delete(token);
    }

    const ticket = unlockTicket();
    tickets.set(ticket, { tokenHash: share.tokenHash, issuedAt: stamp, expiresAt: stamp + TICKET_TTL_MS });
    record(null, "share.unlock", `share:${tokenShortId(tokenHash)}`, "allowed", "ticket_issued");
    return {
      ok: true,
      status: 200,
      body: {
        ticket,
        expiresAt: new Date(stamp + TICKET_TTL_MS).toISOString(),
      },
    };
  }

  /** Validate a presented ticket and bind it to a share. */
  function ticketFor(share, ticket) {
    const entry = tickets.get(ticket);
    if (!entry || entry.expiresAt <= now()) {
      tickets.delete(ticket);
      return null;
    }
    if (entry.tokenHash !== share.tokenHash) return null;
    return entry;
  }

  /** Stream the shared file's raw bytes. Always a download. */
  async function shareContent(share, ticket, headers) {
    if (!ticket) {
      return { ok: false, status: 401, body: { error: "unauthenticated", reason: "share_ticket_required" } };
    }
    if (!ticketFor(share, ticket)) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: "share_ticket_invalid" } };
    }

    const opened = await storage.openRead(share.rootId, share.relativePath);
    if (!opened.ok) {
      const mapped = resolveError(opened.reason);
      return { ok: false, status: mapped.status, body: { error: mapped.error, reason: mapped.reason } };
    }

    const size = opened.size;
    const mtimeMs = opened.mtimeMs;
    const etag = `W/"${size}-${mtimeMs}"`;
    const rawRange = String(headers.range ?? "");
    let useRange = false;
    let rangeStart = 0;
    let rangeEnd = size - 1;
    let status = 200;
    let contentRange = null;

    if (rawRange && !rawRange.includes(",")) {
      const parsed = parseRange(rawRange);
      if (parsed) {
        const unsatisfiable =
          (parsed.start !== null && parsed.start >= size) ||
          (parsed.start !== null && parsed.end !== null && parsed.start > parsed.end);
        if (unsatisfiable) {
          opened.close();
          return {
            ok: false,
            status: 416,
            body: { error: "invalid_input", reason: "range_not_satisfiable" },
            headers: { "Content-Range": `bytes */${size}`, ETag: etag },
          };
        }
        if (parsed.start !== null && parsed.end !== null) {
          rangeStart = parsed.start;
          rangeEnd = Math.min(parsed.end, size - 1);
        } else if (parsed.start !== null) {
          rangeStart = parsed.start;
          rangeEnd = size - 1;
        } else if (parsed.end !== null) {
          rangeStart = Math.max(0, size - parsed.end);
          rangeEnd = size - 1;
        }
        if (rangeStart > rangeEnd || rangeStart >= size) {
          opened.close();
          return {
            ok: false,
            status: 416,
            body: { error: "invalid_input", reason: "range_not_satisfiable" },
            headers: { "Content-Range": `bytes */${size}`, ETag: etag },
          };
        }
        useRange = true;
        status = 206;
        contentRange = `bytes ${rangeStart}-${rangeEnd}/${size}`;
      }
    }

    const safeName = safeDownloadName(path.basename(share.relativePath) || "download");
    const responseHeaders = {
      "Content-Type": "application/octet-stream",
      "Content-Length": useRange ? rangeEnd - rangeStart + 1 : size,
      "Accept-Ranges": "bytes",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
      ...(contentRange ? { "Content-Range": contentRange } : {}),
    };
    const stream = opened.stream(rangeStart, rangeEnd);
    return {
      ok: true,
      status,
      raw: true,
      body: stream,
      headers: responseHeaders,
      close: () => opened.close(),
    };
  }

  /** One-level listing of a shared folder. */
  async function shareList(share, ticket) {
    if (!ticket) {
      return { ok: false, status: 401, body: { error: "unauthenticated", reason: "share_ticket_required" } };
    }
    if (!ticketFor(share, ticket)) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: "share_ticket_invalid" } };
    }
    const listed = await storage.list(share.rootId, share.relativePath);
    if (!listed.ok) {
      const mapped = resolveError(listed.reason);
      return { ok: false, status: mapped.status, body: { error: mapped.error, reason: mapped.reason } };
    }
    return {
      ok: true,
      status: 200,
      body: {
        entries: listed.entries.map((entry) => ({
          name: entry.name,
          kind: entry.type === "directory" ? "folder" : "file",
        })),
      },
    };
  }

  return {
    createShareLink,
    listShares,
    revokeShare,
    locateShare,
    shareInfo,
    unlockShare,
    shareContent,
    shareList,
  };
}

/** Build the share-link route table. `ctx.shareLinks` is the service created
 *  by createShareService, or null when the `shareLinks` flag is off. */
export function shareRoutes(ctx = {}) {
  const service = ctx && ctx.shareLinks ? ctx.shareLinks : null;
  if (!service) return [];

  return [
    {
      method: "POST",
      path: `${API_PREFIX}/files/shares`,
      requiresSession: true,
      handler: async ({ session, body, headers }) => {
        const result = await service.createShareLink({ user: session.user, permissions: session.permissions }, headers, body);
        return json(result.body, result.status ?? 200, result.headers ? { headers: result.headers } : undefined);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/shares`,
      requiresSession: true,
      handler: async ({ session }) => {
        const result = await service.listShares({ user: session.user, permissions: session.permissions });
        return json(result.body, result.status ?? 200);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/files/shares/{id}`,
      requiresSession: true,
      handler: async ({ session, params }) => {
        const result = await service.revokeShare({ user: session.user, permissions: session.permissions }, params.id);
        return json(result.body, result.status ?? 200);
      },
    },
    {
      method: "GET",
      path: "/s/{token}",
      public: true,
      handler: async ({ params }) => {
        const located = await service.locateShare(params.token);
        if (!located) {
          return json({ error: "not_found", reason: "not_found" }, 404);
        }
        if (located.expired) {
          return json({ error: "unavailable", reason: "share_expired" }, 410);
        }
        const result = await service.shareInfo(located.share);
        if (!result.ok) return json(result.body, result.status ?? 200);
        return json(result.body, result.status ?? 200);
      },
    },
    {
      method: "POST",
      path: "/s/{token}/unlock",
      public: true,
      handler: async ({ params, body, headers }) => {
        const password = typeof body?.password === "string" ? body.password : undefined;
        const result = await service.unlockShare(params.token, password, clientIp(headers));
        return json(result.body, result.status ?? 200, result.headers ? { headers: result.headers } : undefined);
      },
    },
    {
      method: "GET",
      path: "/s/{token}/content",
      public: true,
      handler: async ({ params, headers }) => {
        const ticket = ticketFromHeaders(headers);
        if (!ticket) {
          return json({ error: "unauthenticated", reason: "share_ticket_required" }, 401);
        }
        const located = await service.locateShare(params.token);
        if (!located) {
          return json({ error: "not_found", reason: "not_found" }, 404);
        }
        if (located.expired) {
          return json({ error: "unavailable", reason: "share_expired" }, 410);
        }
        const result = await service.shareContent(located.share, ticket, headers);
        if (result.raw) return result;
        return json(result.body, result.status ?? 200, result.headers ? { headers: result.headers } : undefined);
      },
    },
    {
      method: "GET",
      path: "/s/{token}/list",
      public: true,
      handler: async ({ params, headers }) => {
        const ticket = ticketFromHeaders(headers);
        if (!ticket) {
          return json({ error: "unauthenticated", reason: "share_ticket_required" }, 401);
        }
        const located = await service.locateShare(params.token);
        if (!located) {
          return json({ error: "not_found", reason: "not_found" }, 404);
        }
        if (located.expired) {
          return json({ error: "unavailable", reason: "share_expired" }, 410);
        }
        const result = await service.shareList(located.share, ticket);
        return json(result.body, result.status ?? 200);
      },
    },
  ];
}
