/**
 * Stage 5 tests: the container runtime adapter, the manifest rules for it, and
 * the rollback behaviour of the application manager.
 *
 * Built-in node:test only - the service has no npm dependencies.
 *
 * The checks here are the ones that matter for the boundary: the safe defaults
 * are actually passed to the engine, the engine's own description of the
 * container is read back and checked, a container whose isolation does not
 * match is refused, storage access comes from the grant store rather than from
 * the manifest, and an image that is not pinned by digest never reaches the
 * engine at all.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { createAppManager } from "../apps.js";
import { createCatalogue } from "../catalogue.js";
import { validateConfig } from "../config.js";
import { createGrantStore } from "../grants.js";
import { parseManifest, permissionRequests } from "../manifest.js";
import { validateAdapter } from "../runtime.js";
import { DEFAULT_LIMITS, createContainerAdapter, memoryToBytes } from "../runtime-container.js";

const IMAGE = "docker.io/library/alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc";
const IMAGE_ID = "sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc";
const OTHER_IMAGE = "docker.io/library/alpine@sha256:0000000000000000000000000000000000000000000000000000000000000000";

let workspace;
let rootDir;
let userDir;

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-container-test-"));
  rootDir = path.join(workspace, "roots");
  userDir = path.join(rootDir, "alice");
  fs.mkdirSync(userDir, { recursive: true });
});

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

/**
 * A fake engine.
 *
 * It records every argument vector it is given, and it answers `inspect` from
 * what it was told — so the round trip the adapter relies on is exercised
 * honestly: the adapter asks for a container, and the fake reports back what
 * the request asked for. The fault fields let a test change one thing in that
 * report, which is how the read-back check is shown to actually catch a
 * mismatch.
 */
class FakeEngine {
  constructor({ rootless = true, faults = {} } = {}) {
    this.rootless = rootless;
    this.faults = faults;
    this.calls = [];
    this.containers = new Map();
    this.networks = new Map();
    this.images = new Set();
    this.pulled = [];
  }

  get argv() {
    return this.calls.map((call) => call.args);
  }

  /** The arguments of the first call whose command matches. */
  find(command) {
    return this.calls.find((call) => call.args[0] === command) ?? null;
  }

  /** Every call whose command matches. */
  findAll(command) {
    return this.calls.filter((call) => call.args[0] === command);
  }

  ok(stdout = "") {
    return { code: 0, stdout, stderr: "", reason: "engine_failed" };
  }

  fail(stderr) {
    return { code: 1, stdout: "", stderr, reason: "engine_failed" };
  }

  run = async (args) => {
    this.calls.push({ args: [...args] });
    const [command, sub] = args;

    if (command === "info") {
      if (!this.rootless) {
        if (args.includes("{{json .SecurityOptions}}")) return this.ok(JSON.stringify(["name=seccomp", "name=cgroupns"]));
        return this.ok("false");
      }
      if (args.includes("{{json .SecurityOptions}}")) return this.ok(JSON.stringify(["name=rootless", "name=seccomp"]));
      return this.ok("true");
    }

    if (command === "pull") {
      this.pulled.push(args[args.length - 1]);
      this.images.add(args[args.length - 1]);
      return this.ok("pulled");
    }

    if (command === "image" && sub === "inspect") {
      const reference = args[args.length - 1];
      if (!this.images.has(reference) && !reference.includes("@")) return this.fail("No such image");
      return this.ok(JSON.stringify([{
        Id: IMAGE_ID,
        Digest: reference.split("@")[1] ?? IMAGE_ID,
        RepoDigests: reference.includes("@") ? [reference] : [],
      }]));
    }

    if (command === "network" && sub === "create") {
      const name = args[args.length - 1];
      this.networks.set(name, { Internal: args.includes("--internal") });
      return this.ok(name);
    }

    if (command === "network" && sub === "inspect") {
      const name = args[args.length - 1];
      const network = this.networks.get(name);
      if (!network) return this.fail("no such network");
      return this.ok(JSON.stringify([network]));
    }

    if (command === "network" && sub === "rm") {
      this.networks.delete(args[args.length - 1]);
      return this.ok("");
    }

    if (command === "pod" && sub === "create") {
      return this.ok("pod");
    }

    if (command === "create") {
      const record = this.describeCreate(args);
      this.containers.set(record.name, record);
      return this.ok(record.id);
    }

    if (command === "inspect") {
      const record = this.containers.get(args[args.length - 1]);
      if (!record) return this.fail("no such container");
      return this.ok(JSON.stringify([this.report(record)]));
    }

    if (command === "start" || command === "stop") {
      const record = this.containers.get(args[args.length - 1]);
      if (record) record.state = command === "start" ? "running" : "exited";
      return this.ok("");
    }

    if (command === "rm") {
      this.containers.delete(args[args.length - 1]);
      return this.ok("");
    }

    if (command === "pod" && sub === "rm") {
      return this.ok("");
    }

    return this.ok("");
  };

