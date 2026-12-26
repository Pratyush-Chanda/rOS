/**
 * Application manifest parsing and validation (Stage 4).
 *
 * A manifest describes one application: what it is, which runtime it needs, and which
 * permissions it asks for. The schema is versioned. Only version 1 is understood, and
 * a manifest that declares any other version is refused rather than guessed at.
 *
 * Manifests are JSON. The service has no npm dependencies, so there is no YAML parser
 * here on purpose: a manifest that needs YAML has to wait for a dependency whose
 * licence, maintenance, and runtime requirements have been checked.
 *
 * Every value in a manifest is untrusted input. Nothing here executes anything.
 */

import { canonicalisePath } from "./storage.js";

export const MANIFEST_SCHEMA_VERSION = 1;

export const RUNTIME_KINDS = Object.freeze(["none", "web", "oci"]);

export const STORAGE_ACCESS = Object.freeze(["read-only", "read-write"]);

const APP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

// Optional informational provenance of the document the manifest was translated
// from, for example "compose". It is never an authorization boundary.
const SOURCE = /^[a-z0-9._-]{1,64}$/;

function validateSource(source) {
  if (source === undefined || source === null) {
    return { ok: true, value: null };
  }
  if (typeof source !== "string" || !SOURCE.test(source)) {
    return { ok: false, reason: "invalid_source" };
  }
  return { ok: true, value: source };
}

/**
 * A container image has to be named by digest. A tag can be pointed at
 * different content later, so a tag is not an identity that can be pinned.
 */
const PINNED_IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[a-zA-Z0-9._-]+)?@sha256:[a-f0-9]{64}$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse manifest text.
 * Returns { ok: true, manifest } or { ok: false, reason, detail }.
 */
export function parseManifest(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: "invalid_json", detail: error.message };
  }
  return validateManifest(parsed);
}

/**
 * Validate a manifest object.
 * Returns { ok: true, manifest } or { ok: false, reason, detail }.
 */
export function validateManifest(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "not_an_object" };
  }

  // --- version -----------------------------------------------------------------
  if (raw.schemaVersion === undefined) {
    return { ok: false, reason: "missing_schema_version" };
  }
  if (raw.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: "unsupported_schema_version",
      detail: `expected ${MANIFEST_SCHEMA_VERSION}, received ${String(raw.schemaVersion)}`,
    };
  }

  // --- identity ----------------------------------------------------------------
  if (typeof raw.id !== "string" || !APP_ID.test(raw.id)) {
    return { ok: false, reason: "invalid_id" };
  }
  if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 100) {
    return { ok: false, reason: "invalid_name" };
  }
  if (typeof raw.version !== "string" || !VERSION.test(raw.version)) {
    return { ok: false, reason: "invalid_version" };
  }

  const source = validateSource(raw.source);
  if (source.ok === false) return source;

  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    id: raw.id,
    name: raw.name.trim(),
    version: raw.version,
    publisher: typeof raw.publisher === "string" && raw.publisher ? raw.publisher : null,
    summary: typeof raw.summary === "string" ? raw.summary.slice(0, 500) : null,
    source: source.value,
    runtime: validateRuntime(raw.runtime),
    permissions: validatePermissions(raw.permissions, raw.runtime),
    resources: validateResources(raw.resources, raw.runtime),
  };
  if (manifest.runtime.ok === false) return manifest.runtime;
  if (manifest.permissions.ok === false) return manifest.permissions;
  if (manifest.resources.ok === false) return manifest.resources;

  return {
    ok: true,
    manifest: {
      schemaVersion: manifest.schemaVersion,
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      publisher: manifest.publisher,
      summary: manifest.summary,
      source: manifest.source,
      runtime: manifest.runtime.value,
      permissions: manifest.permissions.value,
      resources: manifest.resources.value,
    },
  };
}

