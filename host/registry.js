/**
 * Image reference parsing and tag-to-digest resolution (R3.7).
 *
 * Application manifests must name container images by digest
 * (`registry/repository@sha256:...`). A tag reference such as `nginx` or
 * `docker.io/library/nginx:1.2.3` is resolved against an allowlisted registry
 * over HTTPS before it may be used: the registry returns a content digest, and
 * the image is pinned to that digest. Registries outside the configured
 * allowlist are refused, and every network call is checked by the SSRF-safe
 * fetch in host/repository.js.
 *
 * Nothing here runs a container or starts an application.
 */

import crypto from "node:crypto";
import net from "node:net";

import { createRateLimiter } from "./policy.js";
import {
  createSafeFetch,
  isPublicAddress,
  isPublicHostname,
} from "./repository.js";

const DEFAULT_REGISTRY = "docker.io";
const DEFAULT_ALLOWLIST = Object.freeze(["docker.io", "ghcr.io", "lscr.io", "quay.io"]);
const CACHE_TTL_MS = 5 * 60 * 1000;
const RATE_LIMIT_PER_MINUTE = 20;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;

const ACCEPT =
  "application/vnd.oci.image.index.v1+json, " +
  "application/vnd.docker.distribution.manifest.list.v2+json, " +
  "application/vnd.oci.image.manifest.v1+json, " +
  "application/vnd.docker.distribution.manifest.v2+json";

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const REPOSITORY_SEGMENT = /^[a-z0-9]+([._-][a-z0-9]+)*$/;
// A scheme-plus-authority URL (https://..., docker://...). Plain tags such as
// nginx:1.2.3 and digest references such as nginx@sha256:... contain neither.
const SCHEME_URL = /:\/\//;
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const PORT_SUFFIX = /^:[0-9]+$/;

// Fixed bearer-token realms per registry. A realm from a WWW-Authenticate
// challenge is honoured only when its host is exactly the fixed host below and
// the scheme is https.
const REALM_HOST = Object.freeze({
  "docker.io": "auth.docker.io",
  "ghcr.io": "ghcr.io",
  "quay.io": "quay.io",
  "lscr.io": "ghcr.io",
});

/**
 * Parse a container image reference.
 *
 * Returns { registry, repository, tag, digest, note }. Exactly one of `tag` or
 * `digest` is set. `note` is non-null when a tag was defaulted (`latest`).
 * Throws on an invalid reference.
 */
export function parseImageReference(ref) {
  if (typeof ref !== "string" || ref.length === 0) {
    throw new Error("image reference must be a non-empty string");
  }
  if (ref.length > 255) {
    throw new Error("image reference must not exceed 255 characters");
  }
  if (/\s/.test(ref)) {
    throw new Error("image reference must not contain whitespace");
  }
  if (ref.includes("..")) {
    throw new Error("image reference must not contain '..'");
  }
  if (SCHEME_URL.test(ref)) {
    throw new Error("image reference must not contain a scheme or URL");
  }

  let digest = null;
  let body = ref;
  const at = ref.lastIndexOf("@");
  if (at !== -1) {
    digest = ref.slice(at + 1);
    if (!DIGEST.test(digest)) {
      throw new Error("image digest must be sha256:<64 lowercase hex>");
    }
    body = ref.slice(0, at);
  }

  let registry = DEFAULT_REGISTRY;
  let repository = body;
  const slash = body.indexOf("/");
  if (slash !== -1) {
    const head = body.slice(0, slash);
    if (head.includes(".") || head.includes(":") || head === "localhost") {
      registry = head;
      repository = body.slice(slash + 1);
    }
  }

  let tag = null;
  let note = null;
  const lastSlash = repository.lastIndexOf("/");
  const head = lastSlash === -1 ? "" : repository.slice(0, lastSlash + 1);
  const tail = lastSlash === -1 ? repository : repository.slice(lastSlash + 1);
  const colon = tail.lastIndexOf(":");
  if (colon !== -1) {
    if (digest !== null) {
      throw new Error("image reference must not name both a tag and a digest");
    }
    tag = tail.slice(colon + 1);
    repository = head + tail.slice(0, colon);
    if (tag.length === 0) {
      throw new Error("image reference must not end with an empty tag");
    }
  }

  if (registry.length === 0 || repository.length === 0) {
    throw new Error("image reference must name both a registry and a repository");
  }

  let registryHost = registry;
  const portColon = registry.lastIndexOf(":");
  if (portColon !== -1 && PORT_SUFFIX.test(registry.slice(portColon))) {
    registryHost = registry.slice(0, portColon);
  }
  if (registryHost !== "localhost" && !HOSTNAME.test(registryHost)) {
    throw new Error("image reference names an invalid registry");
  }

  const segments = repository.split("/");
  for (const segment of segments) {
    if (!REPOSITORY_SEGMENT.test(segment)) {
      throw new Error("repository segments must be lowercase and dot/dash separated");
    }
  }

  // A single-component repository on Docker Hub lives under library/.
  if (registry === DEFAULT_REGISTRY && segments.length === 1) {
    repository = `library/${repository}`;
  }

  if (tag === null && digest === null && registry === DEFAULT_REGISTRY) {
    tag = "latest";
    note = "tag defaulted to latest";
  }

  return { registry, repository, tag: tag ?? null, digest: digest ?? null, note };
}

