/**
 * Backups, restore, and storage snapshots (Stage 6).
 *
 * A backup is a directory under `<stateDir>/backups/<id>/` holding a manifest and a
 * copy of the files of one configured storage root:
 *
 *   manifest.json   { version: 1, rootId, createdAt, files: [ { path, size, sha256 } ] }
 *   data/           one file per manifest entry, at the manifest path
 *
 * Three rules shape the module.
 *
 * The first is that a backup id is a name, not a path. Every id is matched against
 * `/^[A-Za-z0-9._-]{1,64}$/` before it is joined to the backup directory, so an id
 * can never name anything outside the backup directory.
 *
 * The second is that the manifest is untrusted on restore. A backup directory can be
 * edited by anyone who can reach the state directory, so every manifest path is
 * canonicalised again with the storage broker's own `canonicalisePath` before
 * anything is written. A single absolute path, a `..` segment, or any other path the
 * broker would refuse aborts the whole restore: a tampered manifest must not be able
 * to write outside the root, not even one file of it.
 *
 * The third is that a backup only ever holds the contents of the named storage root.
 * The credential file, the audit log, and the container state live in the state
 * directory and are never part of a backup. A root that overlaps the state directory
 * is refused outright, because copying it would copy those files.
 *
 * Symlinks are never followed and never copied. A symlink in the source root is
 * recorded in the manifest as `{ path, skipped: "symlink" }` and is not restored.
 * Empty directories are not preserved either: directories are implied by the paths
 * of the files inside them, and are recreated when a backup is restored.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { API_PREFIX, json } from "./routes.js";
import { canonicalisePath } from "./storage.js";

/** A backup id is a name: no separators, no traversal, bounded length. */
export const BACKUP_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** The manifest format this module writes and understands. */
export const MANIFEST_VERSION = 1;

/** The largest single file a backup will copy. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/** Is a candidate path inside a root path? */
function isInside(root, candidate) {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Is one path inside another, after both are resolved? */
function overlaps(one, other) {
  return isInside(one, other) || isInside(other, one);
}

/**
 * Decode bytes as UTF-8, strictly.
 *
 * Returns the text, or null when the bytes are not valid UTF-8 (a binary file).
 */
function decodeUtf8(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return null;
  }
}

/**
 * Map a service failure reason onto an HTTP status and an error code.
 */
const ROUTE_ERRORS = {
  invalid_backup_id: [400, "invalid_input"],
  invalid_manifest: [400, "invalid_input"],
  invalid_input: [400, "invalid_input"],
  unknown_root: [404, "not_found"],
  not_found: [404, "not_found"],
  already_exists: [409, "conflict"],
  root_read_only: [403, "permission_denied"],
  state_dir_overlap: [403, "permission_denied"],
  too_large: [413, "too_large"],
  not_a_directory: [400, "invalid_input"],
  is_a_directory: [400, "invalid_input"],
  not_a_file: [400, "invalid_input"],
  symlink_not_allowed: [403, "permission_denied"],
  symlink_escape: [403, "permission_denied"],
  permission_denied: [403, "permission_denied"],
  root_unavailable: [503, "unavailable"],
  parent_unavailable: [404, "not_found"],
  checksum_mismatch: [409, "conflict"],
  backup_failed: [500, "internal_error"],
  restore_failed: [500, "internal_error"],
  write_failed: [500, "internal_error"],
};

/**
 * Create the backup service.
 *
 * stateDir   the service state directory; backups live in `<stateDir>/backups`.
 * storage    the Stage 3 storage broker (`createStorage`).
 * logger     optional logger; only warnings and errors are reported.
 * now        clock, used for the creation timestamp and the backup id.
 */
