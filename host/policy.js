/**
 * Permission evaluation for the host service.
 *
 * The policy is default deny: a route without a declared permission is unreachable,
 * and a permission that is not granted is refused with a recorded reason.
 */

export const PERMISSIONS = Object.freeze([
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
  "users.manage",
  "system.admin",
  // Stage 6. Each one is a separate capability so that a role can hold the
  // operation it needs without also holding the others.
  "backups.manage",
  "repository.manage",
  "tasks.manage",
  "remote.manage",
  "devices.manage",
  "updates.manage",
  "platform.manage",
]);

export const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Decide whether a session may perform an operation.
 * Returns { allowed, reason, permission }.
 */
export function evaluatePermission(session, permission) {
  if (!permission) {
    return { allowed: false, reason: "no_permission_declared", permission: null };
  }
  if (!PERMISSIONS.includes(permission)) {
    return { allowed: false, reason: "unknown_permission", permission };
  }
  if (!session) {
    return { allowed: false, reason: "unauthenticated", permission };
  }
  if (!Array.isArray(session.permissions) || !session.permissions.includes(permission)) {
    return { allowed: false, reason: "permission_not_granted", permission };
  }
  return { allowed: true, reason: "granted", permission };
}

/**
 * Simple fixed-window rate limiter keyed by session id (or by remote address when
 * there is no session).
 */
export function createRateLimiter({ limitPerMinute = 120, now = () => Date.now() } = {}) {
  const windows = new Map();
  return {
    check(key) {
      const nowMs = now();
      const windowStart = Math.floor(nowMs / 60000) * 60000;
      const entry = windows.get(key);
      if (!entry || entry.windowStart !== windowStart) {
        windows.set(key, { windowStart, count: 1 });
        return { allowed: true, remaining: limitPerMinute - 1 };
      }
      entry.count += 1;
      if (entry.count > limitPerMinute) {
        return { allowed: false, remaining: 0 };
      }
      return { allowed: true, remaining: limitPerMinute - entry.count };
    },
    clear() {
      windows.clear();
    },
  };
}
