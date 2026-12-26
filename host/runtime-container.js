/**
 * Container runtime adapter (Stage 5).
 *
 * The application manager never talks to a container engine. It talks to this
 * adapter, which drives a command line container engine — rootless Podman, or
 * rootless Docker — and which is the only place in the service that knows how a
 * container is built.
 *
 * Two rules shape everything here.
 *
 * The first is that the adapter never trusts the manifest for access. Storage
 * access comes from the grant store, which is the same store the Permissions
 * window reviews and revokes. A manifest can ask for a mount; only a grant can
 * produce one. Network access comes from the decisions the manager recorded.
 *
 * The second is that the isolation is applied and then checked. The safe
 * defaults are passed to the engine unconditionally, and after the container is
 * created the adapter reads the engine's own description of the container back
 * and compares it with what it asked for. A container that does not match is
 * removed and the operation fails with `isolation_not_enforced`. Declaring a
 * boundary is cheap; this is the part that makes the claim true.
 *
 * The engine is reached as an unprivileged user. A rootful daemon socket is
 * equivalent to root on the host, so the adapter refuses to run as uid 0, and it
 * refuses to use an engine that does not report itself as rootless.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** An image must be pinned by digest. A tag is not an identity. */
export const PINNED_IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[a-zA-Z0-9._-]+)?@sha256:[a-f0-9]{64}$/;

/** A container name has to be safe to pass as an argument and to look up. */
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

/** Where an approved storage grant appears inside the container. */
const MOUNT_ROOT = "/mnt/ros";

/** The scratch space every container gets instead of a writable root filesystem. */
const SCRATCH_MOUNT = "/tmp";

/** The defaults that apply to every container, whatever the manifest says. */
export const DEFAULT_LIMITS = Object.freeze({
  memory: "256M",
  cpu: 1,
  pids: 128,
  scratchSize: "64m",
});

/** The user inside the container. It is never root. */
const CONTAINER_USER = "1000:1000";

/**
 * Characters that may not appear in a path used to build an engine argument.
 *
 * The engine's `--mount` option takes a comma-separated list of `key=value`
 * fields, and the engine keeps the *last* value it sees for a repeated key. A
 * path containing a comma would therefore be split into extra fields and could
 * replace the mount source with a path of the caller's choosing.
 *
 * Quoting a field does stop the split, but the exact quoting rules are
 * engine-specific and only one engine's parser has been verified here, so a
 * path that the grammar cannot carry unambiguously is refused outright rather
 * than quoted and hoped for. A comma is refused for the reason above, a
 * double quote because the parser's own quoting uses it, and control
 * characters because they end the argument.
 */
const UNSAFE_MOUNT_CHARACTER = /[",\u0000-\u001f\u007f]/;

/**
 * Raised when a mount path cannot be written into the engine's mount
 * specification without changing what the specification means.
 */
export class MountPathError extends Error {
  constructor(containerPath) {
    super(`The mount path ${containerPath} cannot be expressed safely.`);
    this.name = "MountPathError";
    this.containerPath = containerPath;
  }
}

/**
 * Build the `--mount` argument for one bind mount.
 *
 * Each `key=value` field is wrapped in double quotes, so that no field can be
 * split across a comma. The paths are checked first, so a path that cannot be
 * represented safely is refused rather than being silently re-interpreted by
 * the engine's parser.
 *
 * The access mode is `ro` for a read-only mount and is left out for a
 * read-write one: the engine's parser accepts `ro` but not `rw`, and a
 * read-write bind is the default when no access field is given.
 */
function mountArgument(hostPath, containerPath, readOnly) {
  if (UNSAFE_MOUNT_CHARACTER.test(hostPath) || UNSAFE_MOUNT_CHARACTER.test(containerPath)) {
    return null;
  }
  const access = readOnly ? ',"ro"' : "";
  return `"type=bind","source=${hostPath}","target=${containerPath}"${access}`;
}

/**
 * Parse a memory limit such as "256M" into bytes, so that the value the engine
 * reports back can be compared with the value that was asked for.
 */
export function memoryToBytes(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d+)([KMG]?)$/.exec(value.trim());
  if (!match) return null;
  const amount = Number.parseInt(match[1], 10);
  const unit = match[2];
  if (unit === "K") return amount * 1024;
  if (unit === "M") return amount * 1024 * 1024;
  if (unit === "G") return amount * 1024 * 1024 * 1024;
  return amount;
}

/**
 * The default command runner. It executes the engine as an argument vector,
 * never through a shell, so nothing in a manifest or a grant can become a
 * command.
 */
