/**
 * rOS host service (rosd) - HTTP server skeleton.
 *
 * Loopback only, unprivileged, no arbitrary command execution. The service exposes the
 * endpoints defined in docs/API.md and nothing else.
 *
 * Usage:
 *   node host/server.js [--config path/to/config.json]
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { API_PREFIX, createRoutes, matchRoute } from "./api.js";
import {
  CSRF_HEADER,
  buildClearSessionCookie,
  buildSessionCookie,
  checkCsrf,
  checkOrigin,
  createSessionStore,
  ensureCredentialsFile,
  parseCookies,
} from "./auth.js";
import { createAppIdentityRegistry, APP_ID_HEADER } from "./appidentity.js";
import { createAppManager } from "./apps.js";
import { createAuditStream } from "./audit.js";
import { createBackupService } from "./backup.js";
import { createCatalogue } from "./catalogue.js";
import { loadConfig } from "./config.js";
import { createDeviceService } from "./devices.js";
import { createGrantStore } from "./grants.js";
import { createLogger } from "./log.js";
import { createPortabilityService } from "./portability.js";
import { createRateLimiter, evaluatePermission, SAFE_METHODS } from "./policy.js";
import { createRemoteService } from "./remote.js";
import { createRepositoryService } from "./repository.js";
import { createRegistry } from "./registry.js";
import { createNoneAdapter, createRuntimeRegistry } from "./runtime.js";
import { createImportService } from "./import.js";
import { createContainerAdapter } from "./runtime-container.js";
import { createStorage } from "./storage.js";
import { createFilesService } from "./files.js";
import { createUploadService } from "./files-upload.js";
import { createBulkService } from "./files-bulk.js";
import { createStarredService } from "./files-starred.js";
import { createShareService } from "./files-share.js";
import { createTasksService } from "./tasks.js";
import { createUpdateService } from "./updates.js";
import { createUserStore } from "./users.js";

const VERSION = "0.1.0";

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(text);
}

function sendError(res, status, code, message, requestId, headers = {}) {
  sendJson(res, status, { error: { code, message, requestId } }, headers);
}

const ERROR_MESSAGES = {
  bad_request: "The request could not be understood.",
  unauthenticated: "A valid session is required.",
  permission_denied: "The operation is not permitted.",
  not_found: "Unknown endpoint.",
  conflict: "The request conflicts with the current state.",
  invalid_input: "The request contains invalid input.",
  too_large: "The request or response is too large.",
  rate_limited: "Too many requests.",
  unsupported_media_type: "The request media type is not supported.",
  method_not_allowed: "The method is not allowed for this endpoint.",
  origin_rejected: "The request origin is not allowed.",
  csrf_failed: "The CSRF token is missing or invalid.",
  internal_error: "The request could not be completed.",
};

/**
 * Convert a handler error body into the documented error envelope.
 *
 * Handlers return a short form such as { error: "invalid_input", reason: "..." }.
 * The wire format is always { error: { code, message, requestId } } with an
 * optional reason; an optional detail field is forwarded when present.
 */
function errorEnvelope(body, requestId) {
  const source = body && typeof body === "object" ? body : {};
  const code = typeof source.error === "string" ? source.error : "internal_error";
  const envelope = {
    code,
    message: typeof source.message === "string" ? source.message : ERROR_MESSAGES[code] ?? "The request could not be completed.",
    requestId,
  };
  if (typeof source.reason === "string") envelope.reason = source.reason;
  if (typeof source.detail === "string") envelope.detail = source.detail;
  if (Array.isArray(source.detail)) envelope.detail = source.detail;
  if (typeof source.offset === "number") envelope.offset = source.offset;
  if (typeof source.index === "number") envelope.index = source.index;
  if (Array.isArray(source.results)) envelope.results = source.results;
  return { error: envelope };
}

// If a client sends more than this, the connection is reset: the request is
// clearly abusive and there is no point in reading any further. Bodies between
// maxBytes and this cap are still read to completion so the client receives a
// clean 413 response instead of a connection reset.
const ABSOLUTE_MAX_BYTES = 64 * 1024 * 1024;