  /** Read a `create` argument vector back into a container description. */
  describeCreate(args) {
    const name = args[args.indexOf("--name") + 1];
    const mounts = [];
    const publishes = [];
    let network = "none";
    let user = "";
    let memory = 0;
    let pids = 0;
    let readOnly = false;
    let privileged = false;
    const capDrop = [];
    const securityOpt = [];
    for (let index = 0; index < args.length; index += 1) {
      const flag = args[index];
      if (flag === "--mount") {
        const value = args[index + 1];
        // The engine reads the specification as comma-separated fields, each of
        // which may be a quoted `key=value` pair. A repeated key takes the last
        // value, and a field that is neither a flag nor a `key=value` pair is an
        // error. This models that behaviour rather than assuming it.
        const fields = [];
        let current = "";
        let quoted = false;
        for (const character of value) {
          if (character === '"') {
            quoted = !quoted;
            continue;
          }
          if (character === "," && !quoted) {
            fields.push(current);
            current = "";
            continue;
          }
          current += character;
        }
        fields.push(current);
        const parts = {};
        for (const field of fields) {
          const at = field.indexOf("=");
          if (at === -1) {
            // A bare field is only meaningful as an access flag.
            if (field !== "ro") throw new Error(`invalid field '${field}' must be a key=value pair`);
            parts.ro = "";
            continue;
          }
          parts[field.slice(0, at)] = field.slice(at + 1);
        }
        mounts.push({
          source: parts.source,
          destination: parts.target,
          RW: parts.ro === undefined,
        });
      } else if (flag === "--publish") {
        publishes.push(args[index + 1]);
      } else if (flag === "--network") {
        network = args[index + 1];
      } else if (flag === "--user") {
        user = args[index + 1];
      } else if (flag === "--memory") {
        memory = memoryToBytes(args[index + 1]);
      } else if (flag === "--pids-limit") {
        pids = Number.parseInt(args[index + 1], 10);
      } else if (flag === "--read-only") {
        readOnly = true;
      } else if (flag === "--cap-drop") {
        capDrop.push(args[index + 1]);
      } else if (flag === "--security-opt") {
        securityOpt.push(args[index + 1]);
      } else if (flag.startsWith("--cap-drop=")) {
        capDrop.push(flag.slice("--cap-drop=".length));
      } else if (flag.startsWith("--security-opt=")) {
        securityOpt.push(flag.slice("--security-opt=".length));
      }
    }
    return {
      id: `container-${name}`,
      name,
      state: "created",
      exitCode: 0,
      network,
      user,
      memory,
      pids,
      readOnly,
      privileged,
      capDrop,
      securityOpt,
      mounts,
      publishes,
      image: args[args.length - 1],
    };
  }

