/**
 * Configuration loading and validation for the rOS host service.
 *
 * The service takes a JSON configuration file. Every key has a default, so an empty
 * object is a valid configuration. Invalid values are rejected at startup rather than
 * being silently coerced.
 */

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
  host: "127.0.0.1",
  port: 8787,
  allowedOrigins: ["http://localhost:8000", "http://127.0.0.1:8000"],
  logLevel: "info",
  logFile: null,
  stateDir: "state",
  storageRoots: [],
  catalogueDir: null,
  runtimes: {
    // The container runtime is off by default. It is enabled explicitly, with
    // the engine named, because an unconfigured service must not be able to
    // reach a container engine at all.
    oci: {
      enabled: false,
      binary: "podman",
      endpoint: null,
      limits: {
        memory: "256M",
        cpu: 1,
        pids: 128,
        scratchSize: "64m",
      },
    },
  },
  // Stage 6: empty by default; each feature track adds its own keys.
  backups: {},
  repository: {},
  registryAllowlist: ["docker.io", "ghcr.io", "lscr.io", "quay.io"],
  tasks: {},
  remote: {},
  devices: {},
  updates: {},
  platform: {},
  session: {
    lifetimeSeconds: 3600,
    idleTimeoutSeconds: 900,
    maxPerUser: 32,
  },
  // Stage 10 / F4: share links are opt-in; the flag defaults to false so the
  // share-link routes are not registered unless explicitly enabled.
  shareLinks: false,
  // Stage 10 / F4: maximum share-link lifetime in days. A created share link
  // may not live longer than shareLinkMaxDays; expiresInDays above it is
  // refused, never clamped.
  shareLinkMaxDays: 30,
  // Stage 10 / F7: trash retention in days (default 30). The task in host/tasks.js
  // uses this value when no per-task override is given.
  trashRetentionDays: 30,
  limits: {
    maxRequestBytes: 1048576,
    maxResponseBytes: 8388608,
    ratePerMinute: 120,
    // Stage 10 / F1: resumable chunked uploads.
    uploadMaxBytes: 2 * 1024 * 1024 * 1024,
    chunkMaxBytes: 4 * 1024 * 1024,
    maxSessionsPerUser: 3,
    sessionTtlMs: 24 * 60 * 60 * 1000,
  },
  // Stage 8.5: ports claimed by application instances are checked for mutual
  // collision so two instances can never publish the same inbound port. When a
  // range is set, claimed ports must fall inside it; null leaves the full
  // ephemeral range available, still collision-checked between instances.
  ports: { range: null },
});

const LOG_LEVELS = ["debug", "info", "warn", "error"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireInteger(value, name, { min, max }) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Configuration value "${name}" must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateOrigins(origins) {
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new Error('Configuration value "allowedOrigins" must be a non-empty array');
  }
  for (const origin of origins) {
    if (typeof origin !== "string" || !/^https?:\/\/[^/\s]+$/.test(origin)) {
      throw new Error(`Configuration value "allowedOrigins" contains an invalid origin: ${String(origin)}`);
    }
  }
  return [...origins];
}

const ROOT_KINDS = ["system", "user", "app"];

function validateRoots(roots) {
  if (!Array.isArray(roots)) {
    throw new Error('Configuration value "storageRoots" must be an array');
  }
  return roots.map((root, index) => {
    if (!isPlainObject(root)) {
      throw new Error(`Configuration value "storageRoots[${index}]" must be an object`);
    }
    if (typeof root.path !== "string" || !path.isAbsolute(root.path)) {
      throw new Error(`Configuration value "storageRoots[${index}].path" must be an absolute path`);
    }
    if (root.readOnly !== undefined && typeof root.readOnly !== "boolean") {
      throw new Error(`Configuration value "storageRoots[${index}].readOnly" must be a boolean`);
    }
    const kind = root.kind ?? "system";
    if (!ROOT_KINDS.includes(kind)) {
      throw new Error(`Configuration value "storageRoots[${index}].kind" must be one of: ${ROOT_KINDS.join(", ")}`);
    }
    const owner = typeof root.owner === "string" && root.owner ? root.owner : null;
    if ((kind === "user" || kind === "app") && !owner) {
      throw new Error(`Configuration value "storageRoots[${index}].owner" is required for a "${kind}" root`);
    }
    if (kind === "system" && root.readOnly !== true) {
      // System configuration is never writable through the storage API.
      return {
        id: typeof root.id === "string" && root.id ? root.id : `root-${index}`,
        path: path.resolve(root.path),
        readOnly: true,
        kind,
        owner,
        label: typeof root.label === "string" ? root.label : root.id ?? `root-${index}`,
      };
    }
    return {
      id: typeof root.id === "string" && root.id ? root.id : `root-${index}`,
      path: path.resolve(root.path),
      readOnly: root.readOnly === true,
      kind,
      owner,
      label: typeof root.label === "string" ? root.label : root.id ?? `root-${index}`,
    };
  });
}

