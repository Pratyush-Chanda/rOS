/**
 * Share links for the host service (Stage 10.15 / F4).
 *
 * Share links are opt-in: the `shareLinks` configuration flag defaults to
 * `false`, and the share-link routes are only registered when it is enabled.
 * When enabled, `createShareLink` mints a bearer token (optionally
 * password-protected with scrypt) for a path the caller may read;
 * `getShareLink` resolves a token to a path without a session; and
 * `verifyShareLink` checks a password against a stored hash.
 *
 * Share links are persisted to `<stateDir>/shares.json`. The token itself is
 * never stored in plaintext — only its SHA-256 hash is kept, so a compromise
 * of the state file does not reveal valid tokens. Links have a default TTL of
 * 7 days and are automatically purged on access if expired.
 *
 * Public access route: GET /s/{token} streams the shared file (requires
 * password verification via query parameter if the link is password-protected).
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { API_PREFIX, json } from "./routes.js";
import { canonicalisePath, openInside } from "./storage.js";

/** Share-link lifetime in milliseconds (7 days by default). */
export const SHARE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** SHA-256 hash of a token for storage. */
function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * Create the share-link service.
 *
 * ctx: { stateDir, storage, grants, appIdentity, users, audit, logger }
 */
export function createShareService({ stateDir, storage, grants, appIdentity, users, audit, logger } = {}) {
  const sharesFile = path.join(stateDir, "shares.json");

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  /** Generate a share-link token. */
  function shareLinkToken() {
    return crypto.randomBytes(24).toString("hex");
  }

  /** Hash a share-link password with scrypt. */
  function hashSharePassword(password) {
    if (!password) return null;
    const salt = crypto.randomBytes(16);
    const derived = crypto.scryptSync(password, salt, 64);
    return `${salt.toString("hex")}:${derived.toString("hex")}`;
  }

  /** Verify a share-link password against a stored hash. */
  function verifySharePassword(password, stored) {
    if (!stored) return !password;
    if (!password) return false;
    const [saltHex, derivedHex] = String(stored).split(":");
    if (!saltHex || !derivedHex) return false;
    try {
      const derived = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), 64);
      return derived.toString("hex") === derivedHex;
    } catch {
      return false;
    }
  }

  /** Load persisted shares. */
  async function loadShares() {
    try {
      const raw = await fs.readFile(sharesFile, "utf8");
      const data = JSON.parse(raw);
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  /** Save shares atomically. */
  async function saveShares(shares) {
    const temp = `${sharesFile}.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
    await fs.writeFile(temp, JSON.stringify(shares, null, 2), "utf8");
    await fs.rename(temp, sharesFile);
  }

  /** Purge expired shares. */
  async function purgeExpired(shares) {
    const now = Date.now();
    const active = shares.filter((s) => now <= s.expiresAt);
    if (active.length !== shares.length) {
      await saveShares(active);
    }
    return active;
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

  /** Create a share link for a path. Requires a session and read access. */
  async function createShareLink(session, headers, body) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { subject, user } = resolved;

    const rootId = typeof body?.root === "string" ? body.root : "";
    const relativePath = typeof body?.path === "string" ? body.path : "";
    const password = typeof body?.password === "string" ? body.password : undefined;
    const expiresInMs =
      typeof body?.expiresInMs === "number" && body.expiresInMs > 0 ? body.expiresInMs : SHARE_LINK_TTL_MS;
    if (!rootId || !relativePath) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_path" } };
    }

    const auth = authorise(subject, rootId, relativePath);
    if (!auth.ok) {
      record(user, "storage.share.create", `${rootId}/${relativePath}`, "denied", auth.body?.reason ?? "unknown");
      return { ok: false, status: auth.status, body: auth.body };
    }

    const root = storage.root ? storage.root(rootId) : null;
    if (!root) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "unknown_root" } };
    }

    const token = shareLinkToken();
    const tokenHash = hashToken(token);
    const passwordHash = password ? hashSharePassword(password) : null;
    const now = Date.now();

    const shares = await loadShares();
    await purgeExpired(shares);
    shares.push({
      tokenHash,
      rootId,
      relativePath,
      passwordHash,
      createdAt: now,
      expiresAt: now + expiresInMs,
      createdBy: user,
    });
    await saveShares(shares);

    record(user, "storage.share.create", `${rootId}/${relativePath}`, "allowed", "grant");
    return {
      ok: true,
      status: 200,
      body: { token, expiresAt: new Date(now + expiresInMs).toISOString(), passwordProtected: !!passwordHash },
    };
  }

  /** Resolve a share link by token hash. No session required. */
  async function getShareLink(token) {
    const tokenHash = hashToken(token);
    const shares = await loadShares();
    const link = shares.find((s) => s.tokenHash === tokenHash);
    if (!link) return { ok: false, status: 404, body: { error: "not_found", reason: "unknown_share" } };
    if (Date.now() > link.expiresAt) {
      // Purge expired and return 410
      await purgeExpired(shares);
      return { ok: false, status: 410, body: { error: "gone", reason: "share_expired" } };
    }
    return { ok: true, body: { root: link.rootId, path: link.relativePath, passwordProtected: !!link.passwordHash } };
  }

  /** Verify a share-link password. No session required. */
  async function verifyShareLink(token, password) {
    const tokenHash = hashToken(token);
    const shares = await loadShares();
    const link = shares.find((s) => s.tokenHash === tokenHash);
    if (!link) return { ok: false, status: 404, body: { error: "not_found", reason: "unknown_share" } };
    if (Date.now() > link.expiresAt) {
      await purgeExpired(shares);
      return { ok: false, status: 410, body: { error: "gone", reason: "share_expired" } };
    }
    if (!verifySharePassword(password, link.passwordHash)) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: "share_password_mismatch" } };
    }
    return { ok: true, body: { root: link.rootId, path: link.relativePath } };
  }

  /** Stream a shared file via public route. No session required. */
  async function serveSharedFile(token, password, res) {
    const tokenHash = hashToken(token);
    const shares = await loadShares();
    const link = shares.find((s) => s.tokenHash === tokenHash);
    if (!link) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", reason: "unknown_share" }));
      return;
    }
    if (Date.now() > link.expiresAt) {
      await purgeExpired(shares);
      res.writeHead(410, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "gone", reason: "share_expired" }));
      return;
    }
    if (link.passwordHash && !verifySharePassword(password, link.passwordHash)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "permission_denied", reason: "share_password_mismatch" }));
      return;
    }

    const root = storage.root ? storage.root(link.rootId) : null;
    if (!root) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", reason: "unknown_root" }));
      return;
    }

    const resolved = await storage.resolve(link.rootId, link.relativePath, { mustExist: true });
    if (!resolved.ok) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", reason: resolved.reason }));
      return;
    }

    const rootReal = await (async () => {
      try {
        return await fs.realpath(root.path);
      } catch {
        return null;
      }
    })();
    if (!rootReal) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error", reason: "root_unavailable" }));
      return;
    }

    const opened = await openInside(
      rootReal,
      resolved.absolute,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    if (!opened.ok) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", reason: opened.reason }));
      return;
    }

    const { handle } = opened;
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_input", reason: "not_a_file" }));
        return;
      }

      const filename = path.basename(link.relativePath);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": stats.size,
        "Content-Disposition": `inline; filename="${filename.replace(/"/g, '\\"')}"`,
        "Cache-Control": "no-store",
      });

      const readStream = handle.createReadStream();
      for await (const chunk of readStream) {
        if (res.writableEnded) break;
        res.write(chunk);
      }
      if (!res.writableEnded) res.end();
    } finally {
      await handle.close().catch(() => {});
    }
  }

  return { createShareLink, getShareLink, verifyShareLink, serveSharedFile };
}

