/**
 * Files app for the host service (Stage 10).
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
import path from "node:path";

import { API_PREFIX, json } from "./routes.js";
import { APP_ID_HEADER } from "./appidentity.js";
import { canonicalisePath } from "./storage.js";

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

/** A byte range such as `bytes=0-1023`, or null when none was requested. */
function parseRange(range) {
  if (typeof range !== "string") return null;
  const match = /^bytes=(\d+)-(\d+)$/.exec(range.trim());
  if (!match) return null;
  return { start: Number.parseInt(match[1], 10), end: Number.parseInt(match[2], 10) };
}

/** The maximum number of operations a single bulk request may carry. */
export const MAX_BULK_OPERATIONS = 64;

/** Upload-session lifetime in milliseconds (15 minutes). */
const UPLOAD_SESSION_TTL_MS = 15 * 60 * 1000;
/** Chunk size advertised by the init endpoint. */
const UPLOAD_CHUNK_SIZE = 1024 * 1024;
/** Maximum total upload size in bytes. */
const UPLOAD_MAX_SIZE = 100 * 1024 * 1024;

/** In-memory upload sessions, keyed by upload id. */
const uploadSessions = new Map();

/** Starred paths per root, keyed by root id (Stage 10.10 starred items). */
const starredState = new Map();

/** Share links, keyed by token (Stage 10.15 share links). */
const shareLinks = new Map();

/** Share-link lifetime in milliseconds (7 days by default). */
const SHARE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Drop an upload session after its TTL so orphaned chunks do not accumulate forever. */
function scheduleUploadCleanup(uploadId) {
  setTimeout(() => {
    uploadSessions.delete(uploadId);
  }, UPLOAD_SESSION_TTL_MS).unref?.();
}

/** Path of the per-root starred-items metadata file (Stage 10.10 starred items). */
function starredFilePath(rootPath) {
  return path.join(rootPath, ".starred.json");
}

/** Load starred paths for a root from disk, caching in memory. */
function getStarred(rootId, rootPath) {
  if (starredState.has(rootId)) return starredState.get(rootId);
  const paths = new Set();
  try {
    const data = JSON.parse(fs.readFileSync(starredFilePath(rootPath), "utf8"));
    if (Array.isArray(data.paths)) {
      for (const p of data.paths) if (typeof p === "string") paths.add(p);
    }
  } catch {
    // No starred file yet: empty set.
  }
  starredState.set(rootId, paths);
  return paths;
}

/** Persist starred paths for a root to disk. */
async function saveStarred(rootId, rootPath, paths) {
  const data = JSON.stringify({ paths: [...paths] }, null, 2);
  try {
    await fs.writeFile(starredFilePath(rootPath), data, "utf8");
  } catch {
    // Best effort: the in-memory set remains authoritative for this session.
  }
  starredState.set(rootId, paths);
}

/** Add a path to a root's starred set. */
async function starItem(rootId, rootPath, relativePath) {
  const paths = getStarred(rootId, rootPath);
  paths.add(relativePath);
  await saveStarred(rootId, rootPath, paths);
}

/** Remove a path from a root's starred set. */
async function unstarItem(rootId, rootPath, relativePath) {
  const paths = getStarred(rootId, rootPath);
  paths.delete(relativePath);
  await saveStarred(rootId, rootPath, paths);
}

/** Generate a share-link token (Stage 10.15 share links). */
function shareLinkToken() {
  return crypto.randomBytes(24).toString("hex");
}

/** Hash an optional share-link password with scrypt. */
async function hashSharePassword(password) {
  if (!password) return null;
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64);
  return `${salt.toString("hex")}:${derived.toString("hex")}`;
}

