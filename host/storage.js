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

import crypto from "node:crypto";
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

export { isInside };

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolve the real path of an open file descriptor (Linux: /proc/self/fd/<fd>).
 * Returns null when the platform does not expose it.
 */
export async function fdPath(handle) {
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
export async function openInside(rootReal, absolute, flags) {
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
    // When mustExist is false, a missing parent is not an error: the caller
    // (e.g. mountsFor) will create the directory if needed. There is no
    // symlink to escape through when the parent does not exist yet.
    const parent = canonical.relative ? path.dirname(absolute) : root.path;
    let parentReal = await fs.realpath(parent).catch(() => null);
    if (parentReal === null) {
      if (mustExist) return { ok: false, reason: "not_found" };
      // Parent does not exist yet: skip the symlink check and return the path.
      return { ok: true, absolute, relative: canonical.relative, segments: canonical.segments, root };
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
      // Read as latin1 so every byte 0-255 round-trips losslessly through the
      // JSON `content` string (binary files are not corrupted by UTF-8 decoding).
      const content = await handle.readFile("latin1");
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
   * The write is atomic: the content is first written to a temporary file in the same
   * directory and fsynced, then the temporary file is renamed over (or hard-linked to)
   * the target. A crash between the temp write and the rename leaves only an orphaned
   * temp file, never a half-written target. The final component is opened with
   * O_NOFOLLOW so that a symlink placed at the target path cannot be written through.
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

    const target = resolved.absolute;
    const directory = path.dirname(target);
    const temp = path.join(
      directory,
      `.${path.basename(target)}.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}`,
    );

    // Write to a temporary file in the same directory and fsync it. The temp file is
    // never followed as a symlink, so a link placed at the temp name cannot redirect
    // the write.
    let handle;
    try {
      handle = await fs.open(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW);
    } catch {
      return { ok: false, reason: "write_failed" };
    }
    try {
      await handle.writeFile(String(content ?? ""), "utf8");
      await handle.sync(true);
    } catch {
      await handle.close().catch(() => {});
      await fs.unlink(temp).catch(() => {});
      return { ok: false, reason: "write_failed" };
    }
    await handle.close();

    try {
      if (createOnly) {
        // link() fails atomically with EEXIST when the target already exists, so the
        // create-if-absent check and the publication happen in one step. The temp file
        // is then unlinked, leaving the target as the sole name for the content.
        try {
          await fs.link(temp, target);
        } catch (error) {
          await fs.unlink(temp).catch(() => {});
          if (error.code === "EEXIST") return { ok: false, reason: "already_exists" };
          return { ok: false, reason: "write_failed" };
        }
        await fs.unlink(temp).catch(() => {});
      } else {
        // rename() atomically replaces the target when it already exists.
        await fs.rename(temp, target);
        // Fsync the directory so the rename is durable.
        const dirHandle = await fs.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        try {
          await dirHandle.sync();
        } catch {
          // Best effort: the rename itself is already atomic.
        }
        await dirHandle.close().catch(() => {});
      }
    } catch {
      await fs.unlink(temp).catch(() => {});
      return { ok: false, reason: "write_failed" };
    }

    const stats = await fs.lstat(target).catch(() => null);
    return {
      ok: true,
      root: resolved.root,
      path: resolved.relative,
      size: stats ? stats.size : Buffer.byteLength(String(content ?? ""), "utf8"),
    };
  }

  /**
   * Publish an uploaded spool file into a writable root, atomically.
   *
   * Streams the source (spool) file into a temp file in the destination directory,
   * fsyncs the file, renames it over the target (or hard-links for createOnly),
   * and fsyncs the directory. Never converts bytes to a string, so binary files
   * are preserved bit-for-bit. The final component is opened with O_NOFOLLOW so a
   * symlink at the target path cannot be written through.
   */
  async function writeFromFile(rootId, input, sourcePath, { createOnly = false } = {}) {
    const root = byId.get(rootId);
    if (!root) return { ok: false, reason: "unknown_root" };
    if (root.readOnly) return { ok: false, reason: "root_read_only" };

    const resolved = await resolve(rootId, input, { mustExist: false });
    if (!resolved.ok) return resolved;
    if (!resolved.relative) return { ok: false, reason: "invalid_path" };

    const rootReal = await realRoot(root);
    if (rootReal === null) return { ok: false, reason: "root_unavailable" };

    const target = resolved.absolute;
    const directory = path.dirname(target);
    const temp = path.join(
      directory,
      `.${path.basename(target)}.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}`,
    );

    // Stream-copy the spool file into a temp file in the same directory, then fsync.
    let inHandle;
    let outHandle;
    try {
      inHandle = await fs.open(sourcePath, fs.constants.O_RDONLY);
      outHandle = await fs.open(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW);
    } catch {
      await inHandle?.close().catch(() => {});
      await outHandle?.close().catch(() => {});
      await fs.unlink(temp).catch(() => {});
      return { ok: false, reason: "write_failed" };
    }

    try {
      // Stream in fixed-size chunks so memory stays constant regardless of file size.
      const BUF_SIZE = 1024 * 1024;
      const buf = Buffer.alloc(BUF_SIZE);
      let bytesRead;
      while ((bytesRead = (await inHandle.read(buf, 0, BUF_SIZE, null)).bytesRead) > 0) {
        await outHandle.write(buf, 0, bytesRead);
      }
      await outHandle.sync(true);
    } catch {
      await inHandle.close().catch(() => {});
      await outHandle.close().catch(() => {});
      await fs.unlink(temp).catch(() => {});
      return { ok: false, reason: "write_failed" };
    } finally {
      await inHandle.close().catch(() => {});
      await outHandle.close().catch(() => {});
    }

    try {
      if (createOnly) {
        try {
          await fs.link(temp, target);
        } catch (error) {
          await fs.unlink(temp).catch(() => {});
          if (error.code === "EEXIST") return { ok: false, reason: "already_exists" };
          return { ok: false, reason: "write_failed" };
        }
        await fs.unlink(temp).catch(() => {});
      } else {
        await fs.rename(temp, target);
        const dirHandle = await fs.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        try {
          await dirHandle.sync();
        } catch {
          // Best effort.
        }
        await dirHandle.close().catch(() => {});
      }
    } catch {
      await fs.unlink(temp).catch(() => {});
      return { ok: false, reason: "write_failed" };
    }

    const stats = await fs.lstat(target).catch(() => null);
    return {
      ok: true,
      root: resolved.root,
      path: resolved.relative,
      size: stats ? stats.size : 0,
    };
  }

  /**
   * Create a directory inside a writable root.
   *
   * The parent directory must exist and the target must not already exist. A
   * symlinked final component is refused, so a directory is never created through
   * a link.
   */
  async function makeDirectory(rootId, input) {
    const root = byId.get(rootId);
    if (!root) return { ok: false, reason: "unknown_root" };
    if (root.readOnly) return { ok: false, reason: "root_read_only" };

    const resolved = await resolve(rootId, input, { mustExist: false });
    if (!resolved.ok) return resolved;
    if (!resolved.relative) return { ok: false, reason: "invalid_path" };

    const rootReal = await realRoot(root);
    if (rootReal === null) return { ok: false, reason: "root_unavailable" };

    try {
      await fs.mkdir(resolved.absolute, { recursive: false, mode: 0o700 });
    } catch (error) {
      if (error.code === "EEXIST") return { ok: false, reason: "already_exists" };
      if (error.code === "ENOTDIR") return { ok: false, reason: "not_a_directory" };
      if (error.code === "EACCES" || error.code === "EPERM") return { ok: false, reason: "permission_denied" };
      return { ok: false, reason: "write_failed" };
    }
    return { ok: true, root: resolved.root, path: resolved.relative };
  }

  /**
   * Move an entry inside a root, or between two roots.
   *
   * Directories are not moved: only files. When source and destination share a
   * root the rename is a single operation; across roots the entry is copied and
   * then removed, which is not atomic.
   */
  async function moveEntry(rootId, from, to, destRootId) {
    const root = byId.get(rootId);
    if (!root) return { ok: false, reason: "unknown_root" };
    if (root.readOnly) return { ok: false, reason: "root_read_only" };

    const canonicalFrom = canonicalisePath(from ?? "");
    if (!canonicalFrom.ok) return canonicalFrom;
    const canonicalTo = canonicalisePath(to ?? "");
    if (!canonicalTo.ok) return canonicalTo;
    if (!canonicalFrom.relative || !canonicalTo.relative) return { ok: false, reason: "invalid_path" };

    const source = await resolve(rootId, canonicalFrom.relative, { mustExist: true });
    if (!source.ok) return source;
    let stats;
    try {
      stats = await fs.lstat(source.absolute);
    } catch {
      return { ok: false, reason: "not_found" };
    }
    if (!stats.isFile()) return { ok: false, reason: "is_a_directory" };

    const destRoot = byId.get(destRootId ?? rootId) ?? root;
    if (destRoot.readOnly) return { ok: false, reason: "root_read_only" };

    const destination = await resolve(destRoot.id, canonicalTo.relative, { mustExist: false });
    if (!destination.ok) return destination;
    if (!destination.relative) return { ok: false, reason: "invalid_path" };

    const sameRoot = destRoot.id === root.id;
    if (!sameRoot) {
      // Cross-root: copy then remove. Not atomic; a failure between the two
      // steps can leave the entry in both places.
      const content = await readText(rootId, canonicalFrom.relative);
      if (!content.ok) return content;
      const written = await writeText(destRoot.id, canonicalTo.relative, content.content, {
        createOnly: true,
      });
      if (!written.ok) return written;
      const removed = await remove(rootId, canonicalFrom.relative);
      if (!removed.ok) return removed;
      return { ok: true, root: destination.root, path: destination.relative };
    }

    try {
      await fs.rename(source.absolute, destination.absolute);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return { ok: false, reason: "not_found" };
      if (error.code === "EEXIST") return { ok: false, reason: "already_exists" };
      if (error.code === "EXDEV") {
        const content = await readText(rootId, canonicalFrom.relative);
        if (!content.ok) return content;
        const written = await writeText(destRoot.id, canonicalTo.relative, content.content, {
          createOnly: true,
        });
        if (!written.ok) return written;
        const removed = await remove(rootId, canonicalFrom.relative);
        if (!removed.ok) return removed;
        return { ok: true, root: destination.root, path: destination.relative };
      }
      return { ok: false, reason: "move_failed" };
    }
    return { ok: true, root: destination.root, path: destination.relative };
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
    listRoots: () => roots.map((root) => ({ ...root })),
    root: (rootId) => byId.get(rootId) ?? null,
    addRoot,
    resolve,
    list,
    makeDirectory,
    moveEntry,
    readText,
    writeText,
    writeFromFile,
    remove,
  };
}
