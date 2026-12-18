/**
 * Secure remote access and reverse-proxy integration (Stage 6).
 *
 * The host service binds to 127.0.0.1 and stays there. Remote access is provided by
 * a reverse proxy that terminates TLS on the operator's own machine and forwards to
 * the service on loopback. This module does not implement a tunnel, a VPN, or a
 * proxy of its own, and it never changes how the service binds.
 *
 * What it does provide is the policy that makes such a deployment safe:
 *
 *   - The list of origins that may call the API. A wildcard is refused: a wildcard
 *     origin together with a credential cookie is the one combination that lets any
 *     page on the internet call the API as the signed-in user.
 *   - The list of proxies whose forwarded headers may be believed. A header from an
 *     address that is not in the list is ignored, because a forwarded header from an
 *     untrusted peer is an attacker's claim about who the caller is.
 *   - The client address, resolved from the forwarded headers only when the peer is
 *     a trusted proxy.
 *   - A generated reverse-proxy configuration, as text. The service generates the
 *     text; it never writes the proxy's own configuration and never restarts it.
 *   - A readiness report: the list of things that still have to be in place before a
 *     remote deployment is usable, and a refusal to call it ready while any of them
 *     is missing.
 *
 * The session cookie is SameSite=Strict, so the desktop and the service have to be
 * served from the same site. A deployment that puts them on different host names
 * cannot work, and the readiness report says so rather than leaving the operator to
 * discover it as a 401.
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { API_PREFIX, json } from "./routes.js";

/** A trusted proxy entry. An address, or a CIDR range. */
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Parse an IPv4 address into its four octets, or null.
 */
function parseIpv4(value) {
  if (typeof value !== "string") return null;
  const match = IPV4.exec(value.trim());
  if (!match) return null;
  const octets = match.slice(1).map((part) => Number.parseInt(part, 10));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return octets;
}

/**
 * Is this a valid IPv4 address or IPv4 CIDR range?
 *
 * Only IPv4 is accepted. The service binds to an IPv4 loopback address, so an IPv6
 * range would never match a peer anyway, and accepting it would give an operator the
 * impression that it worked.
 */
export function isValidProxyEntry(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  const text = value.trim();
  if (!text.includes("/")) return parseIpv4(text) !== null;

  const [address, prefix] = text.split("/");
  const octets = parseIpv4(address);
  if (!octets) return false;
  if (!/^\d{1,2}$/.test(prefix ?? "")) return false;
  const bits = Number.parseInt(prefix, 10);
  return Number.isInteger(bits) && bits >= 0 && bits <= 32;
}

/**
 * Is the address inside the CIDR range?
 */
function inCidr(address, range) {
  const [base, prefix] = range.split("/");
  const baseOctets = parseIpv4(base);
  const addressOctets = parseIpv4(address);
  if (!baseOctets || !addressOctets) return false;
  const bits = Number.parseInt(prefix, 10);
  if (bits === 0) return true;
  let remaining = bits;
  for (let index = 0; index < 4; index += 1) {
    if (remaining >= 8) {
      if (addressOctets[index] !== baseOctets[index]) return false;
      remaining -= 8;
      continue;
    }
    if (remaining === 0) break;
    const mask = (0xff << (8 - remaining)) & 0xff;
    if ((addressOctets[index] & mask) !== (baseOctets[index] & mask)) return false;
    remaining = 0;
  }
  return true;
}

/**
 * The origin of a request, as a scheme and a host.
 *
 * Returns { scheme, hostname, port } or null.
 */
function parseOrigin(value) {
  if (typeof value !== "string") return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return {
    scheme: parsed.protocol.replace(":", ""),
    hostname: parsed.hostname.toLowerCase(),
    port: parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80,
  };
}

/**
 * The remote access service.
 */
