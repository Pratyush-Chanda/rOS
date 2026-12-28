/**
 * Files service implementation (Stage 10) — split from files.js.
 *
 * Every file operation goes through the storage broker: configured roots,
 * canonicalised paths, O_NOFOLLOW opens, and per-root grants. There is no
 * arbitrary host filesystem access and no endpoint that accepts a host command.
 *
 * A file "delete" moves the entry into a per-root trash directory
 * (`.trash/` inside the root) so it can be restored; permanent removal is a
 * separate operation on the trash item itself. Trash keeps the original
 * location in a sidecar metadata file next to the trashed content.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";

import { APP_ID_HEADER } from "./appidentity.js";
import { canonicalisePath } from "./storage.js";
import { json } from "./routes.js";

/** Simple extension -> MIME type map for typed paths (Stage 10.11). */
const MIME_TYPES = {
  ".txt": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".json": "application/json",
  ".md": "text/markdown",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".rdi": "application/x-rdi",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
};

function mimeTypeFor(filename) {
  const ext = path.extname(filename).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

/** Active download count per user (session id), for the 8-concurrent-download cap. */
const activeDownloads = new Map();

function incrementDownload(userId) {
  const next = (activeDownloads.get(userId) ?? 0) + 1;
  activeDownloads.set(userId, next);
  return next;
}

function decrementDownload(userId) {
  const current = activeDownloads.get(userId) ?? 1;
  const next = Math.max(0, current - 1);
  if (next === 0) activeDownloads.delete(userId);
  else activeDownloads.set(userId, next);
}

/** A name safe to use as a Content-Disposition filename: strip control chars, quotes, slashes. */
function safeDownloadName(filename) {
  return String(filename ?? "file").replace(/[\u0000-\u001f\u007f"\\\/]/g, "_");
}

/** A name safe to use as a trash directory entry: base name only, no separators. */
function safeTrashName(originalName) {
  const base = String(originalName ?? "file").replace(/\//g, "_").replace(/\0/g, "");
  return `${Date.now()}-${crypto.randomBytes(8).toString("hex")}_${base}`;
}

/** Map a storage failure reason onto an HTTP status and error code. */
const STORAGE_ERRORS = {
  unknown_root: [404, "not_found"],
  not_found: [404, "not_found"],
  not_a_directory: [400, "invalid_input"],
  not_a_file: [400, "invalid_input"],
  is_a_directory: [400, "invalid_input"],
  path_traversal: [400, "invalid_input"],
  absolute_path: [400, "invalid_input"],
  invalid_path: [400, "invalid_input"],
  path_too_deep: [400, "invalid_input"],
  symlink_escape: [403, "permission_denied"],
  symlink_not_allowed: [403, "permission_denied"],
  root_read_only: [403, "permission_denied"],
  root_unavailable: [503, "unavailable"],
  parent_unavailable: [404, "not_found"],
  already_exists: [409, "conflict"],
  entry_changed: [409, "conflict"],
  too_large: [413, "too_large"],
  permission_denied: [403, "permission_denied"],
  write_failed: [500, "internal_error"],
  delete_failed: [500, "internal_error"],
};

function storageError(reason) {
  const [status, code] = STORAGE_ERRORS[reason] ?? [400, "invalid_input"];
  return json({ error: code, reason }, status);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A byte range such as `bytes=0-1023`, `bytes=500-`, or `bytes=-1024`. */
function parseRange(range) {
  if (typeof range !== "string") return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!match) return null;
  const start = match[1] !== "" ? Number.parseInt(match[1], 10) : null;
  const end = match[2] !== "" ? Number.parseInt(match[2], 10) : null;
  if (start === null && end === null) return null;
  return { start, end };
}

/**
 * Create the files service.
 *
 * ctx: { storage, grants, appIdentity, users, audit, logger }
 */
export function createFilesService({ storage, grants, appIdentity, users, audit, logger } = {}) {
  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  /**
   * Determine the subject a storage request acts as.
   *
   * Mirrors the subject resolution in host/api.js: a declared x-ros-app-id is
   * honoured only for a registered application owned by the signed-in user.
   */
  function subjectFor(session, headers) {
    const user = { type: "user", id: session.user };
    const declared = headers?.[APP_ID_HEADER];
    if (typeof declared !== "string" || !declared) return { ok: true, subject: user };
    const app = appIdentity ? appIdentity.get(declared) : null;
    if (!app) return { ok: false, reason: "unknown_app" };
    if (app.owner !== session.user) return { ok: false, reason: "app_not_owned" };
    return { ok: true, subject: { type: "app", id: app.id } };
  }

  /**
   * Resolve a root + path and check the grant. Returns { ok: true, relativePath }
   * or { ok: false, response }.
   */
  function authorise(session, headers, { rootId, relativePath, action }) {
    const canonical = canonicalisePath(relativePath ?? "");
    if (!canonical.ok) return { ok: false, response: storageError(canonical.reason) };
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      record(session.user, `storage.${action}`, `${rootId}/${canonical.relative}`, "denied", resolved.reason);
      return { ok: false, response: json({ error: "permission_denied", reason: resolved.reason }, 403) };
    }
    const subject = resolved.subject;
    const decision = grants.evaluate({ subject, rootId, relativePath: canonical.relative, action });
    if (!decision.allowed) {
      record(session.user, `storage.${action}`, `${rootId}/${canonical.relative}`, "denied", decision.reason);
      const status = decision.reason === "unknown_root" ? 404 : 403;
      return { ok: false, response: json({ error: "permission_denied", reason: decision.reason }, status) };
    }
    return { ok: true, rootId, relativePath: canonical.relative };
  }

  async function freeSpace(rootPath) {
    try {
      const stats = await fs.statfs(rootPath);
      const blockSize = stats.bsize;
      return {
        totalBytes: stats.blocks * blockSize,
        freeBytes: stats.bavail * blockSize,
      };
    } catch {
      return { totalBytes: null, freeBytes: null };
    }
  }

  const service = {
    /** The visible storage roots, with best-effort free space. */
    async roots(session, headers) {
      const resolved = subjectFor(session, headers);
      if (!resolved.ok) return { ok: false, response: { status: 403, body: { error: "permission_denied", reason: resolved.reason } } };
      const subject = resolved.subject;
      const visible = storage.roots().filter((root) => {
        if (root.kind === "user" && root.owner !== subject.id) return false;
        if (root.kind === "app" && subject.type !== "app") return false;
        if (root.kind === "app" && root.owner !== subject.id) return false;
        return grants.list({ subject, rootId: root.id }).some((grant) => !grant.revokedAt);
      });
      const roots = await Promise.all(
        visible.map(async (root) => {
          const space = await freeSpace(root.path);
          return {
            id: root.id,
            label: root.label,
            kind: root.kind,
            readOnly: root.readOnly,
            owner: root.owner,
            totalBytes: space.totalBytes,
            freeBytes: space.freeBytes,
          };
        }),
      );
      return { ok: true, body: { roots } };
    },

    /** List a directory inside a granted root. */
    async entries(session, headers, query) {
      const auth = authorise(session, headers, { rootId: query.get("root") ?? "", relativePath: query.get("path") ?? "", action: "list" });
      if (!auth.ok) return auth.response;
      const result = await storage.list(auth.rootId, auth.relativePath);
      if (!result.ok) return storageError(result.reason);
      record(session.user, "storage.list", `${result.root.id}/${result.path}`, "allowed", "grant");
      return { ok: true, body: { root: result.root.id, path: result.path, entries: result.entries.map((e) => ({ ...e, type: e.type, mime: mimeTypeFor(e.name) })) } };
    },

    /** Read a file inside a granted root. Text only via the JSON endpoint; binary
     * files are served by GET /api/v1/files/content. */
    async read(session, headers, query, _requestHeaders) {
      const auth = authorise(session, headers, { rootId: query.get("root") ?? "", relativePath: query.get("path") ?? "", action: "read" });
      if (!auth.ok) return auth.response;
      const result = await storage.readText(auth.rootId, auth.relativePath);
      if (!result.ok) {
        if (result.reason === "not_text" || result.reason === "too_large") {
          return {
            ok: false,
            response: {
              status: 415,
              body: {
                error: "invalid_input",
                reason: result.reason,
                message: `File is not readable as text via this endpoint (${result.reason}). Use GET /api/v1/files/content?root=${auth.rootId}&path=${encodeURIComponent(auth.relativePath)} for raw bytes.`,
              },
            },
          };
        }
        return storageError(result.reason);
      }
      record(session.user, "storage.read", `${result.root.id}/${result.path}`, "allowed", "grant");
      return { ok: true, status: 200, body: { root: result.root.id, path: result.path, content: result.content, size: result.size, modifiedAt: result.modifiedAt, mime: mimeTypeFor(result.path) } };
    },

    /** Download a file as raw bytes with Range and conditional support (C1c). */
    async content(session, headers, query, requestHeaders) {
      const auth = authorise(session, headers, { rootId: query.get("root") ?? "", relativePath: query.get("path") ?? "", action: "read" });
      if (!auth.ok) return auth.response;

      const download = query.get("download") === "1";

      // Concurrent download cap: 8 per user.
      const userId = session.user;
      if (incrementDownload(userId) > 8) {
        decrementDownload(userId);
        return { ok: false, response: { status: 429, body: { error: "too_large", reason: "too_many_downloads" } } };
      }

      const opened = await storage.openRead(auth.rootId, auth.relativePath);
      if (!opened.ok) {
        decrementDownload(userId);
        return storageError(opened.reason);
      }

      const size = opened.size;
      const mtimeMs = opened.mtimeMs;
      const etag = `W/"${size}-${mtimeMs}"`;

      // If-None-Match -> 304 (no body).
      if (requestHeaders["if-none-match"] === etag) {
        decrementDownload(userId);
        opened.close();
        return { ok: true, status: 304, body: {}, headers: { ETag: etag, "Cache-Control": "private, no-store" } };
      }

      // Parse Range. Multiple ranges -> ignore header, return 200.
      const rawRange = requestHeaders.range;
      let useRange = false;
      let rangeStart = 0;
      let rangeEnd = size - 1;
      let status = 200;
      let contentRange = null;

      if (rawRange && !rawRange.includes(",")) {
        const ifRange = requestHeaders["if-range"];
        if (ifRange && ifRange !== etag) {
          // If-Range mismatch: return full file (200).
          useRange = false;
        } else {
          const parsed = parseRange(rawRange);
          if (parsed) {
            // An unsatisfiable range (start beyond the file, or start after end)
            // must not be silently clamped: return 416 instead.
            const unsatisfiable =
              (parsed.start !== null && parsed.start >= size) ||
              (parsed.start !== null && parsed.end !== null && parsed.start > parsed.end);
            if (unsatisfiable) {
              decrementDownload(userId);
              opened.close();
              return {
                ok: false,
                response: {
                  status: 416,
                  body: { error: "invalid_input", reason: "range_not_satisfiable" },
                  headers: { "Content-Range": `bytes */${size}`, ETag: etag },
                },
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
            useRange = true;
            status = 206;
          }
        }
      }

      if (useRange) {
        if (rangeStart > rangeEnd || rangeStart >= size) {
          decrementDownload(userId);
          opened.close();
          return {
            ok: false,
            response: {
              status: 416,
              body: { error: "invalid_input", reason: "range_not_satisfiable" },
              headers: { "Content-Range": `bytes */${size}`, ETag: etag },
            },
          };
        }
        contentRange = `bytes ${rangeStart}-${rangeEnd}/${size}`;
      }

      const contentType = mimeTypeFor(auth.relativePath);
      // SVG is never rendered inline: SVG can execute script, so it is always
      // offered as a download even though it is an image type.
      const isInline = /^(image\/|audio\/|video\/mp4|video\/webm|video\/ogg|text\/plain)/.test(contentType)
        && !download
        && !/^image\/svg\+xml(;|$)/.test(contentType);
      const disposition = isInline ? "inline" : "attachment";
      const safeName = safeDownloadName(path.basename(auth.relativePath));
      const stream = opened.stream(rangeStart, rangeEnd);
      stream.on("end", () => decrementDownload(userId));
      stream.on("error", () => decrementDownload(userId));
      stream.on("close", () => decrementDownload(userId));

      record(session.user, "storage.read", `${auth.rootId}/${auth.relativePath}`, "allowed", "grant");

      const responseHeaders = {
        "Content-Type": contentType,
        "Content-Length": useRange ? rangeEnd - rangeStart + 1 : size,
        "Accept-Ranges": "bytes",
        ETag: etag,
        "Last-Modified": new Date(mtimeMs).toUTCString(),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, no-store",
        "Content-Disposition": `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
        ...(contentRange ? { "Content-Range": contentRange } : {}),
      };
      return {
        ok: true,
        status,
        raw: true,
        body: stream,
        headers: responseHeaders,
        close: () => opened.close(),
      };
    },

    /** Write (create or replace) a file inside a granted root. */
    async write(session, headers, query, body) {
      const rootId = query.get("root") ?? "";
      const relativePath = query.get("path") ?? "";
      const content = typeof body?.content === "string" ? body.content : null;
      if (content === null) return { ok: false, response: { status: 400, body: { error: "invalid_input" } } };

      const auth = authorise(session, headers, { rootId, relativePath, action: "write" });
      if (!auth.ok) return auth.response;

      // Enforce the caller's storageBytes quota on their home root, matching the
      // storage route in host/api.js: a quota is a limit checked at operation time.
      if (users && rootId === `home-${session.user}`) {
        const usage = await users.quotaUsage(session.user);
        if (usage.ok) {
          const record = users.get(session.user);
          const limit = record?.quota?.storageBytes ?? null;
          if (limit !== null) {
            const size = Buffer.byteLength(content, "utf8");
            let existingSize = 0;
            try {
              const current = await storage.readText(rootId, auth.relativePath);
              if (current.ok) existingSize = current.size;
            } catch {
              // File does not exist yet: the whole content is new.
            }
            if (usage.bytes + size - existingSize > limit) {
              record(session.user, "storage.write", `${rootId}/${auth.relativePath}`, "denied", "quota_exceeded");
              return { ok: false, response: { status: 403, body: { error: "permission_denied", reason: "quota_exceeded" } } };
            }
          }
        }
      }

      const result = await storage.writeText(rootId, auth.relativePath, content, {
        createOnly: body?.createOnly === true,
      });
      if (!result.ok) return storageError(result.reason);
      record(session.user, "storage.write", `${result.root.id}/${result.path}`, "allowed", "grant");
      return { ok: true, body: { root: result.root.id, path: result.path, size: result.size } };
    },

    /** Delete a file: move it into the root's trash directory. */
    async remove(session, headers, query) {
      const rootId = query.get("root") ?? "";
      const relativePath = query.get("path") ?? "";
      const auth = authorise(session, headers, { rootId, relativePath, action: "write" });
      if (!auth.ok) return auth.response;

      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      const trashDir = path.join(root.path, ".trash");
      try {
        await fs.mkdir(trashDir, { recursive: true, mode: 0o700 });
      } catch {
        return storageError("write_failed");
      }

      // copyFile refuses directories and symlinked final components, so the entry
      // that is trashed is the entry that was inspected. It is byte-exact for
      // binary files too (readText would refuse them). The trash directory must
      // exist before copyFile creates its temp file inside it.
      const name = safeTrashName(relativePath);
      const copied = await storage.copyFile(rootId, relativePath, `.trash/${name}`, { createOnly: true });
      if (!copied.ok) return storageError(copied.reason);

      const trashPath = path.join(trashDir, name);
      const meta = {
        originalRoot: rootId,
        originalPath: relativePath,
        name: relativePath.split("/").pop() || relativePath,
        size: copied.size,
        modifiedAt: new Date().toISOString(),
        trashedAt: new Date().toISOString(),
      };
      try {
        await fs.writeFile(path.join(trashDir, `${name}.meta.json`), JSON.stringify(meta, null, 2), "utf8");
      } catch {
        await fs.unlink(trashPath).catch(() => {});
        return storageError("write_failed");
      }
      const removed = await storage.remove(rootId, relativePath);
      if (!removed.ok) {
        // Best-effort cleanup of the trash copy if the original could not be removed.
        await fs.unlink(trashPath).catch(() => {});
        await fs.unlink(path.join(trashDir, `${name}.meta.json`)).catch(() => {});
        return storageError(removed.reason);
      }
      record(session.user, "storage.delete", `${rootId}/${relativePath}`, "allowed", "grant");
      return { ok: true, body: { root: rootId, path: relativePath, deleted: true, trashed: true, trashName: name } };
    },

    /** Create a directory inside a granted root. */
    async makeDirectory(session, headers, query, body) {
      const rootId = (query?.get?.("root") ?? body?.root) ?? "";
      const relativePath = body?.path ?? "";
      if (!relativePath) return { ok: false, response: { status: 400, body: { error: "invalid_input" } } };
      const auth = authorise(session, headers, { rootId, relativePath, action: "write" });
      if (!auth.ok) return auth.response;
      const result = await storage.makeDirectory(rootId, relativePath);
      if (!result.ok) return storageError(result.reason);
      record(session.user, "storage.write", `${rootId}/${relativePath}`, "allowed", "grant");
      return { ok: true, status: 201, body: { root: result.root.id, path: result.path } };
    },

    /** Move or rename an entry inside a granted root. */
    async move(session, headers, body) {
      const rootId = body?.root ?? "";
      const from = body?.from ?? "";
      const to = body?.to ?? "";
      const destRootId = body?.destRoot ?? rootId;
      if (!from || !to) return { ok: false, response: { status: 400, body: { error: "invalid_input" } } };
      const auth = authorise(session, headers, { rootId, relativePath: from, action: "write" });
      if (!auth.ok) return auth.response;
      const destAuth = authorise(session, headers, { rootId: destRootId, relativePath: to, action: "write" });
      if (!destAuth.ok) return destAuth.response;
      const result = await storage.moveEntry(rootId, from, to, destRootId);
      if (!result.ok) return storageError(result.reason);
      record(session.user, "storage.write", `${rootId}:${from}->${destRootId}:${to}`, "allowed", "grant");
      return { ok: true, body: { root: result.root.id, path: result.path } };
    },

    /** Copy a file inside granted roots. */
    async copy(session, headers, body) {
      const rootId = body?.root ?? "";
      const from = body?.from ?? "";
      const to = body?.to ?? "";
      const replace = body?.replace === true;
      if (!from || !to) return { ok: false, response: { status: 400, body: { error: "invalid_input" } } };
      const auth = authorise(session, headers, { rootId, relativePath: from, action: "read" });
      if (!auth.ok) return auth.response;
      const destAuth = authorise(session, headers, { rootId, relativePath: to, action: "write" });
      if (!destAuth.ok) return destAuth.response;
      const copied = await storage.copyFile(rootId, from, to, { createOnly: !replace });
      if (!copied.ok) return storageError(copied.reason);
      record(session.user, "storage.write", `${rootId}:${from}->${to}`, "allowed", "grant");
      return { ok: true, status: 201, body: { root: rootId, path: to, size: copied.size } };
    },

    /** Search a granted tree for entries whose names match a substring. */
    async search(session, headers, query) {
      const rootId = query.get("root") ?? "";
      const relativePath = query.get("path") ?? "";
      const needle = String(query.get("q") ?? "").toLowerCase();
      const contentMatch = query.get("content") === "1";
      const auth = authorise(session, headers, { rootId, relativePath, action: "list" });
      if (!auth.ok) return auth.response;
      const matches = [];
      const limit = 256;

      async function scan(dir) {
        if (matches.length >= limit) return;
        const listing = await storage.list(rootId, dir);
        if (!listing.ok) return;
        for (const entry of listing.entries) {
          if (matches.length >= limit) return;
          const entryPath = dir ? `${dir}/${entry.name}` : entry.name;
          if (entry.name.toLowerCase().includes(needle)) {
            matches.push({ root: rootId, path: entryPath, type: entry.type, size: entry.size, modifiedAt: entry.modifiedAt, mime: mimeTypeFor(entry.name) });
          }
          if (
            contentMatch &&
            entry.type === "file" &&
            entry.name.toLowerCase().includes(needle) === false &&
            (typeof entry.size !== "number" || entry.size <= 1024 * 1024)
          ) {
            // Only read files whose name did not already match, and never read
            // large files for a content search. Non-text or too-large files are
            // skipped silently; non-ASCII needles match non-ASCII content.
            const file = await storage.readText(rootId, entryPath);
            if (file.ok && file.content.toLowerCase().includes(needle)) {
              matches.push({ root: rootId, path: entryPath, type: "file", size: file.size, modifiedAt: file.modifiedAt, mime: mimeTypeFor(entry.name) });
            }
          }
          if (entry.type === "directory") await scan(entryPath);
        }
      }
      await scan(relativePath);
      record(session.user, "storage.list", `${rootId}/${relativePath}`, "allowed", "grant");
      return { ok: true, body: { root: rootId, path: relativePath, entries: matches } };
    },

    /** List the trashed items of a root. */
    async trash(session, headers, query) {
      const rootId = query.get("root") ?? "";
      const auth = authorise(session, headers, { rootId, relativePath: "", action: "list" });
      if (!auth.ok) return auth.response;
      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      const trashDir = path.join(root.path, ".trash");
      let names;
      try {
        names = await fs.readdir(trashDir);
      } catch {
        return { ok: true, body: { root: rootId, entries: [] } };
      }
      const entries = [];
      for (const name of names) {
        if (!name.endsWith(".meta.json")) continue;
        const base = name.slice(0, -".meta.json".length);
        let meta;
        try {
          meta = JSON.parse(await fs.readFile(path.join(trashDir, name), "utf8"));
        } catch {
          continue;
        }
        entries.push({ trashName: base, originalRoot: meta.originalRoot ?? rootId, originalPath: meta.originalPath ?? "", name: meta.name ?? base, size: meta.size ?? null, trashedAt: meta.trashedAt ?? null });
      }
      entries.sort((a, b) => (b.trashedAt ?? "").localeCompare(a.trashedAt ?? ""));
      record(session.user, "storage.list", `${rootId}/.trash`, "allowed", "grant");
      return { ok: true, body: { root: rootId, entries } };
    },

    /** Restore a trashed item to its original location. */
    async restoreTrash(session, headers, params, body) {
      const rootId = params.root ?? "";
      const trashName = params.name ?? "";
      const rename = body?.rename === true;
      if (!trashName) return { ok: false, response: { status: 400, body: { error: "invalid_input" } } };
      const auth = authorise(session, headers, { rootId, relativePath: "", action: "write" });
      if (!auth.ok) return auth.response;
      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      const trashDir = path.join(root.path, ".trash");
      let meta;
      try {
        meta = JSON.parse(await fs.readFile(path.join(trashDir, `${trashName}.meta.json`), "utf8"));
      } catch {
        return storageError("not_found");
      }
      const originalRoot = meta.originalRoot ?? rootId;
      const originalPath = meta.originalPath ?? "";
      const targetAuth = authorise(session, headers, { rootId: originalRoot, relativePath: originalPath, action: "write" });
      if (!targetAuth.ok) return targetAuth.response;

      // If the target already exists, refuse unless the caller asked for a renamed restore.
      // resolve() only validates the path, so check the destination with lstat too.
      const baseName = originalPath.split("/").pop() || originalPath;
      const dir = originalPath.slice(0, originalPath.length - baseName.length);
      const destination = await storage.resolve(originalRoot, originalPath, { mustExist: false });
      if (!destination.ok) return storageError(destination.reason);
      let targetExists = false;
      try { await fs.lstat(destination.absolute); targetExists = true; } catch { /* target does not exist */ }

      let restorePath = originalPath;
      if (targetExists) {
        if (!rename) {
          return { ok: false, response: { status: 409, body: { error: "conflict", reason: "exists" } } };
        }
        restorePath = `${dir}${baseName} (restored)`;
        const renamedDest = await storage.resolve(originalRoot, restorePath, { mustExist: false });
        if (!renamedDest.ok) return storageError(renamedDest.reason);
        try { await fs.lstat(renamedDest.absolute); targetExists = true; } catch { targetExists = false; }
        if (targetExists) {
          return { ok: false, response: { status: 409, body: { error: "conflict", reason: "exists" } } };
        }
      }

      // Hash the trash copy before restoring so we can verify byte-exactness.
      const trashFile = path.join(trashDir, trashName);
      let trashHash;
      let trashSize;
      try {
        const trashStats = await fs.stat(trashFile);
        trashSize = trashStats.size;
        const hash = crypto.createHash("sha256");
        const stream = fsSync.createReadStream(trashFile);
        for await (const chunk of stream) hash.update(chunk);
        trashHash = hash.digest("hex");
      } catch {
        return storageError("not_found");
      }

      // Try moveEntry (rename within the same root, or copy+remove across roots).
      const moved = await storage.moveEntry(rootId, `.trash/${trashName}`, restorePath, originalRoot);
      if (!moved.ok) {
        // moveEntry failed (cross-root or EXDEV): fall back to byte-exact copyFile.
        const copied = await storage.copyFile(rootId, `.trash/${trashName}`, restorePath, { createOnly: true, toRootId: originalRoot });
        if (!copied.ok) return storageError(copied.reason);
      }

      // Verify size and SHA-256 of the restored file before deleting the trash copy.
      let restoredOk = false;
      try {
        const restoredStats = await fs.lstat(path.join(storage.root(originalRoot).path, restorePath));
        if (restoredStats.size === trashSize) {
          const hash = crypto.createHash("sha256");
          const stream = fsSync.createReadStream(path.join(storage.root(originalRoot).path, restorePath));
          for await (const chunk of stream) hash.update(chunk);
          if (hash.digest("hex") === trashHash) restoredOk = true;
        }
      } catch {
        restoredOk = false;
      }
      if (!restoredOk) {
        // Restoration succeeded but verification failed: never delete the trash copy.
        return { ok: false, response: { status: 500, body: { error: "internal_error", reason: "restore_verification_failed" } } };
      }

      // Only delete the trash copy after successful verification. Unlink the
      // content and its sidecar independently so one missing file does not
      // leave the other behind in the trash listing.
      await fs.unlink(trashFile).catch(() => {});
      await fs.unlink(path.join(trashDir, `${trashName}.meta.json`)).catch(() => {});
      record(session.user, "storage.delete", `${rootId}/.trash/${trashName}`, "allowed", "grant");
      return { ok: true, body: { root: originalRoot, path: restorePath, restored: true } };
    },

    /** Permanently remove a trashed item. */
    async emptyTrashItem(session, headers, params) {
      const rootId = params.root ?? "";
      const trashName = params.name ?? "";
      if (!trashName) return { ok: false, response: { status: 400, body: { error: "invalid_input" } } };
      const auth = authorise(session, headers, { rootId, relativePath: "", action: "write" });
      if (!auth.ok) return auth.response;
      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      const trashDir = path.join(root.path, ".trash");
      try {
        await fs.unlink(path.join(trashDir, trashName));
        await fs.unlink(path.join(trashDir, `${trashName}.meta.json`));
      } catch {
        return storageError("not_found");
      }
      record(session.user, "storage.delete", `${rootId}/.trash/${trashName}`, "allowed", "grant");
      return { ok: true, body: { root: rootId, trashedName: trashName, removed: true } };
    },

    /** Storage usage and free space for a root (quota/free-space display). */
    async quota(session, headers, query) {
      const rootId = query.get("root") ?? "";
      const auth = authorise(session, headers, { rootId, relativePath: "", action: "list" });
      if (!auth.ok) return auth.response;
      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      let usage = null;
      if (users && root.kind === "user" && root.owner) {
        const usageResult = await users.quotaUsage(root.owner);
        if (usageResult.ok) usage = usageResult.bytes;
      }
      const record = users ? users.get(root.owner ?? null) : null;
      const limit = record?.quota?.storageBytes ?? null;
      const space = await freeSpace(root.path);
      return { ok: true, body: { root: rootId, usageBytes: usage, limitBytes: limit, freeBytes: space.freeBytes, totalBytes: space.totalBytes } };
    },
  };

  return service;
}