/** Read a request body with a hard size limit. */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > ABSOLUTE_MAX_BYTES) {
        req.destroy();
        reject(Object.assign(new Error("Request body too large"), { code: "too_large" }));
        return;
      }
      if (size > maxBytes) {
        // Keep reading so the client can finish sending and receive the 413
        // response instead of a connection reset, but stop buffering the body.
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Request body too large"), { code: "too_large" }));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

/**
 * Create the service. Returns { server, config, sessions, audit, logger }.
 */
export function createService({ config, logger, audit, sessions, fetch = null, now = null, adapters = null } = {}) {
  const resolvedConfig = config ?? loadConfig(null);
  const resolvedLogger =
    logger ??
    createLogger({
      level: resolvedConfig.logLevel,
      file: resolvedConfig.logFile,
    });
  const resolvedAudit = audit ?? createAuditStream({ stateDir: resolvedConfig.stateDir, logger: resolvedLogger });
  const resolvedSessions =
    sessions ??
    createSessionStore({
      lifetimeSeconds: resolvedConfig.session.lifetimeSeconds,
      idleTimeoutSeconds: resolvedConfig.session.idleTimeoutSeconds,
      maxPerUser: resolvedConfig.session.maxPerUser,
    });
  const resolvedNow = now ?? (() => Date.now());
  const rateLimiter = createRateLimiter({
    limitPerMinute: resolvedConfig.limits.ratePerMinute,
    now: resolvedNow,
  });
  // R3.7: tag-to-digest resolution for Compose imports. Every resolution is
  // audited and rate-limited per actor.
  const registry = createRegistry({
    audit: resolvedAudit,
    logger: resolvedLogger,
    now: resolvedNow,
  });
  const startedAt = new Date().toISOString();
  const storage = createStorage({ roots: resolvedConfig.storageRoots, logger: resolvedLogger });
  const appIdentity = createAppIdentityRegistry({ stateDir: resolvedConfig.stateDir, logger: resolvedLogger });
  const grants = createGrantStore({
    stateDir: resolvedConfig.stateDir,
    roots: resolvedConfig.storageRoots,
    logger: resolvedLogger,
    audit: resolvedAudit,
    appIdentity,
  });
  // Stage 4: the catalogue, the runtime registry, and the application manager.
  // The only registered runtime is the "none" adapter, which runs no application
  // code.
  const catalogue = createCatalogue({
    directory: resolvedConfig.catalogueDir,
    logger: resolvedLogger,
  });
  // Stage 5: the container runtime. It is registered only when the configuration
  // switches it on, because an unconfigured service must not be able to reach a
  // container engine at all.
  const runtimeAdapters = (Array.isArray(adapters) ? adapters : []).concat([createNoneAdapter()]);
  const ociConfig = resolvedConfig.runtimes?.oci;
  if (ociConfig?.enabled) {
    const container = createContainerAdapter({
      binary: ociConfig.binary,
      endpoint: ociConfig.endpoint,
      storage,
      grants,
      roots: resolvedConfig.storageRoots,
      stateDir: resolvedConfig.stateDir,
      limits: ociConfig.limits,
      logger: resolvedLogger,
    });
    runtimeAdapters.push(container);
    resolvedLogger.info("Container runtime enabled", {
      binary: ociConfig.binary,
      endpoint: ociConfig.endpoint,
    });
  }
  const runtimes = createRuntimeRegistry({
    adapters: runtimeAdapters,
    logger: resolvedLogger,
  });
  const apps = createAppManager({
    stateDir: resolvedConfig.stateDir,
    catalogue,
    runtimes,
    grants,
    appIdentity,
    storage,
    storageRoots: resolvedConfig.storageRoots,
    ports: resolvedConfig.ports,
    logger: resolvedLogger,
    audit: resolvedAudit,
  });

  // Stage 6: the platform services. Each one is created here so that it is part of
  // the service's context, and each one contributes its own routes with its own
  // permissions. A service that is not configured contributes nothing.
  const users = createUserStore({
    stateDir: resolvedConfig.stateDir,
    logger: resolvedLogger,
    storage,
    sessions: resolvedSessions,
    apps,
    grants,
  });
  const files = createFilesService({
    storage,
    grants,
    appIdentity,
    users,
    audit: resolvedAudit,
    logger: resolvedLogger,
  });
  const uploads = createUploadService({
    storage,
    grants,
    appIdentity,
    users,
    stateDir: resolvedConfig.stateDir,
    audit: resolvedAudit,
    logger: resolvedLogger,
    limits: resolvedConfig.limits,
  });

  // C3: purge expired upload sessions and orphan spool files at startup. The
  // upload-cleanup task action can be scheduled hourly via the task API.
  // createService is synchronous, so this runs fire-and-forget right after
  // creation; errors are logged but never block service start.
  uploads.cleanupSessions(Date.now()).then((cleanup) => {
    if (cleanup.expiredSessions || cleanup.orphanParts) {
      logger?.info("Upload startup cleanup", cleanup);
    }
  }).catch((error) => {
    logger?.error("Upload startup cleanup failed", { error: error.message });
  });
  const bulk = createBulkService({ files, audit: resolvedAudit, logger: resolvedLogger });
  const starred = createStarredService({
    stateDir: resolvedConfig.stateDir,
    storage,
    grants,
    appIdentity,
    users,
    audit: resolvedAudit,
    logger: resolvedLogger,
  });
  // Share links are opt-in: the routes are only registered when the
  // `shareLinks` config flag is explicitly enabled (defaults to false).
  const shareLinks = resolvedConfig.shareLinks === true
    ? createShareService({ stateDir: resolvedConfig.stateDir, storage, grants, appIdentity, users, audit: resolvedAudit, logger: resolvedLogger })
    : null;
  const backups = createBackupService({
    stateDir: resolvedConfig.stateDir,
    storage,
    logger: resolvedLogger,
  });
  const repository = createRepositoryService({
    catalogue,
    stateDir: resolvedConfig.stateDir,
    logger: resolvedLogger,
    fetchImpl: fetch ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : undefined),
  });
  const tasks = createTasksService({
    stateDir: resolvedConfig.stateDir,
    apps,
    backups,
    repository,
    storage,
    uploads,
    roots: resolvedConfig.storageRoots,
    logger: resolvedLogger,
  });
  const remote = createRemoteService({
    stateDir: resolvedConfig.stateDir,
    config: resolvedConfig,
    logger: resolvedLogger,
  });
  const devices = createDeviceService({
    stateDir: resolvedConfig.stateDir,
    appIdentity,
    logger: resolvedLogger,
    audit: resolvedAudit,
  });
  const updates = createUpdateService({
    stateDir: resolvedConfig.stateDir,
    logger: resolvedLogger,
    audit: resolvedAudit,
    recovery: {
      list: () => backups.list(),
      restore: (id, options) => backups.restore(id, options),
    },
  });
  const portability = createPortabilityService({
    apps,
    config: resolvedConfig,
    logger: resolvedLogger,
  });
  // R3.9: Compose import previews and commits. The service shares the registry
  // resolver, the user store (quotas), and the application manager (installs).
  const importService = createImportService({
    registry,
    users,
    apps,
    audit: resolvedAudit,
    config: resolvedConfig,
    fetch: fetch ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : undefined),
    repository,
    now: resolvedNow,
    logger: resolvedLogger,
  });

  const routes = createRoutes({
    config: resolvedConfig,
    sessions: resolvedSessions,
    audit: resolvedAudit,
    logger: resolvedLogger,
    startedAt,
    version: VERSION,
    storage,
    grants,
    appIdentity,
    apps,
    files,
    catalogue,
    runtimes,
    users,
    backups,
    repository,
    tasks,
    remote,
    devices,
    updates,
    portability,
    importService,
    uploads,
    bulk,
    starred,
    shareLinks,
  });

  const server = http.createServer(async (req, res) => {
    const requestId = Math.random().toString(36).slice(2, 10);
    res.setHeader("X-Request-Id", requestId);

    let url;
    try {
      url = new URL(req.url, `http://${resolvedConfig.host}:${resolvedConfig.port}`);
    } catch {
      sendError(res, 400, "bad_request", "The request URL could not be parsed.", requestId);
      return;
    }
    const pathname = url.pathname;

    // CORS: only configured origins, with credentials. Never a wildcard origin.
    const origin = req.headers.origin ?? null;
    if (origin && resolvedConfig.allowedOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
      res.setHeader(
        "Access-Control-Allow-Headers",
        `Content-Type, ${CSRF_HEADER}, ${APP_ID_HEADER}`,
      );
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!pathname.startsWith(API_PREFIX) && !pathname.startsWith("/s/")) {
      sendError(res, 404, "not_found", "Unknown endpoint.", requestId);
      return;
    }

    const match = matchRoute(routes, req.method, pathname);
    if (!match) {
      sendError(res, 404, "not_found", "Unknown endpoint.", requestId);
      return;
    }
    const { route, params } = match;

    // Origin check: required for state-changing requests, enforced for all requests
    // that carry an Origin header.
    const isSafe = SAFE_METHODS.has(req.method);
    const originCheck = checkOrigin(origin, resolvedConfig.allowedOrigins, { requireOrigin: !isSafe });
    if (!originCheck.ok) {
      resolvedAudit.record({
        requestId,
        actor: null,
        action: `${req.method} ${pathname}`,
        object: "api",
        decision: "denied",
        reason: originCheck.reason,
      });
      sendError(res, 403, "origin_rejected", "The request origin is not allowed.", requestId);
      return;
    }

    // Session
    const cookies = parseCookies(req.headers.cookie);
    const session = resolvedSessions.get(cookies.ros_session);

    if (!route.public && !route.requiresSession && !session) {
      sendError(res, 401, "unauthenticated", "A valid session is required.", requestId);
      return;
    }
    if (route.requiresSession && !session) {
      sendError(res, 401, "unauthenticated", "A valid session is required.", requestId);
      return;
    }

    // CSRF for state-changing requests
    if (!isSafe && session) {
      const csrf = checkCsrf(session, req.headers[CSRF_HEADER]);
      if (!csrf.ok) {
        resolvedAudit.record({
          requestId,
          actor: session.user,
          action: `${req.method} ${pathname}`,
          object: "api",
          decision: "denied",
          reason: csrf.reason,
        });
        sendError(res, 403, "csrf_failed", "The CSRF token is missing or invalid.", requestId);
        return;
      }
    }

    // Rate limit
    const rateKey = session ? session.id : `anon:${req.socket.remoteAddress ?? "unknown"}`;
    const rate = rateLimiter.check(rateKey);
    if (!rate.allowed) {
      sendError(res, 429, "rate_limited", "Too many requests.", requestId);
      return;
    }

    // Permission check (default deny)
    if (route.permission) {
      const decision = evaluatePermission(session, route.permission);
      if (!decision.allowed) {
        resolvedAudit.record({
          requestId,
          actor: session?.user ?? null,
          action: `${req.method} ${pathname}`,
          object: route.permission,
          decision: "denied",
          reason: decision.reason,
        });
        resolvedLogger.warn("Permission denied", {
          requestId,
          actor: session?.user ?? null,
          action: `${req.method} ${pathname}`,
          reason: decision.reason,
        });
        const status = decision.reason === "unauthenticated" ? 401 : 403;
        sendError(res, status, decision.reason === "unauthenticated" ? "unauthenticated" : "permission_denied", `Permission '${route.permission}' is required for this operation.`, requestId);
        return;
      }
    }

    // Request body
    let body = null;
    if (!isSafe) {
      let raw;
      try {
        raw = await readBody(req, resolvedConfig.limits.maxRequestBytes);
      } catch (error) {
        if (error.code === "too_large") {
          sendError(res, 413, "too_large", "The request body is too large.", requestId);
          return;
        }
        sendError(res, 400, "bad_request", "The request body could not be read.", requestId);
        return;
      }
      if (raw.length > 0) {
        const contentType = String(req.headers["content-type"] ?? "");
        if (!contentType.startsWith("application/json")) {
          sendError(res, 415, "unsupported_media_type", "The request body must be application/json.", requestId);
          return;
        }
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          sendError(res, 400, "invalid_input", "The request body is not valid JSON.", requestId);
          return;
        }
      }
    }

    // Handler
    try {
      let result = await route.handler({
        session,
        body,
        params,
        query: url.searchParams,
        requestId,
        headers: req.headers,
      });

      // Raw byte response (e.g. file content streaming). Bypasses JSON encoding.
      if (result.raw) {
        const headers = { ...(result.headers ?? {}) };
        const status = result.status ?? 200;
        res.writeHead(status, headers);
        resolvedLogger.info("Request handled", {
          requestId,
          actor: session?.user ?? null,
          action: `${req.method} ${pathname}`,
          outcome: status,
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const stream = result.body;
        stream.on("error", () => {
          try { res.end(); } catch { /* already ended */ }
        });
        stream.on("end", () => {
          try { result.close?.(); } catch { /* best effort */ }
        });
        stream.pipe(res);
        return;
      }

      // Some service results use the { ok: false, response: { status, body, headers } }
      // shape (for example the 415 not_text reply). Normalise them so the error status
      // and body are honoured instead of defaulting to 200.
      if (result.ok === false && result.response) {
        result = result.response;
      }

      const headers = { ...(result.headers ?? {}) };
      if (result.extra?.session) {
        headers["Set-Cookie"] = buildSessionCookie(result.extra.session.id, {
          maxAgeSeconds: resolvedConfig.session.lifetimeSeconds,
        });
      }
      if (req.method === "DELETE" && pathname === `${API_PREFIX}/session`) {
        headers["Set-Cookie"] = buildClearSessionCookie();
      }
      if (Buffer.byteLength(JSON.stringify(result.body ?? {})) > resolvedConfig.limits.maxResponseBytes) {
        sendError(res, 413, "too_large", "The response is too large.", requestId);
        return;
      }
      const status = result.status ?? 200;
      const payload = status >= 400 ? errorEnvelope(result.body, requestId) : result.body ?? {};
      resolvedLogger.info("Request handled", {
        requestId,
        actor: session?.user ?? null,
        action: `${req.method} ${pathname}`,
        outcome: status,
      });
      sendJson(res, status, payload, headers);
    } catch (error) {
      resolvedLogger.error("Request failed", { requestId, error: error.message, action: `${req.method} ${pathname}` });
      sendError(res, 500, "internal_error", "The request could not be completed.", requestId);
    }
  });

  return {
    server,
    config: resolvedConfig,
    sessions: resolvedSessions,
    audit: resolvedAudit,
    logger: resolvedLogger,
    apps,
    importService,
  };
}

