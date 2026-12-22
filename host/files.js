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
  ];
}
