/**
 * Byte-exact file I/O for the host service (Stage 3 / C1).
 *
 * All operations use the same safe path resolution as the storage broker:
 * canonicalised paths, O_NOFOLLOW opens, fd path containment checks, and
 * regular-file-only enforcement. Nothing is ever decoded from bytes to a
 * string here, so binary files are preserved bit-for-bit.
 */

import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_READ_BYTES = 1024 * 1024;
const COPY_CHUNK = 1024 * 1024;
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Check that `candidate` is inside `root` (filesystem path prefix match).
 */
function isInsidePath(root, candidate) {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * Build the byte-exact operations on top of the storage broker's internal
 * helpers. `ctx` supplies `canonicalisePath`, `resolve`, `openInside`,
 * `realRoot`, and `rootForId` (a rootId -> { readOnly, ... } lookup).
 */
export function createByteOps(ctx) {
  const { canonicalisePath, resolve, openInside, realRoot, rootForId } = ctx;

  /**
   * Read a file inside a root as strict UTF-8 text.
   *
   * Invalid UTF-8 or any NUL byte -> { ok: false, reason: "not_text" }.
   * Larger than maxBytes (default 1 MiB) -> { ok: false, reason: "too_large" }.
   * No latin1 anywhere.
   */
  async function readText(rootId, input, { maxBytes = MAX_READ_BYTES } = {}) {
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

      const buffer = Buffer.alloc(stats.size);
      let totalRead = 0;
      while (totalRead < stats.size) {
        const { bytesRead } = await handle.read(buffer, totalRead, stats.size - totalRead, null);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }

      // A NUL byte means this is not a text file.
      if (buffer.indexOf(0) !== -1) return { ok: false, reason: "not_text" };

      let content;
      try {
        content = textDecoder.decode(buffer);
      } catch {
        return { ok: false, reason: "not_text" };
      }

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
      await handle.close().catch(() => {});
    }
  }

  /**
   * Publish an uploaded spool file into a writable root, atomically.
   *
   * Streams the source (spool) file into a temp file in the destination
   * directory, fsyncs the file, renames it over the target (or hard-links
   * for createOnly), and fsyncs the directory. Never converts bytes to a
   * string, so binary files are preserved bit-for-bit.
   */
  async function writeFromFile(rootId, input, sourcePath, { createOnly = false } = {}) {
    const root = rootForId(rootId);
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
      const buf = Buffer.alloc(COPY_CHUNK);
      let bytesRead;
      while ((bytesRead = (await inHandle.read(buf, 0, COPY_CHUNK, null)).bytesRead) > 0) {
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
   * Open a file inside a root for streaming reads.
   *
   * Opens with O_RDONLY|O_NOFOLLOW, checks with fstat that it is a regular
   * file, and returns a `stream(start, end)` function that creates an fs read
   * stream over the requested byte range. The caller closes the handle via
   * `close()`. Never loads the file into memory.
   *
   * Returns { ok, size, mtimeMs, modifiedAt, stream(start, end), close }
   * or { ok: false, reason }.
   */
  async function openRead(rootId, input) {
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
    let stats;
    try {
      stats = await handle.stat();
    } catch {
      await handle.close().catch(() => {});
      return { ok: false, reason: "not_found" };
    }
    if (!stats.isFile()) {
      await handle.close().catch(() => {});
      return { ok: false, reason: "not_a_file" };
    }

    return {
      ok: true,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      modifiedAt: stats.mtime.toISOString(),
      stream: (start, end) => {
        const opts = {};
        if (typeof start === "number") opts.start = start;
        if (typeof end === "number") opts.end = end;
        return fsSync.createReadStream(resolved.absolute, opts);
      },
      close: () => handle.close().catch(() => {}),
    };
  }

  /**
   * Byte-exact streaming copy of a file within (or between) roots.
   *
   * 1 MiB chunks, O_NOFOLLOW on source and destination, temp file in the
   * destination directory, fsync(file), rename/link, fsync(directory).
   * Regular files only. `createOnly` fails if the target exists.
   * `toRootId` selects the destination root (defaults to the source root).
   */
  async function copyFile(rootId, from, to, { createOnly = false, toRootId = null } = {}) {
    const destRootId = toRootId ?? rootId;

    const destRoot = rootForId(destRootId);
    if (!destRoot) return { ok: false, reason: "unknown_root" };
    if (destRoot.readOnly) return { ok: false, reason: "root_read_only" };

    const source = await resolve(rootId, from, { mustExist: true });
    if (!source.ok) return source;
    let sourceStats;
    try {
      sourceStats = await fs.lstat(source.absolute);
    } catch {
      return { ok: false, reason: "not_found" };
    }
    if (!sourceStats.isFile()) return { ok: false, reason: "is_a_directory" };

    const destination = await resolve(destRootId, to, { mustExist: false });
    if (!destination.ok) return destination;
    if (!destination.relative) return { ok: false, reason: "invalid_path" };

    const destRootReal = await realRoot(destRoot);
    if (destRootReal === null) return { ok: false, reason: "root_unavailable" };

    const target = destination.absolute;
    const directory = path.dirname(target);
    const temp = path.join(
      directory,
      `.${path.basename(target)}.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}`,
    );

    let inHandle;
    let outHandle;
    try {
      inHandle = await fs.open(source.absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      outHandle = await fs.open(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW);
    } catch {
      await inHandle?.close().catch(() => {});
      await outHandle?.close().catch(() => {});
      await fs.unlink(temp).catch(() => {});
      return { ok: false, reason: "write_failed" };
    }

    try {
      const buf = Buffer.alloc(COPY_CHUNK);
      let bytesRead;
      while ((bytesRead = (await inHandle.read(buf, 0, COPY_CHUNK, null)).bytesRead) > 0) {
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
      root: destination.root,
      path: destination.relative,
      size: stats ? stats.size : 0,
    };
  }

  return { readText, writeFromFile, openRead, copyFile };
}