/** Start the service. */
export async function startService({ configPath = null, config = null } = {}) {
  const resolvedConfig = config ?? loadConfig(configPath);
  const { server, config: activeConfig, logger, audit, sessions, apps } = createService({ config: resolvedConfig });
  // Replay any application operation that was interrupted by a crash or a restart
  // before the service accepts traffic.
  await apps.recover();
  await new Promise((resolve) => server.listen(activeConfig.port, activeConfig.host, resolve));
  const bootstrap = ensureCredentialsFile(activeConfig.stateDir, { logger });
  if (bootstrap.created && bootstrap.password) {
    // The bootstrap password is deliberately kept out of the structured logger: the
    // logger writes to a file that is meant to be retained. It is delivered once
    // through stderr, which the operator sees directly.
    logger.warn("Bootstrap credentials created - sign in with the password printed below", {
      user: "admin",
      credentialFile: activeConfig.stateDir ? `${activeConfig.stateDir}/credentials.json` : null,
    });
  }
  return { server, config: activeConfig, logger, audit, sessions, bootstrap };
}

/**
 * The session cookie is SameSite=Strict, so the browser only sends it when the
 * desktop and the service share a site. "localhost" and "127.0.0.1" are different
 * sites, so a desktop served from one of them cannot use a service on the other.
 * This is reported at startup rather than left to be discovered as a 401.
 */
