/**
 * Compose parsing helpers (split from compose-import.js for F5).
 *
 * Pure, testable functions for ports, volumes, environment, variables,
 * and display metadata extraction. No async, no I/O.
 */

import {
  normaliseHostPath,
  findRoot,
  portNumber,
  prepareRoots,
  parsePort as composeParsePort,
  refuse as composeRefuse,
} from "./compose.js";

const MAX_COMPOSE_BYTES = 1024 * 1024;

const APP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const IMAGE_DIGEST = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*@sha256:[a-f0-9]{64}$/;
const DIGEST_ONLY = /^sha256:[a-f0-9]{64}$/;
const MEMORY = /^\d+[kKmMgG]?$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const VAR_PLACEHOLDER = "\u0000";

// --- document level -------------------------------------------------------

const DOCUMENT_KEYS = new Set(["name", "version", "services", "x-casaos", "volumes", "networks"]);

// Service keys that are harmless to security but cannot be represented in an
// rOS manifest: listed under `ignored` with a one-line reason, never refused.
const IGNORED_KEYS = new Set([
  "restart",
  "container_name",
  "hostname",
  "domainname",
  "labels",
  "healthcheck",
  "depends_on",
  "stdin_open",
  "tty",
  "pull_policy",
  "logging",
  "init",
  "platform",
  "expose",
  "x-casaos",
  "mem_reservation",
  "cpu_shares",
  // network_mode: bridge is the Docker Compose default; ignore it.
  // Other values (host, none, container:...) are refused in analyseService.
  "network_mode",
]);
const IGNORED_REASONS = Object.freeze({
  restart: "rOS manages restarts",
  container_name: "rOS assigns the container name",
  hostname: "rOS assigns the hostname",
  domainname: "rOS assigns the domain name",
  labels: "rOS does not apply Compose labels",
  healthcheck: "rOS health checks are configured by the runtime",
  depends_on: "rOS starts services together; ordering is runtime-configured",
  stdin_open: "rOS does not attach a stdin stream",
  tty: "rOS does not allocate a TTY",
  pull_policy: "rOS pulls pinned images only",
  logging: "rOS log collection is configured by the host",
  init: "rOS runs its own process manager",
  platform: "rOS selects the platform from the host architecture",
  expose: "rOS publishes only the ports listed under `ports`",
  "x-casaos": "service-level CasaOS metadata is display-only",
  mem_reservation: "rOS resource limits are `mem_limit` and `cpus` only",
  cpu_shares: "rOS resource limits are `mem_limit` and `cpus` only",
  network_mode: "network_mode: bridge is the default",
});

// Service keys that are still refused, with the reason name reused from the
// existing translator where one exists.
const REFUSED_KEYS = Object.freeze({
  privileged: "privileged_not_supported",
  cap_add: "added_capabilities_not_supported",
  devices: "devices_not_supported",
  pid: "pid_not_supported",
  ipc: "ipc_not_supported",
  security_opt: "security_opt_not_supported",
  sysctls: "sysctls_not_supported",
  tmpfs: "tmpfs_not_supported",
  user: "user_not_supported",
  build: "build_not_supported",
  extra_hosts: "extra_hosts_not_supported",
  dns: "dns_not_supported",
  ulimits: "ulimits_not_supported",
});

const SUPPORTED_KEYS = new Set([
  "image",
  "entrypoint",
  "command",
  "environment",
  "ports",
  "volumes",
  "mem_limit",
  "cpus",
  "deploy",
  "networks",
]);

/** Map of Node process architectures to container architecture names. */
export const ARCH_FOR_NODE = Object.freeze({ x64: "amd64", arm64: "arm64" });