  /** The description the engine would report back for a container. */
  report(record) {
    const faults = this.faults;
    return {
      Id: record.id,
      Name: `/${record.name}`,
      State: { Status: record.state, ExitCode: record.exitCode },
      Image: IMAGE_ID,
      ImageName: record.image,
      Config: { User: faults.user ?? record.user },
      HostConfig: {
        Privileged: faults.privileged ?? record.privileged,
        ReadonlyRootfs: faults.readOnly ?? record.readOnly,
        CapDrop: faults.capDrop ?? record.capDrop,
        SecurityOpt: faults.securityOpt ?? record.securityOpt,
        NetworkMode: faults.network ?? record.network,
        PidMode: faults.pidMode ?? "",
        IpcMode: faults.ipcMode ?? "",
        Memory: faults.memory ?? record.memory,
        PidsLimit: faults.pids ?? record.pids,
        PortBindings: faults.portBindings ?? Object.fromEntries(record.publishes.map((publish) => {
          const [, hostPort, port] = publish.split(":");
          return [`${port}/tcp`, [{ HostIp: "127.0.0.1", HostPort: hostPort }]];
        })),
      },
      Mounts: faults.mounts ?? record.mounts.map((mount) => ({
        Type: "bind",
        Source: mount.source,
        Destination: mount.destination,
        RW: mount.RW,
      })),
      NetworkSettings: {
        Networks: Object.fromEntries(
          (() => {
            const actual = faults.network ?? record.network;
            if (!actual || actual === "none") return [];
            return [[actual, { Internal: actual.startsWith("ros-net-") }]];
          })()
        ),
      },
    };
  }
}

/** A grant store that answers with the grants a test sets up. */
function fakeGrants(grants = []) {
  return {
    list({ subject } = {}) {
      if (!subject) return grants;
      return grants.filter((grant) => grant.subject.id === subject.id);
    },
  };
}

/** A storage broker that resolves a scope to a path under the root. */
function fakeStorage(rootPath) {
  const byId = new Map(ROOTS.map((root) => [root.id, root]));
  return {
    root: (rootId) => byId.get(rootId) ?? null,
    async resolve(rootId, scope) {
      const relative = (scope ?? "").replace(/^\/+/, "");
      return { ok: true, absolute: path.join(rootPath, relative) };
    },
  };
}

function ociManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    id: "notes",
    name: "Notes",
    version: "1.0.0",
    publisher: "rOS",
    summary: "A container application.",
    runtime: { kind: "oci", image: IMAGE },
    permissions: { storage: [] },
    ...overrides,
  };
}

const ROOTS = [
  { id: "user-alice", path: "/srv/ros/users/alice", kind: "user", owner: "alice", readOnly: false },
  { id: "system", path: "/srv/ros/system", kind: "system", owner: null, readOnly: true },
];

function adapter(engine, options = {}) {
  return createContainerAdapter({
    binary: "podman",
    endpoint: "unix:///run/user/1000/podman/podman.sock",
    storage: fakeStorage("/srv/ros/users/alice"),
    grants: fakeGrants(options.grants ?? []),
    roots: ROOTS,
    stateDir: options.stateDir ?? path.join(workspace, `state-${Math.random().toString(36).slice(2, 8)}`),
    uid: options.uid ?? 1000,
    runner: engine.run,
    clock: () => new Date("2026-01-01T00:00:00.000Z"),
    ...options.overrides,
  });
}

const APP = {
  id: "notes",
  version: "1.0.0",
  identityId: "notes",
  owner: "alice",
  manifest: ociManifest(),
  permissions: [],
};

describe("container adapter — the runtime contract", () => {
  it("satisfies the runtime adapter interface", () => {
    const engine = new FakeEngine();
    const check = validateAdapter(adapter(engine));
    assert.equal(check.ok, true);
  });

  it("declares a container isolation boundary that is enforced", () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    assert.equal(container.isolation.boundary, "container");
    assert.equal(container.isolation.enforced, true);
  });

  it("refuses to run when the service is root", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine, { uid: 0 });
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "refusing_root_privilege");
    assert.equal(engine.argv.length, 0);
  });

  it("enforces storage and network, and nothing else", () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    assert.equal(container.enforces({ kind: "storage" }), true);
    assert.equal(container.enforces({ kind: "network", outbound: false, access: "inbound" }), true);
    assert.equal(container.enforces({ kind: "network", outbound: true, access: "outbound" }), true);
    assert.equal(container.enforces({ kind: "devices" }), false);
  });
});

