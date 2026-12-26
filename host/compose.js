/**
 * Compose-to-manifest translator (Stage 9).
 *
 * Translation only: a Compose application definition is parsed and either refused or
 * translated into one or more rOS application manifests. Nothing here executes a
 * container, starts a service, or hands anything to a runtime; Compose is never run.
 * Every translated manifest carries `source: "compose"` so callers can identify
 * Compose-originated applications (for example, to render a per-app compatibility
 * badge); the badge itself is desktop rendering and is not part of this module.
 *
 * Every value in the Compose document is untrusted input. The document is parsed with
 * the js-yaml safe schema, which rejects executable tags such as !!js/function, so the
 * parser cannot instantiate application code from the document. The document size is
 * bounded (compose_too_large above the limit), and keys the translator does not
 * recognise are refused, as are privileged mode, host networking, added capabilities,
 * devices, the Docker socket, images named by tag instead of digest, build-from-source,
 * the root user, port ranges, non-loopback publication, and bind mounts outside
 * configured storage roots.
 */

import { load as loadYaml } from "./vendor/js-yaml.js";
import { validateManifest } from "./manifest.js";

const APP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PORT = /^(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])$/;
const IMAGE_DIGEST = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*@sha256:[a-f0-9]{64}$/;
const MEMORY = /^\d+[kKmMgG]?$/;
const LOOPBACK_HOST = new Set(["127.0.0.1", "localhost"]);

// Compose documents are configuration, not data: a megabyte is far more than any
// realistic document needs, and the cap stops a huge document from consuming parser
// memory before validation ever sees it.
const MAX_COMPOSE_BYTES = 1024 * 1024;

// Recognised top-level keys. Anything else is refused.
const DOCUMENT_KEYS = new Set(["version", "services"]);

// Recognised service keys. Anything else is refused; recognised keys that the manifest
// cannot represent are refused explicitly rather than silently dropped.
const SERVICE_KEYS = new Set([
  "image",
  "entrypoint",
  "environment",
  "ports",
  "volumes",
  "privileged",
  "cap_add",
  "cap_drop",
  "user",
  "devices",
  "mem_limit",
  "cpus",
  "network_mode",
  "networks",
]);

