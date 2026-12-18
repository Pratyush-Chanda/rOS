/**
 * Tests for the import/export of application definitions and platform
 * configuration (Stage 6).
 *
 * The point of the track is that an export is a description and an import is
 * untrusted input, so the checks are about what does and does not travel.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import {
  DOCUMENT_KINDS,
  EXPORTABLE_CONFIG_KEYS,
  IMPORTABLE_CONFIG_KEYS,
  PORTABILITY_VERSION,
  createPortabilityService,
  exportApplication,
  exportConfiguration,
  validateApplicationDocument,
  validateConfigurationDocument,
} from "../portability.js";
import { validateManifest } from "../manifest.js";

const IMAGE = "alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc";

function manifest(overrides = {}) {
  return {
    schemaVersion: 1,
    id: "notes",
    name: "Notes",
    version: "1.0.0",
    publisher: "rOS",
    summary: "A small note-taking application.",
    runtime: { kind: "oci", image: IMAGE },
    permissions: {
      storage: [{ root: "user", path: "notes", access: "read-write" }],
      network: { outbound: false, inboundPorts: [] },
      devices: [],
    },
    resources: {},
    ...overrides,
  };
}

const APP = {
  id: "notes",
  owner: "alice",
  manifest: manifest(),
  permissions: [
    {
      key: "storage:user:notes:read-write",
      kind: "storage",
      root: "user",
      path: "notes",
      access: "read-write",
      decision: "pending",
    },
  ],
  provenance: { image: IMAGE, digest: "sha256:abc" },
};

const CONFIG = {
  host: "127.0.0.1",
  port: 8787,
  allowedOrigins: ["http://127.0.0.1:8766"],
  logLevel: "info",
  logFile: "/var/log/rosd.log",
  stateDir: "/var/lib/rosd",
  storageRoots: [
    { id: "user", path: "/srv/ros/users", kind: "user", owner: "alice", readOnly: false },
    { id: "system", path: "/srv/ros/system", kind: "system", owner: null, readOnly: true },
  ],
  catalogueDir: "/srv/ros/catalogue",
  runtimes: { oci: { enabled: false, binary: "podman", endpoint: null } },
  limits: { maxRequestBytes: 1024 },
};

describe("portability — configuration export", () => {
  it("exports only the named keys", () => {
    const exported = exportConfiguration(CONFIG);
    for (const key of Object.keys(exported)) {
      assert.ok(
        EXPORTABLE_CONFIG_KEYS.includes(key),
        `${key} should not have been exported`,
      );
    }
  });

  it("does not export the credential file, the session store, or the audit stream", () => {
    const exported = exportConfiguration(CONFIG);
    const text = JSON.stringify(exported);
    assert.equal(text.includes("passwordHash"), false);
    assert.equal(text.includes("stateDir"), false);
    assert.equal(text.includes("logFile"), false);
  });

  it("exports a storage root without its host path", () => {
    const exported = exportConfiguration(CONFIG);
    const user = exported.storageRoots.find((root) => root.id === "user");
    assert.ok(user);
    assert.equal(user.path, undefined);
    assert.equal(user.kind, "user");
    assert.equal(user.owner, "alice");
    assert.equal(JSON.stringify(exported).includes("/srv/ros/users"), false);
  });
});

describe("portability — configuration import", () => {
  it("refuses a document of the wrong version", () => {
    const result = validateConfigurationDocument({
      version: 99,
      kind: "configuration",
      configuration: {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_document_version");
  });

  it("refuses a document of the wrong kind", () => {
    const result = validateConfigurationDocument({
      version: PORTABILITY_VERSION,
      kind: "application",
      configuration: {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "wrong_document_kind");
  });

  it("refuses a configuration key that may not be applied", () => {
    const result = validateConfigurationDocument({
      version: PORTABILITY_VERSION,
      kind: "configuration",
      configuration: { storageRoots: [] },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "configuration_key_not_importable");
  });

  it("does not import the keys that decide where files come from", () => {
    assert.equal(IMPORTABLE_CONFIG_KEYS.includes("storageRoots"), false);
    assert.equal(IMPORTABLE_CONFIG_KEYS.includes("host"), false);
    assert.equal(IMPORTABLE_CONFIG_KEYS.includes("port"), false);
  });

  it("accepts a valid configuration document", () => {
    const result = validateConfigurationDocument({
      version: PORTABILITY_VERSION,
      kind: "configuration",
      configuration: { allowedOrigins: ["http://127.0.0.1:8766"], logLevel: "warn" },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.configuration.logLevel, "warn");
  });

  it("refuses an origin that is not an origin", () => {
    const result = validateConfigurationDocument({
      version: PORTABILITY_VERSION,
      kind: "configuration",
      configuration: { allowedOrigins: ["not an origin"] },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_allowed_origins");
  });

  it("refuses an unknown log level", () => {
    const result = validateConfigurationDocument({
      version: PORTABILITY_VERSION,
      kind: "configuration",
      configuration: { logLevel: "shout" },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_log_level");
  });
});

describe("portability — application export", () => {
  it("exports the manifest, the permissions, and the provenance", () => {
    const document = exportApplication(APP);
    assert.equal(document.version, PORTABILITY_VERSION);
    assert.equal(document.kind, "application");
    assert.equal(document.id, "notes");
    assert.equal(document.manifest.id, "notes");
    assert.equal(document.permissions.length, 1);
    assert.equal(document.provenance.image, IMAGE);
  });

  it("refuses to export an application whose manifest does not validate", () => {
    const broken = { ...APP, manifest: manifest({ runtime: { kind: "oci", image: "alpine:latest" } }) };
    assert.equal(exportApplication(broken), null);
  });

  it("exports a manifest that is itself valid", () => {
    const document = exportApplication(APP);
    assert.equal(validateManifest(document.manifest).ok, true);
  });
});

describe("portability — application import", () => {
  it("accepts an exported document", () => {
    const document = exportApplication(APP);
    const result = validateApplicationDocument(document);
    assert.equal(result.ok, true);
    assert.equal(result.document.id, "notes");
  });

  it("refuses a manifest whose image is named by a tag", () => {
    const document = exportApplication(APP);
    document.manifest.runtime.image = "alpine:latest";
    const result = validateApplicationDocument(document);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_manifest");
  });

  it("refuses a document whose id does not match its manifest", () => {
    const document = exportApplication(APP);
    document.id = "other";
    const result = validateApplicationDocument(document);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "manifest_id_mismatch");
  });

  it("refuses a document of the wrong version", () => {
    const document = exportApplication(APP);
    document.version = 99;
    const result = validateApplicationDocument(document);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_document_version");
  });

  it("refuses a document with an unknown kind", () => {
    const service = createPortabilityService({});
    const result = service.importDocument({ version: PORTABILITY_VERSION, kind: "secrets" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_document_kind");
  });
});

describe("portability — the service", () => {
  let workspace;
  let catalogueDir;
  let apps;

  before(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-portability-"));
    catalogueDir = path.join(workspace, "catalogue");
    fs.mkdirSync(catalogueDir, { recursive: true });
    apps = {
      get: (id) => (id === "notes" ? APP : null),
      list: () => [APP],
    };
  });

  after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it("exports an installed application", () => {
    const service = createPortabilityService({ apps });
    const result = service.exportApp("notes", { owner: "alice" });
    assert.equal(result.ok, true);
    assert.equal(result.document.id, "notes");
  });

  it("refuses to export an application when the caller is not identified", () => {
    const service = createPortabilityService({ apps });
    const result = service.exportApp("notes");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });

  it("exports an application to its owner", () => {
    const service = createPortabilityService({ apps });
    const result = service.exportApp("notes", { owner: "alice" });
    assert.equal(result.ok, true);
    assert.equal(result.document.id, "notes");
  });

  it("refuses to export an application to somebody who does not own it", () => {
    const service = createPortabilityService({ apps });
    const result = service.exportApp("notes", { owner: "bob" });
    assert.equal(result.ok, false);
    // The refusal does not confirm that the id names a real application.
    assert.equal(result.reason, "not_found");
  });

  it("lets an administrator export an application they do not own", () => {
    const service = createPortabilityService({ apps });
    const result = service.exportApp("notes", { owner: "bob", isAdmin: true });
    assert.equal(result.ok, true);
    assert.equal(result.document.id, "notes");
  });

  it("refuses to export an application that is not installed", () => {
    const service = createPortabilityService({ apps });
    const result = service.exportApp("missing");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });

  it("exports only the caller's own applications", () => {
    const service = createPortabilityService({ apps });
    const mine = service.exportAll("alice");
    assert.equal(mine.documents.length, 1);
    const theirs = service.exportAll("bob");
    assert.equal(theirs.documents.length, 0);
  });

  it("holds an imported document as a candidate rather than applying it", () => {
    const service = createPortabilityService({ apps, config: CONFIG });
    const document = exportApplication(APP);
    const result = service.importDocument(document);
    assert.equal(result.ok, true);
    // The candidate is held. The catalogue is untouched until it is applied.
    assert.equal(fs.readdirSync(catalogueDir).length, 0);
    assert.equal(service.listCandidates().length, 1);
  });

  it("writes the manifest into the catalogue when the candidate is applied", () => {
    const service = createPortabilityService({ apps, config: CONFIG });
    service.importDocument(exportApplication(APP));
    const result = service.applyCandidate("notes", { catalogueDir });
    assert.equal(result.ok, true);
    assert.equal(result.applied.kind, "application");
    const written = JSON.parse(fs.readFileSync(path.join(catalogueDir, "notes.json"), "utf8"));
    assert.equal(written.id, "notes");
    assert.equal(validateManifest(written).ok, true);
  });

  it("refuses to apply the same candidate twice", () => {
    const service = createPortabilityService({ apps, config: CONFIG });
    service.importDocument(exportApplication(APP));
    service.applyCandidate("notes", { catalogueDir });
    const second = service.applyCandidate("notes", { catalogueDir });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "already_applied");
  });

  it("reports a configuration difference without changing the running configuration", () => {
    const service = createPortabilityService({ apps, config: CONFIG });
    service.importDocument({
      version: PORTABILITY_VERSION,
      kind: "configuration",
      configuration: { logLevel: "debug" },
    });
    const result = service.applyCandidate("configuration", { catalogueDir });
    assert.equal(result.ok, true);
    assert.equal(result.applied.differences.length, 1);
    assert.equal(result.applied.differences[0].key, "logLevel");
    assert.equal(result.applied.differences[0].after, "debug");
    // The running configuration is untouched.
    assert.equal(CONFIG.logLevel, "info");
  });

  it("refuses to apply a candidate that was never imported", () => {
    const service = createPortabilityService({ apps, config: CONFIG });
    const result = service.applyCandidate("missing", { catalogueDir });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });

  it("discards a candidate without applying it", () => {
    const service = createPortabilityService({ apps, config: CONFIG });
    service.importDocument(exportApplication(APP));
    assert.equal(service.discardCandidate("notes").ok, true);
    assert.equal(service.listCandidates().length, 0);
    assert.equal(service.discardCandidate("notes").ok, false);
  });

  it("knows the document kinds it handles", () => {
    assert.deepEqual([...DOCUMENT_KINDS], ["application", "configuration"]);
  });
});