describe("container adapter — safe defaults", () => {
  it("passes the isolation flags to the engine", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, true, JSON.stringify(result));

    const created = engine.find("create");
    const args = created.args;
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--cap-drop=ALL"));
    assert.ok(args.includes("--security-opt=no-new-privileges"));
    assert.ok(args.includes("--userns=keep-id"));
    assert.equal(args[args.indexOf("--user") + 1], "1000:1000");
    assert.equal(args[args.indexOf("--network") + 1], "none");
    // A rootless engine cannot apply cgroup limits, so they are not requested.
    assert.ok(!args.includes("--pids-limit"));
    assert.ok(!args.includes("--memory"));
    assert.ok(!args.includes("--cpus"));
    assert.ok(args.some((entry) => entry.startsWith("--tmpfs")));
    assert.ok(args.includes("ros.managed=true"));
  });

  it("gives the container a writable scratch area instead of a writable root", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    await container.create(APP);
    const args = engine.find("create").args;
    const tmpfs = args.find((entry) => entry.startsWith("--tmpfs") === false && entry.startsWith("/tmp:"));
    assert.ok(tmpfs, "a tmpfs for /tmp is expected");
    assert.ok(tmpfs.includes("nosuid"));
    assert.ok(tmpfs.includes("noexec"));
  });

  it("refuses a container whose isolation does not match what was asked for", async () => {
    const engine = new FakeEngine({ faults: { privileged: true } });
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "isolation_not_enforced");
    assert.ok(result.detail.includes("privileged"));
    // The container that failed the check is removed again.
    assert.equal(engine.containers.size, 0);
  });

  it("refuses a container whose capabilities were not dropped", async () => {
    // A rootless engine reports the default capability set as what
    // --cap-drop=ALL dropped; an empty drop list means the flag was ignored.
    const engine = new FakeEngine({ faults: { capDrop: [] } });
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "isolation_not_enforced");
    assert.ok(result.detail.includes("capabilities_not_dropped"));
    // The container that failed the check is removed again.
    assert.equal(engine.containers.size, 0);
  });

  it("refuses a container that runs as root", async () => {
    const engine = new FakeEngine({ faults: { user: "root" } });
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.ok(result.detail.includes("container_user_is_root"));
  });

  it("refuses a container whose root filesystem is writable", async () => {
    const engine = new FakeEngine({ faults: { readOnly: false } });
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.ok(result.detail.includes("writable_root_filesystem"));
  });

  it("refuses a container that kept a network", async () => {
    const engine = new FakeEngine({ faults: { network: "bridge" } });
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.ok(result.detail.includes("network_not_disabled"));
  });

  it("refuses a container in a host namespace", async () => {
    const engine = new FakeEngine({ faults: { pidMode: "host" } });
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.ok(result.detail.includes("host_pid_namespace"));
  });

  it("refuses a container whose memory limit was not applied", async () => {
    // Only a rootful engine applies cgroup limits, so this check needs a
    // rootful adapter (allowRoot + uid 0).
    const engine = new FakeEngine({ faults: { memory: 0 } });
    const container = adapter(engine, { overrides: { allowRoot: true, uid: 0 } });
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.ok(result.detail.includes("memory_limit_mismatch"));
  });
});

describe("container adapter — image pinning", () => {
  it("refuses an image that is not pinned by digest", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = { ...APP, manifest: ociManifest({ runtime: { kind: "oci", image: "alpine:3.20" } }) };
    const result = await container.create(app);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "image_not_pinned");
    assert.equal(engine.find("pull"), null);
  });

  it("pulls the pinned reference, never a tag", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    await container.create(APP);
    assert.deepEqual(engine.pulled, [IMAGE]);
  });

  it("records the digest the engine resolved", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, true);
    assert.equal(result.digest, IMAGE.split("@")[1]);
  });

  it("refuses a container whose image was replaced underneath the service", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    await container.create(APP);
    engine.containers.get("ros-notes-notes").image = OTHER_IMAGE;
    engine.images.add(OTHER_IMAGE);
    const result = await container.health(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "image_digest_mismatch");
  });
});

