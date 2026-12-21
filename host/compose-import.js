/**
 * Compose import analyser (R3.1).
 *
 * Parses a CasaOS-style Compose document and reports, per service, what rOS
 * would do with it: translate it into a manifest, ignore harmless settings, or
 * refuse with a reason. Nothing here executes a container, starts a service,
 * writes to the host, or resolves anything on the network.
 *
 * The analyser never throws and never refuses the whole document at the first
 * problem: every service is analysed independently and every refusal is
 * collected. Only an unreadable document (too large, bad YAML, not an object,
 * no services) returns { ok: false }.
 *
 * `resolveImage(ref)` (optional): synchronously or asynchronously resolves a
 * tag reference to { digest: "sha256:<hex>", pinned: "<registry>/<repo>@sha256:<hex>" }.
 * Without it, every tagged image is refused as image_not_resolvable.
 *
 * Manifests produced here carry `source: "compose"` and are validated with
 * `validateManifest`. Storage grants may name the symbolic roots `@app-data`
 * (the application's own data folder) and `@home` (the installing owner's home
 * folder); they are resolved server-side at install time (R3.4), not here.
 */

import { load as loadYaml } from "./vendor/js-yaml.js";
import { validateManifest } from "./manifest.js";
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
});

// Service keys that are still refused, with the reason name reused from the
// existing translator where one exists.
const REFUSED_KEYS = Object.freeze({
  privileged: "privileged_not_supported",
  cap_add: "added_capabilities_not_supported",
  devices: "devices_not_supported",
  network_mode: "network_mode_not_supported",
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
function substitute(value, appId, refusals, notes) {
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
function substituteWithNotes(value, appId, refusals, notes) {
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
function parsePortEntry(entry, name) {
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
function parseVolumeEntry(entry, ctx) {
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
        grant: { root: "@app-data", path: sub, access },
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
    return { ok: true, grant: { root: "@home", path, access } };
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
    return { ok: true, grant: { root: "@app-data", path: "volumes/" + normal, access } };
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
    },
  };
}

// --- environment ----------------------------------------------------------

function parseEnvironment(value, ctx, name) {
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

function extractDisplay(xCasaos, hostArch) {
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
      ignored.push({ key, reason: IGNORED_REASONS[key] });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(REFUSED_KEYS, key)) {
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
      refusals.push({ reason: "image_not_resolvable", detail: image });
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
        seen.add(parsed.hostPort);
      }
      permissions.network.inboundPorts = [...seen].sort((a, b) => a - b);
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

  let badge;
  if (documentRefusals.length > 0 || anyServiceRefusal) {
    badge = "blocked";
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
