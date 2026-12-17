/**
 * Authentication, sessions, CSRF, and origin checks for the host service.
 *
 * The service never accepts a host command, and the session credential is only ever
 * carried in an HttpOnly cookie. Page scripts cannot read it.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SESSION_COOKIE = "ros_session";
export const CSRF_HEADER = "x-csrf-token";

/** Hash a password with scrypt. Returns hex salt and hash. */
export function hashPassword(password, salt = crypto.randomBytes(16)) {
  const saltHex = salt.toString("hex");
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
  return { salt: saltHex, hash };
}

/** Verify a password against a stored salt/hash pair in constant time. */
export function verifyPassword(password, saltHex, hashHex) {
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    const actual = crypto.scryptSync(password, salt, expected.length, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/**
 * Create the credentials file if it is missing.
 * Returns { path, created, users }. A generated bootstrap password is returned only
 * when the file was created, and is printed once by the caller.
 */
export function ensureCredentialsFile(stateDir, { users = null, logger = null } = {}) {
  const file = path.join(stateDir, "credentials.json");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(stateDir, 0o700);
  } catch {
    // Best effort: the directory was created with mode 0700 above.
  }
  if (fs.existsSync(file)) {
    return { path: file, created: false, users: null };
  }
  const password = crypto.randomBytes(12).toString("base64url");
  const { salt, hash } = hashPassword(password);
  const record = {
    users: users ?? [
      {
        name: "admin",
        salt,
        passwordHash: hash,
        permissions: [
          "host.info.read",
          "host.logs.read",
          "storage.read",
          "storage.list",
          "storage.write",
          "grants.read",
          "grants.write",
          "apps.read",
          "apps.manage",
          "apps.launch",
          "system.admin",
        ],
      },
    ],
  };
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  logger?.warn("Created bootstrap credentials file", { file });
  return { path: file, created: true, users: record.users, password: users ? null : password };
}

/** Read the credentials file. */
export function readCredentials(stateDir) {
  const file = path.join(stateDir, "credentials.json");
  const text = fs.readFileSync(file, "utf8");
  const parsed = JSON.parse(text);
  if (!parsed || !Array.isArray(parsed.users)) {
    throw new Error(`Credentials file ${file} must contain a "users" array`);
  }
  return parsed.users;
}

export function findUser(users, name) {
  if (typeof name !== "string" || !name) return null;
  return users.find((user) => user.name === name) ?? null;
}

/**
 * In-memory session store. Sessions are not an authorisation grant: the permissions
 * recorded on a session are the permissions of the authenticated user at the time the
 * session was created.
 */
export function createSessionStore({ lifetimeSeconds = 3600, idleTimeoutSeconds = 900, maxPerUser = 32, now = () => Date.now() } = {}) {
  const sessions = new Map();

  function purge(nowMs = now()) {
    for (const [id, session] of sessions) {
      if (session.expiresAt <= nowMs || nowMs - session.lastSeenAt >= idleTimeoutSeconds * 1000) {
        sessions.delete(id);
      }
    }
  }

  function create(user, permissions) {
    purge();
    const active = [...sessions.values()].filter((session) => session.user === user);
    if (active.length >= maxPerUser) {
      return { error: "conflict" };
    }
    const createdAt = now();
    const session = {
      id: crypto.randomUUID(),
      csrfToken: crypto.randomBytes(32).toString("hex"),
      user,
      permissions: [...permissions],
      createdAt,
      lastSeenAt: createdAt,
      expiresAt: createdAt + lifetimeSeconds * 1000,
    };
    sessions.set(session.id, session);
    return { session };
  }

  function get(id) {
    if (!id) return null;
    const session = sessions.get(id);
    if (!session) return null;
    const nowMs = now();
    if (session.expiresAt <= nowMs || nowMs - session.lastSeenAt >= idleTimeoutSeconds * 1000) {
      sessions.delete(id);
      return null;
    }
    session.lastSeenAt = nowMs;
    return session;
  }

  function revoke(id) {
    return sessions.delete(id);
  }

  return {
    create,
    get,
    revoke,
    purge,
    count: () => sessions.size,
    listForUser: (user) => [...sessions.values()].filter((session) => session.user === user),
  };
}

/** Parse a Cookie header into a plain object. */
export function parseCookies(header) {
  const cookies = {};
  if (typeof header !== "string") return cookies;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) cookies[key] = decodeURIComponent(value);
  }
  return cookies;
}

/** Build the Set-Cookie header value for a session id. */
export function buildSessionCookie(sessionId, { maxAgeSeconds = 3600, secure = false } = {}) {
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

/** Build the Set-Cookie header value that clears the session cookie. */
export function buildClearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/**
 * Check a request Origin against the allowlist.
 * A missing origin is rejected for state-changing requests; read-only requests from
 * non-browser clients (no Origin) are allowed but still require a session.
 */
export function checkOrigin(origin, allowedOrigins, { requireOrigin = false } = {}) {
  if (!origin) {
    return { ok: !requireOrigin, code: "origin_rejected", reason: "missing_origin" };
  }
  if (!allowedOrigins.includes(origin)) {
    return { ok: false, code: "origin_rejected", reason: "origin_not_allowed" };
  }
  return { ok: true };
}

/** Compare a supplied CSRF token with the session token in constant time. */
export function checkCsrf(session, providedToken) {
  if (!session) return { ok: false, reason: "no_session" };
  if (typeof providedToken !== "string" || providedToken.length === 0) {
    return { ok: false, reason: "missing_csrf_token" };
  }
  const expected = Buffer.from(session.csrfToken, "hex");
  let provided;
  try {
    provided = Buffer.from(providedToken, "hex");
  } catch {
    return { ok: false, reason: "malformed_csrf_token" };
  }
  if (expected.length !== provided.length) return { ok: false, reason: "csrf_mismatch" };
  if (!crypto.timingSafeEqual(expected, provided)) return { ok: false, reason: "csrf_mismatch" };
  return { ok: true };
}