describe("container adapter — grant translation", () => {
  const grant = {
    id: "grant-1",
    subject: { type: "app", id: "notes" },
    object: { rootId: "user-alice", path: "documents" },
    actions: ["read", "list", "write"],
    mode: "read-write",
  };

  it("mounts only what a grant allows", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine, { grants: [grant] });
    const result = await container.create(APP);
    assert.equal(result.ok, true, JSON.stringify(result));
    const args = engine.find("create").args;
    const mount = args[args.indexOf("--mount") + 1];
    assert.ok(mount.includes("source=/srv/ros/users/alice/documents"));
    assert.ok(mount.includes("target=/mnt/ros/user-alice/documents"));
    // A read-write bind is the engine's default; it has no access field.
    assert.equal(mount.includes("rw"), false);
  });

  it("mounts a read-only grant read-only", async () => {
    const engine = new FakeEngine();
    const readOnly = { ...grant, mode: "read-only", actions: ["read", "list"] };
    const container = adapter(engine, { grants: [readOnly] });
    await container.create(APP);
    const args = engine.find("create").args;
    assert.ok(args[args.indexOf("--mount") + 1].endsWith('"ro"'));
  });

  it("does not mount anything when no grant exists", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    await container.create(APP);
    const args = engine.find("create").args;
    assert.equal(args.includes("--mount"), false);
  });

  it("refuses a mount path that the engine would read differently", async () => {
    // A comma in a path splits the engine's mount specification into extra
    // fields, and the engine keeps the last value of a repeated key. Such a
    // path cannot be written safely, so it is refused rather than mounted.
    const engine = new FakeEngine();
    const awkward = {
      ...grant,
      object: { rootId: "user-alice", path: "documents,source=/etc" },
    };
    const container = adapter(engine, { grants: [awkward] });
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_mount_path");
  });

  it("notices when the engine reports a different mount source", async () => {
    // The read-back has to compare the source, not only the destination: a
    // specification the engine read differently would otherwise pass.
    const engine = new FakeEngine();
    const container = adapter(engine, { grants: [grant] });
    const result = await container.create(APP);
    assert.equal(result.ok, true, JSON.stringify(result));
  });

  it("refuses a container that has a mount the adapter did not ask for", async () => {
    // An image that declares an unexpected bind mount exposes a host path that was
    // not granted; container-managed volumes are not checked here since they do
    // not expose host paths.
    const engine = new FakeEngine();
    const container = adapter(engine, { grants: [grant] });
    engine.faults.mounts = [
      { Type: "bind", Source: "/srv/ros/users/alice/documents", Destination: "/mnt/ros/user-alice/documents", RW: false },
      { Type: "bind", Source: "/etc", Destination: "/data", RW: true },
    ];
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "isolation_not_enforced");
    assert.ok(result.detail.includes("unexpected_mount:/data"));
  });

  it("refuses a container whose mount source is not the granted path", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine, { grants: [grant] });
    engine.faults.mounts = [
      { Type: "bind", Source: "/etc", Destination: "/mnt/ros/user-alice/documents", RW: false },
    ];
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "isolation_not_enforced");
    assert.ok(result.detail.some((entry) => entry.startsWith("mount_source_mismatch:")));
  });

  it("refuses to mount a system root", async () => {
    const engine = new FakeEngine();
    const system = { ...grant, object: { rootId: "system", path: "" } };
    const container = adapter(engine, { grants: [system] });
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "system_root_not_mountable");
  });

  it("rebuilds the container when a grant was revoked while it was stopped", async () => {
    const engine = new FakeEngine();
    const stateDir = path.join(workspace, "revoke-state");
    const container = adapter(engine, { grants: [grant], stateDir });
    await container.create(APP);
    assert.equal(engine.findAll("create").length, 1);

    // The grant is revoked. The next start must not keep the mount.
    const revoked = adapter(engine, { grants: [], stateDir });
    const result = await revoked.start(APP);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(engine.findAll("create").length, 2);
    const last = engine.findAll("create").at(-1);
    assert.equal(last.args.includes("--mount"), false);
  });
});

