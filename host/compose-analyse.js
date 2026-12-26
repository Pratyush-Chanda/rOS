/**
 * Compose analysis logic (split from compose-import.js for F5).
 *
 * Contains `analyseService` and `analyseCompose` - the main async analysis
 * functions that depend on `compose-parse.js` helpers and `validateManifest`.
 */

import { load as loadYaml } from "./vendor/js-yaml.js";
import { validateManifest } from "./manifest.js";
import {
  MAX_COMPOSE_BYTES,
  APP_ID,
  IMAGE_DIGEST,
  DIGEST_ONLY,
  MEMORY,
  DOCUMENT_KEYS,
  IGNORED_KEYS,
  IGNORED_REASONS,
  REFUSED_KEYS,
  SUPPORTED_KEYS,
  ARCH_FOR_NODE,
  isString,
  isPlainObject,
  substituteWithNotes,
  parsePortEntry,
  parseVolumeEntry,
  parseEnvironment,
  extractDisplay,
  composeRefuse,
} from "./compose-parse.js";
import { prepareRoots } from "./compose.js";

// --- one service ----------------------------------------------------------

async function analyseService(name, service, ctx) {
  const changes = [];
  const ignored = [];
  const notes = [];
  const refusals = [];

  const result = {
    name,
    status: "ok",
    manifest: null,
    resolved: [],
    changes,
    ignored,
    notes,
    refusals,
  };

  // Each service gets its own context so its refusals, changes and notes never
  // leak into another service's report.
  const serviceCtx = { ...ctx, refusals, changes, notes };

  if (!isPlainObject(service)) {
    refusals.push(composeRefuse("invalid_service", name));
    result.status = "blocked";
    return result;
  }

  // Classify every key before translating anything: collect all refusals,
  // never stop at the first one.
  for (const key of Object.keys(service)) {
    if (IGNORED_KEYS.has(key)) {
      // Special handling for network_mode: ignore "bridge" (the default),
      // but refuse other values like "host", "none", "container:...".
      if (key === "network_mode") {
        const value = service.network_mode;
        if (isString(value) && value.toLowerCase() === "bridge") {
          ignored.push({ key, reason: "network_mode: bridge is the default" });
        } else {
          refusals.push({ reason: "network_mode_not_supported", detail: `${name}: ${value}` });
        }
        continue;
      }
      ignored.push({ key, reason: IGNORED_REASONS[key] });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(REFUSED_KEYS, key)) {
      // Special handling for privileged: ignore "false" (the default),
      // but refuse "true" or any other value.
      if (key === "privileged") {
        const value = service.privileged;
        if (value === false) {
          ignored.push({ key, reason: "privileged: false is the default" });
        } else {
          refusals.push({ reason: REFUSED_KEYS[key], detail: name });
        }
        continue;
      }
      refusals.push({ reason: REFUSED_KEYS[key], detail: name });
      continue;
    }
    if (key === "cap_drop") {
      // `cap_drop` stays as it is today: an array is accepted and not
      // represented in the manifest; anything else is refused.
      if (!Array.isArray(service.cap_drop)) {
        refusals.push(composeRefuse("invalid_cap_drop", name));
      } else {
        ignored.push({
          key: "cap_drop",
          reason: "capability drops are not represented in the manifest",
        });
      }
      continue;
    }
    if (!SUPPORTED_KEYS.has(key)) {
      refusals.push({ reason: "unrecognised_key", detail: `${name}: ${key}` });
      continue;
    }
  }

  // --- identity ----------------------------------------------------------
  if (!APP_ID.test(name)) {
    refusals.push(composeRefuse("invalid_service_name", name));
  }

  // --- runtime -----------------------------------------------------------
  const runtime = { kind: "oci" };
  let imageNeedsResolution = false;

  if (!isString(service.image) || service.image.length === 0) {
    refusals.push(composeRefuse("missing_image", name));
  } else {
    const subRefusals = [];
    const image = substituteWithNotes(service.image, ctx.appId, subRefusals, notes);
    refusals.push(...subRefusals);

    if (IMAGE_DIGEST.test(image)) {
      runtime.image = image;
    } else if (ctx.resolveImage) {
      let resolved;
      try {
        resolved = await ctx.resolveImage(image);
      } catch {
        resolved = undefined;
      }
      if (
        resolved &&
        isString(resolved.pinned) &&
        DIGEST_ONLY.test(resolved.digest ?? "") &&
        IMAGE_DIGEST.test(resolved.pinned)
      ) {
        runtime.image = resolved.pinned;
        result.resolved.push({ from: image, to: resolved.pinned });
        notes.push({ kind: "image", detail: `${image} resolved to ${resolved.digest}` });
      } else {
        refusals.push({ reason: "image_not_resolvable", detail: image });
      }
    } else {
      // No resolver provided (e.g., at store refresh time): accept tagged images
      // but mark the service as needing image resolution. The import preview will
      // re-analyse with a resolver to pin the digest.
      // Do NOT set runtime.image to the tagged image, as manifest validation requires
      // a digest-pinned image. The manifest will be built at import time with the resolver.
      imageNeedsResolution = true;
      result.resolved.push({ from: image, to: null });
      notes.push({ kind: "image", detail: `${image} needs digest resolution at import time` });
    }
  }

  if (service.entrypoint !== undefined) {
    if (isString(service.entrypoint)) {
      runtime.entrypoint = [service.entrypoint];
    } else if (
      Array.isArray(service.entrypoint) &&
      service.entrypoint.every(isString)
    ) {
      runtime.entrypoint = service.entrypoint.slice();
    } else {
      refusals.push(composeRefuse("invalid_entrypoint", name));
    }
  }

  // --- command (R3.3 rules; the manifest schema field is added in R3.3) ----
  if (service.command !== undefined) {
    let parts;
    if (isString(service.command)) {
      const subRefusals = [];
      const command = substituteWithNotes(service.command, ctx.appId, subRefusals, notes);
      refusals.push(...subRefusals);
      if (/["\\;|&><`\n\r]/.test(command)) {
        refusals.push(composeRefuse("command_not_supported", name));
      } else {
        parts = command.split(/\s+/).filter((part) => part.length > 0);
      }
    } else if (Array.isArray(service.command)) {
      const subRefusals = [];
      parts = service.command.map((part) => substituteWithNotes(part, ctx.appId, subRefusals, notes));
      refusals.push(...subRefusals);
    }
    if (parts !== undefined) {
      if (
        !parts.every(isString) ||
        parts.length === 0 ||
        parts.length > 64 ||
        parts.some((part) => part.length > 500)
      ) {
        refusals.push(composeRefuse("command_not_supported", name));
      } else {
        runtime.command = parts;
      }
    }
  }

  // --- environment -------------------------------------------------------
  let env = null;
  if (service.environment !== undefined) {
    env = parseEnvironment(service.environment, serviceCtx, name);
    if (Object.keys(env).length > 0) runtime.env = env;
  }

  // --- permissions -------------------------------------------------------
  const permissions = {
    storage: [],
    network: { outbound: true, inboundPorts: [] },
    devices: [],
  };

  // --- resources ---------------------------------------------------------
  const resources = {};

  if (service.mem_limit !== undefined) {
    if (!MEMORY.test(service.mem_limit)) {
      refusals.push(composeRefuse("invalid_resources", `${name}: mem_limit`));
    } else {
      resources.memory = service.mem_limit.toUpperCase();
    }
  }
  if (service.cpus !== undefined) {
    const cpu =
      typeof service.cpus === "string" ? Number(service.cpus) : service.cpus;
    if (!Number.isFinite(cpu) || cpu <= 0) {
      refusals.push(composeRefuse("invalid_resources", `${name}: cpus`));
    } else {
      resources.cpu = cpu;
    }
  }

  // --- ports -------------------------------------------------------------
  if (service.ports !== undefined) {
    if (!Array.isArray(service.ports)) {
      refusals.push(composeRefuse("invalid_ports", name));
    } else {
      const seen = new Set();
      const mappings = [];
      for (const entry of service.ports) {
        const parsed = parsePortEntry(entry, name);
        if (!parsed.ok) {
          refusals.push(parsed);
          continue;
        }
        if (parsed.shortForm) {
          changes.push({
            kind: "port",
            detail: "published on 127.0.0.1 only (Compose would publish on all interfaces)",
          });
        }
        const key = String(parsed.hostPort);
        if (seen.has(key)) continue;
        seen.add(key);
        mappings.push({ hostPort: parsed.hostPort, containerPort: parsed.containerPort });
      }
      permissions.network.inboundPorts = mappings.slice().sort((a, b) => a.hostPort - b.hostPort);
    }
  }

  // --- volumes -----------------------------------------------------------
  if (service.volumes !== undefined) {
    if (!Array.isArray(service.volumes)) {
      refusals.push(composeRefuse("invalid_volumes", name));
    } else {
      for (const entry of service.volumes) {
        const parsed = parseVolumeEntry(entry, serviceCtx);
        if (!parsed.ok) {
          refusals.push(parsed);
          continue;
        }
        permissions.storage.push(parsed.grant);
      }
    }
  }

  // --- deploy.resources.limits -------------------------------------------
  if (service.deploy !== undefined) {
    if (!isPlainObject(service.deploy)) {
      refusals.push(composeRefuse("invalid_deploy", name));
    } else {
      const allowedDeployKeys = new Set(["resources", "replicas"]);
      for (const key of Object.keys(service.deploy)) {
        if (!allowedDeployKeys.has(key)) {
          refusals.push({ reason: "deploy_key_not_supported", detail: `deploy.${key}` });
        }
      }
      const resourcesRaw = service.deploy.resources;
      if (resourcesRaw !== undefined) {
        if (!isPlainObject(resourcesRaw)) {
          refusals.push(composeRefuse("invalid_deploy", `${name}: deploy.resources`));
        } else {
          // Ignore reservations (advisory only), only process limits
          const reservations = resourcesRaw.reservations;
          if (reservations !== undefined) {
            if (!isPlainObject(reservations)) {
              refusals.push(composeRefuse("invalid_deploy", `${name}: deploy.resources.reservations`));
            } else {
              ignored.push({ key: "deploy.resources.reservations", reason: "rOS uses limits, not reservations" });
            }
          }
          const limits = resourcesRaw.limits;
          if (limits !== undefined) {
            if (!isPlainObject(limits)) {
              refusals.push(composeRefuse("invalid_deploy", `${name}: deploy.resources.limits`));
            } else {
              const allowedLimitKeys = new Set(["memory", "cpus"]);
              for (const key of Object.keys(limits)) {
                if (!allowedLimitKeys.has(key)) {
                  refusals.push({
                    reason: "deploy_key_not_supported",
                    detail: `deploy.resources.limits.${key}`,
                  });
                }
              }
              if (limits.memory !== undefined) {
                if (!MEMORY.test(limits.memory)) {
                  refusals.push(composeRefuse("invalid_resources", `${name}: deploy.resources.limits.memory`));
                } else {
                  resources.memory = limits.memory.toUpperCase();
                }
              }
              if (limits.cpus !== undefined) {
                const cpu =
                  typeof limits.cpus === "string" ? Number(limits.cpus) : limits.cpus;
                if (!Number.isFinite(cpu) || cpu <= 0) {
                  refusals.push(composeRefuse("invalid_resources", `${name}: deploy.resources.limits.cpus`));
                } else {
                  resources.cpu = cpu;
                }
              }
            }
          }
        }
      }
      if (service.deploy.replicas !== undefined) {
        const replicas =
          typeof service.deploy.replicas === "string"
            ? Number(service.deploy.replicas)
            : service.deploy.replicas;
        if (!Number.isInteger(replicas) || replicas < 1) {
          refusals.push(composeRefuse("invalid_deploy", `${name}: deploy.replicas`));
        } else if (replicas > 1) {
          refusals.push({
            reason: "replicas_not_supported",
            detail: `deploy.replicas is ${replicas}, rOS runs one instance`,
          });
        }
      }
    }
  }

  // --- networks ----------------------------------------------------------
  if (service.networks !== undefined) {
    if (isString(service.networks)) {
      ignored.push({
        key: "networks",
        reason: "rOS gives each application its own private network",
      });
    } else if (Array.isArray(service.networks)) {
      for (const entry of service.networks) {
        if (isString(entry)) {
          // plain name, no options
        } else if (isPlainObject(entry) && Object.keys(entry).length === 0) {
          // empty object: no options
        } else {
          refusals.push({
            reason: "network_options_not_supported",
            detail: `${name}: networks entry with options`,
          });
          break;
        }
      }
      ignored.push({
        key: "networks",
        reason: "rOS gives each application its own private network",
      });
    } else if (isPlainObject(service.networks)) {
      let refused = false;
      for (const [netName, options] of Object.entries(service.networks)) {
        if (options === null) continue;
        if (isPlainObject(options) && Object.keys(options).length === 0) continue;
        refusals.push({
          reason: "network_options_not_supported",
          detail: `${name}: networks.${netName} with options`,
        });
        refused = true;
      }
      if (!refused) {
        ignored.push({
          key: "networks",
          reason: "rOS gives each application its own private network",
        });
      }
    } else {
      refusals.push({
        reason: "network_options_not_supported",
        detail: `${name}: networks`,
      });
    }
  }

  // If the image needs resolution (no resolver provided and image is tagged),
  // we cannot build a valid manifest because manifest validation requires a
  // digest-pinned image. Return early with status "needs-resolution".
  if (imageNeedsResolution) {
    result.status = "needs-resolution";
    return result;
  }

  // --- manifest ----------------------------------------------------------
  const manifest = {
    schemaVersion: 1,
    id: name,
    name,
    version: "1.0.0",
    publisher: null,
    summary: null,
    source: "compose",
    runtime,
    permissions,
    resources: Object.keys(resources).length > 0 ? resources : null,
  };

  if (refusals.length > 0) {
    result.status = "blocked";
    return result;
  }

  const validated = validateManifest(manifest);
  if (!validated.ok) {
    refusals.push(validated);
    result.status = "blocked";
    return result;
  }
  result.manifest = validated.manifest;
  result.status = changes.length > 0 || ignored.length > 0 ? "changed" : "ok";
  return result;
}

// --- document -------------------------------------------------------------

export async function analyseCompose(input, {
  storageRoots = [],
  appId,
  homeRootId,
  hostArch,
  resolveImage,
} = {}) {
  // --- options -----------------------------------------------------------
  if (!isString(appId) || !APP_ID.test(appId)) {
    return { ok: false, reason: "invalid_app_id", detail: null };
  }
  const roots = prepareRoots(storageRoots);
  if (roots === null) {
    return { ok: false, reason: "invalid_storage_root", detail: null };
  }

  // --- parse -------------------------------------------------------------
  let document;
  if (isString(input)) {
    if (Buffer.byteLength(input, "utf8") > MAX_COMPOSE_BYTES) {
      return { ok: false, reason: "compose_too_large", detail: null };
    }
    // Parse
    try {
      document = loadYaml(input);
    } catch (error) {
      return { ok: false, reason: "invalid_compose", detail: error.message };
    }
  } else if (isPlainObject(input)) {
    document = input;
  } else {
    return { ok: false, reason: "invalid_compose", detail: "a Compose document string or parsed object" };
  }
  if (document === undefined) {
    return { ok: false, reason: "invalid_compose", detail: null };
  }
  if (document === null) {
    return { ok: false, reason: "empty_compose", detail: null };
  }
  if (!isPlainObject(document)) {
    return { ok: false, reason: "compose_not_an_object", detail: null };
  }

  const documentRefusals = [];
  const documentIgnored = [];

  for (const key of Object.keys(document)) {
    if (!DOCUMENT_KEYS.has(key)) {
      documentRefusals.push({ reason: "unrecognised_key", detail: key });
    }
  }
  if (document.version !== undefined) {
    if (!isString(document.version)) {
      documentRefusals.push({ reason: "invalid_compose_version", detail: null });
    } else {
      documentIgnored.push({ key: "version", reason: "Compose version is informational" });
    }
  }

  if (document.name !== undefined) {
    if (!isString(document.name)) {
      documentRefusals.push({ reason: "invalid_document_name", detail: null });
    } else {
      documentIgnored.push({ key: "name", reason: "informational; the service name is the application id" });
    }
  }

  if (document.volumes !== undefined) {
    if (!isPlainObject(document.volumes)) {
      documentRefusals.push({ reason: "top_level_volume_options_not_supported", detail: null });
    } else {
      for (const [volumeName, value] of Object.entries(document.volumes)) {
        if (value !== null && !(isPlainObject(value) && Object.keys(value).length === 0)) {
          documentRefusals.push({
            reason: "top_level_volume_options_not_supported",
            detail: volumeName,
          });
        }
      }
    }
  }

  if (document.networks !== undefined) {
    if (!isPlainObject(document.networks)) {
      documentRefusals.push({ reason: "network_options_not_supported", detail: null });
    } else {
      for (const [networkName, value] of Object.entries(document.networks)) {
        if (value !== null && !(isPlainObject(value) && Object.keys(value).length === 0)) {
          documentRefusals.push({
            reason: "network_options_not_supported",
            detail: networkName,
          });
        }
      }
    }
  }

  let display = null;
  if (document["x-casaos"] !== undefined) {
    const xCasaos = document["x-casaos"];
    if (!isPlainObject(xCasaos)) {
      documentRefusals.push({ reason: "invalid_x_casaos", detail: "x-casaos must be an object" });
    } else {
      const extracted = extractDisplay(xCasaos, hostArch);
      display = extracted.display;
      if (extracted.refusal) documentRefusals.push(extracted.refusal);
    }
  }

  const services = document.services;
  if (!isPlainObject(services)) {
    return { ok: false, reason: "missing_services", detail: null };
  }
  const names = Object.keys(services);
  if (names.length === 0) {
    return { ok: false, reason: "no_services", detail: null };
  }

  const declaredVolumes = new Set();
  if (isPlainObject(document.volumes)) {
    for (const volumeName of Object.keys(document.volumes)) declaredVolumes.add(volumeName);
  }

  const ctx = {
    appId,
    homeRootId,
    hostArch,
    roots,
    declaredVolumes,
    resolveImage,
  };

  // Analyse every service independently; await a possibly async resolver.
  const serviceResults = await Promise.all(
    names.map((name) => analyseService(name, services[name], ctx)),
  );

  const anyServiceRefusal = serviceResults.some((entry) => entry.refusals.length > 0);
  const anyServiceChange = serviceResults.some(
    (entry) => entry.changes.length > 0 || entry.ignored.length > 0,
  );
  const anyServiceNeedsResolution = serviceResults.some(
    (entry) => entry.resolved.some(r => r.to === null),
  );

  let badge;
  if (documentRefusals.length > 0 || anyServiceRefusal) {
    badge = "blocked";
  } else if (anyServiceNeedsResolution) {
    badge = "needs-resolution";
  } else if (anyServiceChange) {
    badge = "works with changes";
  } else {
    badge = "works";
  }

  return {
    ok: true,
    appId,
    badge,
    display,
    services: serviceResults,
    documentIgnored,
    documentRefusals,
  };
}