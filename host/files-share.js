/**
 * Share links for the host service (Stage 10.15 / F4).
 *
 * Share links are opt-in: the `shareLinks` configuration flag defaults to
 * `false`, and the share-link routes are only registered when it is enabled.
 * When enabled, `createShareLink` mints a bearer token (optionally
 * password-protected with scrypt) for a path the caller may read;
 * `getShareLink` resolves a token to a path without a session; and
 * `verifyShareLink` checks a password against a stored hash. Links live in
 * memory only and do not survive a service restart.
 *
 * The `shareLinks` flag is read from the top-level config (`config.shareLinks`).
 */

import crypto from "node:crypto";

import { API_PREFIX, json } from "./routes.js";
import { canonicalisePath } from "./storage.js";

/** Share-link lifetime in milliseconds (7 days by default). */
export const SHARE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Share links, keyed by token (in memory; not persisted across restarts). */
const shareLinks = new Map();

/**
 * Create the share-link service.
 *
 * ctx: { storage, grants, appIdentity, users, audit, logger }
 */
export function createShareService({ storage, grants, appIdentity, users, audit, logger } = {}) {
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
    const passwordHash = password ? hashSharePassword(password) : null;
    const now = Date.now();
    shareLinks.set(token, {
      rootId,
      relativePath,
      passwordHash,
      createdAt: now,
      expiresAt: now + expiresInMs,
      createdBy: user,
    });
    record(user, "storage.share.create", `${rootId}/${relativePath}`, "allowed", "grant");
    return {
      ok: true,
      status: 200,
      body: { token, expiresAt: new Date(now + expiresInMs).toISOString(), passwordProtected: !!passwordHash },
    };
  }

  /** Resolve a share link to a path. No session required. */
  function getShareLink(token) {
    const link = shareLinks.get(token);
    if (!link) return { ok: false, response: json({ error: "not_found", reason: "unknown_share" }, 404) };
    if (Date.now() > link.expiresAt) {
      shareLinks.delete(token);
      return { ok: false, response: json({ error: "gone", reason: "share_expired" }, 410) };
    }
    return { ok: true, body: { root: link.rootId, path: link.relativePath, passwordProtected: !!link.passwordHash } };
  }

  /** Verify a share-link password. No session required. */
  function verifyShareLink(token, password) {
    const link = shareLinks.get(token);
    if (!link) return { ok: false, response: json({ error: "not_found", reason: "unknown_share" }, 404) };
    if (Date.now() > link.expiresAt) {
      shareLinks.delete(token);
      return { ok: false, response: json({ error: "gone", reason: "share_expired" }, 410) };
    }
    if (!verifySharePassword(password, link.passwordHash)) {
      return { ok: false, response: json({ error: "permission_denied", reason: "share_password_mismatch" }, 403) };
    }
    return { ok: true, body: { root: link.rootId, path: link.relativePath } };
  }

  return { createShareLink, getShareLink, verifyShareLink };
}

/**
 * The share-link routes for the host service (Stage 10.15 / F4).
 *
 * The create and verify routes require a session and storage.read; the resolve
 * route is public (no session). Routes are only registered when the
 * `shareLinks` config flag is enabled.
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
        if (!result.ok) return result.response;
        return json(result.body);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/share/{token}/verify`,
      public: true,
      handler: async ({ params, body }) => {
        const password = typeof body?.password === "string" ? body.password : undefined;
        const result = await shareService.verifyShareLink(params.token, password);
        if (!result.ok) return result.response;
        return json(result.body);
      },
    },
  ];
}