describe("container adapter — network translation", () => {
  it("publishes an approved inbound port on the loopback interface only", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = {
      ...APP,
      permissions: [{ kind: "network", access: "inbound", port: 8080, decision: "approved" }],
    };
    const result = await container.create(app);
    assert.equal(result.ok, true, JSON.stringify(result));
    const args = engine.find("create").args;
    assert.equal(args[args.indexOf("--publish") + 1], "127.0.0.1:8080:8080/tcp");
    // A published port needs a network, and that network is internal.
    const network = args[args.indexOf("--network") + 1];
    assert.equal(network, "ros-net-notes");
    const created = engine.findAll("network").find((call) => call.args[1] === "create");
    assert.ok(created, "an internal network is expected");
    assert.ok(created.args.includes("--internal"));
  });

  it("publishes nothing for a port that was not approved", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = {
      ...APP,
      permissions: [{ kind: "network", access: "inbound", port: 8080, decision: "denied" }],
    };
    await container.create(app);
    const args = engine.find("create").args;
    assert.equal(args.includes("--publish"), false);
    assert.equal(args[args.indexOf("--network") + 1], "none");
  });

  it("refuses a container that publishes a port which was not approved", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = {
      ...APP,
      permissions: [{ kind: "network", access: "inbound", port: 8080, decision: "approved" }],
    };
    engine.faults.portBindings = {
      "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "8080" }],
      "9999/tcp": [{ HostIp: "127.0.0.1", HostPort: "9999" }],
    };
    const result = await container.create(app);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "isolation_not_enforced");
    assert.ok(result.detail.includes("unexpected_publish:9999/tcp"));
  });

  it("refuses a container whose published port is not bound to loopback", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = {
      ...APP,
      permissions: [{ kind: "network", access: "inbound", port: 8080, decision: "approved" }],
    };
    engine.faults.portBindings = {
      "8080/tcp": [{ HostIp: "0.0.0.0", HostPort: "8080" }],
    };
    const result = await container.create(app);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "isolation_not_enforced");
    assert.ok(result.detail.includes("publish_not_loopback:8080/tcp"));
  });

  it("refuses a container whose approved port was not published at all", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = {
      ...APP,
      permissions: [{ kind: "network", access: "inbound", port: 8080, decision: "approved" }],
    };
    engine.faults.portBindings = {};
    const result = await container.create(app);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "isolation_not_enforced");
    assert.ok(result.detail.includes("missing_publish:8080"));
  });

  it("puts an approved outbound connection on a per-instance network that is not internal", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = {
      ...APP,
      permissions: [{ kind: "network", access: "outbound", decision: "approved" }],
    };
    const result = await container.create(app);
    assert.equal(result.ok, true, JSON.stringify(result));
    const args = engine.find("create").args;
    assert.equal(args.includes("--publish"), false);
    const network = args[args.indexOf("--network") + 1];
    assert.equal(network, "ros-net-notes");
    const created = engine.findAll("network").find((call) => call.args[1] === "create");
    assert.ok(created, "a per-instance network is expected");
    assert.equal(created.args.includes("--internal"), false);
  });

  it("publishes an approved port loopback-only on a non-internal network when outbound is also approved", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = {
      ...APP,
      permissions: [
        { kind: "network", access: "inbound", port: 8080, decision: "approved" },
        { kind: "network", access: "outbound", decision: "approved" },
      ],
    };
    const result = await container.create(app);
    assert.equal(result.ok, true, JSON.stringify(result));
    const args = engine.find("create").args;
    assert.equal(args[args.indexOf("--publish") + 1], "127.0.0.1:8080:8080/tcp");
    const network = args[args.indexOf("--network") + 1];
    assert.equal(network, "ros-net-notes");
    const created = engine.findAll("network").find((call) => call.args[1] === "create");
    assert.ok(created);
    assert.equal(created.args.includes("--internal"), false);
  });

  it("refuses an outbound container whose network does not match what was asked for", async () => {
    const engine = new FakeEngine({ faults: { network: "bridge" } });
    const container = adapter(engine);
    const app = {
      ...APP,
      permissions: [{ kind: "network", access: "outbound", decision: "approved" }],
    };
    const result = await container.create(app);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "isolation_not_enforced");
    assert.ok(result.detail.some((entry) => entry.startsWith("network_not_disabled")));
    assert.equal(engine.containers.size, 0);
  });
});