/**
 * Build a registry resolver.
 *
 * `audit` records every resolution (allowed or denied). `now` controls the
 * cache expiry and the rate-limit window so tests stay deterministic.
 * Returns { parseImageReference, resolveDigest }.
 */
export function createRegistry({ audit, logger = null, now = () => Date.now() } = {}) {
  const cache = new Map(); // reference -> { digest, pinned, expiresAt }
  const rateLimiter = createRateLimiter({
    limitPerMinute: RATE_LIMIT_PER_MINUTE,
    now,
  });

  function cacheGet(ref) {
    const entry = cache.get(ref);
    if (!entry || entry.expiresAt <= now()) return null;
    return { digest: entry.digest, pinned: entry.pinned };
  }

  function cacheSet(ref, digest, pinned) {
    cache.set(ref, { digest, pinned, expiresAt: now() + CACHE_TTL_MS });
  }

  function withTimeout(promise, ms) {
    let timer;
    const race = Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("resolve timeout")), ms);
      }),
    ]);
    return race.finally(() => clearTimeout(timer));
  }

  function record(ref, decision, reason, detail) {
    audit?.record({
      actor: null,
      action: "registry.image.resolve",
      object: ref,
      decision,
      reason,
      detail: detail ?? null,
    });
  }

  async function readJsonBody(response) {
    let text;
    try {
      text = await response.text();
    } catch (error) {
      return { ok: false, reason: "fetch_failed", detail: "body_unreadable" };
    }
    if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
      return { ok: false, reason: "body_too_large" };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, reason: "invalid_response", detail: "not_json" };
    }
    return { ok: true, value: parsed };
  }

  async function fetchToken(realmUrl, registry, service, scope, httpFetch) {
    const expectedRealm = REALM_HOST[registry];
    let realm;
    try {
      realm = new URL(realmUrl);
    } catch {
      return { ok: false, reason: "auth_realm_not_allowed" };
    }
    if (realm.protocol !== "https:" || realm.hostname !== expectedRealm) {
      return { ok: false, reason: "auth_realm_not_allowed" };
    }
    if (service) realm.searchParams.set("service", service);
    if (scope) realm.searchParams.set("scope", scope);
    let response;
    try {
      response = await withTimeout(httpFetch(realm.toString(), { headers: { accept: "application/json" } }), DEFAULT_TIMEOUT_MS);
    } catch (error) {
      return { ok: false, reason: "fetch_failed", detail: error.message };
    }
    const status = Number(response.status ?? 0);
    if (status < 200 || status >= 300) {
      return { ok: false, reason: "auth_failed", detail: String(status) };
    }
    const result = await readJsonBody(response);
    if (!result.ok) return result;
    const token =
      typeof result.value.token === "string"
        ? result.value.token
        : typeof result.value.access_token === "string"
          ? result.value.access_token
          : null;
    if (!token) {
      return { ok: false, reason: "auth_failed", detail: "no_token" };
    }
    return { ok: true, token };
  }

  /**
   * Resolve a tag reference to a digest. A reference that is already pinned is
   * returned as-is. Returns { ok: true, digest, pinned } or
   * { ok: false, reason, detail }.
   */
  async function resolveDigest(ref, { fetch, allowlist = DEFAULT_ALLOWLIST, timeoutMs = DEFAULT_TIMEOUT_MS, user = null } = {}) {
    const actor = typeof user === "string" && user ? user : "anonymous";

    let parsed;
    try {
      parsed = parseImageReference(ref);
    } catch (error) {
      record(ref, "denied", "invalid_reference", error.message);
      return { ok: false, reason: "invalid_reference", detail: error.message };
    }

    if (parsed.digest !== null) {
      const pinned = `${parsed.registry}/${parsed.repository}@${parsed.digest}`;
      record(pinned, "allowed", "already_pinned");
      return { ok: true, digest: parsed.digest, pinned };
    }

    const cached = cacheGet(ref);
    if (cached !== null) {
      return { ok: true, ...cached };
    }

    if (!Array.isArray(allowlist) || !allowlist.includes(parsed.registry)) {
      const target = `${parsed.registry}/${parsed.repository}:${parsed.tag}`;
      record(target, "denied", "unsupported_registry");
      return { ok: false, reason: "unsupported_registry" };
    }

    const rate = rateLimiter.check(actor);
    if (!rate.allowed) {
      const target = `${parsed.registry}/${parsed.repository}:${parsed.tag}`;
      record(target, "denied", "rate_limited");
      return { ok: false, reason: "rate_limited" };
    }

    const registryHost = parsed.registry === DEFAULT_REGISTRY ? "registry-1.docker.io" : parsed.registry;
    const url = `https://${registryHost}/v2/${parsed.repository}/manifests/${parsed.tag}`;
    const httpFetch = typeof fetch === "function" ? fetch : createSafeFetch();

    let response;
    let currentUrl = url;
    for (let hops = 0; ; hops += 1) {
      let request;
      try {
        request = withTimeout(httpFetch(currentUrl, { headers: { accept: ACCEPT } }), timeoutMs);
      } catch (error) {
        record(ref, "denied", "fetch_failed", error.message);
        return { ok: false, reason: "fetch_failed", detail: error.message };
      }
      try {
        response = await request;
      } catch (error) {
        record(ref, "denied", "fetch_failed", error.message);
        return { ok: false, reason: "fetch_failed", detail: error.message };
      }

      let status = Number(response.status ?? 0);
      if (status >= 300 && status < 400) {
        if (hops >= MAX_REDIRECTS) {
          record(ref, "denied", "redirect_limit_exceeded");
          return { ok: false, reason: "redirect_limit_exceeded" };
        }
        const location =
          response.headers && typeof response.headers.get === "function"
            ? response.headers.get("location")
            : null;
        let next;
        try {
          next = new URL(location == null ? "" : String(location), currentUrl);
        } catch {
          record(ref, "denied", "redirect_refused", "invalid_location");
          return { ok: false, reason: "redirect_refused", detail: "invalid_location" };
        }
        if (next.protocol !== "https:") {
          record(ref, "denied", "redirect_refused", "non_https_location");
          return { ok: false, reason: "redirect_refused", detail: "non_https_location" };
        }
        const hostname = next.hostname.replace(/^\[|\]$/g, "");
        let publicHost = false;
        const family = net.isIP(hostname);
        if (family === 4 || family === 6) {
          publicHost = isPublicAddress(hostname);
        } else {
          publicHost = isPublicHostname(hostname);
        }
        if (!publicHost) {
          record(ref, "denied", "redirect_refused", "address_not_public");
          return { ok: false, reason: "redirect_refused", detail: "address_not_public" };
        }
        currentUrl = next.toString();
        continue;
      }

      if (status === 401) {
        const challenge =
          response.headers && typeof response.headers.get === "function"
            ? response.headers.get("www-authenticate") ?? ""
            : "";
        const challengeParts = parseBearerChallenge(challenge);
        if (!challengeParts || !challengeParts.realm) {
          record(ref, "denied", "auth_required");
          return { ok: false, reason: "auth_required" };
        }
        const tokenResult = await fetchToken(
          challengeParts.realm,
          parsed.registry,
          challengeParts.service,
          challengeParts.scope,
          httpFetch,
        );
        if (!tokenResult.ok) {
          record(ref, "denied", tokenResult.reason, tokenResult.detail);
          return { ok: false, reason: tokenResult.reason, detail: tokenResult.detail };
        }
        try {
          response = await withTimeout(
            httpFetch(currentUrl, {
              headers: { accept: ACCEPT, authorization: `Bearer ${tokenResult.token}` },
            }),
            timeoutMs,
          );
        } catch (error) {
          record(ref, "denied", "fetch_failed", error.message);
          return { ok: false, reason: "fetch_failed", detail: error.message };
        }
        status = Number(response.status ?? 0);
        if (status === 401) {
          record(ref, "denied", "auth_failed");
          return { ok: false, reason: "auth_failed" };
        }
      }

      if (status < 200 || status >= 300) {
        record(ref, "denied", "bad_response", String(status));
        return { ok: false, reason: "bad_response", detail: String(status) };
      }

      const headerDigest =
        response.headers && typeof response.headers.get === "function"
          ? response.headers.get("docker-content-digest") ?? null
          : null;
      let digest;
      if (headerDigest !== null) {
        if (!DIGEST.test(headerDigest)) {
          record(ref, "denied", "invalid_digest", "bad_content_digest_header");
          return { ok: false, reason: "invalid_digest", detail: "bad_content_digest_header" };
        }
        digest = headerDigest;
      } else {
        let text;
        try {
          text = await response.text();
        } catch (error) {
          record(ref, "denied", "fetch_failed", "body_unreadable");
          return { ok: false, reason: "fetch_failed", detail: "body_unreadable" };
        }
        if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
          record(ref, "denied", "body_too_large");
          return { ok: false, reason: "body_too_large" };
        }
        digest = `sha256:${crypto.createHash("sha256").update(text).digest("hex")}`;
      }

      const pinned = `${parsed.registry}/${parsed.repository}@${digest}`;
      cacheSet(ref, digest, pinned);
      record(pinned, "allowed", "resolved");
      return { ok: true, digest, pinned };
    }
  }

  return { parseImageReference, resolveDigest };
}

/**
 * Parse a WWW-Authenticate: Bearer challenge into { realm, service, scope }.
 * Returns null when there is no usable challenge.
 */
function parseBearerChallenge(challenge) {
  const match = /Bearer\s+([\s\S]*)/i.exec(String(challenge ?? ""));
  if (!match) return null;
  const params = match[1];
  const realmMatch = /(?:^|,\s*)realm\s*=\s*"([^"]*)"/i.exec(params);
  const serviceMatch = /(?:^|,\s*)service\s*=\s*"([^"]*)"/i.exec(params);
  const scopeMatch = /(?:^|,\s*)scope\s*=\s*"([^"]*)"/i.exec(params);
  if (!realmMatch) return null;
  return {
    realm: realmMatch[1],
    service: serviceMatch ? serviceMatch[1] : null,
    scope: scopeMatch ? scopeMatch[1] : null,
  };
}
