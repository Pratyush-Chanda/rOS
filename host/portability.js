/**
 * Import and export of application definitions and platform configuration (Stage 6).
 *
 * The platform has to be able to move: an operator wants to take an application
 * definition from one machine to another, and wants to be able to describe the
 * configuration of a platform without copying its secrets.
 *
 * Two rules shape this module.
 *
 * The first is that an export is a *description*, not a copy. It names the
 * application, its manifest, its permissions, and the digest of the image it
 * runs. It does not carry the application's data, the platform's credentials,
 * its sessions, its audit stream, or any host path. An export that leaked a
 * credential would be a credential store with a download button.
 *
 * The second is that an import is untrusted input. Every document that comes
 * back in is validated as if it had been written by a stranger: the manifest
 * goes through the same validator the catalogue uses, the configuration is
 * checked field by field, and nothing is applied to the running platform
 * without an explicit, separate step. An import produces a *candidate*, which
 * the operator then applies.
 *
 * The format is versioned JSON. Nothing here executes anything.
 */

import fs from "node:fs";
import path from "node:path";

import { API_PREFIX, json } from "./routes.js";
import { validateManifest } from "./manifest.js";

/** The export/import document version this module understands. */
export const PORTABILITY_VERSION = 1;

/** The document kinds that may be exported or imported. */
export const DOCUMENT_KINDS = Object.freeze(["application", "configuration"]);

const DOCUMENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * The configuration keys that may travel in an export.
 *
 * This is an allow list, not a deny list. A key that is not named here does
 * not travel, so a configuration key added later is not exported by accident
 * and a key that holds a secret is not exported at all.
 */
export const EXPORTABLE_CONFIG_KEYS = Object.freeze([
  "host",
  "port",
  "allowedOrigins",
  "logLevel",
  "storageRoots",
  "runtimes",
]);

/**
 * The configuration keys that may be applied by an import.
 *
 * Narrower than the export list on purpose. Applying a configuration means
 * changing what the platform does, so the keys that decide where files are
 * read from and which origins are trusted are applied only through the
 * operator's own configuration file, not through an import.
 */
