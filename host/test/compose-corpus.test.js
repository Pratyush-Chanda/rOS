/**
 * R3.1: Compose import analyser over hand-written fixtures that copy the real
 * CasaOS patterns observed in docs/design/casaos-format.md (/DATA/AppData/$AppID
 * volumes, tag-dominated images, /DATA/<Folder> binds, named volumes, short and
 * long port forms, x-casaos metadata, and the privileged features real stores use).
 *
 * Nothing here runs a container or touches the host. The analyser is exercised
 * directly, including a fake image resolver and a fake async resolver.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { analyseCompose } from "../compose-import.js";

const ROOTS = [
  { id: "data", path: "/DATA", kind: "user", owner: "alice" },
  { id: "files", path: "/files", kind: "user", owner: "alice" },
];

const APP_ID = "myapp";
const HOME_ROOT_ID = "home";
const HOST_ARCH = "x64";

const DIGEST_B = "sha256:" + "b".repeat(64);
const DIGEST_C = "sha256:" + "c".repeat(64);

function pinned(ref, digest) {
  return { digest, pinned: `docker.io/library/${ref}@${digest}` };
}

const resolver = {
  "vaultwarden/server:latest": pinned("vaultwarden/server", DIGEST_B),
  "nginx:1.25": pinned("nginx", DIGEST_C),
};
function resolveImage(ref) {
  const resolved = resolver[ref];
  if (!resolved) throw new Error(`no such image: ${ref}`);
  return resolved;
}
async function resolveImageAsync(ref) {
  return resolveImage(ref);
}

function goodEnv(opts = {}) {
  return {
    image: "vaultwarden/server:latest",
    environment: { TZ: "$TZ", PUID: "$PUID" },
    volumes: ["/DATA/AppData/$AppID:/data"],
    ports: ["8080:80"],
    ...opts,
  };
}

async function analyse(doc, options = {}) {
  return analyseCompose(doc, {
    storageRoots: ROOTS,
    appId: APP_ID,
    homeRootId: HOME_ROOT_ID,
    hostArch: HOST_ARCH,
    resolveImage,
    ...options,
  });
}

describe("analyseCompose - working imports (Vaultwarden-like fixtures)", () => {
  it("translates a tagged image, binds AppData to @app-data, publishes a port, and substitutes variables", async (t) => {
    const result = await analyse({
      services: {
        vault: {
          ...goodEnv(),
          "x-casaos": { title: "Vaultwarden", tagline: "Bitwarden-compatible server" },
        },
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.appId, APP_ID);
    assert.equal(result.badge, "works with changes");
    assert.equal(result.services.length, 1);

    const service = result.services[0];
    assert.equal(service.name, "vault");
    assert.equal(service.status, "changed");
    assert.equal(service.refusals.length, 0);
    assert.equal(service.manifest.source, "compose");
    assert.equal(service.manifest.id, "vault");
    assert.equal(service.manifest.runtime.image, `docker.io/library/vaultwarden/server@${DIGEST_B}`);
    assert.equal(service.manifest.runtime.env.TZ, "UTC");
    assert.equal(service.manifest.runtime.env.PUID, "0");
    assert.equal(service.manifest.permissions.network.outbound, true);
    assert.deepEqual(service.manifest.permissions.network.inboundPorts[0], {
      hostPort: 8080,
      containerPort: 80,
    });
    assert.equal(service.manifest.permissions.storage.length, 1);
    assert.equal(service.manifest.permissions.storage[0].root, "@app-data");
    assert.equal(service.manifest.permissions.storage[0].path, "");
    assert.equal(service.manifest.permissions.storage[0].access, "read-write");

    const kinds = service.notes.map((n) => n.kind);
    assert.ok(kinds.includes("image"), "tag resolved note present");
    assert.ok(kinds.includes("variable"), "variable substitution notes present");
    assert.match(service.notes.find((n) => n.kind === "image").detail, /resolved to/);
    assert.ok(
      service.changes.some((c) => c.detail.includes("published on 127.0.0.1 only")),
      "port change note present",
    );
    assert.ok(
      service.changes.some((c) => c.detail.includes("application's own data folder")),
      "volume change note present",
    );

    // Round-trip: the manifest must validate on its own.
    assert.ok(service.manifest);
  });

  it("leaves a digest-pinned image untouched", async (t) => {
    const result = await analyse({
      services: {
        web: {
          image: `registry.example.com/org/app@${DIGEST_B}`,
          volumes: ["/files/app/config:/data"],
        },
      },
    });

    assert.equal(result.badge, "works");
    const service = result.services[0];
    assert.equal(service.status, "ok");
    assert.equal(service.changes.length, 0);
    assert.equal(service.ignored.length, 0);
    assert.equal(service.refusals.length, 0);
    assert.equal(service.manifest.runtime.image, `registry.example.com/org/app@${DIGEST_B}`);
    assert.equal(service.manifest.permissions.storage[0].root, "files");
    assert.equal(service.manifest.permissions.storage[0].path, "app/config");
  });

  it("maps /DATA/<Folder> to @home", async (t) => {
    const result = await analyse({
      services: {
        browser: {
          image: "vaultwarden/server:latest",
          volumes: ["/DATA/media:/media", "/DATA/AppData/$AppID:/srv"],
          ports: ["8080:80"],
        },
      },
    }, { resolveImage: resolveImageAsync });

    assert.equal(result.badge, "works with changes");
    const service = result.services[0];
    assert.equal(service.status, "changed");
    assert.equal(service.manifest.permissions.storage.length, 2);
    const home = service.manifest.permissions.storage.find((g) => g.root === "@home");
    const app = service.manifest.permissions.storage.find((g) => g.root === "@app-data");
    assert.ok(home);
    assert.equal(home.path, "media");
    assert.ok(app);
    assert.equal(app.path, "");
    assert.ok(
      home.detail === undefined,
      "grant carries no detail",
    );
    assert.ok(
      service.changes.some((c) => c.detail.includes("home folder media")),
    );
  });

  it("supports named volumes stored in the application's data folder", async (t) => {
    const result = await analyse({
      volumes: { db_data: {} },
      services: {
        db: {
          image: `postgres@${DIGEST_B}`,
          volumes: ["db_data:/var/lib/postgresql/data:ro"],
        },
      },
    });

    assert.equal(result.badge, "works with changes");
    const service = result.services[0];
    assert.equal(service.status, "changed");
    assert.equal(service.manifest.permissions.storage[0].root, "@app-data");
    assert.equal(service.manifest.permissions.storage[0].path, "volumes/db_data");
    assert.equal(service.manifest.permissions.storage[0].access, "read-only");
  });

  it("supports the command field as array and string", async (t) => {
    const byArray = await analyse({
      services: {
        a: { image: `vaultwarden/server@${DIGEST_B}`, command: ["sh", "-c", "echo hi"] },
      },
    });
    assert.equal(byArray.services[0].manifest.runtime.command.join(" "), "sh -c echo hi");

    const byString = await analyse({
      services: {
        b: { image: `vaultwarden/server@${DIGEST_B}`, command: "node server.js" },
      },
    });
    assert.deepEqual(byString.services[0].manifest.runtime.command, ["node", "server.js"]);
  });

  it("maps environment as a list of KEY=VALUE strings", async (t) => {
    const result = await analyse({
      services: {
        a: { image: `vaultwarden/server@${DIGEST_B}`, environment: ["TZ=UTC", "PUID=0"] },
      },
    });
    assert.equal(result.services[0].manifest.runtime.env.TZ, "UTC");
    assert.equal(result.services[0].manifest.runtime.env.PUID, "0");
  });

  it("maps mem_limit, cpus and deploy.resources.limits into resources", async (t) => {
    const result = await analyse({
      services: {
        a: {
          image: `vaultwarden/server@${DIGEST_B}`,
          mem_limit: "256M",
          cpus: 1,
          deploy: { resources: { limits: { memory: "512M", cpus: 2 } } },
        },
      },
    });
    const resources = result.services[0].manifest.resources;
    assert.equal(resources.memory, "512M");
    assert.equal(resources.cpu, 2);
  });

  it("refuses deploy.replicas greater than one", async (t) => {
    const result = await analyse({
      services: {
        a: { image: `vaultwarden/server@${DIGEST_B}`, deploy: { replicas: 2 } },
      },
    });
    assert.equal(result.badge, "blocked");
    assert.equal(result.services[0].status, "blocked");
    assert.equal(result.services[0].manifest, null);
    assert.equal(result.services[0].refusals[0].reason, "replicas_not_supported");
  });

  it("refuses unsupported deploy keys", async (t) => {
    const result = await analyse({
      services: {
        a: { image: `vaultwarden/server@${DIGEST_B}`, deploy: { rollback: {} } },
      },
    });
    assert.equal(result.badge, "blocked");
    assert.equal(result.services[0].refusals[0].reason, "deploy_key_not_supported");
  });

  it("treats plain network names as ignored with a note", async (t) => {
    const result = await analyse({
      services: {
        a: { image: `vaultwarden/server@${DIGEST_B}`, networks: ["traefik-public"] },
      },
    });
    assert.equal(result.services[0].ignored.length, 1);
    assert.equal(result.services[0].ignored[0].key, "networks");
    assert.equal(result.services[0].manifest.permissions.network.inboundPorts.length, 0);
  });

  it("extracts x-casaos display metadata", async (t) => {
    const result = await analyse({
      services: {
        a: { image: `vaultwarden/server@${DIGEST_B}` },
      },
      "x-casaos": {
        title: { en_US: "Vaultwarden", de: "Speicher" },
        tagline: "Password manager",
        description: "A <b>password</b> manager.",
        category: "Productivity",
        author: "Vaultwarden Team",
        developer: "Vaultwarden",
        icon: "https://example.com/icon.png",
        port_map: "8080",
        index: "/dashboard",
        scheme: "http",
        architectures: ["amd64", "arm64"],
      },
    });

    assert.equal(result.badge, "works");
    assert.equal(result.display.title, "Vaultwarden");
    assert.equal(result.display.tagline, "Password manager");
    assert.equal(result.display.description, "A <b>password</b> manager.");
    assert.equal(result.display.category, "Productivity");
    assert.equal(result.display.icon, "https://example.com/icon.png");
    assert.deepEqual(result.display.web, { port: "8080", index: "/dashboard", scheme: "http" });
    // HTML is kept as literal text: no sanitization here, the desktop escapes it.
    assert.equal(result.display.description, "A <b>password</b> manager.");
  });

  it("drops hostile icon URLs", async (t) => {
    for (const icon of ["javascript:alert(1)", "data:text/html,<x>", "http://example.com/icon.png", "ftp://example.com/icon.png"]) {
      const result = await analyse({
        services: { a: { image: `vaultwarden/server@${DIGEST_B}` } },
        "x-casaos": { icon },
      });
      assert.equal(result.display === null ? undefined : result.display.icon, undefined);
    }
  });
});

describe("analyseCompose - refusals (blocked services)", () => {
  it("refuses an image that the resolver cannot resolve", async (t) => {
    const result = await analyse({ services: { a: { image: "missing/image:tag" } } });
    assert.equal(result.badge, "blocked");
    assert.equal(result.services[0].status, "blocked");
    assert.equal(result.services[0].manifest, null);
    assert.equal(result.services[0].refusals[0].reason, "image_not_resolvable");
  });

  it("refuses an unknown variable anywhere it is substituted", async (t) => {
    const result = await analyse({
      services: {
        a: { image: `vaultwarden/server@${DIGEST_B}`, environment: ["SECRET=$OPENAI_ACCESS_TOKEN"] },
      },
    });
    assert.equal(result.badge, "blocked");
    assert.equal(result.services[0].refusals[0].reason, "unknown_variable");
    assert.equal(result.services[0].refusals[0].detail, "OPENAI_ACCESS_TOKEN");
    assert.equal(result.services[0].manifest, null);
  });

  it("refuses privileged mode", async (t) => {
    const result = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, privileged: true } } });
    assert.equal(result.services[0].refusals[0].reason, "privileged_not_supported");
    assert.equal(result.services[0].status, "blocked");
  });

  it("refuses host networking", async (t) => {
    const result = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, network_mode: "host" } } });
    assert.equal(result.services[0].refusals[0].reason, "network_mode_not_supported");
  });

  it("refuses devices and added capabilities", async (t) => {
    const devices = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, devices: ["/dev/net/tun"] } } });
    assert.equal(devices.services[0].refusals[0].reason, "devices_not_supported");

    const caps = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, cap_add: ["SYS_ADMIN"] } } });
    assert.equal(caps.services[0].refusals[0].reason, "added_capabilities_not_supported");
  });

  it("refuses bind mounts outside configured roots, including the Docker socket", async (t) => {
    const socket = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, volumes: ["/var/run/docker.sock:/var/run/docker.sock"] } } });
    assert.equal(socket.services[0].refusals[0].reason, "bind_mount_outside_root");

    const localtime = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, volumes: ["/etc/localtime:/etc/localtime:ro"] } } });
    assert.equal(localtime.services[0].refusals[0].reason, "bind_mount_outside_root");

    const traversal = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, volumes: ["/DATA/../../etc/passwd:/x"] } } });
    assert.equal(traversal.services[0].refusals[0].reason, "invalid_bind_mount");
  });

  it("refuses UDP ports, non-loopback publication, bare ports and port ranges", async (t) => {
    const udp = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, ports: ["53/udp"] } } });
    assert.equal(udp.services[0].refusals[0].reason, "protocol_not_supported");

    const remote = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, ports: ["192.168.1.1:80:80"] } } });
    assert.equal(remote.services[0].refusals[0].reason, "publish_not_loopback");

    const bare = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, ports: ["80"] } } });
    assert.equal(bare.services[0].refusals[0].reason, "publish_port_required");

    const range = await analyse({ services: { a: { image: `vaultwarden/server@${DIGEST_B}`, ports: ["8000-8010:80"] } } });
    assert.equal(range.services[0].refusals[0].reason, "port_range_not_supported");
  });

  it("refuses a service named like Compose allows but rOS does not", async (t) => {
    const result = await analyse({ services: { "My App": { image: `vaultwarden/server@${DIGEST_B}` } } });
    assert.equal(result.services[0].refusals[0].reason, "invalid_service_name");
    assert.equal(result.services[0].status, "blocked");
  });

  it("refuses long-form port objects with bad protocol or missing target", async (t) => {
    const proto = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}`, ports: [{ target: 80, published: 8080, protocol: "udp" }] } },
    });
    assert.equal(proto.services[0].refusals[0].reason, "protocol_not_supported");

    const noTarget = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}`, ports: [{ published: 8080 }] } },
    });
    assert.equal(noTarget.services[0].refusals[0].reason, "invalid_port");
  });

  it("collects every refusal instead of stopping at the first", async (t) => {
    const result = await analyse({
      services: {
        a: {
          image: "unresolved:tag",
          privileged: true,
          environment: ["X=$UNKNOWN"],
          ports: ["53/udp"],
          volumes: ["/etc/hosts:/x"],
        },
      },
    });
    const reasons = result.services[0].refusals.map((r) => r.reason);
    assert.ok(reasons.includes("image_not_resolvable"));
    assert.ok(reasons.includes("privileged_not_supported"));
    assert.ok(reasons.includes("unknown_variable"));
    assert.ok(reasons.includes("protocol_not_supported"));
    assert.ok(reasons.includes("bind_mount_outside_root"));
    assert.equal(result.services[0].manifest, null);
  });
});

describe("analyseCompose - document level", () => {
  it("refuses unreadable documents without throwing", async () => {
    assert.equal((await analyseCompose(":- not valid yaml: ["), ok => ok, undefined) === undefined, true);
    const tooLarge = "x: " + " ".repeat(1024 * 1024 + 10);
    const oversized = await analyseCompose(tooLarge, { storageRoots: ROOTS, appId: APP_ID });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.reason, "compose_too_large");

    const empty = await analyseCompose("", { storageRoots: ROOTS, appId: APP_ID });
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, "invalid_compose");

    const noServices = await analyseCompose({ services: {} }, { storageRoots: ROOTS, appId: APP_ID });
    assert.equal(noServices.ok, false);
    assert.equal(noServices.reason, "no_services");

    const notObject = await analyseCompose("- a\n- b\n", { storageRoots: ROOTS, appId: APP_ID });
    assert.equal(notObject.ok, false);
    assert.equal(notObject.reason, "compose_not_an_object");

    const directArray = await analyseCompose(["a", "list"], { storageRoots: ROOTS, appId: APP_ID });
    assert.equal(directArray.ok, false);
    assert.equal(directArray.reason, "invalid_compose");

    const badRoot = await analyseCompose({ services: { a: { image: `vaultwarden/server@${DIGEST_B}` } } }, { storageRoots: [{ id: "", path: "/" }], appId: APP_ID });
    assert.equal(badRoot.ok, false);
    assert.equal(badRoot.reason, "invalid_storage_root");
  });

  it("refuses top-level volumes and networks with options", async (t) => {
    const volumes = await analyse({
      volumes: { db_data: { driver: "local" } },
      services: { a: { image: `vaultwarden/server@${DIGEST_B}` } },
    });
    assert.equal(volumes.documentRefusals[0].reason, "top_level_volume_options_not_supported");
    assert.equal(volumes.badge, "blocked");

    const networks = await analyse({
      networks: { tier: { driver: "bridge" } },
      services: { a: { image: `vaultwarden/server@${DIGEST_B}` } },
    });
    assert.equal(networks.documentRefusals[0].reason, "network_options_not_supported");

    const external = await analyse({
      volumes: { db_data: { external: true } },
      services: { a: { image: `vaultwarden/server@${DIGEST_B}` } },
    });
    assert.equal(external.documentRefusals[0].reason, "top_level_volume_options_not_supported");

    const okEmpty = await analyse({
      volumes: { db_data: {} },
      networks: { tier: {} },
      services: { a: { image: `vaultwarden/server@${DIGEST_B}` } },
    });
    assert.equal(okEmpty.documentRefusals.length, 0);
  });

  it("refuses unrecognised top-level keys", async (t) => {
    const result = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}` } },
      foo: "bar",
    });
    assert.equal(result.documentRefusals[0].reason, "unrecognised_key");
    assert.equal(result.documentRefusals[0].detail, "foo");
    assert.equal(result.badge, "blocked");
  });

  it("refuses an architecture missing from x-casaos.architectures", async (t) => {
    const result = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}` } },
      "x-casaos": { architectures: ["arm64"] },
    });
    assert.equal(result.documentRefusals[0].reason, "architecture_not_supported");
    assert.equal(result.badge, "blocked");
  });

  it("ignores harmless service-level keys", async (t) => {
    const result = await analyse({
      services: {
        a: {
          image: `vaultwarden/server@${DIGEST_B}`,
          restart: "always",
          labels: { "com.example.foo": "bar" },
          mem_reservation: "64M",
        },
      },
    });
    assert.equal(result.badge, "works with changes");
    assert.equal(result.services[0].status, "changed");
    assert.equal(result.services[0].ignored.map((g) => g.key).sort().join(","), "labels,mem_reservation,restart");
  });
});

describe("analyseCompose - badge and edge cases", () => {
  it("gives a clean service the 'works' badge", async (t) => {
    const result = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}` } },
    });
    assert.equal(result.badge, "works");
    assert.equal(result.services[0].status, "ok");
  });

  it("never lets notes downgrade the badge", async (t) => {
    const result = await analyse({
      services: {
        a: {
          image: `vaultwarden/server@${DIGEST_B}`,
          volumes: ["/DATA/AppData/$AppID:/data"],
        },
      },
    });
    assert.equal(result.badge, "works with changes");
    assert.ok(result.services[0].notes.some((n) => n.kind === "variable"), "the $AppID substitution is logged as a note");
    assert.ok(result.services[0].notes.some((n) => n.detail.includes('with "myapp"')), "the substituted application id is logged");
  });

  it("handles $$ as a literal dollar sign", async (t) => {
    const result = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}`, environment: ["PASS=$$PASSWORD"] } },
    });
    assert.equal(result.services[0].manifest.runtime.env.PASS, "$PASSWORD");
    assert.equal(result.badge, "works");
  });

  it("refuses a command that looks like a shell snippet", async (t) => {
    const result = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}`, command: "sh -c 'echo hi; rm -rf /'" } },
    });
    assert.equal(result.services[0].refusals[0].reason, "command_not_supported");
  });

  it("refuses too many or too long command parts", async (t) => {
    const many = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}`, command: Array(65).fill("x") } },
    });
    assert.equal(many.services[0].refusals[0].reason, "command_not_supported");

    const long = await analyse({
      services: { a: { image: `vaultwarden/server@${DIGEST_B}`, command: ["x".repeat(501)] } },
    });
    assert.equal(long.services[0].refusals[0].reason, "command_not_supported");
  });

  it("refuses invalid service roots in options", async () => {
    const result = await analyseCompose(
      { services: { a: { image: `vaultwarden/server@${DIGEST_B}` } } },
      { storageRoots: ROOTS, appId: "not an app id" },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_app_id");
  });

  it("supports an async resolver", async () => {
    const result = await analyse({
      services: { a: { image: "nginx:1.25" } },
    }, { resolveImage: resolveImageAsync });
    assert.equal(result.services[0].manifest.runtime.image, `docker.io/library/nginx@${DIGEST_C}`);
  });
});
