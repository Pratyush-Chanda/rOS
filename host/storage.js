/**
 * Storage broker for the host service.
 *
 * The broker only serves paths inside explicitly configured roots. Every path is
 * canonicalised before use, and containment is checked against the *real* path of the
 * root so that a symlink cannot be used to escape it.
 *
 * The broker never resolves a path outside its roots and never follows a symlink when
 * reading or writing a file.
 */

import fs from "node:fs/promises";
import path from "node:path";

/** Characters that are never allowed in a request path. */
const FORBIDDEN = /[\u0000-\u001f\u007f]/;

const ROOT_KINDS = ["system", "user", "shared", "app"];

/**
 * Canonicalise a relative path inside a root.
 *
 * Returns { ok: true, relative, segments } or { ok: false, reason }.
 * The path is treated as literal text: percent-encoded sequences are not decoded here,
 * because a decoded ".." would be a different string than the one that was authorised.
 */
export function canonicalisePath(input) {
  if (typeof input !== "string") return { ok: false, reason: "invalid_path" };
  if (FORBIDDEN.test(input)) return { ok: false, reason: "invalid_path" };
  if (input.includes("\\")) return { ok: false, reason: "invalid_path" };
  if (path.isAbsolute(input)) return { ok: false, reason: "absolute_path" };

  const segments = [];
  for (const raw of input.split("/")) {
    if (raw === "" || raw === ".") continue;
    if (raw === "..") return { ok: false, reason: "path_traversal" };
    if (raw.length > 255) return { ok: false, reason: "invalid_path" };
    segments.push(raw);
  }
  if (segments.length > 32) return { ok: false, reason: "path_too_deep" };
  return { ok: true, relative: segments.join("/"), segments };
}

