/**
 * Resumable, binary-safe, disk-spooled chunked uploads (Stage 10.2 / F1).
 *
 * Upload sessions live in <stateDir>/uploads/, outside every storage root.
 * Each session has a `<id>.part` spool file (raw bytes, appended per chunk) and
 * a `<id>.json` metadata file. Sessions survive a service restart: metadata is
 * loaded at startup and expired sessions are purged by a cleanup task.
 *
 * Bytes are never converted to a string, so binary files are preserved
 * bit-for-bit. Completion publishes via storage.writeFromFile (temp file + fsync
 * + rename + fsync directory).
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { API_PREFIX, json } from "./routes.js";
import { canonicalisePath } from "./storage.js";

/** Default limits (configurable via config.limits). */
const DEFAULT_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_CHUNK_MAX_BYTES = 4 * 1024 * 1024;           // 4 MiB
const DEFAULT_MAX_SESSIONS_PER_USER = 3;
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;        // 24 h

/** Base64 alphabet validation: strict decode rejects anything outside [A-Za-z0-9+/=]. */
const BASE64_SAFE = /^[A-Za-z0-9+/]*={0,2}$/;

function isStrictBase64(input) {
  if (typeof input !== "string" || input.length === 0) return false;
  if (input.length % 4 !== 0) return false;
  return BASE64_SAFE.test(input);
}

/**
 * Create the upload service.
 *
 * ctx: { storage, grants, appIdentity, users, stateDir, audit, logger, limits? }
 *   limits.uploadMaxBytes, limits.chunkMaxBytes, limits.maxSessionsPerUser,
 *   limits.sessionTtlMs
 */