export function createRemoteService({
  stateDir,
  config = null,
  logger = null,
  now = () => new Date(),
} = {}) {
  if (typeof stateDir !== "string" || !stateDir) {
    throw new Error("createRemoteService needs a stateDir");
  }

  const stateFile = path.join(stateDir, "remote.json");

  function emptyState() {
    return {
      version: 1,
      // The addresses of the proxies whose forwarded headers may be believed.
      trustedProxies: [],
      // The origins that may call the API, in addition to the configured ones.
      additionalOrigins: [],
      // The public host name the deployment is reached at, if there is one.
      publicHost: null,
      // Whether TLS is terminated by the proxy.
      tlsTerminated: false,
    };
  }

  function load() {
    let text;
    try {
      text = fs.readFileSync(stateFile, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return emptyState();
      logger?.error("Remote configuration could not be read", { error: error.message });
      return emptyState();
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyState();
      const state = emptyState();
      if (Array.isArray(parsed.trustedProxies)) state.trustedProxies = parsed.trustedProxies;
      if (Array.isArray(parsed.additionalOrigins)) state.additionalOrigins = parsed.additionalOrigins;
      if (typeof parsed.publicHost === "string") state.publicHost = parsed.publicHost;
      if (typeof parsed.tlsTerminated === "boolean") state.tlsTerminated = parsed.tlsTerminated;
      return state;
    } catch {
      logger?.error("Remote configuration could not be parsed", { file: stateFile });
      return emptyState();
    }
  }

  function save(state) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${stateFile}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, stateFile);
  }

  function timestamp() {
    const value = now();
    if (value instanceof Date) return value.toISOString();
    return new Date(value).toISOString();
  }

  // --- configuration -------------------------------------------------------------

  /**
   * Add a trusted proxy.
   *
   * The entry must be a plain IPv4 address or an IPv4 CIDR range. Anything else is
   * refused: a trusted-proxy list that accepted a hostname would depend on a name
   * resolution the service does not control.
   */
  function addTrustedProxy(entry) {
    if (typeof entry !== "string" || !entry.trim()) {
      return { ok: false, reason: "invalid_proxy_entry" };
    }
    const text = entry.trim();
    if (!isValidProxyEntry(text)) return { ok: false, reason: "invalid_proxy_entry" };
    const state = load();
    if (state.trustedProxies.includes(text)) return { ok: false, reason: "already_exists" };
    state.trustedProxies.push(text);
    save(state);
    logger?.info("Trusted proxy added", { entry: text });
    return { ok: true, trustedProxies: [...state.trustedProxies] };
  }

  /** Remove a trusted proxy. */
  function removeTrustedProxy(entry) {
    const state = load();
    const before = state.trustedProxies.length;
    state.trustedProxies = state.trustedProxies.filter((item) => item !== entry);
    if (state.trustedProxies.length === before) return { ok: false, reason: "not_found" };
    save(state);
    return { ok: true, trustedProxies: [...state.trustedProxies] };
  }

  /**
   * Add an origin that may call the API.
   *
   * A wildcard is refused, and so is an origin that is not an origin at all.
   */
  function addOrigin(origin) {
    if (typeof origin !== "string" || !origin.trim()) {
      return { ok: false, reason: "invalid_origin" };
    }
    const text = origin.trim();
    if (text === "*") return { ok: false, reason: "wildcard_origin_refused" };
    const parsed = parseOrigin(text);
    if (!parsed) return { ok: false, reason: "invalid_origin" };
    const state = load();
    if (state.additionalOrigins.includes(text)) return { ok: false, reason: "already_exists" };
    state.additionalOrigins.push(text);
    save(state);
    logger?.info("Remote origin added", { origin: text });
    return { ok: true, additionalOrigins: [...state.additionalOrigins] };
  }

  /** Remove an origin. */
  function removeOrigin(origin) {
    const state = load();
    const before = state.additionalOrigins.length;
    state.additionalOrigins = state.additionalOrigins.filter((item) => item !== origin);
    if (state.additionalOrigins.length === before) return { ok: false, reason: "not_found" };
    save(state);
    return { ok: true, additionalOrigins: [...state.additionalOrigins] };
  }

  /** Set the public host name the deployment is reached at. */
  function setPublicHost(host) {
    if (host === null) {
      const state = load();
      state.publicHost = null;
      save(state);
      return { ok: true, publicHost: null };
    }
    if (typeof host !== "string" || !host.trim()) {
      return { ok: false, reason: "invalid_public_host" };
    }
    const text = host.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(text)) {
      return { ok: false, reason: "invalid_public_host" };
    }
    const state = load();
    state.publicHost = text;
    save(state);
    return { ok: true, publicHost: text };
  }

  /** Record whether TLS is terminated by the proxy. */
  function setTlsTerminated(value) {
    if (typeof value !== "boolean") return { ok: false, reason: "invalid_input" };
    const state = load();
    state.tlsTerminated = value;
    save(state);
    return { ok: true, tlsTerminated: value };
  }

  // --- the effective configuration ------------------------------------------------

  /**
   * The origins that may call the API: the configured ones plus the ones this
   * service was told about.
   */
  function effectiveOrigins() {
    const state = load();
    const configured = Array.isArray(config?.allowedOrigins) ? config.allowedOrigins : [];
    const origins = [...configured];
    for (const origin of state.additionalOrigins) {
      if (!origins.includes(origin)) origins.push(origin);
    }
    return origins;
  }

  /** Is this origin allowed to call the API? */
  function originAllowed(origin) {
    if (typeof origin !== "string" || !origin) return false;
    if (origin === "*") return false;
    return effectiveOrigins().includes(origin);
  }

  /**
   * Is this peer a trusted proxy?
   *
   * Only IPv4 addresses are compared, because the service listens on an IPv4
   * loopback address. An address that cannot be parsed is not trusted.
   */
  function isTrustedProxy(address) {
    const state = load();
    if (typeof address !== "string" || !address) return false;
    for (const entry of state.trustedProxies) {
      if (entry.includes("/")) {
        if (inCidr(address, entry)) return true;
        continue;
      }
      if (entry === address) return true;
    }
    return false;
  }

  /**
   * The client address of a request.
   *
   * The forwarded header is only read when the peer is a trusted proxy. Otherwise
   * the peer address is the client address, because an untrusted peer's claim is
   * just a claim.
   */
  function clientAddress({ peerAddress, forwardedFor = null } = {}) {
    if (!isTrustedProxy(peerAddress)) {
      return { address: peerAddress ?? null, forwarded: false, peer: peerAddress ?? null };
    }
    if (typeof forwardedFor !== "string" || !forwardedFor.trim()) {
      return { address: peerAddress ?? null, forwarded: false, peer: peerAddress ?? null };
    }
    const first = forwardedFor.split(",")[0].trim();
    if (!first) return { address: peerAddress ?? null, forwarded: false, peer: peerAddress ?? null };
    return { address: first, forwarded: true, peer: peerAddress ?? null };
  }

  // --- the generated configuration --------------------------------------------------

  /**
   * The nginx configuration for a deployment.
   *
   * The generated text is a starting point for an operator to review, not something
   * the service installs. It forwards to the loopback address and nothing else.
   */
  function nginxConfig({ publicHost = null, serviceHost = "127.0.0.1", servicePort = 8787 } = {}) {
    const host = publicHost ?? "ros.example.invalid";
    return `# rOS reverse proxy configuration for nginx.
#
# Review this before using it. The rOS service itself stays bound to
# ${serviceHost}:${servicePort} and is not reachable from the network.
#
# The proxy is the only thing that listens on the public interface.

server {
    listen 443 ssl http2;
    server_name ${host};

    # TLS is terminated here. The certificate is the operator's own.
    ssl_certificate     /etc/letsencrypt/live/${host}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${host}/privkey.pem;

    # The desktop and the API are served from the same origin, which is what the
    # SameSite=Strict session cookie requires.
    location / {
        proxy_pass http://${serviceHost}:${servicePort};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }
}

server {
    listen 80;
    server_name ${host};
    return 301 https://$host$request_uri;
}
`;
  }

  /**
   * The Caddy configuration for a deployment.
   */
  function caddyConfig({ publicHost = null, serviceHost = "127.0.0.1", servicePort = 8787 } = {}) {
    const host = publicHost ?? "ros.example.invalid";
    return `# rOS reverse proxy configuration for Caddy.
#
# Review this before using it. The rOS service itself stays bound to
# ${serviceHost}:${servicePort} and is not reachable from the network.

${host} {
    reverse_proxy ${serviceHost}:${servicePort} {
        # The proxy sends the original client address, which the rOS service only
        # believes when this proxy is in its trusted proxy list.
        header_up X-Forwarded-For {remote_host}
        header_up X-Forwarded-Proto {scheme}
        header_up X-Forwarded-Host {host}
    }
}
`;
  }

  // --- the readiness report ----------------------------------------------------------

  /**
   * What has to be in place before a remote deployment works.
   *
   * Returns { ready, checks } where each check is { name, ok, detail }. The report
   * is honest: it says "not ready" while anything is missing, and it says why.
   */
  function readinessReport() {
    const state = load();
    const checks = [];

    checks.push({
      name: "tls_terminated_by_proxy",
      ok: state.tlsTerminated === true,
      detail:
        state.tlsTerminated === true
          ? "TLS is terminated by the proxy."
          : "TLS has not been recorded as terminated by the proxy.",
    });

    checks.push({
      name: "public_host_set",
      ok: typeof state.publicHost === "string" && state.publicHost.length > 0,
      detail:
        typeof state.publicHost === "string" && state.publicHost.length > 0
          ? `The deployment is reached at ${state.publicHost}.`
          : "The public host name of the deployment has not been set.",
    });

    checks.push({
      name: "trusted_proxy_configured",
      ok: state.trustedProxies.length > 0,
      detail:
        state.trustedProxies.length > 0
          ? `${state.trustedProxies.length} trusted proxy entries are configured.`
          : "No trusted proxy is configured, so the forwarded client address will be ignored.",
    });

    checks.push({
      name: "public_origin_allowed",
      ok: publicOriginAllowed(state.publicHost),
      detail: publicOriginAllowed(state.publicHost)
        ? "The public origin is in the allowed origin list."
        : "The public origin is not in the allowed origin list, so the desktop will be refused.",
    });

    checks.push({
      name: "same_site_cookies_usable",
      ok: sameSiteUsable(state.publicHost),
      detail: sameSiteUsable(state.publicHost)
        ? "The desktop and the service can share a site."
        : "The session cookie is SameSite=Strict, so the desktop and the service must be served from the same host name.",
    });

    checks.push({
      name: "service_stays_on_loopback",
      ok: isLoopback(config?.host ?? "127.0.0.1"),
      detail: isLoopback(config?.host ?? "127.0.0.1")
        ? "The service is bound to a loopback address."
        : "The service is not bound to a loopback address. This release does not support that.",
    });

    const ready = checks.every((check) => check.ok);
    return { ready, checks, generatedAt: timestamp() };
  }

  /**
   * Is the public origin in the allowed origin list?
   */
  function publicOriginAllowed(publicHost) {
    if (typeof publicHost !== "string" || !publicHost) return false;
    const origins = effectiveOrigins();
    return origins.some((origin) => {
      const parsed = parseOrigin(origin);
      return parsed?.hostname === publicHost;
    });
  }

  /**
   * Can a desktop at the public host use the session cookie?
   *
   * The cookie is SameSite=Strict, so the desktop and the API have to be reached at
   * the same host name. Behind a reverse proxy both are reached at the public host,
   * so the deployment works when the public host is in the allowed origin list.
   */
  function sameSiteUsable(publicHost) {
    if (typeof publicHost !== "string" || !publicHost) return false;
    return publicOriginAllowed(publicHost);
  }

  /** Is this a loopback address? */
  function isLoopback(host) {
    if (typeof host !== "string") return false;
    const text = host.toLowerCase();
    if (text === "localhost" || text === "::1") return true;
    const octets = parseIpv4(text);
    if (!octets) return false;
    return octets[0] === 127;
  }

  /** The whole configuration, for the administration view. */
  function describe() {
    const state = load();
    return {
      trustedProxies: [...state.trustedProxies],
      additionalOrigins: [...state.additionalOrigins],
      publicHost: state.publicHost ?? null,
      tlsTerminated: state.tlsTerminated === true,
      effectiveOrigins: effectiveOrigins(),
      serviceHost: config?.host ?? "127.0.0.1",
      servicePort: config?.port ?? 8787,
    };
  }

  return {
    stateFile,
    addTrustedProxy,
    removeTrustedProxy,
    addOrigin,
    removeOrigin,
    setPublicHost,
    setTlsTerminated,
    effectiveOrigins,
    originAllowed,
    isTrustedProxy,
    clientAddress,
    nginxConfig,
    caddyConfig,
    readinessReport,
    publicOriginAllowed,
    sameSiteUsable,
    describe,
  };
}