function isString(value) {
  return typeof value === "string";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// --- variables ------------------------------------------------------------

// Variables understood by CasaOS Compose files. Anything else is refused as
// unknown_variable -- values from outside the document are never interpolated
// into image, environment, volumes, ports, or command.
const KNOWN_VARS = Object.freeze({ PUID: "0", PGID: "0", TZ: "UTC" });

/**
 * Substitute `$NAME` and `${NAME}` in `value`. `$$` becomes a literal `$`.
 * Unknown variables are recorded in `refusals` and left as literal text.
 */
export function substitute(value, appId, refusals, notes) {
  if (!isString(value)) return value;
  const vars = Object.assign({}, KNOWN_VARS, { AppID: appId });
  let out = value.replace(/\$\$/g, VAR_PLACEHOLDER);
  const replaceVar = (name) => {
    if (name in vars) {
      notes.push({ kind: "variable", detail: `$${name} substituted with "${vars[name]}"` });
      return vars[name];
    }
    refusals.push({ reason: "unknown_variable", detail: name });
    return "$" + name;
  };
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => replaceVar(name));
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => replaceVar(name));
  return out.replace(new RegExp(VAR_PLACEHOLDER, "g"), "$");
}

/**
 * Substitute `$NAME` and `${NAME}` in `value`, recording refusals and notes.
 */
export function substituteWithNotes(value, appId, refusals, notes) {
  if (!isString(value)) return value;
  const subRefusals = [];
  const subNotes = [];
  const substituted = substitute(value, appId, subRefusals, subNotes);
  refusals.push(...subRefusals);
  notes.push(...subNotes);
  return substituted;
}

// --- ports ----------------------------------------------------------------

const LOOPBACK_HOST = new Set(["127.0.0.1", "localhost"]);

/**
 * Parse one Compose ports entry (short string form or long object form).
 * Returns { ok: true, hostPort, containerPort, shortForm } or
 * { ok: false, reason, detail }.
 */
export function parsePortEntry(entry, name) {
  if (isString(entry)) {
    const parsed = composeParsePort(entry);
    if (parsed === null) {
      return composeRefuse("publish_port_required", `${name}: ${entry}`);
    }
    if (!parsed.ok) return parsed;
    parsed.shortForm = true;
    return parsed;
  }
  if (isPlainObject(entry)) {
    const target =
      entry.target === undefined ? null : portNumber(String(entry.target));
    if (target === null) {
      return composeRefuse("invalid_port", `${name}: ${JSON.stringify(entry)}`);
    }
    const published =
      entry.published === undefined ? null : portNumber(String(entry.published));
    if (published === null) {
      return composeRefuse("publish_port_required", `${name}: ${JSON.stringify(entry)}`);
    }
    const protocol = entry.protocol === undefined ? "tcp" : String(entry.protocol);
    if (protocol !== "tcp") {
      return composeRefuse("protocol_not_supported", `${name}: ${protocol}`);
    }
    const hostIp = entry.host_ip === undefined ? "127.0.0.1" : String(entry.host_ip);
    if (!LOOPBACK_HOST.has(hostIp)) {
      return composeRefuse("publish_not_loopback", `${name}: ${hostIp}`);
    }
    return { ok: true, hostPort: published, containerPort: target, shortForm: false };
  }
  return composeRefuse("invalid_ports", `${name}: ${JSON.stringify(entry)}`);
}

// --- volumes --------------------------------------------------------------

/**
 * Parse one Compose volumes entry (string or bind/volume object form) into a
 * storage grant request. Symbolic roots `@app-data` and `@home` are returned
 * as-is; they are resolved at install time.
 */