const OCI_BINARIES = ["podman", "docker"];

/**
 * Validate the container runtime configuration.
 *
 * The runtime is off unless it is switched on, and when it is switched on the
 * engine has to be named. Docker's default endpoint is the system socket, which
 * belongs to root, so a Docker deployment has to say which socket it means.
 */
function validateOci(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('Configuration value "runtimes.oci" must be an object');
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error('Configuration value "runtimes.oci.enabled" must be a boolean');
  }
  const enabled = raw.enabled === true;
  const binary = typeof raw.binary === "string" && raw.binary ? raw.binary : "podman";
  if (!OCI_BINARIES.includes(binary)) {
    throw new Error(`Configuration value "runtimes.oci.binary" must be one of: ${OCI_BINARIES.join(", ")}`);
  }
  if (raw.endpoint !== undefined && raw.endpoint !== null && typeof raw.endpoint !== "string") {
    throw new Error('Configuration value "runtimes.oci.endpoint" must be a string or null');
  }
  const endpoint = typeof raw.endpoint === "string" && raw.endpoint ? raw.endpoint : null;
  if (enabled && binary === "docker" && endpoint === null) {
    throw new Error(
      'Configuration value "runtimes.oci.endpoint" is required for Docker. The default Docker socket ' +
        "belongs to root; point this at the rootless socket instead.",
    );
  }
  const limits = isPlainObject(raw.limits) ? raw.limits : {};
  const memory = limits.memory ?? "256M";
  if (typeof memory !== "string" || !/^\d+(?:[KMG])?$/.test(memory)) {
    throw new Error('Configuration value "runtimes.oci.limits.memory" must be a size such as "256M"');
  }
  const cpu = limits.cpu ?? 1;
  if (typeof cpu !== "number" || !Number.isFinite(cpu) || cpu <= 0 || cpu > 64) {
    throw new Error('Configuration value "runtimes.oci.limits.cpu" must be a number between 0 and 64');
  }
  const pids = limits.pids ?? 128;
  requireInteger(pids, "runtimes.oci.limits.pids", { min: 1, max: 100000 });
  const scratchSize = limits.scratchSize ?? "64m";
  if (typeof scratchSize !== "string" || !/^\d+[kmg]?$/.test(scratchSize)) {
    throw new Error('Configuration value "runtimes.oci.limits.scratchSize" must be a size such as "64m"');
  }
  return { enabled, binary, endpoint, limits: { memory, cpu, pids, scratchSize } };
}

/**
 * Validate a Stage 6 feature section.
 *
 * Each Stage 6 track has its own configuration section. The sections are small and
 * optional, so the validation is deliberately shallow: the section must be an
 * object, and the keys that the track itself understands are validated by the
 * track. A section that is not an object is rejected at startup rather than being
 * silently ignored.
 */
function validateStage6Section(name, raw) {
  if (!isPlainObject(raw)) {
    throw new Error(`Configuration value "${name}" must be an object`);
  }
  return { ...raw };
}

const STAGE6_SECTIONS = ["backups", "repository", "tasks", "remote", "devices", "updates", "platform"];