function isString(value) {
  return typeof value === "string";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalise an absolute host path lexically: no ".." segments, no trailing slashes. */
export function normaliseHostPath(input) {
  if (!isString(input) || !input.startsWith("/")) return null;
  const segments = [];
  for (const raw of input.split("/")) {
    if (raw === "" || raw === ".") continue;
    if (raw === "..") return null;
    segments.push(raw);
  }
  return "/" + segments.join("/");
}

/** True when `path` is `root` or lies beneath `root`; both already normalised. */
export function isWithin(path, root) {
  return path === root || path.startsWith(root + "/");
}

/** Validate and normalise the configured storage roots for bind-mount checks. */
export function prepareRoots(storageRoots) {
  const roots = [];
  for (const root of storageRoots ?? []) {
    if (!isPlainObject(root) || !isString(root.id) || !root.id || !isString(root.path)) {
      return null;
    }
    const normal = normaliseHostPath(root.path);
    if (normal === null) return null;
    roots.push({ id: root.id, path: normal });
  }
  return roots;
}

export function findRoot(roots, hostPath) {
  for (const root of roots) {
    if (isWithin(hostPath, root.path)) return root;
  }
  return null;
}

export function portNumber(text) {
  if (!isString(text) || !PORT.test(text)) return null;
  const value = Number(text);
  return value >= 1 && value <= 65535 ? value : null;
}

/** Parse one Compose "ports" entry into a published host port number. */
export function parsePort(entry) {
  if (!isString(entry)) return null;
  let rest = entry;
  if (rest.endsWith("/tcp")) {
    rest = rest.slice(0, -4);
  } else if (rest.endsWith("/udp")) {
    return { ok: false, reason: "protocol_not_supported", detail: entry };
  } else if (rest.includes("/")) {
    return { ok: false, reason: "protocol_not_supported", detail: entry };
  }

  let host;
  let container;
  const parts = rest.split(":");
  if (parts.length === 2) {
    host = parts[0];
    container = parts[1];
  } else if (parts.length === 3) {
    if (!LOOPBACK_HOST.has(parts[0])) {
      return { ok: false, reason: "publish_not_loopback", detail: parts[0] };
    }
    host = parts[1];
    container = parts[2];
  } else {
    // A bare container port is published on an ephemeral host port, which cannot be
    // approved statically.
    return { ok: false, reason: "publish_port_required", detail: entry };
  }
  if (host.includes("-") || container.includes("-")) {
    return { ok: false, reason: "port_range_not_supported", detail: entry };
  }
  const hostPort = portNumber(host);
  const containerPort = portNumber(container);
  if (hostPort === null || containerPort === null) {
    return { ok: false, reason: "invalid_port", detail: entry };
  }
  return { ok: true, hostPort, containerPort };
}

/** Parse one Compose "volumes" entry into a storage grant request. */
function parseVolume(entry, roots) {
  if (!isString(entry)) return null;
  const parts = entry.split(":");
  if (parts.length === 1 || parts.length > 3) {
    return { ok: false, reason: "anonymous_volume_not_supported", detail: entry };
  }

  let mode = "read-write";
  const last = parts[parts.length - 1];
  if (last === "ro") {
    mode = "read-only";
    parts.pop();
  } else if (last === "rw") {
    parts.pop();
  } else if (last !== "" && !last.includes("/") && last !== "." && last !== "..") {
    // A trailing segment that is neither a path component nor :ro/:rbind mount
    // option is a volume option the translator does not recognise.
    return { ok: false, reason: "volume_option_not_supported", detail: last };
  }

  if (parts.length !== 2) {
    return { ok: false, reason: "invalid_volume", detail: entry };
  }

  const [source, destination] = parts;
  if (!destination.startsWith("/")) {
    return { ok: false, reason: "container_path_not_absolute", detail: destination };
  }

  if (!source.startsWith("/")) {
    return { ok: false, reason: "named_volume_not_supported", detail: source };
  }

  const normal = normaliseHostPath(source);
  if (normal === null) {
    return { ok: false, reason: "invalid_bind_mount", detail: source };
  }
  const root = findRoot(roots, normal);
  if (!root) {
    return { ok: false, reason: "bind_mount_outside_root", detail: source };
  }
  return {
    ok: true,
    grant: {
      root: root.id,
      path: normal === root.path ? "" : normal.slice(root.path.length + 1),
      access: mode,
    },
  };
}

function parseEnvironment(value) {
  const env = {};
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry !== "string") return null;
      env[key] = entry;
    }
    return env;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!isString(entry)) return null;
      const equals = entry.indexOf("=");
      if (equals === -1) return null;
      env[entry.slice(0, equals)] = entry.slice(equals + 1);
    }
    return env;
  }
  return null;
}

export function refuse(reason, detail) {
  return { ok: false, reason, detail: detail ?? null };
}