/**
 * The API routes.
 *
 * Every route requires `remote.manage`: this is the administration of a remote
 * deployment, and it is not something an ordinary desktop user may do.
 */
export function remoteRoutes(ctx) {
  const service = ctx.remote ?? ctx.remoteService ?? ctx.service;
  if (!service) throw new Error("The remote routes need a remote service");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  function failure(reason) {
    const status = reason === "not_found" ? 404 : 400;
    const code = reason === "not_found" ? "not_found" : "invalid_input";
    return json({ error: code, reason }, status);
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/remote`,
      permission: "remote.manage",
      handler: () => json({ remote: service.describe() }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/remote/trusted-proxies`,
      permission: "remote.manage",
      handler: ({ session, body }) => {
        const result = service.addTrustedProxy(body?.entry);
        if (!result.ok) {
          record(session.user, "remote.trusted_proxy_add", "remote", "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "remote.trusted_proxy_add", "remote", "allowed", "trusted proxy added");
        return json({ trustedProxies: result.trustedProxies }, 201);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/remote/trusted-proxies/{entry}`,
      permission: "remote.manage",
      handler: ({ session, params }) => {
        const result = service.removeTrustedProxy(params.entry);
        if (!result.ok) return failure(result.reason);
        record(session.user, "remote.trusted_proxy_remove", "remote", "allowed", "trusted proxy removed");
        return json({ trustedProxies: result.trustedProxies });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/remote/origins`,
      permission: "remote.manage",
      handler: ({ session, body }) => {
        const result = service.addOrigin(body?.origin);
        if (!result.ok) {
          record(session.user, "remote.origin_add", "remote", "denied", result.reason);
          return failure(result.reason);
        }
        record(session.user, "remote.origin_add", "remote", "allowed", "origin added");
        return json({ additionalOrigins: result.additionalOrigins }, 201);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/remote/origins/{origin}`,
      permission: "remote.manage",
      handler: ({ session, params }) => {
        const result = service.removeOrigin(params.origin);
        if (!result.ok) return failure(result.reason);
        record(session.user, "remote.origin_remove", "remote", "allowed", "origin removed");
        return json({ additionalOrigins: result.additionalOrigins });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/remote/public-host`,
      permission: "remote.manage",
      handler: ({ session, body }) => {
        const result = service.setPublicHost(body?.host ?? null);
        if (!result.ok) return failure(result.reason);
        record(session.user, "remote.public_host", "remote", "allowed", "public host set");
        return json({ publicHost: result.publicHost });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/remote/tls`,
      permission: "remote.manage",
      handler: ({ session, body }) => {
        const result = service.setTlsTerminated(body?.terminated === true);
        if (!result.ok) return failure(result.reason);
        record(session.user, "remote.tls", "remote", "allowed", "tls state recorded");
        return json({ tlsTerminated: result.tlsTerminated });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/remote/readiness`,
      permission: "remote.manage",
      handler: () => json(service.readinessReport()),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/remote/proxy-config`,
      permission: "remote.manage",
      handler: ({ query }) => {
        const kind = query.get("kind") === "caddy" ? "caddy" : "nginx";
        const description = service.describe();
        const text =
          kind === "caddy"
            ? service.caddyConfig({
                publicHost: description.publicHost,
                serviceHost: description.serviceHost,
                servicePort: description.servicePort,
              })
            : service.nginxConfig({
                publicHost: description.publicHost,
                serviceHost: description.serviceHost,
                servicePort: description.servicePort,
              });
        return json({ kind, config: text });
      },
    },
  ];
}