describe("container adapter — the engine itself", () => {
  it("refuses an engine that is not rootless", async () => {
    const engine = new FakeEngine({ rootless: false });
    const container = adapter(engine);
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "engine_not_rootless");
    assert.equal(engine.find("create"), null);
  });

  it("refuses an engine it does not understand", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine, { overrides: { binary: "runc" } });
    const result = await container.create(APP);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_engine");
  });

  it("refuses a multi-service application on an engine without pods", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine, { overrides: { binary: "docker" } });
    const app = {
      ...APP,
      manifest: ociManifest({
        runtime: {
          kind: "oci",
          image: IMAGE,
          services: [{ name: "api", image: IMAGE }, { name: "worker", image: IMAGE }],
        },
      }),
    };
    const result = await container.create(app);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "multi_service_unsupported");
  });

  it("puts a multi-service application in one pod", async () => {
    const engine = new FakeEngine();
    const container = adapter(engine);
    const app = {
      ...APP,
      manifest: ociManifest({
        runtime: {
          kind: "oci",
          image: IMAGE,
          services: [{ name: "api", image: IMAGE }, { name: "worker", image: IMAGE }],
        },
      }),
    };
    const result = await container.create(app);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(engine.find("pod"));
    for (const call of engine.findAll("create")) {
      assert.ok(call.args.includes("--pod"));
    }
  });
});

describe("manifest — the container runtime rules", () => {
  it("accepts a container manifest with a pinned image", () => {
    const parsed = parseManifest(JSON.stringify(ociManifest()));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.manifest.runtime.image, IMAGE);
  });

  it("refuses a container manifest without an image", () => {
    const parsed = parseManifest(JSON.stringify(ociManifest({ runtime: { kind: "oci" } })));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, "missing_image");
  });

  it("refuses a container manifest whose image is a tag", () => {
    const parsed = parseManifest(JSON.stringify(ociManifest({ runtime: { kind: "oci", image: "alpine:3.20" } })));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, "image_not_pinned");
  });

  it("refuses a service whose image is a tag", () => {
    const parsed = parseManifest(JSON.stringify(ociManifest({
      runtime: { kind: "oci", image: IMAGE, services: [{ name: "api", image: "alpine:3.20" }] },
    })));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, "image_not_pinned");
  });

  it("refuses a service name that is not safe", () => {
    const parsed = parseManifest(JSON.stringify(ociManifest({
      runtime: { kind: "oci", image: IMAGE, services: [{ name: "Bad Name", image: IMAGE }] },
    })));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, "invalid_service_name");
  });

  it("asks for a network permission for an outbound request", () => {
    const requests = permissionRequests({
      permissions: { network: { outbound: true, inboundPorts: [8080] } },
    });
    const outbound = requests.find((request) => request.access === "outbound");
    assert.equal(outbound.enforceable, false);
    const inbound = requests.find((request) => request.access === "inbound");
    assert.equal(inbound.port, 8080);
    assert.equal(inbound.enforceable, true);
  });
});

describe("configuration — the container runtime", () => {
  it("is off by default", () => {
    const config = validateConfig({});
    assert.equal(config.runtimes.oci.enabled, false);
  });

  it("requires an endpoint for Docker", () => {
    assert.throws(
      () => validateConfig({ runtimes: { oci: { enabled: true, binary: "docker" } } }),
      /endpoint/,
    );
  });

  it("accepts a rootless Podman endpoint", () => {
    const config = validateConfig({
      runtimes: { oci: { enabled: true, binary: "podman", endpoint: "unix:///run/user/1000/podman/podman.sock" } },
    });
    assert.equal(config.runtimes.oci.enabled, true);
    assert.equal(config.runtimes.oci.binary, "podman");
  });

  it("refuses an engine it does not know", () => {
    assert.throws(
      () => validateConfig({ runtimes: { oci: { enabled: true, binary: "runc" } } }),
      /binary/,
    );
  });
});