function merge(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    if (isPlainObject(value) && isPlainObject(base[key])) {
      result[key] = merge(base[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Build a validated configuration object from a plain object.
 * Throws an Error describing the first invalid value.
 */
export function validateConfig(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("Configuration must be a JSON object");
  }
  const merged = merge(DEFAULT_CONFIG, raw);

  if (typeof merged.host !== "string" || !merged.host) {
    throw new Error('Configuration value "host" must be a non-empty string');
  }
  if (merged.host !== "127.0.0.1" && merged.host !== "localhost" && merged.host !== "::1") {
    throw new Error(
      `Configuration value "host" must be a loopback address in this release; received "${merged.host}". ` +
        "The service is reached remotely through a reverse proxy that terminates TLS on the same " +
        "host name as the desktop (see docs/REMOTE.md)."
    );
  }
  // Port 0 asks the operating system for an ephemeral port; it is used by the tests.
  requireInteger(merged.port, "port", { min: 0, max: 65535 });
  validateOrigins(merged.allowedOrigins);

  if (!LOG_LEVELS.includes(merged.logLevel)) {
    throw new Error(`Configuration value "logLevel" must be one of: ${LOG_LEVELS.join(", ")}`);
  }
  if (merged.logFile !== null && typeof merged.logFile !== "string") {
    throw new Error('Configuration value "logFile" must be a string path or null');
  }
  if (typeof merged.stateDir !== "string" || !merged.stateDir) {
    throw new Error('Configuration value "stateDir" must be a non-empty string');
  }
  if (merged.catalogueDir !== null && typeof merged.catalogueDir !== "string") {
    throw new Error('Configuration value "catalogueDir" must be a string path or null');
  }

  requireInteger(merged.session.lifetimeSeconds, "session.lifetimeSeconds", { min: 60, max: 86400 });
  requireInteger(merged.session.idleTimeoutSeconds, "session.idleTimeoutSeconds", { min: 60, max: 86400 });
  requireInteger(merged.session.maxPerUser, "session.maxPerUser", { min: 1, max: 256 });

  requireInteger(merged.limits.maxRequestBytes, "limits.maxRequestBytes", { min: 1024, max: 64 * 1024 * 1024 });
  requireInteger(merged.limits.maxResponseBytes, "limits.maxResponseBytes", { min: 1024, max: 64 * 1024 * 1024 });
  requireInteger(merged.limits.ratePerMinute, "limits.ratePerMinute", { min: 1, max: 100000 });
  requireInteger(merged.limits.uploadMaxBytes, "limits.uploadMaxBytes", { min: 1, max: Number.MAX_SAFE_INTEGER });
  requireInteger(merged.limits.chunkMaxBytes, "limits.chunkMaxBytes", { min: 1, max: Number.MAX_SAFE_INTEGER });
  requireInteger(merged.limits.maxSessionsPerUser, "limits.maxSessionsPerUser", { min: 1, max: 1000 });
  requireInteger(merged.limits.sessionTtlMs, "limits.sessionTtlMs", { min: 1000, max: Number.MAX_SAFE_INTEGER });

  // Stage 10 / F7: trash retention days (1-3650, i.e., up to 10 years).
  requireInteger(merged.trashRetentionDays, "trashRetentionDays", { min: 1, max: 3650 });

  // Stage 8.5: the operator-imposed port range, if any.
  const ports = { range: null };
  const rawPorts = merged.ports;
  if (rawPorts !== undefined) {
    if (!isPlainObject(rawPorts)) {
      throw new Error('Configuration value "ports" must be an object');
    }
    const range = rawPorts.range;
    if (range !== undefined && range !== null) {
      if (!Array.isArray(range) || range.length !== 2) {
        throw new Error('Configuration value "ports.range" must be [min, max] or null');
      }
      requireInteger(range[0], "ports.range[0]", { min: 1, max: 65535 });
      requireInteger(range[1], "ports.range[1]", { min: 1, max: 65535 });
      if (range[0] > range[1]) {
        throw new Error('Configuration value "ports.range" must satisfy min <= max');
      }
      ports.range = [range[0], range[1]];
    }
  }

  // Stage 9: registries trusted to resolve image tags to digests. Every entry
  // is a registry host name; images from any other registry are refused.
  const REGISTRY_NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
  const rawAllowlist = merged.registryAllowlist;
  const allowlist = Array.isArray(rawAllowlist) ? [...rawAllowlist] : [...DEFAULT_CONFIG.registryAllowlist];
  for (const entry of allowlist) {
    if (typeof entry !== "string" || !REGISTRY_NAME.test(entry)) {
      throw new Error(`Configuration value "registryAllowlist" contains an invalid registry: ${String(entry)}`);
    }
  }

  return {
    host: merged.host,
    port: merged.port,
    allowedOrigins: validateOrigins(merged.allowedOrigins),
    logLevel: merged.logLevel,
    logFile: merged.logFile ? path.resolve(merged.logFile) : null,
    stateDir: path.resolve(merged.stateDir),
    storageRoots: validateRoots(merged.storageRoots),
    catalogueDir: merged.catalogueDir ? path.resolve(merged.catalogueDir) : null,
    runtimes: { oci: validateOci(merged.runtimes?.oci) },
    session: { ...merged.session },
    limits: { ...merged.limits },
    ports,
    registryAllowlist: allowlist,
    // Stage 10 / F4: share links are opt-in; coerce to a boolean so the host
    // service can test `resolvedConfig.shareLinks === true` and register the
    // share-link routes only when explicitly enabled.
    shareLinks: merged.shareLinks === true,
    // Stage 10 / F4: share-link lifetime cap in days (undefined => the 30 day default).
    shareLinkMaxDays: merged.shareLinkMaxDays === undefined ? 30 : requireInteger(merged.shareLinkMaxDays, "shareLinkMaxDays", { min: 1, max: 3650 }),
    // Stage 10 / F7: trash retention days.
    trashRetentionDays: merged.trashRetentionDays,
    // The Stage 6 sections are validated as objects here. Each track validates its
    // own keys when it builds its service, so a malformed key is reported by the
    // track rather than by this file.
    ...Object.fromEntries(
      STAGE6_SECTIONS.map((name) => [name, validateStage6Section(name, merged[name])]),
    ),
  };
}

/**
 * Read and validate a configuration file. A missing file yields the defaults.
 */
export function loadConfig(filePath) {
  if (!filePath) {
    return validateConfig({});
  }
  const resolved = path.resolve(filePath);
  let text;
  try {
    text = fs.readFileSync(resolved, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return validateConfig({});
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Configuration file ${resolved} is not valid JSON: ${error.message}`);
  }
  return validateConfig(parsed);
}