export function parseVolumeEntry(entry, ctx) {
  let access = "read-write";
  let source;
  let destination;

  if (isString(entry)) {
    const parts = entry.split(":");
    if (parts.length === 1 || parts.length > 3) {
      return composeRefuse("anonymous_volume_not_supported", entry);
    }
    const last = parts[parts.length - 1];
    if (last === "ro") {
      access = "read-only";
      parts.pop();
    } else if (last === "rw") {
      parts.pop();
    } else if (last !== "" && !last.includes("/") && last !== "." && last !== "..") {
      return composeRefuse("volume_option_not_supported", last);
    }
    if (parts.length !== 2) {
      return composeRefuse("invalid_volume", entry);
    }
    source = parts[0];
    destination = parts[1];
  } else if (isPlainObject(entry)) {
    const type = entry.type === undefined ? "bind" : entry.type;
    if (type !== "bind" && type !== "volume") {
      return composeRefuse("volume_type_not_supported", type);
    }
    source = type === "volume" ? entry.source ?? entry.target : entry.source;
    destination = entry.target;
    if (entry.read_only === true) access = "read-only";
  } else {
    return composeRefuse("invalid_volume", entry);
  }

  if (!isString(source) || source.length === 0) {
    return composeRefuse("invalid_volume", entry);
  }
  if (!isString(destination) || !destination.startsWith("/")) {
    return composeRefuse("container_path_not_absolute", destination ?? entry);
  }

  const subRefusals = [];
  source = substituteWithNotes(source, ctx.appId, subRefusals, ctx.notes);
  destination = substituteWithNotes(destination, ctx.appId, subRefusals, ctx.notes);
  ctx.refusals.push(...subRefusals);

  if (
    /[\\]/.test(source) ||
    /[\\]/.test(destination) ||
    /[\u0000-\u001f\u007f]/.test(source) ||
    /[\u0000-\u001f\u007f]/.test(destination)
  ) {
    return composeRefuse("invalid_bind_mount", source);
  }

  // A source that is not an absolute host path is a named volume: rOS stores
  // named volumes inside the application's data folder. Check this before
  // normalising the host path, because a volume name never starts with "/".
  if (!source.startsWith("/")) {
    if (!ctx.declaredVolumes.has(source)) {
      ctx.notes.push({
        kind: "volume",
        detail: `named volume '${source}' is not declared in the top-level volumes`,
      });
    }
    ctx.changes.push({
      kind: "volume",
      detail: `named volume '${source}' stored in the application's data folder`,
    });
    return { ok: true, grant: { root: "@app-data", path: "volumes/" + source, access } };
  }

  const normal = normaliseHostPath(source);
  if (normal === null) {
    return composeRefuse("invalid_bind_mount", source);
  }

  // 1. /DATA/AppData/$AppID[/sub] -> the application's own data folder.
  // The grant path is the subfolder beneath the app data folder; when the
  // source is exactly /DATA/AppData/$AppID the whole folder is granted (path "").
  const appDataPrefix = "/DATA/AppData/";
  if (normal.startsWith(appDataPrefix)) {
    const rest = normal.slice(appDataPrefix.length);
    const segment = rest.split("/")[0];
    if (segment === ctx.appId) {
      const sub = rest.slice(segment.length + 1);
      ctx.changes.push({
        kind: "volume",
        detail: "mapped to the application's own data folder",
      });
      return {
        ok: true,
        grant: { root: "@app-data", path: sub, access, containerPath: destination },
      };
    }
  }

  // 2. /DATA/<Folder>[/sub] -> the installing user's home folder.
  const dataPrefix = "/DATA/";
  if (normal.startsWith(dataPrefix)) {
    const rest = normal.slice(dataPrefix.length);
    const folder = rest.split("/")[0];
    const sub = rest.slice(folder.length + 1);
    const path = sub ? folder + "/" + sub : folder;
    ctx.changes.push({
      kind: "volume",
      detail: `mapped /DATA/${folder} to your home folder ${folder}; requires a storage grant you approve`,
    });
    return { ok: true, grant: { root: "@home", path, access, containerPath: destination } };
  }

  // 3. Named volume -> stored in the application's data folder.
  if (!normal.startsWith("/")) {
    if (!ctx.declaredVolumes.has(normal)) {
      ctx.notes.push({
        kind: "volume",
        detail: `named volume '${normal}' is not declared in the top-level volumes`,
      });
    }
    ctx.changes.push({
      kind: "volume",
      detail: `named volume '${normal}' stored in the application's data folder`,
    });
    return { ok: true, grant: { root: "@app-data", path: "volumes/" + normal, access, containerPath: destination } };
  }

  // 4. Absolute path inside a configured storage root -> as today.
  const root = findRoot(ctx.roots, normal);
  if (!root) {
    return composeRefuse("bind_mount_outside_root", source);
  }
  return {
    ok: true,
    grant: {
      root: root.id,
      path: normal === root.path ? "" : normal.slice(root.path.length + 1),
      access,
      containerPath: destination,
    },
  };
}