function validateRuntime(runtime) {
  if (runtime === undefined || runtime === null) {
    return { ok: true, value: { kind: "none" } };
  }
  if (!isPlainObject(runtime)) {
    return { ok: false, reason: "invalid_runtime" };
  }
  const kind = runtime.kind ?? "none";
  if (!RUNTIME_KINDS.includes(kind)) {
    return { ok: false, reason: "unknown_runtime", detail: String(kind) };
  }
  const value = { kind };
  if (typeof runtime.entrypoint === "string" && runtime.entrypoint) {
    value.entrypoint = runtime.entrypoint.slice(0, 2000);
  }
  if (Array.isArray(runtime.entrypoint)) {
    if (!runtime.entrypoint.every((part) => typeof part === "string" && part.length <= 500)) {
      return { ok: false, reason: "invalid_runtime" };
    }
    value.entrypoint = runtime.entrypoint.map((part) => part.slice(0, 500));
  }
  if (runtime.isolation !== undefined && typeof runtime.isolation !== "string") {
    return { ok: false, reason: "invalid_runtime" };
  }

  if (runtime.command !== undefined) {
    if (
      !Array.isArray(runtime.command) ||
      runtime.command.length === 0 ||
      runtime.command.length > 64 ||
      !runtime.command.every(
        (part) => typeof part === "string" && part.length > 0 && part.length <= 500,
      )
    ) {
      return { ok: false, reason: "invalid_runtime" };
    }
    value.command = runtime.command.map((part) => part.slice(0, 500));
  }

  // A container runtime runs an image. The image has to be named by digest:
  // a tag is a name that can be pointed at different content later, so a tag
  // is not an identity and cannot be pinned.
  if (kind === "oci") {
    if (typeof runtime.image !== "string" || !runtime.image) {
      return { ok: false, reason: "missing_image" };
    }
    if (!PINNED_IMAGE.test(runtime.image)) {
      return { ok: false, reason: "image_not_pinned", detail: runtime.image.slice(0, 200) };
    }
    value.image = runtime.image;

    if (runtime.env !== undefined) {
      if (!isPlainObject(runtime.env)) return { ok: false, reason: "invalid_runtime" };
      const env = {};
      for (const [key, entry] of Object.entries(runtime.env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
          return { ok: false, reason: "invalid_runtime", detail: key.slice(0, 64) };
        }
        if (typeof entry !== "string") return { ok: false, reason: "invalid_runtime" };
        env[key] = entry.slice(0, 2000);
      }
      value.env = env;
    }

    // A multi-service application is several containers in one pod. Every
    // service image is pinned the same way.
    if (runtime.services !== undefined) {
      if (!Array.isArray(runtime.services) || runtime.services.length === 0) {
        return { ok: false, reason: "invalid_runtime" };
      }
      if (runtime.services.length > 8) {
        return { ok: false, reason: "too_many_services", detail: String(runtime.services.length) };
      }
      const services = [];
      for (const service of runtime.services) {
        if (!isPlainObject(service)) return { ok: false, reason: "invalid_runtime" };
        if (typeof service.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(service.name)) {
          return { ok: false, reason: "invalid_service_name" };
        }
        if (services.some((entry) => entry.name === service.name)) {
          return { ok: false, reason: "invalid_service_name", detail: service.name };
        }
        const image = service.image ?? runtime.image;
        if (typeof image !== "string" || !PINNED_IMAGE.test(image)) {
          return { ok: false, reason: "image_not_pinned", detail: String(image).slice(0, 200) };
        }
        const entry = { name: service.name, image };
        if (Array.isArray(service.entrypoint)) {
          if (!service.entrypoint.every((part) => typeof part === "string" && part.length <= 500)) {
            return { ok: false, reason: "invalid_runtime" };
          }
          entry.entrypoint = service.entrypoint.map((part) => part.slice(0, 500));
        }
        if (Array.isArray(service.command)) {
          if (
            service.command.length === 0 ||
            service.command.length > 64 ||
            !service.command.every((part) => typeof part === "string" && part.length > 0 && part.length <= 500)
          ) {
            return { ok: false, reason: "invalid_runtime" };
          }
          entry.command = service.command.map((part) => part.slice(0, 500));
        }
        services.push(entry);
      }
      value.services = services;
    }
  }

  return { ok: true, value };
}

/**
 * Validate the requested permissions.
 *
 * Every request is checked for shape here. Whether a request can be *enforced* is a
 * separate question, answered by the runtime registry and the grant store, because the
 * manifest alone cannot say what the host is able to enforce.
 */
