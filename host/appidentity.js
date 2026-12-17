/**
 * Application identity registry (Stage 3 scope).
 *
 * An application may only act on the host if the service knows its identity. The
 * registry is deliberately small: it records which application ids exist and who owns
 * them. The full application manager (manifests, catalogue, lifecycle) is Stage 4 work
 * and will replace this file's storage format.
 *
 * A request declares its application with the `x-ros-app-id` header. The header is
 * untrusted input: an id that is unknown, or that is owned by a different user, makes
 * the request fail rather than falling back to the user's own permissions.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Create the registry.
 */
export function createAppIdentityRegistry({ stateDir, logger = null, now = () => new Date() } = {}) {
  const file = path.join(stateDir, "apps.json");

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
      logger?.error("Application registry is not valid JSON; starting from an empty registry", { file });
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPlainObject);
  }

  function save(entries) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort.
    }
  }

  /** Register an application identity. Returns { ok: true, app } or { ok: false, reason }. */
  function register({ id, owner, label = null }) {
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
      return { ok: false, reason: "invalid_app_id" };
    }
    if (typeof owner !== "string" || !owner) return { ok: false, reason: "invalid_owner" };
    const entries = load();
    if (entries.some((entry) => entry.id === id)) return { ok: false, reason: "already_registered" };
    const app = {
      id,
      owner,
      label: typeof label === "string" && label ? label : id,
      registeredAt: now().toISOString(),
    };
    entries.push(app);
    save(entries);
    return { ok: true, app };
  }

  /** Remove an application identity. */
  function unregister({ id }) {
    const entries = load();
    const index = entries.findIndex((entry) => entry.id === id);
    if (index === -1) return { ok: false, reason: "not_found" };
    const [removed] = entries.splice(index, 1);
    save(entries);
    return { ok: true, app: removed };
  }

  /** All registered applications. */
  function list() {
    return load();
  }

  /** Look up an application identity. */
  function get(id) {
    if (typeof id !== "string" || !id) return null;
    return load().find((entry) => entry.id === id) ?? null;
  }

  return { register, unregister, list, get, file };
}

export const APP_ID_HEADER = "x-ros-app-id";