/** Translate one Compose service into one manifest request. */
function translateService(name, service, roots) {
  if (!isPlainObject(service)) {
    return refuse("invalid_service", name);
  }

  for (const key of Object.keys(service)) {
    if (!SERVICE_KEYS.has(key)) {
      return refuse("unrecognised_key", `${name}: ${key}`);
    }
  }

  if (!isString(service.image) || !service.image) {
    return refuse("missing_image", name);
  }
  if (!IMAGE_DIGEST.test(service.image)) {
    return refuse("image_not_pinned", `${name}: ${service.image}`);
  }
  if (!APP_ID.test(name)) {
    return refuse("invalid_service_name", name);
  }

  const runtime = { kind: "oci", image: service.image };

  if (service.entrypoint !== undefined) {
    if (isString(service.entrypoint)) {
      runtime.entrypoint = [service.entrypoint];
    } else if (Array.isArray(service.entrypoint) && service.entrypoint.every(isString)) {
      runtime.entrypoint = service.entrypoint.slice();
    } else {
      return refuse("invalid_entrypoint", name);
    }
  }

  if (service.environment !== undefined) {
    const env = parseEnvironment(service.environment);
    if (env === null) {
      return refuse("invalid_environment", name);
    }
    for (const [key, value] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
        return refuse("invalid_environment_key", `${name}: ${key}`);
      }
      if (value.length > 2000) {
        return refuse("invalid_environment_value", `${name}: ${key}`);
      }
    }
    if (Object.keys(env).length > 0) runtime.env = env;
  }

  const permissions = { storage: [], network: { outbound: false, inboundPorts: [] }, devices: [] };
  const resources = {};

  if (service.mem_limit !== undefined) {
    if (!MEMORY.test(service.mem_limit)) {
      return refuse("invalid_resources", `${name}: mem_limit`);
    }
    resources.memory = service.mem_limit.toUpperCase();
  }
  if (service.cpus !== undefined) {
    const cpu = typeof service.cpus === "string" ? Number(service.cpus) : service.cpus;
    if (!Number.isFinite(cpu) || cpu <= 0) {
      return refuse("invalid_resources", `${name}: cpus`);
    }
    resources.cpu = cpu;
  }

  if (service.ports !== undefined) {
    if (!Array.isArray(service.ports)) return refuse("invalid_ports", name);
    const seen = new Set();
    const mappings = [];
    for (const entry of service.ports) {
      const parsed = parsePort(entry);
      if (!parsed.ok) return parsed;
      const key = String(parsed.hostPort);
      if (seen.has(key)) continue;
      seen.add(key);
      mappings.push({ hostPort: parsed.hostPort, containerPort: parsed.containerPort });
    }
    permissions.network.inboundPorts = mappings.slice().sort((a, b) => a.hostPort - b.hostPort);
  }

  if (service.volumes !== undefined) {
    if (!Array.isArray(service.volumes)) return refuse("invalid_volumes", name);
    for (const entry of service.volumes) {
      const parsed = parseVolume(entry, roots);
      if (!parsed.ok) return parsed;
      permissions.storage.push(parsed.grant);
    }
  }

  if (service.privileged === true) {
    return refuse("privileged_not_supported", name);
  }
  if (service.network_mode !== undefined) {
    return refuse("network_mode_not_supported", name);
  }
  if (service.networks !== undefined) {
    return refuse("networks_not_supported", name);
  }
  if (Array.isArray(service.cap_add) && service.cap_add.length > 0) {
    return refuse("added_capabilities_not_supported", name);
  }
  if (service.user !== undefined) {
    return refuse("user_not_supported", name);
  }
  if (Array.isArray(service.devices) && service.devices.length > 0) {
    return refuse("devices_not_supported", name);
  }
  if (service.cap_drop !== undefined && !Array.isArray(service.cap_drop)) {
    return refuse("invalid_cap_drop", name);
  }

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
  const validated = validateManifest(manifest);
  if (!validated.ok) return validated;
  return { ok: true, name, manifest: validated.manifest };
}

/**
 * Translate a Compose document into rOS application manifests.
 *
 * `input` is a Compose YAML string or an already-parsed object. `storageRoots` are the
 * host's configured storage roots ({ id, path }); bind mounts are granted access only
 * to paths inside one of them.
 *
 * Returns { ok: true, services: [{ name, manifest }] } or
 * { ok: false, reason, detail }.
 */
export function translateCompose(input, { storageRoots = [] } = {}) {
  const roots = prepareRoots(storageRoots);
  if (roots === null) return refuse("invalid_storage_root", null);

  let document;
  if (isString(input)) {
    if (Buffer.byteLength(input, "utf8") > MAX_COMPOSE_BYTES) {
      return refuse("compose_too_large", null);
    }
    try {
      document = loadYaml(input);
    } catch (error) {
      return refuse("invalid_compose", error.message);
    }
  } else if (isPlainObject(input)) {
    document = input;
  } else {
    return refuse("invalid_compose", "a Compose document string or parsed object");
  }
  if (document === undefined) {
    // An empty document parses to nothing at all: not a usable Compose document.
    return refuse("invalid_compose", null);
  }
  if (document === null) {
    return refuse("empty_compose", null);
  }
  if (!isPlainObject(document)) {
    return refuse("compose_not_an_object", null);
  }

  for (const key of Object.keys(document)) {
    if (!DOCUMENT_KEYS.has(key)) {
      return refuse("unrecognised_key", key);
    }
  }
  if (document.version !== undefined && !isString(document.version)) {
    return refuse("invalid_compose_version", null);
  }

  const services = document.services;
  if (!isPlainObject(services)) return refuse("missing_services", null);
  const names = Object.keys(services);
  if (names.length === 0) return refuse("no_services", null);

  const result = [];
  for (const name of names) {
    const translated = translateService(name, services[name], roots);
    if (!translated.ok) return translated;
    result.push({ name: translated.name, manifest: translated.manifest });
  }
  return { ok: true, services: result };
}