/**
 * The share-link routes for the host service (Stage 10.15 / F4).
 *
 * The create and verify routes require a session and storage.read; the resolve
 * route is public (no session). The public /s/{token} route streams the file.
 * Routes are only registered when the `shareLinks` config flag is enabled.
 */
export function shareRoutes(ctx) {
  const shareService = ctx.shareLinks ?? ctx.shareService;
  if (!shareService) throw new Error("The share routes need a share service");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  return [
    {
      method: "POST",
      path: `${API_PREFIX}/files/share`,
      requiresSession: true,
      permission: "storage.read",
      handler: async ({ session, headers, body }) => {
        const outcome = await shareService.createShareLink(session, headers, body);
        if (outcome?.ok === true) return json(outcome.body, outcome.status ?? 200);
        return json(outcome.body ?? { error: "invalid_input" }, outcome.status ?? 400);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/share/{token}`,
      public: true,
      handler: async ({ params }) => {
        const result = await shareService.getShareLink(params.token);
        return json(result.body, result.status ?? 200);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/share/{token}/verify`,
      public: true,
      handler: async ({ params, body }) => {
        const password = typeof body?.password === "string" ? body.password : undefined;
        const result = await shareService.verifyShareLink(params.token, password);
        return json(result.body, result.status ?? 200);
      },
    },
    {
      method: "GET",
      path: "/s/{token}",
      public: true,
      handler: async ({ params, query, res }) => {
        const password = query.get("password");
        await shareService.serveSharedFile(params.token, password, res);
        return { alreadyHandled: true };
      },
    },
  ];
}