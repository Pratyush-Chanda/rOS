/**
 * Compose import service (R3.9).
 *
 * Previews a CasaOS/Compose document as one or more rOS application manifests,
 * and installs the services the caller selects from a preview. Previews are
 * single-actor, short-lived tokens: a preview belongs to the actor who created
 * it, expires after 15 minutes, and each actor may have at most 20 previews.
 *
 * Nothing here runs a container or starts an application. Installing goes
 * through the same path as POST /api/v1/apps/{id}/install: manifest
 * validation, storage-root resolution, permission requests, port claiming,
 * and the ordinary pending-grant flow.
 *
 * A preview may name a `store` source: `{ sourceId, app }` identifies a CasaOS
 * store entry. The compose file is re-fetched from the store source and
 * analysed server-side before the preview is built.
 */

import crypto from "node:crypto";

import { analyseCompose } from "./compose-import.js";
import { validateManifest } from "./manifest.js";

const STORE_SOURCE_KIND = "casaos-store";

const PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_PREVIEWS_PER_USER = 20;
const DEFAULT_APP_ID = "import";

const APP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Create the import service.
 *
 * registry:      tag-to-digest resolver (R3.7), used to pin tagged images.
 * users:         user store, used for app-count quota checks.
 * apps:          application manager, used to install through installManifest.
 * audit:         audit stream; every preview and commit is recorded.
 * config:        resolved service configuration (storageRoots).
 * fetch:         HTTP fetch used by the registry resolver.
 * now:         clock used for preview expiry and rate-limit windows.
 */