export function crossSiteOrigins(config) {
  const serviceHost = String(config.host ?? "").toLowerCase();
  return (config.allowedOrigins ?? []).filter((origin) => {
    try {
      return new URL(origin).hostname.toLowerCase() !== serviceHost;
    } catch {
      return false;
    }
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const configIndex = process.argv.indexOf("--config");
  const configPath = configIndex !== -1 ? process.argv[configIndex + 1] : null;
  startService({ configPath })
    .then(({ config, bootstrap }) => {
      process.stdout.write(`rosd listening on http://${config.host}:${config.port}\n`);
      const crossSite = crossSiteOrigins(config);
      if (crossSite.length > 0) {
        // The session cookie is SameSite=Strict, so these origins cannot use the
        // session cookie while the service is on the host named above.
        process.stderr.write(
          `Warning: the session cookie is SameSite=Strict. A desktop served from\n` +
            `  ${crossSite.join("\n  ")}\n` +
            `will not be able to use this service on ${config.host}. Serve the desktop\n` +
            `from the same host name as the service, or point the service at that host.\n\n`,
        );
      }
      if (bootstrap?.created && bootstrap.password) {
        // Printed once, on the operator's terminal, and never written to the log file.
        process.stderr.write(
          `\nBootstrap administrator account created.\n` +
            `  user: admin\n` +
            `  password: ${bootstrap.password}\n` +
            `  Sign in once, then change the password and remove this message.\n\n`,
        );
      }
    })
    .catch((error) => {
      process.stderr.write(`rosd failed to start: ${error.message}\n`);
      process.exitCode = 1;
    });
}