function isInside(root, candidate) {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolve the real path of an open file descriptor (Linux: /proc/self/fd/<fd>).
 * Returns null when the platform does not expose it.
 */
async function fdPath(handle) {
  try {
    return await fs.readlink(`/proc/self/fd/${handle.fd}`);
  } catch {
    return null;
  }
}

/**
 * Open a path inside a root without following a final symlink.
 *
 * The descriptor is checked after opening, which closes the usual time-of-check to
 * time-of-use window for the final component: if the path was swapped for a symlink
 * between the check and the open, O_NOFOLLOW fails, and if a directory in the path was
 * swapped, the descriptor points outside the root and is rejected.
 */
async function openInside(rootReal, absolute, flags) {
  let handle;
  try {
    handle = await fs.open(absolute, flags);
  } catch (error) {
    if (error.code === "ELOOP") return { ok: false, reason: "symlink_not_allowed" };
    if (error.code === "ENOENT") return { ok: false, reason: "not_found" };
    if (error.code === "EEXIST") return { ok: false, reason: "already_exists" };
    if (error.code === "EACCES" || error.code === "EPERM") return { ok: false, reason: "permission_denied" };
    if (error.code === "EISDIR") return { ok: false, reason: "is_a_directory" };
    if (error.code === "ENOTDIR") return { ok: false, reason: "not_a_directory" };
    return { ok: false, reason: "open_failed" };
  }
  const actual = await fdPath(handle);
  if (actual === null) {
    await handle.close();
    return { ok: false, reason: "open_failed" };
  }
  if (!isInside(rootReal, actual)) {
    await handle.close();
    return { ok: false, reason: "symlink_escape" };
  }
  return { ok: true, handle, path: actual };
}

/**
 * Create the storage broker.
 *
 * roots: [{ id, path, label, readOnly, kind }]
 */
export function createStorage({ roots = [], logger = null } = {}) {
  const byId = new Map(roots.map((root) => [root.id, root]));

  async function realRoot(root) {
    try {
      return await fs.realpath(root.path);
    } catch {
      return null;
    }
  }

  /**
   * Resolve a path inside a root.
   * Returns { ok: true, absolute, relative, root } or { ok: false, reason }.
   *
   * Symlink policy:
   * - a final component that is a symlink is refused (symlink_not_allowed): the broker
   *   never follows a symlink, so a link cannot redirect an operation;
   * - an intermediate directory that resolves outside the root is refused
   *   (symlink_escape), which stops a link used as a directory from escaping.
   */
  async function resolve(rootId, input, { mustExist = true } = {}) {
    const root = byId.get(rootId);
    if (!root) return { ok: false, reason: "unknown_root" };

    const canonical = canonicalisePath(input ?? "");
    if (!canonical.ok) return canonical;

    const absolute = canonical.relative
      ? path.join(root.path, canonical.segments.join(path.sep))
      : root.path;

    const rootReal = await realRoot(root);
    if (rootReal === null) return { ok: false, reason: "root_unavailable" };

    // The final component is never allowed to be a symlink.
    const targetStats = await fs.lstat(absolute).catch(() => null);
    if (targetStats?.isSymbolicLink()) return { ok: false, reason: "symlink_not_allowed" };

    // Resolve the parent directory to catch symlinked directories.
    const parent = canonical.relative ? path.dirname(absolute) : root.path;
    const parentReal = await fs.realpath(parent).catch(() => null);
    if (parentReal === null) {
      if (mustExist) return { ok: false, reason: "not_found" };
      return { ok: false, reason: "parent_unavailable" };
    }
    if (!isInside(rootReal, parentReal)) return { ok: false, reason: "symlink_escape" };

    // The target itself must still be inside the root.
    const targetReal = await fs.realpath(absolute).catch(() => null);
    if (targetReal !== null && !isInside(rootReal, targetReal)) {
      return { ok: false, reason: "symlink_escape" };
    }

    return { ok: true, absolute, relative: canonical.relative, segments: canonical.segments, root };
  }

  /** List a directory inside a root. Symlinks are reported, never followed. */
  async function list(rootId, input) {
    const resolved = await resolve(rootId, input, { mustExist: true });
    if (!resolved.ok) return resolved;
    const rootReal = await realRoot(resolved.root);
    if (rootReal === null) return { ok: false, reason: "root_unavailable" };

    const opened = await openInside(
      rootReal,
      resolved.absolute,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    );
    if (!opened.ok) {
      if (opened.reason === "open_failed") return { ok: false, reason: "not_found" };
      return opened;
    }
    const { handle } = opened;
    try {
      // Read the directory through the open descriptor so that a rename between the
      // check and the listing cannot redirect the listing elsewhere. /proc is the
      // usual way to reach a descriptor as a path; when it is not available the
      // already validated absolute path is used and the path is re-checked afterwards,
      // so a directory that was swapped for a symlink in the meantime is refused.
      const fdDir = `/proc/self/fd/${handle.fd}`;
      let entries;
      let dirPath = resolved.absolute;
      let viaDescriptor = true;
      try {
        entries = await fs.readdir(fdDir, { withFileTypes: true });
        dirPath = fdDir;
      } catch {
        viaDescriptor = false;
        entries = await fs.readdir(resolved.absolute, { withFileTypes: true });
      }
      if (!viaDescriptor) {
        const check = await fs.lstat(resolved.absolute).catch(() => null);
        const real = await fs.realpath(resolved.absolute).catch(() => null);
        if (!check || !check.isDirectory() || check.isSymbolicLink() || real === null || !isInside(rootReal, real)) {
          return { ok: false, reason: "symlink_escape" };
        }
      }
      const items = [];
      for (const entry of entries) {
        let size = null;
        let modifiedAt = null;
        if (entry.isFile()) {
          const fileStats = await fs.lstat(`${dirPath}/${entry.name}`).catch(() => null);
          size = fileStats ? fileStats.size : null;
          modifiedAt = fileStats ? fileStats.mtime.toISOString() : null;
        }
        items.push({
          name: entry.name,
          type: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : "file",
          size,
          modifiedAt,
        });
      }
      items.sort((a, b) => a.name.localeCompare(b.name));
      return { ok: true, root: resolved.root, path: resolved.relative, entries: items };
    } catch {
      return { ok: false, reason: "not_found" };
    } finally {
      await handle.close();
    }
  }

  /** Read a file inside a root as text. */
  async function readText(rootId, input, { maxBytes = 1024 * 1024 } = {}) {
    const resolved = await resolve(rootId, input, { mustExist: true });
    if (!resolved.ok) return resolved;
    const rootReal = await realRoot(resolved.root);
    if (rootReal === null) return { ok: false, reason: "root_unavailable" };

    const opened = await openInside(
      rootReal,
      resolved.absolute,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    if (!opened.ok) {
      if (opened.reason === "open_failed") return { ok: false, reason: "not_found" };
      return opened;
    }
    const { handle } = opened;
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return { ok: false, reason: "not_a_file" };
      if (stats.size > maxBytes) return { ok: false, reason: "too_large" };
      const content = await handle.readFile("utf8");
      return {
        ok: true,
        root: resolved.root,
        path: resolved.relative,
        content,
        size: stats.size,
        modifiedAt: stats.mtime.toISOString(),
      };
    } catch {
      return { ok: false, reason: "not_found" };
    } finally {
      await handle.close();
    }
  }

  /**
   * Write a file inside a writable root.
   *
   * The final component is opened with O_NOFOLLOW so that a symlink placed at the
   * target path cannot be written through.
   */
  async function writeText(rootId, input, content, { createOnly = false } = {}) {
    const root = byId.get(rootId);
    if (!root) return { ok: false, reason: "unknown_root" };
    if (root.readOnly) return { ok: false, reason: "root_read_only" };

    const resolved = await resolve(rootId, input, { mustExist: false });
    if (!resolved.ok) return resolved;
    if (!resolved.relative) return { ok: false, reason: "invalid_path" };

    const rootReal = await realRoot(root);
    if (rootReal === null) return { ok: false, reason: "root_unavailable" };

    let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;
    if (createOnly) flags |= fs.constants.O_EXCL;
    else flags |= fs.constants.O_TRUNC;

    const opened = await openInside(rootReal, resolved.absolute, flags);
    if (!opened.ok) {
      if (opened.reason === "open_failed") return { ok: false, reason: "write_failed" };
      return opened;
    }
    const { handle } = opened;
    try {
      await handle.writeFile(String(content ?? ""), "utf8");
      const stats = await handle.stat();
      return { ok: true, root: resolved.root, path: resolved.relative, size: stats.size };
    } catch {
      return { ok: false, reason: "write_failed" };
    } finally {
      await handle.close();
    }
  }

  /** Delete a file inside a writable root. */
  async function remove(rootId, input) {
    const root = byId.get(rootId);
    if (!root) return { ok: false, reason: "unknown_root" };
    if (root.readOnly) return { ok: false, reason: "root_read_only" };

    const resolved = await resolve(rootId, input, { mustExist: true });
    if (!resolved.ok) return resolved;
    if (!resolved.relative) return { ok: false, reason: "invalid_path" };
    const rootReal = await realRoot(root);
    if (rootReal === null) return { ok: false, reason: "root_unavailable" };

    // Open the file without following a final symlink so that the entry that is
    // removed is the entry that was inspected.
    const opened = await openInside(
      rootReal,
      resolved.absolute,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    if (!opened.ok) {
      if (opened.reason === "open_failed") return { ok: false, reason: "not_found" };
      return opened;
    }
    const { handle } = opened;
    let stats;
    try {
      stats = await handle.stat();
    } finally {
      await handle.close();
    }
    if (!stats.isFile()) return { ok: false, reason: "is_a_directory" };

    // The unlink works on a name, not on a descriptor, so the entry is checked once
    // more immediately before the removal. If the name now holds a different file the
    // request is refused rather than deleting something that was never inspected.
    const current = await fs.lstat(resolved.absolute).catch(() => null);
    if (!current || !current.isFile() || current.ino !== stats.ino || current.dev !== stats.dev) {
      return { ok: false, reason: "entry_changed" };
    }

    try {
      await fs.unlink(resolved.absolute);
    } catch (error) {
      return { ok: false, reason: "delete_failed" };
    }
    return { ok: true, root: resolved.root, path: resolved.relative };
  }

  /**
   * Register a new storage root at runtime.
   *
   * Used for per-user home roots created after the service has started. The root
   * is validated the same way as configured roots: absolute path, kind/owner rules,
   * and system roots forced read-only. Returns { ok: true, root } or
   * { ok: false, reason }.
   */
  function addRoot(raw) {
    if (!isPlainObject(raw)) return { ok: false, reason: "invalid_root" };
    if (typeof raw.path !== "string" || !path.isAbsolute(raw.path)) {
      return { ok: false, reason: "invalid_root" };
    }
    const kind = raw.kind ?? "system";
    if (!ROOT_KINDS.includes(kind)) {
      return { ok: false, reason: "invalid_root" };
    }
    const owner = typeof raw.owner === "string" && raw.owner ? raw.owner : null;
    if ((kind === "user" || kind === "app") && !owner) {
      return { ok: false, reason: "invalid_root" };
    }
    if (kind === "system") {
      const root = {
        id: typeof raw.id === "string" && raw.id ? raw.id : `root-${roots.length}`,
        path: path.resolve(raw.path),
        readOnly: true,
        kind,
        owner,
        label: typeof raw.label === "string" ? raw.label : raw.id ?? `root-${roots.length}`,
      };
      roots.push(root);
      byId.set(root.id, root);
      return { ok: true, root };
    }
    const root = {
      id: typeof raw.id === "string" && raw.id ? raw.id : `root-${roots.length}`,
      path: path.resolve(raw.path),
      readOnly: raw.readOnly === true,
      kind,
      owner,
      label: typeof raw.label === "string" ? raw.label : raw.id ?? `root-${roots.length}`,
    };
    roots.push(root);
    byId.set(root.id, root);
    return { ok: true, root };
  }

  return {
    roots: () => roots.map((root) => ({ ...root })),
    root: (rootId) => byId.get(rootId) ?? null,
    addRoot,
    resolve,
    list,
    readText,
    writeText,
    remove,
  };
}