export function createBackupService({ stateDir, storage, logger = null, now = () => new Date() } = {}) {
  if (typeof stateDir !== "string" || !stateDir) {
    throw new Error("A backup service needs a state directory");
  }
  if (!storage || typeof storage.list !== "function") {
    throw new Error("A backup service needs a storage broker");
  }

  const statePath = path.resolve(stateDir);
  const backupsDir = path.join(statePath, "backups");

  let counter = 0;

  function log(level, message, detail) {
    if (logger && typeof logger[level] === "function") logger[level](message, detail);
  }

  /** Is this a usable backup id? */
  function validId(id) {
    return typeof id === "string" && BACKUP_ID_PATTERN.test(id);
  }

  /** The directory of one backup. The id has already been validated. */
  function directoryOf(id) {
    return path.join(backupsDir, id);
  }

  /**
   * The directory of one backup, checked to be inside the backup directory.
   * The id pattern already guarantees this; the check is belt and braces.
   */
  function directoryFor(id) {
    if (!validId(id)) return null;
    const directory = directoryOf(id);
    const relative = path.relative(backupsDir, directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return directory;
  }

  /** The real path of a storage root, or null when it is unavailable. */
  async function realRoot(root) {
    try {
      return await fsp.realpath(root.path);
    } catch {
      return null;
    }
  }

  /**
   * Read a file inside a root as bytes.
   *
   * The broker exposes text helpers only, so the byte copy is done here, but it is
   * done the same way the broker does it: the path comes from the broker's own
   * resolution, the file is opened without following a final symlink, and the open
   * descriptor is checked against the real path of the root afterwards.
   */
  async function readBytes(root, rootReal, absolute) {
    let handle;
    try {
      handle = await fsp.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (error) {
      if (error.code === "ELOOP") return { ok: false, reason: "symlink_not_allowed" };
      if (error.code === "ENOENT") return { ok: false, reason: "not_found" };
      if (error.code === "EACCES" || error.code === "EPERM") return { ok: false, reason: "permission_denied" };
      return { ok: false, reason: "read_failed" };
    }
    try {
      const actual = await fsp.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
      if (actual === null) return { ok: false, reason: "read_failed" };
      if (!isInside(rootReal, actual)) return { ok: false, reason: "symlink_escape" };
      const stats = await handle.stat();
      if (!stats.isFile()) return { ok: false, reason: "not_a_file" };
      if (stats.size > MAX_FILE_BYTES) return { ok: false, reason: "too_large" };
      const data = await handle.readFile();
      return { ok: true, data };
    } catch {
      return { ok: false, reason: "read_failed" };
    } finally {
      await handle.close();
    }
  }

  /**
   * Write bytes into a root.
   *
   * This is the fallback for files that are not valid UTF-8, which the broker's text
   * writer cannot represent. The path still comes from the broker's resolution, and
   * the descriptor is checked against the real path of the root afterwards.
   */
  async function writeBytes(root, rootReal, absolute, data, { overwrite }) {
    let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;
    if (overwrite) flags |= fs.constants.O_TRUNC;
    else flags |= fs.constants.O_EXCL;
    let handle;
    try {
      handle = await fsp.open(absolute, flags, 0o600);
    } catch (error) {
      if (error.code === "ELOOP") return { ok: false, reason: "symlink_not_allowed" };
      if (error.code === "EEXIST") return { ok: false, reason: "already_exists" };
      if (error.code === "ENOENT") return { ok: false, reason: "parent_unavailable" };
      if (error.code === "EACCES" || error.code === "EPERM") return { ok: false, reason: "permission_denied" };
      return { ok: false, reason: "write_failed" };
    }
    try {
      const actual = await fsp.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
      if (actual === null || !isInside(rootReal, actual)) {
        return { ok: false, reason: "symlink_escape" };
      }
      await handle.writeFile(data);
      return { ok: true };
    } catch {
      return { ok: false, reason: "write_failed" };
    } finally {
      await handle.close();
    }
  }

  /**
   * Create the directories a file path needs, one level at a time.
   *
   * Each level is resolved by the broker first, so a level that is a symlink, or a
   * path that leaves the root, is refused before anything is created.
   */
  async function ensureDirectories(rootId, segments) {
    let relative = "";
    for (const segment of segments) {
      relative = relative ? `${relative}/${segment}` : segment;
      const resolved = await storage.resolve(rootId, relative, { mustExist: false });
      if (!resolved.ok) return { ok: false, reason: resolved.reason };
      try {
        await fsp.mkdir(resolved.absolute, { mode: 0o700 });
      } catch (error) {
        if (error.code !== "EEXIST") return { ok: false, reason: "write_failed" };
      }
      const stats = await fsp.lstat(resolved.absolute).catch(() => null);
      if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) {
        return { ok: false, reason: "not_a_directory" };
      }
    }
    return { ok: true };
  }

  /** Walk a root through the broker and collect the entries to copy. */
  async function collect(rootId, relative, collected) {
    const listed = await storage.list(rootId, relative);
    if (!listed.ok) return listed;
    for (const entry of listed.entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.type === "symlink") {
        // A symlink is recorded and never followed, in either direction.
        collected.push({ path: child, skipped: "symlink" });
        continue;
      }
      if (entry.type === "directory") {
        const nested = await collect(rootId, child, collected);
        if (!nested.ok) return nested;
        continue;
      }
      collected.push({ path: child });
    }
    return { ok: true };
  }

  /** Read the manifest of a backup directory. */
  async function readManifest(directory) {
    let text;
    try {
      text = await fsp.readFile(path.join(directory, "manifest.json"), "utf8");
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** The metadata of a backup, as the API reports it. */
  function metadataOf(id, manifest) {
    const files = Array.isArray(manifest.files) ? manifest.files : [];
    let fileCount = 0;
    let byteCount = 0;
    for (const entry of files) {
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.skipped === "string") continue;
      fileCount += 1;
      if (Number.isFinite(entry.size)) byteCount += entry.size;
    }
    return {
      id,
      actor: typeof manifest.actor === "string" ? manifest.actor : null,
      rootId: typeof manifest.rootId === "string" ? manifest.rootId : null,
      createdAt: typeof manifest.createdAt === "string" ? manifest.createdAt : null,
      fileCount,
      byteCount,
    };
  }

  /** A fresh backup id: a timestamp and a counter, never a path. */
  function nextId(timestamp) {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      counter += 1;
      const id = `${timestamp}-${String(counter).padStart(4, "0")}`;
      if (!validId(id)) continue;
      if (!fs.existsSync(directoryOf(id))) return id;
    }
    return null;
  }

  /** Remove a backup directory and everything in it. */
  async function removeDirectory(directory) {
    try {
      await fsp.rm(directory, { recursive: true, force: false });
      return { ok: true };
    } catch (error) {
      if (error.code === "ENOENT") return { ok: false, reason: "not_found" };
      return { ok: false, reason: "write_failed" };
    }
  }

  return {
    /** Where the backups live, for documentation and tests. */
    directory: () => backupsDir,

    /**
     * Copy the contents of one storage root into a new backup.
     */
    async backup(rootId, { actor } = {}) {
      if (typeof rootId !== "string" || !rootId) {
        return { ok: false, reason: "invalid_input" };
      }
      const root = storage.root(rootId);
      if (!root) return { ok: false, reason: "unknown_root" };

      // A root that overlaps the state directory would copy the credential file,
      // the audit log, and the container state into a backup.
      const rootReal = await realRoot(root);
      if (rootReal === null) return { ok: false, reason: "root_unavailable" };
      let stateReal = statePath;
      try {
        stateReal = await fsp.realpath(statePath);
      } catch {
        // The state directory may not exist yet; its configured path is enough.
      }
      if (overlaps(rootReal, stateReal)) {
        log("warn", "Backup refused: the root overlaps the state directory", { rootId });
        return { ok: false, reason: "state_dir_overlap" };
      }

      const collected = [];
      const listed = await collect(rootId, "", collected);
      if (!listed.ok) return { ok: false, reason: listed.reason };

      const createdAt = new Date(now()).toISOString();
      const timestamp = createdAt.replace(/[^0-9A-Za-z]/g, "");
      const id = nextId(timestamp);
      if (!id) return { ok: false, reason: "backup_failed" };

      await fsp.mkdir(backupsDir, { recursive: true, mode: 0o700 });
      const directory = directoryOf(id);
      const dataDir = path.join(directory, "data");
      try {
        await fsp.mkdir(directory, { mode: 0o700 });
        await fsp.chmod(directory, 0o700);
        await fsp.mkdir(dataDir, { mode: 0o700 });
        await fsp.chmod(dataDir, 0o700);
      } catch (error) {
        await removeDirectory(directory);
        return { ok: false, reason: "backup_failed" };
      }

      const files = [];
      let fileCount = 0;
      let byteCount = 0;
      try {
        for (const item of collected) {
          if (item.skipped) {
            files.push({ path: item.path, skipped: item.skipped });
            continue;
          }
          const canonical = canonicalisePath(item.path);
          if (!canonical.ok || !canonical.relative) {
            await removeDirectory(directory);
            return { ok: false, reason: "invalid_path" };
          }
          const resolved = await storage.resolve(rootId, item.path);
          if (!resolved.ok) {
            await removeDirectory(directory);
            return { ok: false, reason: resolved.reason };
          }
          const read = await readBytes(root, rootReal, resolved.absolute);
          if (!read.ok) {
            await removeDirectory(directory);
            log("warn", "Backup failed while reading a file", { rootId, path: item.path, reason: read.reason });
            return { ok: false, reason: read.reason };
          }
          const target = path.join(dataDir, ...canonical.segments);
          await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          await fsp.writeFile(target, read.data, { mode: 0o600 });
          await fsp.chmod(target, 0o600);
          files.push({
            path: canonical.relative,
            size: read.data.length,
            sha256: sha256(read.data),
          });
          fileCount += 1;
          byteCount += read.data.length;
        }
        files.sort((left, right) => left.path.localeCompare(right.path));
        const manifest = { version: MANIFEST_VERSION, rootId, createdAt, actor, files };
        const manifestPath = path.join(directory, "manifest.json");
        await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
        await fsp.chmod(manifestPath, 0o600);
      } catch (error) {
        await removeDirectory(directory);
        log("error", "Backup failed", { rootId, reason: error?.message ?? "unknown" });
        return { ok: false, reason: "backup_failed" };
      }

      return {
        ok: true,
        backup: {
          id,
          rootId,
          createdAt,
          fileCount,
          byteCount,
          manifest: { version: MANIFEST_VERSION, rootId, createdAt, files },
        },
      };
    },

    /**
     * Restore a backup into its storage root.
     *
     * The manifest is validated as a whole before anything is written, so a manifest
     * that names one bad path restores nothing at all.
     */
    async restore(backupId, { actor, overwrite = false } = {}) {
      const directory = directoryFor(backupId);
      if (!directory) return { ok: false, reason: "invalid_backup_id" };
      const manifest = await readManifest(directory);
      if (!manifest) return { ok: false, reason: "not_found" };
      if (manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.files)) {
        return { ok: false, reason: "invalid_manifest" };
      }

      const rootId = typeof manifest.rootId === "string" ? manifest.rootId : "";
      const root = storage.root(rootId);
      if (!root) return { ok: false, reason: "unknown_root" };
      const rootReal = await realRoot(root);
      if (rootReal === null) return { ok: false, reason: "root_unavailable" };

      // Validate every path in the manifest before writing anything.
      const plan = [];
      for (const entry of manifest.files) {
        if (!entry || typeof entry !== "object" || typeof entry.path !== "string") {
          return { ok: false, reason: "invalid_manifest" };
        }
        const canonical = canonicalisePath(entry.path);
        if (!canonical.ok || !canonical.relative) {
          return { ok: false, reason: "invalid_manifest" };
        }
        if (typeof entry.skipped === "string") {
          // A symlink is never restored.
          plan.push({ path: canonical.relative, skip: true });
          continue;
        }
        plan.push({
          path: canonical.relative,
          segments: canonical.segments,
          skip: false,
          sha256: typeof entry.sha256 === "string" ? entry.sha256 : null,
          size: Number.isFinite(entry.size) ? entry.size : null,
        });
      }

      // A read-only root refuses the restore, with the broker's own reason.
      if (root.readOnly) return { ok: false, reason: "root_read_only" };

      const dataDir = path.join(directory, "data");
      let fileCount = 0;
      let byteCount = 0;
      const skipped = [];

      // Nothing is written until every target has been looked at, so a refusal
      // leaves the root exactly as it was.
      if (!overwrite) {
        for (const item of plan) {
          if (item.skip) continue;
          const resolved = await storage.resolve(rootId, item.path, { mustExist: false });
          if (!resolved.ok) {
            // A parent directory that does not exist yet means the file cannot
            // exist either.
            if (resolved.reason === "parent_unavailable" || resolved.reason === "not_found") continue;
            return { ok: false, reason: resolved.reason };
          }
          const stats = await fsp.lstat(resolved.absolute).catch(() => null);
          if (stats) return { ok: false, reason: "already_exists" };
        }
      }

      for (const item of plan) {
        if (item.skip) {
          skipped.push(item.path);
          continue;
        }
        // The directories a file needs are created before the file is written.
        const made = await ensureDirectories(rootId, item.segments.slice(0, -1));
        if (!made.ok) return { ok: false, reason: made.reason };

        const source = path.join(dataDir, ...item.segments);
        let data;
        try {
          data = await fsp.readFile(source);
        } catch {
          return { ok: false, reason: "not_found" };
        }
        if (item.sha256 && sha256(data) !== item.sha256) {
          return { ok: false, reason: "checksum_mismatch" };
        }

        const text = decodeUtf8(data);
        if (text !== null) {
          // Text goes through the broker, so the root's own rules apply to it.
          const written = await storage.writeText(rootId, item.path, text, {
            createOnly: !overwrite,
          });
          if (!written.ok) return { ok: false, reason: written.reason };
        } else {
          const resolved = await storage.resolve(rootId, item.path, { mustExist: false });
          if (!resolved.ok) return { ok: false, reason: resolved.reason };
          const written = await writeBytes(root, rootReal, resolved.absolute, data, { overwrite });
          if (!written.ok) return { ok: false, reason: written.reason };
        }
        fileCount += 1;
        byteCount += data.length;
      }

      return {
        ok: true,
        restored: {
          id: backupId,
          rootId,
          fileCount,
          byteCount,
          skipped,
        },
      };
    },

    /**
     * The backups that exist, newest first.
     *
     * The list is read from the backup directory itself, so a backup that was copied
     * in by hand still appears.
     */
    list({ actor = null, isAdmin = false } = {}) {
      let entries;
      try {
        entries = fs.readdirSync(backupsDir, { withFileTypes: true });
      } catch {
        return [];
      }
      const backups = [];
      const filterByActor = actor !== null;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (!validId(entry.name)) continue;
        let manifest;
        try {
          manifest = JSON.parse(
            fs.readFileSync(path.join(backupsDir, entry.name, "manifest.json"), "utf8"),
          );
        } catch {
          continue;
        }
        if (!manifest || typeof manifest !== "object") continue;
        // Non-administrators only see backups they created, when an actor is named.
        // Called with no arguments, every backup is listed (backward compatible).
        if (!isAdmin && filterByActor && manifest.actor !== actor) continue;
        backups.push(metadataOf(entry.name, manifest));
      }
      backups.sort((left, right) => {
        const byTime = String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? ""));
        if (byTime !== 0) return byTime;
        return left.id.localeCompare(right.id);
      });
      return backups;
    },

    /** The metadata of one backup, or null. */
    get(id, { actor = null, isAdmin = false } = {}) {
      const directory = directoryFor(id);
      if (!directory) return null;
      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
      } catch {
        return null;
      }
      if (!manifest || typeof manifest !== "object") return null;
      // Non-administrators only see backups they created, when an actor is named.
      if (!isAdmin && actor !== null && manifest.actor !== actor) return null;
      return metadataOf(id, manifest);
    },

    /** Remove one backup. */
    async remove(id, { actor } = {}) {
      const directory = directoryFor(id);
      if (!directory) return { ok: false, reason: "invalid_backup_id" };
      const removed = await removeDirectory(directory);
      if (!removed.ok) return { ok: false, reason: removed.reason };
      return { ok: true };
    },

    /**
     * Check a backup against its own manifest.
     *
     * Every copied file is read back and hashed. A file that is missing, that has
     * changed, or that has the wrong size is reported.
     */
    async verify(id) {
      const directory = directoryFor(id);
      if (!directory) return { ok: false, reason: "invalid_backup_id" };
      const manifest = await readManifest(directory);
      if (!manifest) return { ok: false, reason: "not_found" };
      if (manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.files)) {
        return { ok: false, reason: "invalid_manifest" };
      }
      const dataDir = path.join(directory, "data");
      const problems = [];
      let checked = 0;
      for (const entry of manifest.files) {
        if (!entry || typeof entry !== "object" || typeof entry.path !== "string") {
          problems.push({ path: null, reason: "invalid_manifest" });
          continue;
        }
        const canonical = canonicalisePath(entry.path);
        if (!canonical.ok || !canonical.relative) {
          problems.push({ path: entry.path, reason: "invalid_path" });
          continue;
        }
        if (typeof entry.skipped === "string") {
          // A skipped entry must not have a file of its own in the backup.
          const unexpected = path.join(dataDir, ...canonical.segments);
          if (fs.existsSync(unexpected)) {
            problems.push({ path: canonical.relative, reason: "unexpected_file" });
          }
          continue;
        }
        let data;
        try {
          data = await fsp.readFile(path.join(dataDir, ...canonical.segments));
        } catch {
          problems.push({ path: canonical.relative, reason: "missing_file" });
          continue;
        }
        checked += 1;
        if (Number.isFinite(entry.size) && data.length !== entry.size) {
          problems.push({ path: canonical.relative, reason: "size_mismatch" });
          continue;
        }
        if (typeof entry.sha256 === "string" && sha256(data) !== entry.sha256) {
          problems.push({ path: canonical.relative, reason: "checksum_mismatch" });
        }
      }
      if (problems.length > 0) return { ok: true, valid: false, problems, checked };
      return { ok: true, valid: true, checked };
    },
  };
}