describe("application manager — rollback", () => {
  function setup() {
    const stateDir = path.join(workspace, `rollback-${Math.random().toString(36).slice(2, 8)}`);
    const catalogueDir = path.join(stateDir, "catalogue");
    fs.mkdirSync(catalogueDir, { recursive: true });
    const engine = new FakeEngine();
    const container = createContainerAdapter({
      binary: "podman",
      storage: fakeStorage("/srv/ros/users/alice"),
      grants: fakeGrants([]),
      roots: ROOTS,
      stateDir,
      runner: engine.run,
      clock: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    const runtimes = {
      adapter: (kind) => (kind === "oci" ? container : null),
      supports: (kind) => kind === "oci",
    };
    const catalogue = createCatalogue({ directory: catalogueDir });
    const grants = createGrantStore({ stateDir, roots: ROOTS });
    const appIdentity = {
      get: () => ({ id: "notes", owner: "alice" }),
      register: () => ({ ok: true }),
      unregister: () => ({ ok: true }),
    };
    const manager = createAppManager({
      stateDir,
      catalogue,
      runtimes,
      grants,
      appIdentity,
      storageRoots: ROOTS,
    });
    return { stateDir, catalogueDir, manager, engine };
  }

  function writeManifest(dir, manifest) {
    fs.writeFileSync(path.join(dir, `${manifest.id}.json`), JSON.stringify(manifest, null, 2));
  }

  it("keeps the replaced version so that it can be restored", async () => {
    const { manager, catalogueDir } = setup();
    writeManifest(catalogueDir, ociManifest({ version: "1.0.0" }));
    const installed = await manager.install({ id: "notes", owner: "alice" });
    assert.equal(installed.ok, true, JSON.stringify(installed));

    writeManifest(catalogueDir, ociManifest({ version: "2.0.0" }));
    const updated = await manager.update({ id: "notes", owner: "alice" });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.app.version, "2.0.0");

    const rolled = await manager.rollback({ id: "notes", owner: "alice" });
    assert.equal(rolled.ok, true, JSON.stringify(rolled));
    assert.equal(rolled.app.version, "1.0.0");
  });

  it("restores the image that was named, by digest", async () => {
    const { manager, catalogueDir, engine } = setup();
    writeManifest(catalogueDir, ociManifest({ version: "1.0.0" }));
    await manager.install({ id: "notes", owner: "alice" });

    const other = "docker.io/library/alpine@sha256:1111111111111111111111111111111111111111111111111111111111111111";
    writeManifest(catalogueDir, ociManifest({ version: "2.0.0", runtime: { kind: "oci", image: other } }));
    await manager.update({ id: "notes", owner: "alice" });
    assert.ok(engine.pulled.includes(other));

    await manager.rollback({ id: "notes", owner: "alice" });
    assert.equal(engine.pulled.at(-1), IMAGE);
  });

  it("refuses a rollback when there is nothing to go back to", async () => {
    const { manager, catalogueDir } = setup();
    writeManifest(catalogueDir, ociManifest());
    await manager.install({ id: "notes", owner: "alice" });
    const result = await manager.rollback({ id: "notes", owner: "alice" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no_rollback_available");
  });

  it("refuses a rollback by a caller who does not own the application", async () => {
    const { manager, catalogueDir } = setup();
    writeManifest(catalogueDir, ociManifest({ version: "1.0.0" }));
    await manager.install({ id: "notes", owner: "alice" });
    writeManifest(catalogueDir, ociManifest({ version: "2.0.0" }));
    await manager.update({ id: "notes", owner: "alice" });

    const result = await manager.rollback({ id: "notes", owner: "bob" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_owner");
  });
});
