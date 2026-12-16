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
import { createAuditStream } from "./audit.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { createRateLimiter, evaluatePermission, SAFE_METHODS } from "./policy.js";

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

/** Read a request body with a hard size limit. */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        // Keep reading so the client can finish sending and receive the 413
        // response instead of a connection reset, but stop buffering the body.
        tooLarge = true;
        chunks.length = 0;
        if (size > maxBytes * 8) {
          req.destroy();
          reject(Object.assign(new Error("Request body too large"), { code: "too_large" }));
        }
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
export function createService({ config, logger, audit, sessions } = {}) {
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
  const rateLimiter = createRateLimiter({ limitPerMinute: resolvedConfig.limits.ratePerMinute });
  const startedAt = new Date().toISOString();
  const routes = createRoutes({
    config: resolvedConfig,
    sessions: resolvedSessions,
    audit: resolvedAudit,
    logger: resolvedLogger,
    startedAt,
    version: VERSION,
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
      res.setHeader("Access-Control-Allow-Headers", `Content-Type, ${CSRF_HEADER}`);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!pathname.startsWith(API_PREFIX)) {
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
      const result = await route.handler({
        session,
        body,
        params,
        query: url.searchParams,
        requestId,
      });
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
      resolvedLogger.info("Request handled", {
        requestId,
        actor: session?.user ?? null,
        action: `${req.method} ${pathname}`,
        outcome: result.status,
      });
      sendJson(res, result.status ?? 200, result.body ?? {}, headers);
    } catch (error) {
      resolvedLogger.error("Request failed", { requestId, error: error.message, action: `${req.method} ${pathname}` });
      sendError(res, 500, "internal_error", "The request could not be completed.", requestId);
    }
  });

  return { server, config: resolvedConfig, sessions: resolvedSessions, audit: resolvedAudit, logger: resolvedLogger };
}

/** Start the service. */
export async function startService({ configPath = null, config = null } = {}) {
  const resolvedConfig = config ?? loadConfig(configPath);
  const { server, config: activeConfig, logger, audit, sessions } = createService({ config: resolvedConfig });
  await new Promise((resolve) => server.listen(activeConfig.port, activeConfig.host, resolve));
  const bootstrap = ensureCredentialsFile(activeConfig.stateDir, { logger });
  if (bootstrap.created && bootstrap.password) {
    logger.warn("Bootstrap credentials created - sign in with this password once", {
      user: "admin",
      password: bootstrap.password,
    });
  }
  return { server, config: activeConfig, logger, audit, sessions, bootstrap };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const configIndex = process.argv.indexOf("--config");
  const configPath = configIndex !== -1 ? process.argv[configIndex + 1] : null;
  startService({ configPath })
    .then(({ config }) => {
      process.stdout.write(`rosd listening on http://${config.host}:${config.port}\n`);
    })
    .catch((error) => {
      process.stderr.write(`rosd failed to start: ${error.message}\n`);
      process.exitCode = 1;
    });
}