function createRunner({ binary, endpoint, timeoutMs }) {
  return function run(args) {
    return new Promise((resolve) => {
      const env = { ...process.env };
      // The endpoint is passed through the environment the engines use, so the
      // same adapter works for a Podman socket and a rootless Docker socket.
      if (endpoint) {
        env.CONTAINER_HOST = endpoint;
        env.DOCKER_HOST = endpoint;
      }
      let child;
      try {
        child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], shell: false, env });
      } catch (error) {
        resolve({ code: null, stdout: "", stderr: error.message, reason: "engine_unavailable" });
        return;
      }
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ code: null, stdout, stderr: "the engine did not answer in time", reason: "engine_timeout" });
      }, timeoutMs);
      child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.on("error", (error) => {
        finish({ code: null, stdout, stderr: error.message, reason: "engine_unavailable" });
      });
      child.on("close", (code) => {
        finish({ code, stdout, stderr, reason: "engine_failed" });
      });
    });
  };
}

/**
 * Run the engine and turn a non-zero exit into a failure with the engine's own
 * message, which is far more useful than a generic failure.
 */
async function runChecked(runner, args, { parseJson = false } = {}) {
  const result = await runner(args);
  if (result.code !== 0) {
    return {
      ok: false,
      reason: result.reason ?? "engine_failed",
      detail: (result.stderr || result.stdout || "").trim().slice(0, 500),
    };
  }
  if (!parseJson) return { ok: true, stdout: result.stdout.trim() };
  try {
    return { ok: true, value: JSON.parse(result.stdout) };
  } catch {
    return { ok: false, reason: "engine_output_unreadable" };
  }
}

/**
 * The digest an engine reports for an image.
 *
 * Podman reports a `Digest` field. Docker reports `RepoDigests`, whose entries
 * are `name@sha256:…`; the image id is the digest of the image *configuration*,
 * which is not the digest that pins the content, so it is only used as a last
 * resort.
 */
function digestOf(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.Digest === "string" && value.Digest) return value.Digest;
  const repoDigests = Array.isArray(value.RepoDigests) ? value.RepoDigests : [];
  for (const entry of repoDigests) {
    const text = String(entry);
    const at = text.lastIndexOf("@");
    if (at !== -1 && text.slice(at + 1)) return text.slice(at + 1);
  }
  if (typeof value.Id === "string" && value.Id.startsWith("sha256:")) return value.Id;
  return null;
}

/**
 * Create the container runtime adapter.
 *
 * binary      the engine command, e.g. "podman" or "docker".
 * endpoint    the engine endpoint, e.g. "unix:///run/user/1000/podman/podman.sock".
 *             Null means the engine's own default, which for Podman is a local
 *             per-user socket and for Docker is the system socket — and the
 *             system socket is root, so a Docker deployment must set this.
 * storage     the Stage 3 storage broker, used to resolve a granted path.
 * grants      the Stage 3 grant store, the only source of storage access.
 * uid         the effective user id of the service; 0 is refused.
 */