export function createImportService({
  registry,
  users,
  apps,
  audit,
  config,
  fetch,
  repository,
  now = () => Date.now(),
  logger = null,
} = {}) {
  const storageRoots = Array.isArray(config?.storageRoots) ? config.storageRoots : [];
  const previews = new Map(); // previewId -> { actor, createdAt, expiresAt, services, blocked, serviceNames }
  const perUser = new Map(); // actor -> Set of previewId

  function pruneExpired() {
    const expiresBefore = now();
    for (const [previewId, record] of previews) {
      if (record.expiresAt <= expiresBefore) {
        previews.delete(previewId);
        const owned = perUser.get(record.actor);
        if (owned) {
          owned.delete(previewId);
          if (owned.size === 0) perUser.delete(record.actor);
        }
      }
    }
  }

  async function quotaSummary(actor) {
    let owned = 0;
    if (apps) {
      owned = apps.list().filter((app) => app && app.owner === actor).length;
    }
    const record = users ? users.get(actor) : null;
    const limit = record && isPlainObject(record.quota) ? record.quota.appCount ?? null : null;
    return {
      appCount: { owned, limit },
      remaining: limit === null ? null : Math.max(0, limit - owned),
    };
  }

  function serviceReport(entry) {
    const blocked = entry.refusals.length > 0 || entry.status === "blocked";
    return {
      name: entry.name,
      status: entry.status,
      blocked,
      manifest: entry.manifest ?? null,
      resolved: Array.isArray(entry.resolved) ? entry.resolved.slice() : [],
      changes: Array.isArray(entry.changes) ? entry.changes.slice() : [],
      ignored: Array.isArray(entry.ignored) ? entry.ignored.slice() : [],
      notes: Array.isArray(entry.notes) ? entry.notes.slice() : [],
      refusals: Array.isArray(entry.refusals) ? entry.refusals.slice() : [],
    };
  }

  function aggregatePermissions(services) {
    const storage = [];
    const seenStorage = new Set();
    const inboundPorts = new Set();
    let outbound = false;
    for (const service of services) {
      const manifest = service.manifest;
      if (!manifest) continue;
      const permissions = isPlainObject(manifest.permissions) ? manifest.permissions : null;
      const network = permissions && isPlainObject(permissions.network) ? permissions.network : null;
      if (network && network.outbound === true) outbound = true;
      if (Array.isArray(network?.inboundPorts)) {
        for (const entry of network.inboundPorts) {
          const port = typeof entry === "number" ? entry : entry.hostPort;
          if (Number.isInteger(port) && port >= 1 && port <= 65535) inboundPorts.add(port);
        }
      }
      if (Array.isArray(permissions?.storage)) {
        for (const request of permissions.storage) {
          if (!isPlainObject(request)) continue;
          const key = `${request.root}\0${request.path ?? ""}\0${request.access ?? ""}`;
          if (seenStorage.has(key)) continue;
          seenStorage.add(key);
          storage.push({
            root: request.root,
            path: request.path ?? "",
            access: request.access,
          });
        }
      }
    }
    return {
      storage,
      network: {
        outbound,
        inboundPorts: [...inboundPorts].sort((a, b) => a - b),
      },
    };
  }

  /**
   * Translate a Compose document into a preview.
   * Returns { ok: true, body } or { ok: false, status, error, reason, detail }.
   */
  async function preview(actor, compose, appId, store = null) {
    pruneExpired();

    let owned = perUser.get(actor);
    const count = owned ? owned.size : 0;
    if (count >= MAX_PREVIEWS_PER_USER) {
      audit.record({
        actor,
        action: "apps.import.preview",
        object: "preview",
        decision: "denied",
        reason: "preview_limit_exceeded",
      });
      return {
        ok: false,
        status: 429,
        error: "rate_limited",
        reason: "preview_limit_exceeded",
      };
    }

    let resolvedAppId = appId;
    if (typeof resolvedAppId !== "string" || resolvedAppId.length === 0) {
      resolvedAppId = DEFAULT_APP_ID;
    }
    if (!APP_ID.test(resolvedAppId)) {
      return {
        ok: false,
        status: 400,
        error: "invalid_input",
        reason: "invalid_app_id",
      };
    }

    // A store source names a compose file in a CasaOS store. The compose file is
    // re-fetched from the store source and analysed server-side before the
    // preview is built. Nothing from the caller's payload is trusted: the path
    // and sha256 come from the store's own entry, recorded at refresh time.
    if (store) {
      if (!repository || typeof repository.getStoreCompose !== "function") {
        audit.record({
          actor,
          action: "apps.import.preview",
          object: "preview",
          decision: "denied",
          reason: "store_not_configured",
        });
        return {
          ok: false,
          status: 400,
          error: "invalid_input",
          reason: "store_not_configured",
        };
      }
      // Accept both sourceId and source (for compatibility)
      const sourceId = store.sourceId ?? store.source;
      if (!isPlainObject(store) || typeof sourceId !== "string" || typeof store.app !== "string") {
        return {
          ok: false,
          status: 400,
          error: "invalid_input",
          reason: "invalid_store",
        };
      }
      const fetched = await repository.getStoreCompose(sourceId, store.app);
      if (!fetched.ok) {
        const reason =
          fetched.reason === "not_found" ? "store_not_configured" : "store_fetch_failed";
        audit.record({
          actor,
          action: "apps.import.preview",
          object: "preview",
          decision: "denied",
          reason,
        });
        return {
          ok: false,
          status: 400,
          error: "invalid_input",
          reason,
          detail: fetched.detail ?? null,
        };
      }
      compose = fetched.compose.toString("utf8");
      if (typeof appId !== "string" || appId.length === 0) {
        // Convert to lowercase to match APP_ID pattern
        resolvedAppId = store.app.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
      }
    }

    const createdAt = now();
    const result = await analyseCompose(compose, {
      storageRoots,
      appId: resolvedAppId,
      resolveImage: (ref) =>
        registry.resolveDigest(ref, { fetch, user: actor }),
    });

    if (!result.ok) {
      audit.record({
        actor,
        action: "apps.import.preview",
        object: "preview",
        decision: "denied",
        reason: result.reason,
      });
      return {
        ok: false,
        status: 400,
        error: "invalid_input",
        reason: result.reason,
        detail: result.detail ?? null,
      };
    }

    const previewId = crypto.randomBytes(32).toString("hex");
    const expiresAt = createdAt + PREVIEW_TTL_MS;
    const services = [];
    const serviceNames = new Set();
    let blocked = false;
    for (const entry of result.services) {
      blocked = blocked || entry.refusals.length > 0 || entry.status === "blocked";
      serviceNames.add(entry.name);
      services.push(serviceReport(entry));
    }

    const record = {
      previewId,
      actor,
      createdAt,
      expiresAt,
      services,
      blocked,
      serviceNames,
    };
    previews.set(previewId, record);
    if (!owned) {
      owned = new Set();
      perUser.set(actor, owned);
    }
    owned.add(previewId);

    const quota = await quotaSummary(actor);
    audit.record({
      actor,
      action: "apps.import.preview",
      object: `preview:${previewId}`,
      decision: "allowed",
      reason: blocked ? "document_blocked" : "translated",
    });

    return {
      ok: true,
      body: {
        previewId,
        appId: resolvedAppId,
        badge: result.badge,
        expiresAt: new Date(expiresAt).toISOString(),
        services,
        permissionsRequested: aggregatePermissions(services),
        quota,
      },
    };
  }

  /**
   * Install services from a preview.
   * selected: service names to install, or null for every service in the preview.
   * Returns { ok: true, apps } or { ok: false, status, error, reason, detail }.
   */
  async function commit(actor, previewId, selected, { isAdmin = false } = {}) {
    const createdAt = now();
    const record = previews.get(previewId);
    if (!record || record.expiresAt <= createdAt || record.actor !== actor) {
      return { ok: false, status: 404, error: "not_found", reason: "unknown_preview" };
    }

    if (record.blocked) {
      audit.record({
        actor,
        action: "apps.import.commit",
        object: `preview:${previewId}`,
        decision: "denied",
        reason: "preview_blocked",
      });
      return { ok: false, status: 409, error: "conflict", reason: "blocked" };
    }

    const names = [];
    const seen = new Set();
    const candidates = Array.isArray(selected) ? selected : record.services.map((service) => service.name);
    for (const name of candidates) {
      if (typeof name === "string" && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
    if (names.length === 0) {
      names.push(...record.services.map((service) => service.name));
    }

    const unknown = names.filter((name) => !record.serviceNames.has(name));
    if (unknown.length > 0) {
      return {
        ok: false,
        status: 400,
        error: "invalid_input",
        reason: "unknown_service",
        detail: unknown.join(","),
      };
    }

    if (users) {
      const recordUser = users.get(actor);
      const limit = recordUser && isPlainObject(recordUser.quota) ? recordUser.quota.appCount ?? null : null;
      if (limit !== null) {
        const ownedApps = apps ? apps.list().filter((app) => app && app.owner === actor).length : 0;
        if (ownedApps + names.length > limit) {
          audit.record({
            actor,
            action: "apps.import.commit",
            object: `preview:${previewId}`,
            decision: "denied",
            reason: "quota_exceeded",
          });
          return {
            ok: false,
            status: 403,
            error: "permission_denied",
            reason: "quota_exceeded",
            detail: `app count limit of ${limit} reached`,
          };
        }
      }
    }

    const installed = [];
    for (const name of names) {
      const service = record.services.find((entry) => entry.name === name);
      const manifest = service && service.manifest ? service.manifest : null;
      if (!manifest) {
        audit.record({
          actor,
          action: "apps.import.commit",
          object: `preview:${previewId}/app:${name}`,
          decision: "denied",
          reason: "preview_blocked",
        });
        return { ok: false, status: 409, error: "conflict", reason: "blocked" };
      }

      // The preview was validated when it was created, but the manifest is
      // validated again here so a commit never installs a document that the
      // analyser would refuse today.
      const validated = validateManifest(manifest);
      if (!validated.ok) {
        audit.record({
          actor,
          action: "apps.import.commit",
          object: `preview:${previewId}/app:${name}`,
          decision: "denied",
          reason: "manifest_invalid",
        });
        return { ok: false, status: 409, error: "conflict", reason: "blocked" };
      }

      const result = await apps.installManifest({
        manifest: validated.manifest,
        owner: actor,
        actor,
        isAdmin,
      });
      if (!result.ok) {
        audit.record({
          actor,
          action: "apps.import.commit",
          object: `app:${validated.manifest.id}`,
          decision: "denied",
          reason: result.reason,
        });
        return {
          ok: false,
          status: 409,
          error: "conflict",
          reason: result.reason,
          detail: result.detail ?? null,
        };
      }
      installed.push(result.app);
    }

    audit.record({
      actor,
      action: "apps.import.commit",
      object: `preview:${previewId}`,
      decision: "allowed",
      reason: `installed ${installed.length}`,
    });

    return { ok: true, apps: installed };
  }

  return { preview, commit, quotaSummary };
}