/**
 * Build the backup routes.
 *
 * ctx: { backups, audit?, logger? }
 *
 * Every route needs the `backups.manage` permission. A handler returns
 * `{ status, body }` through the shared `json` helper, and no response carries an
 * absolute host path.
 */
export function backupRoutes(ctx) {
  const service = ctx?.backups ?? ctx?.backupService ?? ctx?.service;
  if (!service) throw new Error("The backup routes need a backup service");
  const audit = ctx?.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  function failure(reason) {
    const [status, code] = ROUTE_ERRORS[reason] ?? [400, "invalid_input"];
    return json({ error: code, reason }, status);
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/backups`,
      permission: "backups.manage",
      handler: ({ session }) => {
        const isAdmin =
          session && Array.isArray(session.permissions)
            ? session.permissions.includes("system.admin")
            : false;
        return json({
          backups: service.list({ actor: session ? session.user : null, isAdmin }),
        });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/backups`,
      permission: "backups.manage",
      handler: async ({ session, body }) => {
        const rootId = typeof body?.rootId === "string" ? body.rootId : "";
        if (!rootId) return failure("invalid_input");
        const result = await service.backup(rootId, { actor: session.user });
        if (!result.ok) return failure(result.reason);
        record(session.user, "backup.create", `backup:${result.backup.id}`, "allowed", "root_copied");
        return json({ backup: result.backup }, 201);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/backups/{id}`,
      permission: "backups.manage",
      handler: async ({ session, params }) => {
        const isAdmin =
          session && Array.isArray(session.permissions)
            ? session.permissions.includes("system.admin")
            : false;
        const backup = await service.get(params.id, {
          actor: session ? session.user : null,
          isAdmin,
        });
        if (!backup) return failure("not_found");
        return json({ backup });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/backups/{id}/restore`,
      permission: "backups.manage",
      handler: async ({ session, params, body }) => {
        const overwrite = body?.overwrite === true;
        const result = await service.restore(params.id, {
          actor: session.user,
          overwrite,
        });
        if (!result.ok) return failure(result.reason);
        record(session.user, "backup.restore", `backup:${params.id}`, "allowed", "restored");
        return json({ restored: result.restored });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/backups/{id}/verify`,
      permission: "backups.manage",
      handler: async ({ params }) => {
        const result = await service.verify(params.id);
        if (!result.ok) return failure(result.reason);
        return json({
          id: params.id,
          valid: result.valid,
          checked: result.checked,
          problems: result.problems ?? [],
        });
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/backups/{id}`,
      permission: "backups.manage",
      handler: async ({ session, params }) => {
        const result = await service.remove(params.id, { actor: session.user });
        if (!result.ok) return failure(result.reason);
        record(session.user, "backup.remove", `backup:${params.id}`, "allowed", "client_request");
        return json({ removed: true, id: params.id });
      },
    },
  ];
}
