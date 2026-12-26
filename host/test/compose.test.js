/**
 * Stage 9: Compose-to-manifest translator.
 *
 * Translation-only checks: every Compose document is either refused with a named
 * reason or translated into one manifest per service. Nothing here runs a
 * container or invokes any runtime.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { translateCompose } from "../compose.js";
import { validateManifest } from "../manifest.js";

const ROOTS = [{ id: "appdata", path: "/srv/rOS/app-data" }];

const PINNED_IMAGE = "registry.example.com/org/app@sha256:" + "a".repeat(64);

function goodDocument(overrides = {}) {
  return {
    version: "3.8",
    services: {
      app: {
        image: PINNED_IMAGE,
        ports: ["8080:80"],
        volumes: ["/srv/rOS/app-data/db:/data:ro"],
        environment: { FOO: "bar" },
        ...overrides,
      },
    },
  };
}

describe("compose translateCompose", () => {
  describe("document shape", () => {
    it("refuses a non-string, non-object input", async () => {
      const result = translateCompose(42, { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_compose");
    });

    it("refuses a null document", async () => {
      const result = translateCompose(null, { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_compose");
    });

    it("refuses an undefined input", async () => {
      const result = translateCompose(undefined, { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_compose");
    });

    it("refuses an empty YAML document", async () => {
      const result = translateCompose("", { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_compose");
    });

    it("refuses a YAML document that parses to null", async () => {
      const result = translateCompose("null", { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "empty_compose");
    });

    it("refuses a document that is not an object", async () => {
      const result = translateCompose("just a string", { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "compose_not_an_object");
    });

    it("refuses a YAML parse error", async () => {
      const result = translateCompose("services: [unclosed", { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_compose");
    });

    it("refuses an unrecognised top-level key", async () => {
      const result = translateCompose(
        { version: "3.8", services: {}, networks: {} },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "unrecognised_key");
      assert.equal(result.detail, "networks");
    });

    it("refuses a missing services map", async () => {
      const result = translateCompose({ version: "3.8" }, { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "missing_services");
    });

    it("refuses an empty services map", async () => {
      const result = translateCompose({ services: {} }, { storageRoots: ROOTS });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "no_services");
    });

    it("refuses invalid configured storage roots", async () => {
      const result = translateCompose({ services: {} }, {
        storageRoots: [{ id: "appdata", path: "relative/path" }],
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_storage_root");
    });
  });

  describe("manifest source", () => {
    it("carries a Compose origin on every translated manifest", async () => {
      const result = translateCompose(
        "version: \"3.8\"\nservices:\n  app:\n    image: " +
          PINNED_IMAGE +
          "\n    ports:\n      - \"8080:80\"\n",
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.equal(result.services[0].manifest.source, "compose");
    });

    it("stamps the Compose origin on object input as well", async () => {
      const result = translateCompose(
        { version: "3.8", services: { app: { image: PINNED_IMAGE } } },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.equal(result.services[0].manifest.source, "compose");
    });

    it("refuses a source field on a Compose document object", async () => {
      // `source` is set by the translator, not by the Compose document: an object
      // input is still a Compose document, so `source` is an unrecognised key.
      const result = translateCompose(
        { version: "3.8", services: { app: { image: PINNED_IMAGE } }, source: "compose" },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "unrecognised_key");
      assert.equal(result.detail, "source");
    });
  });

  describe("source field validation", () => {
    it("accepts a name-shaped source", () => {
      const result = validateManifest({
        schemaVersion: 1,
        id: "app",
        name: "App",
        version: "1.0.0",
        source: "compose",
      });
      assert.equal(result.ok, true);
      assert.equal(result.manifest.source, "compose");
    });

    it("leaves source unset when it is absent", () => {
      const result = validateManifest({
        schemaVersion: 1,
        id: "app",
        name: "App",
        version: "1.0.0",
      });
      assert.equal(result.ok, true);
      assert.equal(result.manifest.source, null);
    });

    it("refuses a source that is not a name", () => {
      const result = validateManifest({
        schemaVersion: 1,
        id: "app",
        name: "App",
        version: "1.0.0",
        source: "bad!name",
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_source");
    });

    it("refuses a source longer than sixty-four characters", () => {
      const result = validateManifest({
        schemaVersion: 1,
        id: "app",
        name: "App",
        version: "1.0.0",
        source: "a".repeat(65),
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_source");
    });

    it("refuses a non-string source", () => {
      const result = validateManifest({
        schemaVersion: 1,
        id: "app",
        name: "App",
        version: "1.0.0",
        source: 42,
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_source");
    });
  });

  describe("service image", () => {
    it("refuses a missing image", async () => {
      const result = translateCompose(
        { services: { app: {} } },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "missing_image");
    });

    it("refuses an image named by tag", async () => {
      const result = translateCompose(
        { services: { app: { image: "nginx:1.25" } } },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "image_not_pinned");
    });

    it("refuses an image with a short digest", async () => {
      const result = translateCompose(
        { services: { app: { image: "nginx@sha256:abc" } } },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "image_not_pinned");
    });

    it("accepts a digest-pinned image", async () => {
      const result = translateCompose(goodDocument(), { storageRoots: ROOTS });
      assert.equal(result.ok, true);
      assert.equal(result.services.length, 1);
      assert.equal(result.services[0].manifest.runtime.kind, "oci");
      assert.equal(result.services[0].manifest.runtime.image, PINNED_IMAGE);
    });
  });

  describe("service name validation", () => {
    it("refuses an invalid service name", async () => {
      const result = translateCompose(
        { services: { "Bad Name": { image: PINNED_IMAGE } } },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_service_name");
    });
  });

  describe("runtime options", () => {
    it("translates entrypoint string and array", async () => {
      const result = translateCompose(
        goodDocument({
          entrypoint: "/bin/sh",
        }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.services[0].manifest.runtime.entrypoint, [
        "/bin/sh",
      ]);
    });

    it("translates environment as an object", async () => {
      const result = translateCompose(
        goodDocument({
          environment: { FOO: "bar", BAZ: "qux" },
        }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.services[0].manifest.runtime.env, {
        FOO: "bar",
        BAZ: "qux",
      });
    });

    it("translates environment as a list", async () => {
      const result = translateCompose(
        goodDocument({
          environment: ["FOO=bar", "BAZ=qux"],
        }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.services[0].manifest.runtime.env, {
        FOO: "bar",
        BAZ: "qux",
      });
    });

    it("refuses a non-string environment entry", async () => {
      const result = translateCompose(
        goodDocument({ environment: { FOO: 42 } }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_environment");
    });

    it("refuses an environment entry without =", async () => {
      const result = translateCompose(
        goodDocument({ environment: ["FOObar"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_environment");
    });

    it("refuses invalid environment keys", async () => {
      const result = translateCompose(
        goodDocument({ environment: { "bad-key": "v" } }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_environment_key");
    });

    it("translates mem_limit and cpus", async () => {
      const result = translateCompose(
        goodDocument({ mem_limit: "512m", cpus: "1.5" }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.equal(result.services[0].manifest.resources.memory, "512M");
      assert.equal(result.services[0].manifest.resources.cpu, 1.5);
    });

    it("refuses invalid resource values", async () => {
      const bad = translateCompose(
        goodDocument({ mem_limit: "512x" }),
        { storageRoots: ROOTS },
      );
      assert.equal(bad.ok, false);
      assert.equal(bad.reason, "invalid_resources");

      const badCpus = translateCompose(
        goodDocument({ cpus: -1 }),
        { storageRoots: ROOTS },
      );
      assert.equal(badCpus.ok, false);
      assert.equal(badCpus.reason, "invalid_resources");
    });

    it("sets resources to null when none are given", async () => {
      const result = translateCompose(goodDocument(), { storageRoots: ROOTS });
      assert.equal(result.ok, true);
      assert.equal(result.services[0].manifest.resources, null);
    });
  });

  describe("network publication (ports)", () => {
    it("claims published host ports", async () => {
      const result = translateCompose(
        goodDocument({ ports: ["8080:80", "9090:443"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.services[0].manifest.permissions.network.inboundPorts, [
        { hostPort: 8080, containerPort: 80 },
        { hostPort: 9090, containerPort: 443 },
      ]);
    });

    it("accepts loopback-qualified publication", async () => {
      const result = translateCompose(
        goodDocument({ ports: ["127.0.0.1:8080:80", "localhost:9090:443"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.services[0].manifest.permissions.network.inboundPorts, [
        { hostPort: 8080, containerPort: 80 },
        { hostPort: 9090, containerPort: 443 },
      ]);
    });

    it("refuses non-loopback publication", async () => {
      const result = translateCompose(
        goodDocument({ ports: ["0.0.0.0:8080:80"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "publish_not_loopback");
    });

    it("refuses port ranges", async () => {
      const result = translateCompose(
        goodDocument({ ports: ["8000-8010:80"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "port_range_not_supported");
    });

    it("refuses UDP protocol", async () => {
      const result = translateCompose(
        goodDocument({ ports: ["8080:80/udp"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "protocol_not_supported");
    });

    it("refuses a bare container port", async () => {
      const result = translateCompose(
        goodDocument({ ports: ["80"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "publish_port_required");
    });

    it("refuses invalid port numbers", async () => {
      const result = translateCompose(
        goodDocument({ ports: ["99999:80"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_port");
    });
  });

  describe("storage (volumes)", () => {
    it("grants a bind mount inside a configured root", async () => {
      const result = translateCompose(
        goodDocument({
          volumes: ["/srv/rOS/app-data/db:/data:ro"],
        }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.services[0].manifest.permissions.storage, [
        { root: "appdata", path: "db", access: "read-only", containerPath: null },
      ]);
    });

    it("grants the root itself with an empty path", async () => {
      const result = translateCompose(
        goodDocument({ volumes: ["/srv/rOS/app-data:/data"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.services[0].manifest.permissions.storage, [
        { root: "appdata", path: "", access: "read-write", containerPath: null },
      ]);
    });

    it("refuses a bind mount outside every configured root", async () => {
      const result = translateCompose(
        goodDocument({ volumes: ["/etc/passwd:/data"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "bind_mount_outside_root");
    });

    it("refuses a relative bind mount source", async () => {
      const result = translateCompose(
        goodDocument({ volumes: ["./db:/data"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "named_volume_not_supported");
    });

    it("refuses an anonymous volume", async () => {
      const result = translateCompose(
        goodDocument({ volumes: ["/data"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "anonymous_volume_not_supported");
    });

    it("refuses a named volume", async () => {
      const result = translateCompose(
        goodDocument({ volumes: ["my-volume:/data"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "named_volume_not_supported");
    });

    it("refuses a volume option that is not :ro or :rw", async () => {
      const result = translateCompose(
        goodDocument({ volumes: ["/srv/rOS/app-data/db:/data:Z"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "volume_option_not_supported");
    });

    it("refuses a volume entry with too many segments", async () => {
      const result = translateCompose(
        goodDocument({ volumes: ["/a:/b:/c"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_volume");
    });

    it("refuses a container path that is not absolute", async () => {
      const result = translateCompose(
        goodDocument({ volumes: ["/srv/rOS/app-data/db:data"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "volume_option_not_supported");
      assert.equal(result.detail, "data");
    });
  });

  describe("refused privileged features", () => {
    it("refuses privileged mode", async () => {
      const result = translateCompose(
        goodDocument({ privileged: true }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "privileged_not_supported");
    });

    it("refuses added capabilities", async () => {
      const result = translateCompose(
        goodDocument({ cap_add: ["SYS_ADMIN"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "added_capabilities_not_supported");
    });

    it("refuses the root user", async () => {
      const result = translateCompose(
        goodDocument({ user: "root" }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "user_not_supported");
    });

    it("refuses device access", async () => {
      const result = translateCompose(
        goodDocument({ devices: ["/dev/nvidia0"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "devices_not_supported");
    });

    it("refuses host network mode", async () => {
      const result = translateCompose(
        goodDocument({ network_mode: "host" }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "network_mode_not_supported");
    });

    it("refuses custom networks", async () => {
      const result = translateCompose(
        goodDocument({ networks: ["front"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "networks_not_supported");
    });
  });

  describe("unrecognised service keys", () => {
    it("refuses keys the manifest cannot express", async () => {
      const result = translateCompose(
        goodDocument({ command: ["/bin/echo", "hi"] }),
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "unrecognised_key");
      assert.equal(result.detail, "app: command");
    });

    it("refuses unknown top-level keys", async () => {
      const result = translateCompose(
        {
          version: "3.8",
          services: { app: { image: PINNED_IMAGE } },
          volumes: { db: {} },
        },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "unrecognised_key");
      assert.equal(result.detail, "volumes");
    });
  });

  describe("multiple services", () => {
    it("translates every service and refuses on the first failure", async () => {
      const result = translateCompose(
        {
          version: "3.8",
          services: {
            app: { image: PINNED_IMAGE },
            db: { image: "postgres:15" },
          },
        },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, "image_not_pinned");
    });

    it("rejects translated output only when invalid", async () => {
      const result = translateCompose(
        {
          version: "3.8",
          services: {
            app: {
              image: PINNED_IMAGE,
              ports: ["8080:80"],
              volumes: ["/srv/rOS/app-data/db:/data"],
            },
          },
        },
        { storageRoots: ROOTS },
      );
      assert.equal(result.ok, true);
      assert.equal(result.services.length, 1);
      assert.equal(result.services[0].name, "app");
      assert.equal(result.services[0].manifest.schemaVersion, 1);
      assert.equal(result.services[0].manifest.id, "app");
      assert.equal(result.services[0].manifest.runtime.kind, "oci");
      assert.deepEqual(result.services[0].manifest.permissions.storage, [
        { root: "appdata", path: "db", access: "read-write", containerPath: null },
      ]);
      assert.deepEqual(result.services[0].manifest.permissions.network.inboundPorts, [
        { hostPort: 8080, containerPort: 80 },
      ]);
    });
  });
});