export function createUploadService({
  storage,
  grants,
  appIdentity,
  users,
  stateDir,
  audit,
  logger,
  limits = {},
} = {}) {
  const uploadMaxBytes = limits.uploadMaxBytes ?? DEFAULT_UPLOAD_MAX_BYTES;
  const chunkMaxBytes = limits.chunkMaxBytes ?? DEFAULT_CHUNK_MAX_BYTES;
  const maxSessionsPerUser = limits.maxSessionsPerUser ?? DEFAULT_MAX_SESSIONS_PER_USER;
  const sessionTtlMs = limits.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;

  const spoolDir = path.join(stateDir, "uploads");

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  /** Resolve the subject a request acts as (user or owned app). */
  function subjectFor(session, headers) {
    const user = { type: "user", id: session?.user };
    const declared = headers?.[appIdentity ? "x-ros-app-id" : null];
    if (typeof declared === "string" && declared && appIdentity) {
      const app = appIdentity.get(declared);
      if (app && app.owner === session?.user) {
        return { ok: true, subject: { type: "app", id: app.id }, user: session?.user };
      }
    }
    return { ok: true, subject: user, user: session?.user };
  }

  /** Authorise a write on a root/path for a subject. Returns {ok, rootId, relativePath} or {ok:false, status, body}. */
  function authorise(subject, rootId, relativePath) {
    const canonical = canonicalisePath(relativePath ?? "");
    if (!canonical.ok) return { ok: false, status: 400, body: { error: "invalid_input", reason: canonical.reason } };
    const decision = grants.evaluate({ subject, rootId, relativePath: canonical.relative, action: "write" });
    if (!decision.allowed) {
      const status = decision.reason === "unknown_root" ? 404 : 403;
      return { ok: false, status, body: { error: "permission_denied", reason: decision.reason } };
    }
    return { ok: true, rootId, relativePath: canonical.relative };
  }

  /** Metadata path for a session id. */
  function metaPath(uploadId) {
    return path.join(spoolDir, `${uploadId}.json`);
  }

  /** Spool path for a session id. */
  function partPath(uploadId) {
    return path.join(spoolDir, `${uploadId}.part`);
  }

  /** Ensure the spool directory exists. */
  async function ensureSpoolDir() {
    try {
      await fs.mkdir(spoolDir, { recursive: true, mode: 0o700 });
    } catch {
      // Best effort; per-session operations will surface their own errors.
    }
  }

  /** Load sessions from disk at startup; delete expired ones. */
  async function loadSessions() {
    await ensureSpoolDir();
    const now = Date.now();
    try {
      const names = await fs.readdir(spoolDir);
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const uploadId = name.slice(0, -".json".length);
        try {
          const raw = await fs.readFile(metaPath(uploadId), "utf8");
          const meta = JSON.parse(raw);
          if (now > meta.expiresAt) {
            await fs.unlink(metaPath(uploadId)).catch(() => {});
            await fs.unlink(partPath(uploadId)).catch(() => {});
          }
        } catch {
          await fs.unlink(metaPath(uploadId)).catch(() => {});
          await fs.unlink(partPath(uploadId)).catch(() => {});
        }
      }
    } catch {
      // Spool dir may not exist yet.
    }
  }

  /** Count non-expired sessions for a user. */
  async function countSessionsFor(user) {
    await ensureSpoolDir();
    let count = 0;
    const now = Date.now();
    try {
      const names = await fs.readdir(spoolDir);
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        try {
          const meta = JSON.parse(await fs.readFile(metaPath(name.slice(0, -5)), "utf8"));
          if (meta.user === user && now <= meta.expiresAt) count += 1;
        } catch {
          // Ignore unreadable metadata.
        }
      }
    } catch {
      // No spool dir yet.
    }
    return count;
  }

  /** Read session metadata, returning null when missing or expired. */
  async function readSession(uploadId) {
    try {
      const raw = await fs.readFile(metaPath(uploadId), "utf8");
      const meta = JSON.parse(raw);
      if (Date.now() > meta.expiresAt) {
        await fs.unlink(metaPath(uploadId)).catch(() => {});
        await fs.unlink(partPath(uploadId)).catch(() => {});
        return null;
      }
      return meta;
    } catch {
      return null;
    }
  }

  /** Write session metadata atomically. */
  async function writeSession(meta) {
    const temp = path.join(spoolDir, `.${meta.id}.tmp.${crypto.randomBytes(8).toString("hex")}.json`);
    await fs.writeFile(temp, JSON.stringify(meta, null, 2), "utf8");
    await fs.rename(temp, metaPath(meta.id));
  }

  /** Delete a session's metadata and spool file. */
  async function deleteSession(uploadId) {
    await fs.unlink(metaPath(uploadId)).catch(() => {});
    await fs.unlink(partPath(uploadId)).catch(() => {});
  }

  /** Clean up expired upload sessions and orphan spool files.
   *
   *  A session whose `expiresAt` is in the past is expired: its metadata and
   *  spool file are deleted. A `.part` file with no matching `.json` metadata
   *  file is orphaned (a crash mid-upload can leave one behind); if it is older
   *  than one hour it is deleted too. Returns `{ expiredSessions, orphanParts }`.
   */
  async function cleanupSessions(nowMs) {
    await ensureSpoolDir();
    let expiredSessions = 0;
    let orphanParts = 0;
    let names;
    try {
      names = await fs.readdir(spoolDir);
    } catch {
      return { expiredSessions: 0, orphanParts: 0 };
    }
    const metadataIds = new Set();
    const partIds = new Set();
    for (const name of names) {
      if (name.endsWith(".json")) {
        metadataIds.add(name.slice(0, -".json".length));
      } else if (name.endsWith(".part")) {
        partIds.add(name.slice(0, -".part".length));
      }
    }
    const oneHourMs = 60 * 60 * 1000;
    for (const uploadId of metadataIds) {
      let meta;
      try {
        meta = JSON.parse(await fs.readFile(metaPath(uploadId), "utf8"));
      } catch {
        // Unreadable metadata is not a usable session; leave both files alone
        // (loadSessions decides what to do with unreadable metadata).
        continue;
      }
      if (typeof meta.expiresAt === "number" && nowMs > meta.expiresAt) {
        await fs.unlink(metaPath(uploadId)).catch(() => {});
        await fs.unlink(partPath(uploadId)).catch(() => {});
        partIds.delete(uploadId);
        expiredSessions += 1;
      }
    }
    for (const uploadId of partIds) {
      try {
        const stat = await fs.stat(partPath(uploadId));
        if (nowMs - stat.mtimeMs > oneHourMs) {
          await fs.unlink(partPath(uploadId)).catch(() => {});
          orphanParts += 1;
        }
      } catch {
        // Already removed.
      }
    }
    return { expiredSessions, orphanParts };
  }

  /** Initialise a resumable upload session. */
  async function initUpload({ session, headers, root, path: relativePath, totalSize, sha256, createOnly }) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { subject, user } = resolved;

    const auth = authorise(subject, root, relativePath);
    if (!auth.ok) return auth;

    if (typeof totalSize !== "number" || !Number.isFinite(totalSize) || totalSize < 0) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_total_size" } };
    }
    if (totalSize > uploadMaxBytes) {
      return { ok: false, status: 413, body: { error: "too_large", reason: "upload_too_large", detail: String(uploadMaxBytes) } };
    }

    // Quota check at init: totalSize must fit in the user's remaining home-root quota.
    if (users && user && root === `home-${user}`) {
      const usage = await users.quotaUsage(user);
      if (usage.ok) {
        const userRecord = users.get(user);
        const limit = userRecord?.quota?.storageBytes ?? null;
        if (limit !== null && usage.bytes + totalSize > limit) {
          record(user, "storage.upload.init", `${root}/${auth.relativePath}`, "denied", "quota_exceeded");
          return { ok: false, status: 403, body: { error: "permission_denied", reason: "quota_exceeded" } };
        }
      }
    }

    // Session cap per user.
    if (user) {
      const count = await countSessionsFor(user);
      if (count >= maxSessionsPerUser) {
        record(user, "storage.upload.init", `${root}/${auth.relativePath}`, "denied", "too_many_sessions");
        return { ok: false, status: 403, body: { error: "permission_denied", reason: "too_many_sessions" } };
      }
    }

    const now = Date.now();
    const uploadId = crypto.randomBytes(16).toString("hex");
    const meta = {
      id: uploadId,
      user: user ?? null,
      root,
      path: auth.relativePath,
      totalSize,
      sha256: sha256 ?? null,
      received: 0,
      createdAt: now,
      expiresAt: now + sessionTtlMs,
    };

    await ensureSpoolDir();
    await writeSession(meta);
    await fs.writeFile(partPath(uploadId), Buffer.alloc(0));

    record(user ?? "app", "storage.upload.init", `${root}/${auth.relativePath}`, "allowed", "grant");
    return {
      ok: true,
      status: 200,
      body: {
        uploadId,
        chunkSize: chunkMaxBytes,
        expiresAt: new Date(now + sessionTtlMs).toISOString(),
      },
    };
  }

  /** Append one chunk to a resumable upload. */
  async function appendChunk({ session, headers, uploadId, offset, chunk }) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { subject, user } = resolved;

    if (typeof uploadId !== "string" || !uploadId) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_upload_id" } };
    }
    if (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_offset" } };
    }
    if (!isStrictBase64(chunk)) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_chunk" } };
    }

    const decoded = Buffer.from(chunk, "base64");
    if (decoded.length === 0) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "empty_chunk" } };
    }
    if (decoded.length > chunkMaxBytes) {
      return { ok: false, status: 413, body: { error: "too_large", reason: "chunk_too_large", detail: String(chunkMaxBytes) } };
    }

    const meta = await readSession(uploadId);
    if (!meta) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "upload_not_found" } };
    }
    if (user && meta.user !== user) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "upload_not_found" } };
    }

    if (offset > meta.received) {
      return { ok: false, status: 409, body: { error: "invalid_input", reason: "invalid_offset", offset: meta.received } };
    }
    if (offset < meta.received) {
      try {
        await fs.truncate(partPath(uploadId), offset);
      } catch {
        return { ok: false, status: 409, body: { error: "invalid_input", reason: "upload_spool_unavailable", offset: meta.received } };
      }
      meta.received = offset;
    }

    try {
      const handle = await fs.open(partPath(uploadId), "a");
      try {
        await handle.write(decoded);
      } finally {
        await handle.close();
      }
    } catch {
      return { ok: false, status: 500, body: { error: "write_failed", reason: "spool_write_failed" } };
    }

    const newReceived = meta.received + decoded.length;
    if (newReceived > meta.totalSize) {
      await fs.truncate(partPath(uploadId), meta.received).catch(() => {});
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "chunk_exceeds_total_size", offset: meta.received } };
    }

    meta.received = newReceived;
    meta.expiresAt = Date.now() + sessionTtlMs;
    await writeSession(meta);

    record(user ?? "app", "storage.upload.chunk", `${meta.root}/${meta.path}`, "allowed", "grant");
    return { ok: true, status: 200, body: { received: decoded.length, offset: newReceived } };
  }

  /** Complete a resumable upload: verify and publish atomically. */
  async function completeUpload({ session, headers, uploadId }) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { user } = resolved;

    if (typeof uploadId !== "string" || !uploadId) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "invalid_upload_id" } };
    }

    const meta = await readSession(uploadId);
    if (!meta) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "upload_not_found" } };
    }
    if (user && meta.user !== user) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "upload_not_found" } };
    }

    if (meta.received !== meta.totalSize) {
      return { ok: false, status: 400, body: { error: "invalid_input", reason: "upload_incomplete", offset: meta.received, totalSize: meta.totalSize } };
    }

    // SHA-256 verification when a digest was provided.
    if (meta.sha256) {
      const hash = crypto.createHash("sha256");
      const handle = await fs.open(partPath(uploadId), "r");
      try {
        const BUF_SIZE = 1024 * 1024;
        const buf = Buffer.alloc(BUF_SIZE);
        let bytesRead;
        while ((bytesRead = (await handle.read(buf, 0, BUF_SIZE, null)).bytesRead) > 0) {
          hash.update(buf.subarray(0, bytesRead));
        }
      } finally {
        await handle.close().catch(() => {});
      }
      const actual = hash.digest("hex");
      if (actual !== meta.sha256) {
        record(meta.user ?? "app", "storage.upload.complete", `${meta.root}/${meta.path}`, "denied", "sha256_mismatch");
        await deleteSession(uploadId);
        return { ok: false, status: 400, body: { error: "invalid_input", reason: "sha256_mismatch" } };
      }
    }

    // Quota check at complete using the final size.
    if (users && user && meta.root === `home-${user}`) {
      const usage = await users.quotaUsage(user);
      if (usage.ok) {
        const userRecord = users.get(user);
        const limit = userRecord?.quota?.storageBytes ?? null;
        if (limit !== null && usage.bytes + meta.totalSize > limit) {
          record(user, "storage.upload.complete", `${meta.root}/${meta.path}`, "denied", "quota_exceeded");
          await deleteSession(uploadId);
          return { ok: false, status: 403, body: { error: "permission_denied", reason: "quota_exceeded" } };
        }
      }
    }

    // Publish via writeFromFile: temp file, stream-copy spool, fsync, rename, fsync dir.
    const published = await storage.writeFromFile(meta.root, meta.path, partPath(uploadId), { createOnly: false });
    if (!published.ok) {
      record(meta.user ?? "app", "storage.upload.complete", `${meta.root}/${meta.path}`, "denied", published.reason);
      await deleteSession(uploadId);
      return { ok: false, status: 400, body: { error: "invalid_input", reason: published.reason } };
    }

    await deleteSession(uploadId);
    record(meta.user ?? "app", "storage.upload.complete", `${meta.root}/${meta.path}`, "allowed", "grant");
    return { ok: true, status: 200, body: { root: published.root, path: published.path, size: published.size } };
  }

  /** Get upload session info (for resume after reload). */
  async function getUpload({ session, headers, uploadId }) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { user } = resolved;

    const meta = await readSession(uploadId);
    if (!meta) {
      return { ok: false, status: 410, body: { error: "gone", reason: "upload_expired" } };
    }
    if (user && meta.user !== user) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "upload_not_found" } };
    }
    return { ok: true, status: 200, body: { offset: meta.received, totalSize: meta.totalSize, expiresAt: new Date(meta.expiresAt).toISOString() } };
  }

  /** Cancel an upload session. */
  async function cancelUpload({ session, headers, uploadId }) {
    const resolved = subjectFor(session, headers);
    if (!resolved.ok) {
      return { ok: false, status: 403, body: { error: "permission_denied", reason: resolved.reason } };
    }
    const { user } = resolved;

    const meta = await readSession(uploadId);
    if (!meta) {
      return { ok: false, status: 410, body: { error: "gone", reason: "upload_expired" } };
    }
    if (user && meta.user !== user) {
      return { ok: false, status: 404, body: { error: "not_found", reason: "upload_not_found" } };
    }
    await deleteSession(uploadId);
    record(meta.user ?? "app", "storage.upload.cancel", `${meta.root}/${meta.path}`, "allowed", "grant");
    return { ok: true, status: 200, body: { uploadId, cancelled: true } };
  }

  return {
    initUpload,
    appendChunk,
    completeUpload,
    getUpload,
    cancelUpload,
    loadSessions,
    countSessionsFor,
    cleanupSessions,
  };
}