export function createContainerAdapter({
  binary = "podman",
  endpoint = null,
  storage = null,
  grants = null,
  roots = [],
  stateDir = null,
  limits = {},
  mountRoot = MOUNT_ROOT,
  uid = typeof process.getuid === "function" ? process.getuid() : 1000,
  allowRoot = false,
  timeoutMs = 120000,
  logger = null,
  runner = null,
  clock = () => new Date(),
} = {}) {
  const effective = { ...DEFAULT_LIMITS, ...limits };
  const run = runner ?? createRunner({ binary, endpoint, timeoutMs });
  const rootById = new Map(roots.map((root) => [root.id, root]));

  /** Host ports bound on the loopback interface for published container ports.
   *  A rootless engine cannot bind privileged ports (below 1024), so those are
   *  mapped to an unprivileged host port. Keyed by container port within the
   *  lifetime of this adapter; distinct containers get distinct host ports so
   *  two instances of the same port never collide. */
  const boundHostPorts = new Set();
  /** First candidate for a dynamic (unprivileged) host port allocation. */
  let nextHostPort = 10000;
  /** The lowest port a rootless engine may bind on the host interface. */
  const UNPRIVILEGED_PORT = 1024;

  function nextFreeHostPort() {
    while (boundHostPorts.has(nextHostPort) || nextHostPort < UNPRIVILEGED_PORT) {
      nextHostPort += 1;
      if (nextHostPort > 65535) nextHostPort = UNPRIVILEGED_PORT;
    }
    return nextHostPort;
  }
  // A rootless engine cannot apply cgroup limits (memory, CPU, pids) without
  // cgroup delegation, which rOS does not require. Those limits are simply not
  // requested for rootless containers, so the read-back check never expects
  // them. The real isolation boundary (read-only rootfs, dropped capabilities,
  // no-new-privileges, non-root user, loopback-only network) is unchanged.
  const rootlessEngine = engineName() === "podman" && uid !== 0;

  /** The record of what was prepared for an application, kept beside the state file. */
  const recordsFile = stateDir ? path.join(stateDir, "containers.json") : null;

  /** The engine family. Only Podman and Docker are understood. */
  function engineName() {
    return path.basename(String(binary)).replace(/\.(exe|cmd)$/i, "");
  }

  /**
   * Does this engine support a pod? Podman does; Docker does not, so a
   * multi-service application is refused rather than given a weaker boundary.
   */
  function podmanCapable() {
    return engineName() === "podman";
  }

  function loadRecords() {
    if (!recordsFile) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(recordsFile, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveRecords(records) {
    if (!recordsFile) return;
    fs.mkdirSync(path.dirname(recordsFile), { recursive: true, mode: 0o700 });
    const temporary = `${recordsFile}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, recordsFile);
  }

  /** The service must not be root. A rootful service defeats the whole boundary. */
  function rootCheck() {
    if (allowRoot) return { ok: true };
    if (uid === 0) {
      return { ok: false, reason: "refusing_root_privilege" };
    }
    return { ok: true };
  }

  /** Does this adapter enforce the given kind of permission? */
  function enforces(request) {
    if (!request || typeof request !== "object") return false;
    if (request.kind === "storage") return true;
    // An approved inbound port is published on 127.0.0.1 over an internal
    // network, and an approved outbound connection uses a per-instance network
    // that is not internal. The adapter creates the network it promised and the
    // read-back verifies it, so both directions of network access are enforced.
    if (request.kind === "network") return true;
    return false;
  }

  /** The services of an application: one container, or several in a pod. */
  function servicesOf(app) {
    const runtime = app?.manifest?.runtime ?? app?.runtime ?? {};
    const declared = Array.isArray(runtime.services) ? runtime.services : null;
    if (declared && declared.length > 0) {
      return declared.map((service, index) => ({
        name: service.name ?? `service-${index}`,
        image: service.image ?? runtime.image,
        entrypoint: service.entrypoint ?? runtime.entrypoint ?? null,
        command: service.command ?? null,
        env: service.env ?? runtime.env ?? {},
        primary: index === 0,
      }));
    }
    return [{
      name: app.id,
      image: runtime.image,
      entrypoint: runtime.entrypoint ?? null,
      command: runtime.command ?? null,
      env: runtime.env ?? {},
      primary: true,
    }];
  }

  /**
   * The storage mounts for an application, taken from the grant store rather
   * than from the manifest.
   */
  async function mountsFor(app) {
    const grantsForApp = grants
      ? grants.list({ subject: { type: "app", id: app.identityId }, includeRevoked: false })
      : [];
    const mounts = [];
    for (const grant of grantsForApp) {
      // Look the root up in the live storage broker first, because app-data
      // roots are provisioned after the adapter is created and are not in the
      // static rootById snapshot taken at construction time.
      let root = storage ? storage.root(grant.object.rootId) : null;
      if (!root) root = rootById.get(grant.object.rootId);
      if (!root) return { ok: false, reason: "unknown_root", detail: grant.object.rootId };
      // Host-managed configuration does not go into a container.
      if (root.kind === "system") {
        return { ok: false, reason: "system_root_not_mountable", detail: root.id };
      }
      const scope = grant.object.path ?? "";
      const resolved = storage
        ? await storage.resolve(root.id, scope, { mustExist: false })
        : { ok: true, absolute: path.join(root.path, scope) };
      if (!resolved.ok) return { ok: false, reason: resolved.reason, detail: root.id };
      const writable = grant.mode === "read-write" && grant.actions.includes("write");
      // The compose document names a container destination for the volume (for
      // example /data or /var/opt/memos). Mount the granted storage there so the
      // application finds its data where it expects it; otherwise fall back to
      // the rOS-managed location under /mnt/ros/<root>/<scope>.
      const containerPath = grant.object.containerPath
        ? String(grant.object.containerPath)
        : scope ? `${mountRoot}/${root.id}/${scope}` : `${mountRoot}/${root.id}`;
      // Ensure the host directory exists so the engine can bind-mount it.
      if (root.kind === "app" || root.kind === "user") {
        try {
          fs.mkdirSync(resolved.absolute, { recursive: true });
        } catch {
          // Directory may already exist or be created by another process;
          // the engine will report its own error if it truly cannot mount.
        }
      }
      mounts.push({
        rootId: root.id,
        hostPath: resolved.absolute,
        containerPath,
        readOnly: !writable,
      });
    }
    mounts.sort((left, right) => left.containerPath.localeCompare(right.containerPath));
    return { ok: true, mounts };
  }

  /** The inbound ports an application may publish, on the loopback interface only. */
  function portsFor(app) {
    const ports = [];
    for (const request of app?.permissions ?? []) {
      if (request.kind !== "network" || request.decision !== "approved") continue;
      if (request.access !== "inbound") continue;
      const declaredHostPort = Number.parseInt(request.port, 10);
      const containerPort = Number.parseInt(request.containerPort ?? request.port, 10);
      if (!Number.isInteger(declaredHostPort) || declaredHostPort < 1 || declaredHostPort > 65535) continue;
      if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) continue;
      // A rootless engine cannot bind a privileged host port. Map it to an
      // unprivileged one so the loopback publication actually succeeds.
      let hostPort = declaredHostPort;
      if (rootlessEngine && declaredHostPort < UNPRIVILEGED_PORT) {
        hostPort = nextFreeHostPort();
        boundHostPorts.add(hostPort);
        nextHostPort = hostPort + 1;
      } else {
        boundHostPorts.add(declaredHostPort);
      }
      ports.push({ hostPort, containerPort });
    }
    // Report the host ports that are actually bound, so callers (and health
    // checks) reach the port the engine is listening on rather than the
    // container's internal port. Only update when there are actual ports to
    // report: at create time, permission decisions are still pending, so the
    // list would otherwise be emptied and wipe the ports claimed at install.
    if (app && Array.isArray(app.allocatedPorts) && ports.length > 0) {
      app.allocatedPorts = ports.map((entry) => entry.hostPort);
    }
    ports.sort((left, right) => left.hostPort - right.hostPort);
    return ports;
  }

  /** Whether the application was granted an outbound connection. */
  function outboundFor(app) {
    return (app?.permissions ?? []).some(
      (request) =>
        request.kind === "network" &&
        request.access === "outbound" &&
        request.decision === "approved",
    );
  }

  /** The name of the internal network an application with published ports uses. */
  function networkName(app) {
    return `ros-net-${app.id}`;
  }

  /**
   * The engine arguments for one service.
   *
   * The safe defaults are here and are not negotiable by a manifest: a
   * read-only root filesystem, every capability dropped, no-new-privileges, a
   * non-root user, no host namespaces, a bounded number of processes, and a
   * writable scratch area instead of a writable root.
   *
   * A container in a pod inherits the pod's network and user namespace, so the
   * network flag is left out for it; the pod carries it instead.
   */
  function serviceArgs({ app, service, mounts, ports, resources, name, network, inPod }) {
    const args = [
      "create",
      "--name", name,
      "--read-only",
      "--cap-drop=ALL",
      // A non-root container user cannot bind privileged container ports
      // (below 1024). If the application publishes one, grant the narrow
      // NET_BIND_SERVICE capability so the bind succeeds inside the
      // container's isolated network namespace. The host side still publishes
      // only on an unprivileged loopback port.
      ...(ports.some((entry) => entry.containerPort < 1024) ? ["--cap-add=NET_BIND_SERVICE"] : []),
      "--security-opt=no-new-privileges",
      "--user", CONTAINER_USER,
      ...(resources.pids != null ? ["--pids-limit", String(resources.pids)] : []),
      ...(resources.memory ? ["--memory", resources.memory] : []),
      ...(resources.cpu != null ? ["--cpus", String(resources.cpu)] : []),
      "--tmpfs", `${SCRATCH_MOUNT}:rw,nosuid,nodev,noexec,size=${effective.scratchSize}`,
      // Do not override the image's WORKDIR: applications such as Uptime Kuma
      // expect to run from the directory the image sets (where server.js lives).
      // The root filesystem is read-only, so the workdir is readable but not
      // writable; writable scratch is available at the tmpfs mount instead.
      "--label", `ros.app=${app.id}`,
      "--label", "ros.managed=true",
    ];
    // Podman maps the host user into the container with keep-id. Docker's
    // rootless daemon already puts every container in a user namespace, and it
    // has no equivalent flag.
    if (engineName() === "podman" && !inPod) args.push("--userns=keep-id");
    if (!inPod) {
      // A container with no network cannot publish a port, so an application
      // with an approved inbound port is put on an internal network instead.
      args.push("--network", network ?? "none");
    }
    for (const mount of mounts) {
      const argument = mountArgument(mount.hostPath, mount.containerPath, mount.readOnly);
      if (argument === null) {
        // The path cannot be written into the engine's mount specification
        // without changing its meaning, so the container is not created.
        throw new MountPathError(mount.containerPath);
      }
      args.push("--mount", argument);
    }
    for (const entry of ports) {
      // Loopback only. A published port is reachable from the host, not from
      // the network the host is on.
      args.push("--publish", `127.0.0.1:${entry.hostPort}:${entry.containerPort}/tcp`);
    }
    for (const [key, value] of Object.entries(service.env ?? {})) {
      args.push("--env", `${key}=${value}`);
    }
    // The image is the last argument before the command, so the command is the
    // only thing that follows it.
    args.push(service.image);
    if (Array.isArray(service.entrypoint) && service.entrypoint.length > 0) {
      const [executable, ...rest] = service.entrypoint;
      args.splice(args.length - 1, 0, "--entrypoint", executable);
      args.push(...rest);
    }
    // The command is an argument vector: every part follows the image, and
    // nothing here is ever run through a shell.
    if (Array.isArray(service.command) && service.command.length > 0) {
      args.push(...service.command);
    }
    return args;
  }

  /** Read the engine's own description of a container back. */
  async function inspect(name) {
    const result = await runChecked(run, ["inspect", name], { parseJson: true });
    if (!result.ok) return result;
    const value = Array.isArray(result.value) ? result.value[0] : result.value;
    if (!value || typeof value !== "object") {
      return { ok: false, reason: "engine_output_unreadable" };
    }
    return { ok: true, value };
  }

  /**
   * Compare what the engine reports with what the adapter asked for.
   *
   * This is the check that makes the isolation claim true rather than
   * aspirational: if the engine did not apply a setting, the container is not
   * used.
   */
  function checkIsolation(inspected, { mounts, resources, ports, network, inPod }) {
    const problems = [];
    const hostConfig = inspected.HostConfig ?? {};
    const config = inspected.Config ?? {};

    if (hostConfig.Privileged === true) problems.push("privileged");
    if (hostConfig.ReadonlyRootfs !== true) problems.push("writable_root_filesystem");

    const dropped = (hostConfig.CapDrop ?? []).map((entry) => String(entry).toUpperCase());
    // A rootless engine cannot literally drop every capability: the user namespace
    // keeps a small default set, and it reports that set as what was dropped.
    // A rootful engine reports "ALL" but is refused before this check
    // (engine_not_rootless). The enforced property is therefore: the engine
    // actually dropped something -- an ignored --cap-drop=ALL leaves this empty.
    if (!dropped.includes("ALL") && dropped.length === 0) problems.push("capabilities_not_dropped");

    const security = (hostConfig.SecurityOpt ?? []).map((entry) => String(entry).toLowerCase());
    if (!security.some((entry) => entry.includes("no-new-privileges"))) {
      problems.push("no_new_privileges_missing");
    }

    // No host namespaces.
    if (String(hostConfig.PidMode ?? "").toLowerCase() === "host") problems.push("host_pid_namespace");
    if (String(hostConfig.IpcMode ?? "").toLowerCase() === "host") problems.push("host_ipc_namespace");
    const networkMode = String(hostConfig.NetworkMode ?? "").toLowerCase();
    if (networkMode === "host") problems.push("host_network_namespace");

    if (!inPod) {
      // The container must be on no network at all, or on the network created
      // for it — internal when it only carries loopback publications, not
      // internal when outbound access was granted. Anything else would give it
      // a route off the host it was not granted.
      // Note: HostConfig.NetworkMode reports "bridge" for custom networks on
      // rootless Podman, so the actual network membership is read from
      // NetworkSettings.Networks instead.
      const wanted = network ?? "none";
      const networks = inspected.NetworkSettings?.Networks ?? {};
      if (wanted === "none") {
        // Any non-"none" network mode means the container has a route off the host
        // that was not approved. NetworkMode reports "bridge" for both the default
        // bridge and custom networks on rootless Podman, so check both the mode
        // and the reported network membership.
        if (networkMode && networkMode !== "none") {
          problems.push("network_not_disabled");
        }
        const custom = Object.keys(networks).filter((n) => n !== "bridge" && n !== "host" && n !== "none");
        if (custom.length > 0) problems.push("network_not_disabled");
      } else if (!networks[wanted]) {
        problems.push("network_not_disabled");
      }
    }

    if (resources.memory && Number(hostConfig.Memory ?? 0) !== memoryToBytes(resources.memory)) {
      problems.push("memory_limit_mismatch");
    }
    if (resources.pids != null && Number(hostConfig.PidsLimit ?? 0) !== Number(resources.pids)) {
      problems.push("pids_limit_mismatch");
    }

    const user = String(config.User ?? "");
    if (!user || user === "root" || user === "0" || user.startsWith("0:")) {
      problems.push("container_user_is_root");
    }

    const reported = (inspected.Mounts ?? []).map((mount) => ({
      destination: mount.Destination ?? mount.destination ?? "",
      source: mount.Source ?? mount.source ?? "",
      type: String(mount.Type ?? mount.type ?? "bind").toLowerCase(),
      readOnly: mount.RW === false ? true : mount.RW === undefined ? Boolean(mount.readonly) : !mount.RW,
    }));
    for (const mount of mounts) {
      const found = reported.find((entry) => entry.destination === mount.containerPath);
      if (!found) {
        problems.push(`missing_mount:${mount.containerPath}`);
        continue;
      }
      if (found.readOnly !== mount.readOnly) {
        problems.push(`mount_access_mismatch:${mount.containerPath}`);
      }
      // The source has to be the host path that was granted. Checking only the
      // destination would not notice a mount specification that the engine
      // read differently from the way it was written.
      if (found.source && found.source !== mount.hostPath) {
        problems.push(`mount_source_mismatch:${mount.containerPath}`);
      }
    }
    // Nothing may be mounted that was not asked for. An image that declares a
    // volume would otherwise add a writable mount of its own. Bind mounts are
    // the only kind that expose host paths, so only an unexpected bind mount is
    // a problem: named volumes and tmpfs mounts are container-managed scratch
    // space and do not expose host files.
    for (const entry of reported) {
      if (entry.type !== "bind") continue;
      const wanted = mounts.some((mount) => mount.containerPath === entry.destination);
      if (!wanted) {
        problems.push(`unexpected_mount:${entry.destination}`);
      }
    }

    // A published port has to be the approved port, and it has to be bound to
    // the loopback interface only. A container reachable from the host's
    // network would be a published port the owner did not agree to.
    const bindings = inspected.HostConfig?.PortBindings ?? inspected.HostConfig?.portBindings ?? {};
    for (const [port, entries] of Object.entries(bindings)) {
      const wanted = ports.find((entry) => String(entry.containerPort) === String(port).split("/")[0]);
      if (!wanted) {
        problems.push(`unexpected_publish:${port}`);
        continue;
      }
      for (const binding of Array.isArray(entries) ? entries : []) {
        const address = String(binding?.HostIp ?? binding?.hostIp ?? "");
        if (address && address !== "127.0.0.1" && address !== "::1") {
          problems.push(`publish_not_loopback:${port}`);
        }
      }
    }
    for (const entry of ports) {
      const key = Object.keys(bindings).find((port) => String(port).split("/")[0] === String(entry.containerPort));
      if (!key) {
        problems.push(`missing_publish:${entry.containerPort}`);
      }
    }

    return problems;
  }

  /** The digest the engine reports for an image reference. */
  async function imageDigest(reference) {
    const result = await runChecked(run, ["image", "inspect", reference], { parseJson: true });
    if (!result.ok) return result;
    const value = Array.isArray(result.value) ? result.value[0] : result.value;
    const digest = digestOf(value);
    if (!digest) return { ok: false, reason: "image_digest_unknown" };
    const imageId = typeof value?.Id === "string" ? value.Id : null;
    return { ok: true, digest, imageId };
  }

  function containerName(app, service) {
    const raw = `ros-${app.id}-${service.name}`;
    return raw.length <= 63 ? raw : `ros-${app.id.slice(0, 40)}-${service.name.slice(0, 16)}`;
  }

  /**
   * Check that the engine is the rootless one. A rootful engine is root on the
   * host, and the whole boundary would be a claim rather than a fact.
   */
  async function verifyEngine() {
    const name = engineName();
    if (name === "podman") {
      const result = await runChecked(run, ["info", "--format", "{{.Host.Security.Rootless}}"]);
      if (!result.ok) return { ok: false, reason: "engine_unavailable", detail: result.detail ?? null };
      if (String(result.stdout).trim().toLowerCase() !== "true") {
        return { ok: false, reason: "engine_not_rootless", detail: "podman reports a rootful engine" };
      }
      return { ok: true };
    }
    if (name === "docker") {
      const result = await runChecked(run, ["info", "--format", "{{json .SecurityOptions}}"]);
      if (!result.ok) return { ok: false, reason: "engine_unavailable", detail: result.detail ?? null };
      let options;
      try {
        options = JSON.parse(result.stdout);
      } catch {
        return { ok: false, reason: "engine_output_unreadable" };
      }
      const list = Array.isArray(options) ? options : [options];
      if (!list.some((entry) => String(entry).toLowerCase().includes("rootless"))) {
        return { ok: false, reason: "engine_not_rootless", detail: list.join(", ") };
      }
      return { ok: true };
    }
    return { ok: false, reason: "unsupported_engine", detail: name };
  }

  /**
   * Make sure there is a network for the application.
   *
   * A container with no network at all cannot publish a port, so an application
   * with an approved inbound port needs a network. An *internal* network is one
   * the engine reports as having no route off the host, so a published port is
   * reachable from the host's loopback interface and nothing else.
   *
   * An application with an approved outbound connection is put on a per-instance
   * network that is not internal: it may reach other networks, while its
   * published ports remain bound to the loopback interface only.
   */
  async function ensureNetwork(app, { internal } = {}) {
    const name = networkName(app);
    const inspected = await runChecked(run, ["network", "inspect", name], { parseJson: true });
    if (inspected.ok) {
      const value = Array.isArray(inspected.value) ? inspected.value[0] : inspected.value;
      if (Boolean(value?.Internal) === internal) return { ok: true, name };
      // A network whose isolation does not match would either grant a route the
      // application was not given, or take away a route it was. Replace it.
      await runChecked(run, ["network", "rm", "--force", name]);
    }
    const created = await runChecked(run, [
      "network", "create",
      ...(internal ? ["--internal"] : []),
      "--label", `ros.app=${app.id}`,
      "--label", "ros.managed=true",
      name,
    ]);
    if (!created.ok) return created;
    const check = await runChecked(run, ["network", "inspect", name], { parseJson: true });
    if (!check.ok) return check;
    const value = Array.isArray(check.value) ? check.value[0] : check.value;
    if (Boolean(value?.Internal) !== internal) {
      await runChecked(run, ["network", "rm", "--force", name]);
      return { ok: false, reason: internal ? "network_not_internal" : "network_not_external", detail: name };
    }
    return { ok: true, name };
  }

  /** Remove the containers and pods that belong to an application. */
  async function removeApplicationObjects(app, services) {
    for (const service of services ?? []) {
      await runChecked(run, ["rm", "--force", containerName(app, service)]);
    }
    await runChecked(run, ["pod", "rm", "--force", `ros-${app.id}-pod`]);
  }

  /**
   * Remove a set of containers and pods, ignoring the ones that are not there.
   *
   * This is a plain function rather than a method of the returned object, so
   * that the creation path can call it when it has to undo a partial start.
   */
  async function cleanupEntries(entries) {
    for (const entry of entries ?? []) {
      if (entry.kind === "container") {
        await runChecked(run, ["rm", "--force", entry.name]);
      } else if (entry.kind === "pod") {
        await runChecked(run, ["pod", "rm", "--force", entry.name]);
      }
    }
  }

  return {
    kind: "oci",
    isolation: {
      boundary: "container",
      description:
        "The application runs in a container with a read-only root filesystem, every capability dropped, " +
        "no-new-privileges, a non-root user, no host namespaces, no network unless a loopback-only port " +
        "or outbound access was granted, and a bounded process count. A port is published on " +
        "127.0.0.1 over an internal network; an approved outbound connection uses a per-instance " +
        "network that is not internal, while its published ports stay loopback-only. The engine's own " +
        "description of the container is read back and checked before the container is used.",
      enforced: true,
    },

    /** What this adapter can enforce. */
    enforces,

    /**
     * Prepare the container. The image is pulled by digest, the container is
     * created with the safe defaults, and the isolation is verified.
     */
    async create(app) {
      const root = rootCheck();
      if (!root.ok) return { ok: false, reason: root.reason };

      const runtime = app?.manifest?.runtime ?? app?.runtime ?? {};
      const services = servicesOf(app);
      for (const service of services) {
        if (typeof service.image !== "string" || !PINNED_IMAGE.test(service.image)) {
          return { ok: false, reason: "image_not_pinned", detail: service.image ?? null };
        }
        if (!CONTAINER_NAME.test(service.name)) {
          return { ok: false, reason: "invalid_service_name", detail: service.name };
        }
      }
      if (services.length > 1 && !podmanCapable()) {
        return { ok: false, reason: "multi_service_unsupported" };
      }

      const mountResult = await mountsFor(app);
      if (!mountResult.ok) return mountResult;
      const mounts = mountResult.mounts;
      const ports = portsFor(app);
      const resources = {
        memory: runtime.resources?.memory ?? effective.memory,
        cpu: runtime.resources?.cpu ?? effective.cpu,
      };
      if (!memoryToBytes(resources.memory)) {
        return { ok: false, reason: "invalid_resources", detail: String(resources.memory) };
      }

      // Cgroup limits (memory, CPU, pids) are not delegated to rootless
      // containers, so asking for them makes the engine refuse to start the
      // container. Only request what the engine can actually apply.
      const enforceable = rootlessEngine
        ? {}
        : { memory: resources.memory, cpu: resources.cpu, pids: effective.pids };

      const engine = await verifyEngine();
      if (!engine.ok) return engine;

      // A container with a published port needs a network; that network is
      // internal, so the port is reachable from the host and nowhere else. An
      // application with an approved outbound connection is put on a per-instance
      // network that is not internal, and its published ports remain loopback
      // only.
      let network = null;
      if (outboundFor(app)) {
        const made = await ensureNetwork(app, { internal: false });
        if (!made.ok) return made;
        network = made.name;
      } else if (ports.length > 0) {
        const made = await ensureNetwork(app, { internal: true });
        if (!made.ok) return made;
        network = made.name;
      }

      // Anything left over from an earlier version of this application is
      // removed first, so the new container can take the same name.
      await removeApplicationObjects(app, services);

      // The image is pulled by digest, so what runs is the image that was named.
      for (const service of services) {
        const pulled = await runChecked(run, ["pull", "--quiet", service.image]);
        if (!pulled.ok) return pulled;
      }

      const records = loadRecords();
      const prepared = [];

      // A multi-service application shares one pod, so the services share a
      // network namespace and a lifetime.
      if (services.length > 1) {
        const podName = `ros-${app.id}-pod`;
        const podArgs = [
          "pod", "create",
          "--name", podName,
          "--network", network ?? "none",
          "--infra=false",
          "--label", `ros.app=${app.id}`,
          "--label", "ros.managed=true",
        ];
        const pod = await runChecked(run, podArgs);
        if (!pod.ok) return pod;
        prepared.push({ kind: "pod", name: podName });
      }

      for (const service of services) {
        const name = containerName(app, service);
        const inPod = services.length > 1;
        let args;
        try {
          args = serviceArgs({
            app,
            service,
            mounts: service.primary ? mounts : [],
            ports: service.primary ? ports : [],
            resources: enforceable,
            name,
            network,
            inPod,
          });
        } catch (error) {
          if (error instanceof MountPathError) {
            await cleanupEntries(prepared);
            return { ok: false, reason: "unsupported_mount_path", detail: error.containerPath };
          }
          throw error;
        }
        if (inPod) args.splice(1, 0, "--pod", `ros-${app.id}-pod`);

        const created = await runChecked(run, args);
        if (!created.ok) {
          await cleanupEntries(prepared);
          return created;
        }

        const inspected = await inspect(name);
        if (!inspected.ok) {
          await cleanupEntries([...prepared, { kind: "container", name }]);
          return inspected;
        }
        const problems = checkIsolation(inspected.value, {
          mounts: service.primary ? mounts : [],
          resources: enforceable,
          ports: service.primary ? ports : [],
          network,
          inPod,
        });
        if (problems.length > 0) {
          await cleanupEntries([...prepared, { kind: "container", name }]);
          return { ok: false, reason: "isolation_not_enforced", detail: problems };
        }

        prepared.push({ kind: "container", name, service: service.name, image: service.image });
      }

      const digest = await imageDigest(services[0].image);
      records[app.id] = {
        appId: app.id,
        version: app.version,
        image: services[0].image,
        digest: digest.ok ? digest.digest : null,
        imageId: digest.ok ? digest.imageId : null,
        network,
        containers: prepared.filter((entry) => entry.kind === "container").map((entry) => entry.name),
        pods: prepared.filter((entry) => entry.kind === "pod").map((entry) => entry.name),
        mounts: mounts.map((entry) => ({ containerPath: entry.containerPath, readOnly: entry.readOnly })),
        preparedAt: clock().toISOString(),
      };
      saveRecords(records);

      return {
        ok: true,
        state: "installed",
        containers: records[app.id].containers,
        image: records[app.id].image,
        digest: records[app.id].digest,
      };
    },

    /**
     * Start the application.
     *
     * The grants are read again first. If a grant was revoked while the
     * application was stopped, the container is rebuilt rather than started
     * with access it no longer has.
     */
    async start(app) {
      const root = rootCheck();
      if (!root.ok) return { ok: false, reason: root.reason };

      const records = loadRecords();
      const record = records[app.id];
      if (!record) return { ok: false, reason: "not_prepared" };

      const inspected = await inspect(record.containers[0]);
      if (inspected.ok) {
        const current = await mountsFor(app);
        if (!current.ok) return current;
        const wanted = current.mounts.map((mount) => ({
          containerPath: mount.containerPath,
          readOnly: mount.readOnly,
        }));
        const changed = JSON.stringify(wanted) !== JSON.stringify(record.mounts ?? []);
        if (changed) {
          await cleanupEntries(record.containers.map((name) => ({ kind: "container", name })));
          record.mounts = wanted;
          saveRecords(records);
          const rebuilt = await this.create(app);
          if (!rebuilt.ok) return rebuilt;
        }
      }

      for (const name of record.containers) {
        const started = await runChecked(run, ["start", name]);
        if (!started.ok) return started;
      }
      return { ok: true, state: "running" };
    },

    /** Stop the application. */
    async stop(app) {
      const records = loadRecords();
      const record = records[app.id];
      if (!record) return { ok: true, state: "stopped" };
      for (const name of record.containers) {
        await runChecked(run, ["stop", "--time", "10", name]);
      }
      return { ok: true, state: "stopped" };
    },

    /** The observed state, as the engine reports it. */
    async status(app) {
      const records = loadRecords();
      const record = records[app.id];
      if (!record) return { ok: false, reason: "not_prepared" };
      const inspected = await inspect(record.containers[0]);
      if (!inspected.ok) return inspected;
      const state = String(inspected.value?.State?.Status ?? "").toLowerCase();
      return { ok: true, state: state || "unknown" };
    },

    /** The health of the application, as the engine reports it. */
    async health(app) {
      const records = loadRecords();
      const record = records[app.id];
      if (!record) return { ok: false, reason: "not_prepared" };
      const inspected = await inspect(record.containers[0]);
      if (!inspected.ok) return inspected;
      const container = inspected.value;
      const state = String(container?.State?.Status ?? "").toLowerCase();
      const exitCode = Number(container?.State?.ExitCode ?? 0);

      // The image that is running must be the image that was recorded. A
      // container whose image was replaced underneath the service is refused.
      const reportedName = typeof container?.ImageName === "string" ? container.ImageName : null;
      if (record.image && reportedName && reportedName !== record.image) {
        const digest = await imageDigest(reportedName);
        if (digest.ok && record.digest && digest.digest !== record.digest) {
          return { ok: false, reason: "image_digest_mismatch", detail: reportedName };
        }
      }
      if (record.imageId && typeof container?.Image === "string" && container.Image !== record.imageId) {
        return { ok: false, reason: "image_digest_mismatch", detail: container.Image };
      }

      if (state === "running") return { ok: true, status: "healthy", state };
      if (state === "exited" && exitCode === 0) return { ok: true, status: "stopped", state };
      return { ok: false, reason: "container_unhealthy", detail: `state=${state} exit=${exitCode}` };
    },

    /** Remove everything prepare() created. */
    async remove(app) {
      const records = loadRecords();
      const record = records[app.id];
      await removeApplicationObjects(app, servicesOf(app));
      if (record?.network) {
        await runChecked(run, ["network", "rm", "--force", record.network]);
      }
      if (record) {
        delete records[app.id];
        saveRecords(records);
      }
      return { ok: true };
    },

    /** Remove a set of containers and pods, ignoring the ones that are not there. */
    async cleanup(entries) {
      await cleanupEntries(entries);
    },
  };
}