// --- environment ----------------------------------------------------------

export function parseEnvironment(value, ctx, name) {
  const env = {};
  const add = (key, entry) => {
    if (!ENV_KEY.test(key)) {
      ctx.refusals.push({ reason: "invalid_environment_key", detail: `${name}: ${key}` });
      return;
    }
    const subRefusals = [];
    const substituted = substituteWithNotes(entry, ctx.appId, subRefusals, ctx.notes);
    ctx.refusals.push(...subRefusals);
    if (substituted.length > 2000) {
      ctx.refusals.push({ reason: "invalid_environment_value", detail: `${name}: ${key}` });
      return;
    }
    env[key] = substituted;
  };
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (!isString(entry)) {
        ctx.refusals.push({ reason: "invalid_environment", detail: `${name}: ${key}` });
        continue;
      }
      add(key, entry);
    }
  } else {
    // Array of KEY=VALUE strings.
    for (const entry of value) {
      if (!isString(entry)) {
        ctx.refusals.push({ reason: "invalid_environment", detail: name });
        continue;
      }
      const equals = entry.indexOf("=");
      if (equals === -1) {
        ctx.refusals.push({ reason: "invalid_environment", detail: name });
        continue;
      }
      add(entry.slice(0, equals), entry.slice(equals + 1));
    }
  }
  return env;
}

// --- display metadata (R3.8, extracted here since analyseCompose returns it) ---

function pickString(value) {
  if (isString(value)) {
    return value.replace(/[\u0000-\u001f\u007f]/g, "");
  }
  if (isPlainObject(value)) {
    for (const locale of ["en_US", "en_us"]) {
      if (isString(value[locale])) {
        return value[locale].replace(/[\u0000-\u001f\u007f]/g, "");
      }
    }
    for (const entry of Object.values(value)) {
      if (isString(entry)) {
        return entry.replace(/[\u0000-\u001f\u007f]/g, "");
      }
    }
  }
  return undefined;
}

export function extractDisplay(xCasaos, hostArch) {
  /** { display, refusal } where refusal is a document-level refusal, if any. */
  const display = {};
  const caps = Object.freeze([
    ["title", 80],
    ["tagline", 160],
    ["description", 2000],
    ["category", 40],
    ["author", 80],
    ["developer", 80],
  ]);
  for (const [field, cap] of caps) {
    const value = pickString(xCasaos[field]);
    if (value !== undefined) {
      display[field] = value.slice(0, cap);
    }
  }

  const icon = pickString(xCasaos.icon);
  if (icon !== undefined && /^https:\/\//.test(icon)) {
    // Kept as TEXT only: neither the host nor the desktop ever fetches it.
    display.icon = icon;
  }

  const portMap = pickString(xCasaos.port_map);
  const index = pickString(xCasaos.index);
  const scheme = pickString(xCasaos.scheme);
  const hint = {};
  if (portMap && /^\d+$/.test(portMap)) hint.port = portMap;
  if (index && index.startsWith("/") && index.length <= 100) hint.index = index;
  if (scheme === "http" || scheme === "https") hint.scheme = scheme;
  if (Object.keys(hint).length > 0) display.web = hint;

  let refusal = null;
  if (isString(hostArch) && Array.isArray(xCasaos.architectures)) {
    const mapped = ARCH_FOR_NODE[hostArch] ?? hostArch;
    const listed = xCasaos.architectures.filter(isString);
    if (!listed.includes(mapped)) {
      refusal = {
        reason: "architecture_not_supported",
        detail: `host architecture ${mapped} is not listed in x-casaos.architectures`,
      };
    }
  }
  return { display, refusal };
}

// --- exports --------------------------------------------------------------

export {
  MAX_COMPOSE_BYTES,
  APP_ID,
  IMAGE_DIGEST,
  DIGEST_ONLY,
  MEMORY,
  ENV_KEY,
  DOCUMENT_KEYS,
  IGNORED_KEYS,
  IGNORED_REASONS,
  REFUSED_KEYS,
  SUPPORTED_KEYS,
  isString,
  isPlainObject,
  composeRefuse,
};