export const IMPORTABLE_CONFIG_KEYS = Object.freeze([
  "allowedOrigins",
  "logLevel",
  "runtimes",
]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strip a root path out of a storage root entry.
 *
 * The path says where the files live on this machine. It is not part of the
 * application's meaning, and it names a host directory, so it does not
 * travel.
 */
function exportableRoot(root) {
  if (!isPlainObject(root)) return null;
  const entry = {
    id: typeof root.id === "string" ? root.id : null,
    kind: typeof root.kind === "string" ? root.kind : null,
    owner: typeof root.owner === "string" ? root.owner : null,
    readOnly: root.readOnly === true,
  };
  if (typeof root.label === "string") entry.label = root.label;
  return entry;
}

/**
 * Build the exportable description of the platform configuration.
 */
export function exportConfiguration(config) {
  const exported = {};
  for (const key of EXPORTABLE_CONFIG_KEYS) {
    if (config?.[key] === undefined) continue;
    if (key === "storageRoots") {
      const roots = Array.isArray(config.storageRoots)
        ? config.storageRoots.map(exportableRoot).filter(Boolean)
        : [];
      exported.storageRoots = roots;
      continue;
    }
    exported[key] = config[key];
  }
  return exported;
}

/**
 * The subset of the configuration that may travel *and* be applied again.
 *
 * The export set is wider than the import set: an export may describe where
 * the service listens and where the catalogue lives, but an import may not
 * change those. The portable subset is what an exported document carries in
 * its `configuration` field, so that an export can be imported back.
 */
export function portableConfiguration(config) {
  const exported = exportConfiguration(config);
  const portable = {};
  for (const key of IMPORTABLE_CONFIG_KEYS) {
    if (exported[key] !== undefined) portable[key] = exported[key];
  }
  return portable;
}

/**
 * Validate a configuration document that is being imported.
 *
 * Returns { ok: true, configuration } or { ok: false, reason, detail }.
 */
export function validateConfigurationDocument(raw) {
  if (!isPlainObject(raw)) return { ok: false, reason: "not_an_object" };
  if (raw.version !== PORTABILITY_VERSION) {
    return {
      ok: false,
      reason: "unsupported_document_version",
      detail: `expected ${PORTABILITY_VERSION}, received ${String(raw.version)}`,
    };
  }
  if (raw.kind !== "configuration") {
    return { ok: false, reason: "wrong_document_kind" };
  }
  if (!isPlainObject(raw.configuration)) {
    return { ok: false, reason: "invalid_configuration" };
  }

  const configuration = {};
  for (const key of Object.keys(raw.configuration)) {
    if (!IMPORTABLE_CONFIG_KEYS.includes(key)) {
      // A key that may not be applied is refused rather than ignored: silently
      // dropping it would let an operator believe an import did something it
      // did not.
      return { ok: false, reason: "configuration_key_not_importable", detail: key };
    }
  }

  if (raw.configuration.allowedOrigins !== undefined) {
    const origins = raw.configuration.allowedOrigins;
    if (!Array.isArray(origins) || origins.length === 0) {
      return { ok: false, reason: "invalid_allowed_origins" };
    }
    for (const origin of origins) {
      if (typeof origin !== "string" || !/^https?:\/\/[^/\s]+$/.test(origin)) {
        return { ok: false, reason: "invalid_allowed_origins", detail: String(origin).slice(0, 100) };
      }
    }
    configuration.allowedOrigins = [...origins];
  }

  if (raw.configuration.logLevel !== undefined) {
    const level = raw.configuration.logLevel;
    if (!["debug", "info", "warn", "error"].includes(level)) {
      return { ok: false, reason: "invalid_log_level", detail: String(level) };
    }
    configuration.logLevel = level;
  }

  if (raw.configuration.runtimes !== undefined) {
    const runtimes = raw.configuration.runtimes;
    if (!isPlainObject(runtimes)) {
      return { ok: false, reason: "invalid_runtimes" };
    }
    // The runtime section is carried across as data and validated again by the
    // configuration validator when it is applied. It is checked here only for
    // shape, so that an obviously wrong document is refused before it is
    // stored.
    if (runtimes.oci !== undefined && !isPlainObject(runtimes.oci)) {
      return { ok: false, reason: "invalid_runtimes" };
    }
    configuration.runtimes = runtimes;
  }

  return { ok: true, configuration };
}

/**
 * Build the exportable description of an installed application.
 *
 * The manifest is taken from the application's own record, which is the
 * manifest that was validated when it was installed, so the exported document
 * is one the platform has already accepted.
 */
export function exportApplication(app) {
  if (!isPlainObject(app)) return null;
  const manifest = isPlainObject(app.manifest) ? app.manifest : null;
  if (!manifest) return null;
  const checked = validateManifest(manifest);
  if (!checked.ok) return null;

  const permissions = Array.isArray(app.permissions)
    ? app.permissions.map((request) => ({
        kind: request.kind,
        access: request.access ?? null,
        root: typeof request.root === "string" ? request.root : null,
        path: typeof request.path === "string" ? request.path : null,
        port: typeof request.port === "number" ? request.port : null,
        device: typeof request.device === "string" ? request.device : null,
        outbound: request.outbound === true,
        decision: request.decision ?? null,
      }))
    : [];

  const provenance = isPlainObject(app.provenance)
    ? {
        image: typeof app.provenance.image === "string" ? app.provenance.image : null,
        digest: typeof app.provenance.digest === "string" ? app.provenance.digest : null,
      }
    : { image: null, digest: null };

  return {
    version: PORTABILITY_VERSION,
    kind: "application",
    id: app.id,
    manifest: checked.manifest,
    permissions,
    provenance,
  };
}

/**
 * Validate an application document that is being imported.
 *
 * The manifest goes through the same validator the catalogue uses, so an
 * imported manifest is held to the same standard as one that was placed in the
 * catalogue directory by hand.
 */
export function validateApplicationDocument(raw) {
  if (!isPlainObject(raw)) return { ok: false, reason: "not_an_object" };
  if (raw.version !== PORTABILITY_VERSION) {
    return {
      ok: false,
      reason: "unsupported_document_version",
      detail: `expected ${PORTABILITY_VERSION}, received ${String(raw.version)}`,
    };
  }
  if (raw.kind !== "application") {
    return { ok: false, reason: "wrong_document_kind" };
  }
  if (typeof raw.id !== "string" || !DOCUMENT_ID.test(raw.id)) {
    return { ok: false, reason: "invalid_id" };
  }

  const checked = validateManifest(raw.manifest);
  if (!checked.ok) {
    return { ok: false, reason: "invalid_manifest", detail: checked.reason };
  }
  if (checked.manifest.id !== raw.id) {
    return { ok: false, reason: "manifest_id_mismatch" };
  }

  const permissions = [];
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) {
      return { ok: false, reason: "invalid_permissions" };
    }
    for (const request of raw.permissions) {
      if (!isPlainObject(request)) {
        return { ok: false, reason: "invalid_permissions" };
      }
      if (typeof request.kind !== "string" || !request.kind) {
        return { ok: false, reason: "invalid_permissions" };
      }
      if (request.access !== undefined && typeof request.access !== "string") {
        return { ok: false, reason: "invalid_permissions" };
      }
      permissions.push({
        kind: request.kind,
        access: typeof request.access === "string" ? request.access : null,
        root: typeof request.root === "string" ? request.root : null,
        path: typeof request.path === "string" ? request.path : null,
        port: Number.isInteger(request.port) ? request.port : null,
        device: typeof request.device === "string" ? request.device : null,
        outbound: request.outbound === true,
      });
    }
  }

  return {
    ok: true,
    document: {
      version: PORTABILITY_VERSION,
      kind: "application",
      id: raw.id,
      manifest: checked.manifest,
      permissions,
      provenance: isPlainObject(raw.provenance)
        ? {
            image: typeof raw.provenance.image === "string" ? raw.provenance.image : null,
            digest: typeof raw.provenance.digest === "string" ? raw.provenance.digest : null,
          }
        : { image: null, digest: null },
    },
  };
}