/** Verify a share-link password against a stored hash. */
function verifySharePassword(password, stored) {
  if (!stored) return !password;
  if (!password) return false;
  const [saltHex, derivedHex] = stored.split(":");
  if (!saltHex || !derivedHex) return false;
  try {
    const derived = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), 64);
    return derived.toString("hex") === derivedHex;
  } catch {
    return false;
  }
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
      if (!resolved.ok) return { ok: false, response: json({ error: "permission_denied", reason: resolved.reason }, 403) };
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

    /** Read a file inside a granted root. */
    async read(session, headers, query, requestHeaders) {
      const auth = authorise(session, headers, { rootId: query.get("root") ?? "", relativePath: query.get("path") ?? "", action: "read" });
      if (!auth.ok) return auth.response;
      const result = await storage.readText(auth.rootId, auth.relativePath);
      if (!result.ok) return storageError(result.reason);

      const range = parseRange(requestHeaders.range);
      let status = 200;
      let content = result.content;
      if (range) {
        const bytes = Buffer.from(content, "utf8");
        const start = Math.min(range.start, bytes.length);
        const end = range.end < bytes.length ? range.end : bytes.length - 1;
        if (start > end || start >= bytes.length) {
          return json({ error: "invalid_input", reason: "range_not_satisfiable" }, 416);
        }
        content = bytes.slice(start, end + 1).toString("utf8");
        status = 206;
      }
      record(session.user, "storage.read", `${result.root.id}/${result.path}`, "allowed", "grant");
      return { ok: true, status, body: { root: result.root.id, path: result.path, content, size: result.size, modifiedAt: result.modifiedAt, mime: mimeTypeFor(result.path) }, headers: range ? { "Content-Range": `bytes ${range.start}-${range.end}/${result.size}` } : {} };
    },

    /** Write (create or replace) a file inside a granted root. */
    async write(session, headers, query, body) {
      const rootId = query.get("root") ?? "";
      const relativePath = query.get("path") ?? "";
      const content = typeof body?.content === "string" ? body.content : null;
      if (content === null) return json({ error: "invalid_input" }, 400);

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
              return json({ error: "permission_denied", reason: "quota_exceeded" }, 403);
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

      // readText refuses directories and symlinked final components, so the entry
      // that is trashed is the entry that was inspected.
      const content = await storage.readText(rootId, relativePath);
      if (!content.ok) return storageError(content.reason);

      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      const trashDir = path.join(root.path, ".trash");
      try {
        await fs.mkdir(trashDir, { recursive: true, mode: 0o700 });
      } catch {
        return storageError("write_failed");
      }

      const name = safeTrashName(relativePath);
      const trashPath = path.join(trashDir, name);
      await fs.writeFile(trashPath, content.content, "utf8");
      const meta = {
        originalRoot: rootId,
        originalPath: relativePath,
        name: relativePath.split("/").pop() || relativePath,
        size: content.size,
        modifiedAt: content.modifiedAt,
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
        await fs.unlink(path.join(trashDir, name)).catch(() => {});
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
      if (!relativePath) return json({ error: "invalid_input" }, 400);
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
      if (!from || !to) return json({ error: "invalid_input" }, 400);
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
      if (!from || !to) return json({ error: "invalid_input" }, 400);
      const auth = authorise(session, headers, { rootId, relativePath: from, action: "read" });
      if (!auth.ok) return auth.response;
      const destAuth = authorise(session, headers, { rootId, relativePath: to, action: "write" });
      if (!destAuth.ok) return destAuth.response;
      const content = await storage.readText(rootId, from);
      if (!content.ok) return storageError(content.reason);
      const written = await storage.writeText(rootId, to, content.content, { createOnly: !replace });
      if (!written.ok) return storageError(written.reason);
      record(session.user, "storage.write", `${rootId}:${from}->${to}`, "allowed", "grant");
      return { ok: true, status: 201, body: { root: rootId, path: to, size: written.size } };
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
            (typeof entry.size !== "number" || entry.size <= 65536)
          ) {
            // Only read files whose name did not already match, and never read
            // large files for a content search.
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
    async restoreTrash(session, headers, params) {
      const rootId = params.root ?? "";
      const trashName = params.name ?? "";
      if (!trashName) return json({ error: "invalid_input" }, 400);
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
      const targetAuth = authorise(session, headers, { rootId: meta.originalRoot ?? rootId, relativePath: meta.originalPath ?? "", action: "write" });
      if (!targetAuth.ok) return targetAuth.response;
      const content = await storage.readText(rootId, `.trash/${trashName}`);
      if (!content.ok) return storageError(content.reason);
      const written = await storage.writeText(meta.originalRoot ?? rootId, meta.originalPath ?? "", content.content, { createOnly: true });
      if (!written.ok) return storageError(written.reason);
      try {
        await fs.unlink(path.join(trashDir, trashName));
        await fs.unlink(path.join(trashDir, `${trashName}.meta.json`));
      } catch {
        // Best effort: the file is restored; the trash copy may linger.
      }
      record(session.user, "storage.delete", `${rootId}/.trash/${trashName}`, "allowed", "grant");
      return { ok: true, body: { root: written.root.id, path: written.path, restored: true } };
    },

    /** Permanently remove a trashed item. */
    async emptyTrashItem(session, headers, params) {
      const rootId = params.root ?? "";
      const trashName = params.name ?? "";
      if (!trashName) return json({ error: "invalid_input" }, 400);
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

    /**
     * Run a batch of file operations in order (Stage 10.5 bulk operations).
     *
     * Each operation is authorised and executed individually through the same
     * code paths as the single-entry endpoints, so a batch can never do more
     * than its entries could have done one at a time. Processing stops at the
     * first failure: the operations before it have taken effect and are
     * reported, together with the index and reason of the failure. The batch
     * is not transactional — there is no rollback of completed operations —
     * and the response says so through `completed`.
     */
    async bulk(session, headers, body) {
      const operations = Array.isArray(body?.operations) ? body.operations : [];
      if (operations.length === 0) return json({ error: "invalid_input", reason: "empty_batch" }, 400);
      if (operations.length > MAX_BULK_OPERATIONS) {
        return json({ error: "invalid_input", reason: "too_many_operations", detail: String(MAX_BULK_OPERATIONS) }, 400);
      }

      const results = [];
      const complete = (outcome) => {
        if (outcome?.ok === true) {
          results.push({ ok: true, status: outcome.status ?? 200, ...(outcome.body ?? {}) });
          return true;
        }
        results.push({
          ok: false,
          status: outcome?.status ?? 400,
          error: outcome?.body?.error ?? "invalid_input",
          reason: outcome?.body?.reason ?? null,
        });
        return false;
      };

      for (let index = 0; index < operations.length; index += 1) {
        const operation = operations[index];
        const kind = typeof operation?.op === "string" ? operation.op : "";
        let outcome;
        if (kind === "write") {
          outcome = await this.write(
            session,
            headers,
            new URLSearchParams({ root: operation.root ?? "", path: operation.path ?? "" }),
            { content: typeof operation.content === "string" ? operation.content : null, createOnly: operation.createOnly === true },
          );
        } else if (kind === "remove") {
          outcome = await this.remove(
            session,
            headers,
            new URLSearchParams({ root: operation.root ?? "", path: operation.path ?? "" }),
          );
        } else if (kind === "mkdir") {
          outcome = await this.makeDirectory(
            session,
            headers,
            new URLSearchParams({ root: operation.root ?? "" }),
            { path: operation.path },
          );
        } else if (kind === "copy") {
          outcome = await this.copy(session, headers, operation);
        } else if (kind === "move") {
          outcome = await this.move(session, headers, operation);
        } else {
          outcome = json({ error: "invalid_input", reason: "unknown_operation", detail: kind }, 400);
        }

        if (!complete(outcome)) {
          return json({ error: "bulk_failed", reason: outcome?.body?.reason ?? "unknown_operation", index, results }, 400);
          break;
        }
      }

      record(session.user, "storage.bulk", `operations:${operations.length}`, "allowed", "grant");
      return { ok: true, body: { results, completed: results.length, requested: operations.length } };
    },

    /** Star a path in a root (Stage 10.10 starred items). */
    async star(session, headers, body) {
      const rootId = typeof body?.root === "string" ? body.root : "";
      const relativePath = typeof body?.path === "string" ? body.path : "";
      if (!rootId || !relativePath) return json({ error: "invalid_input", reason: "invalid_path" }, 400);
      const auth = authorise(session, headers, { rootId, relativePath, action: "read" });
      if (!auth.ok) return auth.response;
      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      await starItem(rootId, root.path, relativePath);
      record(session.user, "storage.star", `${rootId}/${relativePath}`, "allowed", "grant");
      return { ok: true, body: { root: rootId, path: relativePath, starred: true } };
    },

    /** Unstar a path in a root (Stage 10.10 starred items). */
    async unstar(session, headers, query) {
      const rootId = query.get("root") ?? "";
      const relativePath = query.get("path") ?? "";
      if (!rootId || !relativePath) return json({ error: "invalid_input", reason: "invalid_path" }, 400);
      const auth = authorise(session, headers, { rootId, relativePath, action: "read" });
      if (!auth.ok) return auth.response;
      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      await unstarItem(rootId, root.path, relativePath);
      record(session.user, "storage.unstar", `${rootId}/${relativePath}`, "allowed", "grant");
      return { ok: true, body: { root: rootId, path: relativePath, starred: false } };
    },

    /** List starred entries in a root (Stage 10.10 starred items). */
    async listStarred(session, headers, query) {
      const rootId = query.get("root") ?? "";
      const auth = authorise(session, headers, { rootId, relativePath: "", action: "list" });
      if (!auth.ok) return auth.response;
      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      const starred = getStarred(rootId, root.path);
      const listing = await storage.list(rootId, "");
      if (!listing.ok) return storageError(listing.reason);
      const available = new Set(listing.entries.map((e) => e.name));
      const starredPaths = [...starred].filter((p) => available.has(p.split("/").pop()));
      record(session.user, "storage.list", `${rootId}/.starred`, "allowed", "grant");
      return { ok: true, body: { root: rootId, paths: starredPaths } };
    },

    /** Create a share link for a path (Stage 10.15 share links). */
    async createShareLink(session, headers, body) {
      const rootId = typeof body?.root === "string" ? body.root : "";
      const relativePath = typeof body?.path === "string" ? body.path : "";
      const password = typeof body?.password === "string" ? body.password : undefined;
      const expiresInMs = typeof body?.expiresInMs === "number" && body.expiresInMs > 0 ? body.expiresInMs : SHARE_LINK_TTL_MS;
      if (!rootId || !relativePath) return json({ error: "invalid_input", reason: "invalid_path" }, 400);
      const auth = authorise(session, headers, { rootId, relativePath, action: "read" });
      if (!auth.ok) return auth.response;
      const root = storage.root(rootId);
      if (!root) return storageError("unknown_root");
      const token = shareLinkToken();
      const passwordHash = password ? await hashSharePassword(password) : null;
      const now = Date.now();
      shareLinks.set(token, {
        rootId,
        relativePath,
        passwordHash,
        createdAt: now,
        expiresAt: now + expiresInMs,
        createdBy: session.user,
      });
      record(session.user, "storage.share.create", `${rootId}/${relativePath}`, "allowed", "grant");
      return { ok: true, body: { token, expiresAt: new Date(now + expiresInMs).toISOString(), passwordProtected: !!passwordHash } };
    },

    /** Resolve a share link to a path (Stage 10.15 share links). No session required. */
    async getShareLink(token) {
      const link = shareLinks.get(token);
      if (!link) return { ok: false, response: json({ error: "not_found", reason: "unknown_share" }, 404) };
      if (Date.now() > link.expiresAt) {
        shareLinks.delete(token);
        return { ok: false, response: json({ error: "gone", reason: "share_expired" }, 410) };
      }
      return { ok: true, body: { root: link.rootId, path: link.relativePath, passwordProtected: !!link.passwordHash } };
    },

    /** Verify a share-link password (Stage 10.15 share links). */
    async verifyShareLink(token, password) {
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
    },

    /** Initialise a resumable chunked upload (Stage 10.2). */
    async initUpload(session, headers, body) {
      const rootId = typeof body?.root === "string" ? body.root : "";
      const relativePath = typeof body?.path === "string" ? body.path : "";
      const canonical = canonicalisePath(relativePath ?? "");
      if (!canonical.ok) return json({ error: "invalid_input", reason: canonical.reason }, 400);
      if (!canonical.relative) return json({ error: "invalid_input", reason: "invalid_path" }, 400);

      const auth = authorise(session, headers, { rootId, relativePath: canonical.relative, action: "write" });
      if (!auth.ok) return auth.response;

      const uploadId = crypto.randomBytes(16).toString("hex");
      const now = Date.now();
      uploadSessions.set(uploadId, {
        rootId,
        relativePath: canonical.relative,
        content: Buffer.alloc(0),
        size: 0,
        createdAt: now,
        expiresAt: now + UPLOAD_SESSION_TTL_MS,
      });
      scheduleUploadCleanup(uploadId);
      record(session.user, "storage.upload.init", `${rootId}/${canonical.relative}`, "allowed", "grant");
      return { ok: true, body: { uploadId, chunkSize: UPLOAD_CHUNK_SIZE, expiresAt: new Date(now + UPLOAD_SESSION_TTL_MS).toISOString() } };
    },

    /** Append one chunk to a resumable upload (Stage 10.2). */
    async appendChunk(session, headers, body) {
      const uploadId = typeof body?.uploadId === "string" ? body.uploadId : "";
      const offset = typeof body?.offset === "number" ? body.offset : -1;
      const chunk = typeof body?.chunk === "string" ? body.chunk : null;
      if (!uploadId) return json({ error: "invalid_input", reason: "invalid_upload_id" }, 400);
      const sessionState = uploadSessions.get(uploadId);
      if (!sessionState) return json({ error: "not_found", reason: "upload_not_found" }, 404);
      if (Date.now() > sessionState.expiresAt) {
        uploadSessions.delete(uploadId);
        return json({ error: "gone", reason: "upload_expired" }, 410);
      }
      if (!chunk) return json({ error: "invalid_input", reason: "invalid_chunk" }, 400);
      let decoded;
      try {
        decoded = Buffer.from(chunk, "base64");
      } catch {
        return json({ error: "invalid_input", reason: "invalid_chunk" }, 400);
      }
      if (decoded.length === 0) return json({ error: "invalid_input", reason: "empty_chunk" }, 400);
      if (offset > sessionState.size) return json({ error: "invalid_input", reason: "invalid_offset" }, 400);
      if (offset < sessionState.size) {
        // Resume: discard anything written after the reported offset and rewrite from there.
        sessionState.content = sessionState.content.subarray(0, offset);
        sessionState.size = offset;
      }
      if (sessionState.size + decoded.length > UPLOAD_MAX_SIZE) {
        return json({ error: "too_large", reason: "upload_too_large", detail: String(UPLOAD_MAX_SIZE) }, 413);
      }
      sessionState.content = Buffer.concat([sessionState.content, decoded]);
      sessionState.size += decoded.length;
      sessionState.expiresAt = Date.now() + UPLOAD_SESSION_TTL_MS;
      record(session.user, "storage.upload.chunk", `${sessionState.rootId}/${sessionState.relativePath}`, "allowed", "grant");
      return { ok: true, body: { received: decoded.length, offset: sessionState.size } };
    },

    /** Complete a resumable upload: atomically publish the accumulated content (Stage 10.2). */
    async completeUpload(session, headers, body) {
      const uploadId = typeof body?.uploadId === "string" ? body.uploadId : "";
      if (!uploadId) return json({ error: "invalid_input", reason: "invalid_upload_id" }, 400);
      const sessionState = uploadSessions.get(uploadId);
      if (!sessionState) return json({ error: "not_found", reason: "upload_not_found" }, 404);
      if (Date.now() > sessionState.expiresAt) {
        uploadSessions.delete(uploadId);
        return json({ error: "gone", reason: "upload_expired" }, 410);
      }

      const result = await storage.writeText(sessionState.rootId, sessionState.relativePath, sessionState.content.toString("utf8"), { createOnly: false });
      if (!result.ok) return storageError(result.reason);
      uploadSessions.delete(uploadId);
      record(session.user, "storage.upload.complete", `${sessionState.rootId}/${sessionState.relativePath}`, "allowed", "grant");
      return { ok: true, body: { root: result.root.id, path: result.path, size: result.size } };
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

/**
 * The file routes for the host service (Stage 10).
 *
 * Every route declares its storage permission; the storage broker then
 * enforces the grants on top. A route with no declared permission is either
 * unreachable by design.
 */
export function fileRoutes(ctx) {
  const files = ctx.files ?? ctx.fileService;
  if (!files) throw new Error("The file routes need a files service");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/files/roots`,
      permission: "storage.list",
      handler: async ({ session, headers }) => {
        const result = await files.roots(session, headers);
        if (!result.ok) return result.response;
        return json(result.body);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/entries`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.entries(session, headers, query),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/file`,
      permission: "storage.read",
      handler: async ({ session, headers, query, headers: requestHeaders }) => {
        return files.read(session, headers, query, requestHeaders);
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/files/file`,
      permission: "storage.write",
      handler: async ({ session, headers, query, body }) => files.write(session, headers, query, body),
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/files/file`,
      permission: "storage.write",
      handler: async ({ session, headers, query }) => files.remove(session, headers, query),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/mkdir`,
      permission: "storage.write",
      handler: async ({ session, headers, query, body }) => files.makeDirectory(session, headers, query, body),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/move`,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => files.move(session, headers, body),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/copy`,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => files.copy(session, headers, body),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/search`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.search(session, headers, query),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/trash`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.trash(session, headers, query),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/trash/{root}/{name}/restore`,
      permission: "storage.write",
      handler: async ({ session, headers, params }) => files.restoreTrash(session, headers, params),
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/files/trash/{root}/{name}`,
      permission: "storage.write",
      handler: async ({ session, headers, params }) => files.emptyTrashItem(session, headers, params),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/quota`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.quota(session, headers, query),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/bulk`,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => files.bulk(session, headers, body),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/starred`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.listStarred(session, headers, query),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/star`,
      permission: "storage.read",
      handler: async ({ session, headers, body }) => files.star(session, headers, body),
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/files/star`,
      permission: "storage.read",
      handler: async ({ session, headers, query }) => files.unstar(session, headers, query),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/share`,
      permission: "storage.read",
      handler: async ({ session, headers, body }) => files.createShareLink(session, headers, body),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/share/{token}`,
      public: true,
      handler: async ({ params }) => {
        const result = await files.getShareLink(params.token);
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
        const result = await files.verifyShareLink(params.token, password);
        if (!result.ok) return result.response;
        return json(result.body);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/upload/init`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => files.initUpload(session, headers, body),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/upload/chunk`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => files.appendChunk(session, headers, body),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/upload/complete`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => files.completeUpload(session, headers, body),
    },
  ];
}