function validatePermissions(permissions, runtime) {
  const empty = { storage: [], network: { outbound: false, inboundPorts: [] }, devices: [] };
  if (permissions === undefined || permissions === null) {
    return { ok: true, value: empty };
  }
  if (!isPlainObject(permissions)) {
    return { ok: false, reason: "invalid_permissions" };
  }

  const storage = [];
  if (permissions.storage !== undefined) {
    if (!Array.isArray(permissions.storage)) {
      return { ok: false, reason: "invalid_permissions" };
    }
    for (const request of permissions.storage) {
      if (!isPlainObject(request)) {
        return { ok: false, reason: "invalid_permissions" };
      }
      if (typeof request.root !== "string" || !request.root) {
        return { ok: false, reason: "invalid_permission_root" };
      }
      const access = request.access ?? "read-only";
      if (!STORAGE_ACCESS.includes(access)) {
        return { ok: false, reason: "invalid_permission_access" };
      }
      let scope = "";
      if (request.path !== undefined && request.path !== null && request.path !== "") {
        const canonical = canonicalisePath(request.path);
        if (!canonical.ok) return { ok: false, reason: canonical.reason };
        scope = canonical.relative;
      }
      storage.push({ root: request.root, path: scope, access, containerPath: request.containerPath ?? null });
    }
  }

  const network = { outbound: false, inboundPorts: [] };
  if (permissions.network !== undefined) {
    if (!isPlainObject(permissions.network)) {
      return { ok: false, reason: "invalid_permissions" };
    }
    if (permissions.network.outbound !== undefined) {
      if (typeof permissions.network.outbound !== "boolean") {
        return { ok: false, reason: "invalid_permissions" };
      }
      network.outbound = permissions.network.outbound;
    }
    if (permissions.network.inboundPorts !== undefined) {
      if (!Array.isArray(permissions.network.inboundPorts)) {
        return { ok: false, reason: "invalid_permissions" };
      }
      const seen = new Set();
      for (const entry of permissions.network.inboundPorts) {
        const port = typeof entry === "number" ? entry : Number(entry.hostPort);
        const containerPort = typeof entry === "number" ? entry : Number(entry.containerPort ?? entry.hostPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return { ok: false, reason: "invalid_permission_port" };
        }
        if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
          return { ok: false, reason: "invalid_permission_port" };
        }
        if (seen.has(String(port))) continue;
        seen.add(String(port));
        network.inboundPorts.push({ hostPort: port, containerPort });
      }
    }
  }

  const devices = [];
  if (permissions.devices !== undefined) {
    if (!Array.isArray(permissions.devices)) {
      return { ok: false, reason: "invalid_permissions" };
    }
    for (const device of permissions.devices) {
      if (typeof device !== "string" || !device) {
        return { ok: false, reason: "invalid_permission_device" };
      }
      devices.push(device.slice(0, 100));
    }
  }

  // A runtime that executes no code cannot be granted network or device access,
  // because there is no boundary that could enforce such a grant.
  const kind = isPlainObject(runtime) ? runtime.kind ?? "none" : "none";
  if (kind === "none") {
    if (network.outbound || network.inboundPorts.length > 0) {
      return { ok: false, reason: "permission_not_enforceable", detail: "network" };
    }
    if (devices.length > 0) {
      return { ok: false, reason: "permission_not_enforceable", detail: "devices" };
    }
  }

  return { ok: true, value: { storage, network, devices } };
}

function validateResources(resources, runtime) {
  if (resources === undefined || resources === null) {
    return { ok: true, value: null };
  }
  if (!isPlainObject(resources)) {
    return { ok: false, reason: "invalid_resources" };
  }
  const value = {};
  if (resources.memory !== undefined) {
    if (typeof resources.memory !== "string" || !/^\d+(?:[KMG])?$/.test(resources.memory)) {
      return { ok: false, reason: "invalid_resources" };
    }
    value.memory = resources.memory;
  }
  if (resources.cpu !== undefined) {
    if (typeof resources.cpu !== "number" || !Number.isFinite(resources.cpu) || resources.cpu <= 0) {
      return { ok: false, reason: "invalid_resources" };
    }
    value.cpu = resources.cpu;
  }
  // Resource limits only mean something when a runtime can enforce them. A manifest
  // that asks for limits the host cannot apply is refused rather than quietly ignored.
  const kind = isPlainObject(runtime) ? runtime.kind ?? "none" : "none";
  if (kind === "none" && Object.keys(value).length > 0) {
    return { ok: false, reason: "resource_limits_not_enforceable", detail: kind };
  }
  return { ok: true, value: Object.keys(value).length > 0 ? value : null };
}

/**
 * The permission requests of a manifest, as a flat list.
 * Each request has a stable key so that a decision can be matched to it later.
 *
 * The access level is part of a storage key, because widening a storage request
 * has to produce a new request rather than inherit the old decision. A network
 * or device request has no levels, so its key is the request itself.
 */
export function permissionRequests(manifest) {
  const requests = [];
  for (const entry of manifest?.permissions?.storage ?? []) {
    requests.push({
      key: `storage:${entry.root}:${entry.path ?? ""}`,
      kind: "storage",
      root: entry.root,
      path: entry.path ?? "",
      access: entry.access,
      containerPath: entry.containerPath ?? null,
      enforceable: true,
    });
  }
  const network = manifest?.permissions?.network ?? {};
  if (network.outbound === true) {
    requests.push({
      key: "network:outbound",
      kind: "network",
      access: "outbound",
      outbound: true,
      enforceable: false,
    });
  }
  for (const entry of network.inboundPorts ?? []) {
    const port = typeof entry === "number" ? entry : Number(entry.hostPort);
    const containerPort = typeof entry === "number" ? entry : Number(entry.containerPort ?? entry.hostPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    requests.push({
      key: `network:inbound:${port}`,
      kind: "network",
      access: "inbound",
      port,
      containerPort,
      outbound: false,
      enforceable: true,
    });
  }
  for (const device of manifest?.permissions?.devices ?? []) {
    requests.push({
      key: `devices:${device}`,
      kind: "devices",
      access: "device",
      device,
      enforceable: false,
    });
  }
  return requests;
}

/**
 * Compare two versions. Returns a positive number when a is newer than b, 0 when they
 * are equal, and a negative number when a is older.
 */
export function compareVersions(a, b) {
  const split = (value) => String(value ?? "").split(/[-+]/)[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
  const left = split(a);
  const right = split(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