/**
 * The portability service.
 *
 * Exporting is a read operation over the platform's own records. Importing
 * produces a *candidate*: the validated document is held, and applying it is a
 * separate, explicit step. That separation is what stops an imported
 * document from changing the running platform by accident.
 */
export function createPortabilityService({ apps = null, config = null, logger = null, now = () => new Date() } = {}) {
  /** The candidates that have been imported and not yet applied or discarded. */
  const candidates = new Map();

  /**
   * Export one installed application.
   *
   * owner:    the caller. An application belonging to somebody else is not
   *           exportable by them.
   * isAdmin:  an administrator may export any application.
   *
   * Returns { ok: true, document } or { ok: false, reason }.
   */
  function exportApp(id, { owner = null, isAdmin = false } = {}) {
    if (!apps) return { ok: false, reason: "applications_unavailable" };
    const app = apps.get(id);
    if (!app) return { ok: false, reason: "not_found" };
    // The same rule the application manager applies to every other operation on
    // an application: only its owner, or an administrator, may act on it. A
    // caller who does not own it is told the application does not exist, so the
    // refusal does not confirm that the id is a real one. A caller that supplies
    // no owner at all is refused too, so a new caller cannot reach every
    // application by forgetting to pass one.
    if (!isAdmin && (!owner || app.owner !== owner)) {
      return { ok: false, reason: "not_found" };
    }
    const document = exportApplication(app);
    if (!document) return { ok: false, reason: "invalid_manifest" };
    return { ok: true, document };
  }

  /** Export every installed application the caller owns. */
  function exportAll(owner) {
    if (!apps) return { ok: false, reason: "applications_unavailable" };
    const documents = [];
    for (const app of apps.list()) {
      if (owner && app.owner !== owner) continue;
      const document = exportApplication(app);
      if (document) documents.push(document);
    }
    return { ok: true, documents };
  }

  /**
   * Export the platform configuration.
   *
   * The credential file, the session store, the audit stream, and every host
   * path are excluded by construction: only the named keys are copied, and a
   * storage root travels without its path.
   */
  function exportConfig() {
    if (!config) return { ok: false, reason: "configuration_unavailable" };
    return {
      ok: true,
      document: {
        version: PORTABILITY_VERSION,
        kind: "configuration",
        // The portable subset, so that the export can be imported back.
        configuration: portableConfiguration(config),
        // The wider description, which is not applicable but is informative:
        // it names the listening address and the roots without their paths.
        description: exportConfiguration(config),
      },
    };
  }

  /**
   * Validate an imported document and hold it as a candidate.
   * Returns { ok: true, candidate } or { ok: false, reason, detail }.
   */
  function importDocument(raw) {
    const kind = isPlainObject(raw) ? raw.kind : null;
    if (!DOCUMENT_KINDS.includes(kind)) {
      return { ok: false, reason: "unknown_document_kind" };
    }

    if (kind === "application") {
      const checked = validateApplicationDocument(raw);
      if (!checked.ok) return checked;
      const candidate = {
        id: checked.document.id,
        kind: "application",
        document: checked.document,
        importedAt: now().toISOString(),
        applied: false,
      };
      candidates.set(candidate.id, candidate);
      logger?.info("Application definition imported", { id: candidate.id });
      return { ok: true, candidate };
    }

    const checked = validateConfigurationDocument(raw);
    if (!checked.ok) return checked;
    const candidate = {
      id: "configuration",
      kind: "configuration",
      document: {
        version: PORTABILITY_VERSION,
        kind: "configuration",
        configuration: checked.configuration,
      },
      importedAt: now().toISOString(),
      applied: false,
    };
    candidates.set(candidate.id, candidate);
    logger?.info("Platform configuration imported");
    return { ok: true, candidate };
  }

  /** The candidates held for import. */
  function listCandidates() {
    return [...candidates.values()].map((candidate) => ({
      id: candidate.id,
      kind: candidate.kind,
      importedAt: candidate.importedAt,
      applied: candidate.applied,
    }));
  }

  /** One candidate, or null. */
  function getCandidate(id) {
    const candidate = candidates.get(id);
    if (!candidate) return null;
    return {
      id: candidate.id,
      kind: candidate.kind,
      importedAt: candidate.importedAt,
      applied: candidate.applied,
      document: candidate.document,
    };
  }

  /**
   * Apply an imported candidate.
   *
   * An application definition is written into the catalogue directory so that
   * the operator can install it through the ordinary path. It is NOT
   * installed: installing runs the runtime, pulls an image, and asks for
   * permissions, and none of that happens because a document was imported.
   *
   * A configuration candidate is reported as a *difference* between the
   * running configuration and the imported one. The running configuration is
   * not changed: the service's configuration is read at startup, and changing
   * it under a running service would leave the running service disagreeing
   * with the file it says it is running from.
   */
  function applyCandidate(id, { catalogueDir = null, actor = null } = {}) {
    const candidate = candidates.get(id);
    if (!candidate) return { ok: false, reason: "not_found" };
    if (candidate.applied) return { ok: false, reason: "already_applied" };

    if (candidate.kind === "application") {
      if (!catalogueDir) return { ok: false, reason: "catalogue_unavailable" };
      const manifest = candidate.document.manifest;
      const target = path.join(catalogueDir, `${manifest.id}.json`);
      const temporary = `${target}.tmp`;
      try {
        fs.mkdirSync(catalogueDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(temporary, target);
      } catch (error) {
        logger?.error("Imported application definition could not be written", {
          id: manifest.id,
          error: error.message,
        });
        return { ok: false, reason: "write_failed" };
      }
      candidate.applied = true;
      logger?.info("Imported application definition applied to the catalogue", { id: manifest.id, actor });
      return { ok: true, applied: { kind: "application", id: manifest.id } };
    }

    if (!config) return { ok: false, reason: "configuration_unavailable" };
    const current = exportConfiguration(config);
    const differences = [];
    for (const [key, value] of Object.entries(candidate.document.configuration)) {
      const before = current[key];
      if (JSON.stringify(before) === JSON.stringify(value)) continue;
      differences.push({ key, before: before ?? null, after: value });
    }
    candidate.applied = true;
    logger?.info("Imported configuration compared with the running configuration", {
      differences: differences.length,
      actor,
    });
    return {
      ok: true,
      applied: {
        kind: "configuration",
        differences,
        note: "The running configuration was not changed. Apply these values through the operator's configuration file and restart the service.",
      },
    };
  }

  /** Discard a candidate without applying it. */
  function discardCandidate(id) {
    if (!candidates.has(id)) return { ok: false, reason: "not_found" };
    candidates.delete(id);
    return { ok: true };
  }

  return {
    exportApp,
    exportAll,
    exportConfig,
    importDocument,
    listCandidates,
    getCandidate,
    applyCandidate,
    discardCandidate,
  };
}

/**
 * The API routes.
 *
 * The export routes are read operations on the caller's own records. The
 * import routes hold a candidate; applying it is a separate route with its own
 * permission, so that importing a document and acting on it are two decisions.
 */
export function portabilityRoutes(ctx) {
  const { config, sessions, audit, logger } = ctx;
  const service = ctx.portability ?? createPortabilityService({ config, logger });

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/portability/export/application/{id}`,
      permission: "apps.read",
      handler: ({ session, params }) => {
        const isAdmin = session.permissions.includes("system.admin");
        const result = service.exportApp(params.id, { owner: session.user, isAdmin });
        if (!result.ok) {
          const status = result.reason === "not_found" ? 404 : 400;
          audit?.record({
            actor: session.user,
            action: "portability.export",
            object: `app:${params.id}`,
            decision: "denied",
            reason: result.reason,
          });
          return json({ error: status === 404 ? "not_found" : "invalid_input", reason: result.reason }, status);
        }
        audit?.record({
          actor: session.user,
          action: "portability.export",
          object: `app:${params.id}`,
          decision: "allowed",
          reason: "exported",
        });
        return json(result.document);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/portability/export/applications`,
      permission: "apps.read",
      handler: ({ session }) => {
        const isAdmin = session.permissions.includes("system.admin");
        const result = service.exportAll(isAdmin ? null : session.user);
        if (!result.ok) return json({ error: "internal_error", reason: result.reason }, 500);
        return json({ documents: result.documents });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/portability/export/configuration`,
      permission: "system.admin",
      handler: ({ session }) => {
        const result = service.exportConfig();
        if (!result.ok) return json({ error: "internal_error", reason: result.reason }, 500);
        audit?.record({
          actor: session.user,
          action: "portability.export",
          object: "configuration",
          decision: "allowed",
          reason: "exported",
        });
        return json(result.document);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/portability/import`,
      permission: "platform.manage",
      handler: ({ session, body }) => {
        const result = service.importDocument(body);
        if (!result.ok) {
          audit?.record({
            actor: session.user,
            action: "portability.import",
            object: "document",
            decision: "denied",
            reason: result.reason,
          });
          return json({ error: "invalid_input", reason: result.reason }, 400);
        }
        audit?.record({
          actor: session.user,
          action: "portability.import",
          object: `${result.candidate.kind}:${result.candidate.id}`,
          decision: "allowed",
          reason: "candidate_held",
        });
        return json(
          {
            candidate: {
              id: result.candidate.id,
              kind: result.candidate.kind,
              importedAt: result.candidate.importedAt,
            },
          },
          201,
        );
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/portability/imports`,
      permission: "platform.manage",
      handler: () => json({ candidates: service.listCandidates() }),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/portability/imports/{id}`,
      permission: "platform.manage",
      handler: ({ params }) => {
        const candidate = service.getCandidate(params.id);
        if (!candidate) return json({ error: "not_found", reason: "not_found" }, 404);
        return json(candidate);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/portability/imports/{id}/apply`,
      permission: "platform.manage",
      handler: ({ session, params }) => {
        const result = service.applyCandidate(params.id, {
          catalogueDir: config?.catalogueDir ?? null,
          actor: session.user,
        });
        if (!result.ok) {
          const status = result.reason === "not_found" ? 404 : 400;
          audit?.record({
            actor: session.user,
            action: "portability.apply",
            object: params.id,
            decision: "denied",
            reason: result.reason,
          });
          return json({ error: status === 404 ? "not_found" : "invalid_input", reason: result.reason }, status);
        }
        audit?.record({
          actor: session.user,
          action: "portability.apply",
          object: params.id,
          decision: "allowed",
          reason: result.applied.kind,
        });
        return json(result.applied);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/portability/imports/{id}`,
      permission: "platform.manage",
      handler: ({ session, params }) => {
        const result = service.discardCandidate(params.id);
        if (!result.ok) return json({ error: "not_found", reason: result.reason }, 404);
        audit?.record({
          actor: session.user,
          action: "portability.discard",
          object: params.id,
          decision: "allowed",
          reason: "discarded",
        });
        return json({ ok: true });
      },
    },
  ];
}