/**
 * The upload routes for the host service (Stage 10 / F1).
 *
 * Every route requires a session and the storage.write permission; the grant
 * store then authorises the destination root and path for the init request.
 */
export function uploadRoutes(ctx) {
  const uploads = ctx.uploads ?? ctx.uploadService;
  if (!uploads) throw new Error("The upload routes need an upload service");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  return [
    {
      method: "POST",
      path: `${API_PREFIX}/files/upload/init`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => {
        const outcome = await uploads.initUpload({
          session,
          headers,
          root: typeof body?.root === "string" ? body.root : "",
          path: typeof body?.path === "string" ? body.path : "",
          totalSize: typeof body?.totalSize === "number" ? body.totalSize : null,
          sha256: typeof body?.sha256 === "string" ? body.sha256 : null,
          createOnly: body?.createOnly === true,
        });
        return json(outcome.body, outcome.status);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/upload/chunk`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => {
        const outcome = await uploads.appendChunk({
          session,
          headers,
          uploadId: typeof body?.uploadId === "string" ? body.uploadId : "",
          offset: typeof body?.offset === "number" ? body.offset : null,
          chunk: typeof body?.chunk === "string" ? body.chunk : null,
        });
        return json(outcome.body, outcome.status);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/upload/complete`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => {
        const outcome = await uploads.completeUpload({
          session,
          headers,
          uploadId: typeof body?.uploadId === "string" ? body.uploadId : "",
        });
        return json(outcome.body, outcome.status);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/upload/{id}`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, params }) => {
        const outcome = await uploads.getUpload({ session, headers, uploadId: params.id });
        return json(outcome.body, outcome.status);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/files/upload/{id}`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, params }) => {
        const outcome = await uploads.cancelUpload({ session, headers, uploadId: params.id });
        return json(outcome.body, outcome.status);
      },
    },
  ];
}
