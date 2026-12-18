/**
 * Stage 6 tests: the application repository.
 *
 * The repository layer decides where a manifest comes from. Everything it fetches is
 * remote input, so the checks are about what a remote index is allowed to do: it may
 * add manifests, it may replace the manifests the service itself wrote, and it may
 * not overwrite a manifest the operator placed in the catalogue by hand.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { createCatalogue } from "../catalogue.js";
import {
  MAX_INDEX_BYTES,
  REPOSITORY_INDEX_SCHEMA_VERSION,
  createRepositoryService,
  isPublicAddress,
  isPublicHostname,
  parseIndex,
  validateIndex,
} from "../repository.js";

const IMAGE = "alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc";

let workspace;
let catalogueDir;
let stateDir;

function manifest(id, version = "1.0.0") {
  return {
    schemaVersion: 1,
    id,
    name: id,
    version,
    publisher: "rOS",
    summary: `The ${id} application.`,
    runtime: { kind: "oci", image: IMAGE },
    permissions: { storage: [], network: { outbound: false, inboundPorts: [] }, devices: [] },
    resources: {},
  };
}

function index(entries) {
  return JSON.stringify({ schemaVersion: REPOSITORY_INDEX_SCHEMA_VERSION, entries });
}

function entry(id, version = "1.0.0") {
  return { id, version, manifest: manifest(id, version) };
}

/** A fetch that answers with the given text and headers, and records the request. */
function fakeFetch({ status = 200, body = "", headers = {}, url = "https://example.test/index.json" } = {}) {
  const calls = [];
  const impl = async (target, options) => {
    calls.push({ target, options });
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name) => headers[String(name).toLowerCase()] ?? null,
      },
      text: async () => body,
    };
  };
  impl.calls = calls;
  impl.url = url;
  return impl;
}

/**
 * A resolver that answers with a public address.
 *
 * The service resolves a host name before it fetches it, so the tests need a
 * resolver that does not touch the network. The name used by the fixture is
 * `example.test`, which is a documentation name and never resolves.
 */
function fakeResolve(address = "93.184.216.34") {
  return async () => [{ address, family: 4 }];
}

function makeService(fetchImpl = fakeFetch(), resolveImpl = fakeResolve()) {
  const catalogue = createCatalogue({ directory: catalogueDir });
  return createRepositoryService({
    catalogue,
    stateDir,
    fetchImpl,
    resolveImpl,
  });
}

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-repository-"));
  catalogueDir = path.join(workspace, "catalogue");
  stateDir = path.join(workspace, "state");
  fs.mkdirSync(catalogueDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(catalogueDir, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.mkdirSync(catalogueDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

describe("repository — the index validator", () => {
  it("accepts a well-formed index", () => {
    const result = validateIndex({ schemaVersion: 1, entries: [entry("notes")] });
    assert.equal(result.ok, true);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].id, "notes");
  });

  it("refuses an index with the wrong schema version", () => {
    const result = validateIndex({ schemaVersion: 2, entries: [] });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_index_version");
  });

  it("refuses an index whose entries are not an array", () => {
    const result = validateIndex({ schemaVersion: 1, entries: {} });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_index");
  });

  it("refuses a manifest whose image is named by a tag", () => {
    const bad = entry("notes");
    bad.manifest.runtime.image = "alpine:latest";
    const result = validateIndex({ schemaVersion: 1, entries: [bad] });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_manifest");
  });

  it("refuses an entry id that is not a plain name", () => {
    const bad = entry("notes");
    bad.id = "../escape";
    const result = validateIndex({ schemaVersion: 1, entries: [bad] });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_manifest");
  });

  it("refuses two entries with the same manifest id", () => {
    const result = validateIndex({ schemaVersion: 1, entries: [entry("notes"), entry("notes")] });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "duplicate_id");
  });

  it("refuses text that is not JSON", () => {
    const result = parseIndex("not json");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_index");
  });
});

describe("repository — sources", () => {
  it("adds a local source", () => {
    const service = makeService();
    const result = service.addSource({ id: "local", kind: "local" });
    assert.equal(result.ok, true);
    assert.equal(result.source.kind, "local");
    assert.equal(result.source.url, null);
    assert.equal(service.sources().length, 1);
  });

  it("refuses a source id that is not a plain name", () => {
    const service = makeService();
    const result = service.addSource({ id: "../evil", kind: "local" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_source_id");
  });

  it("refuses a source kind it does not know", () => {
    const service = makeService();
    const result = service.addSource({ id: "x", kind: "ftp" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_kind");
  });

  it("refuses an http source that is not https", () => {
    const service = makeService();
    const result = service.addSource({ id: "x", kind: "http", url: "http://example.test/index.json" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_scheme");
  });

  it("refuses a source whose scheme is not a remote one", () => {
    const service = makeService();
    const result = service.addSource({ id: "x", kind: "http", url: "file:///etc/passwd" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_scheme");
  });

  it("refuses a local source that carries a url", () => {
    const service = makeService();
    const result = service.addSource({ id: "x", kind: "local", url: "https://example.test/" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_scheme");
  });

  it("refuses the same source id twice", () => {
    const service = makeService();
    service.addSource({ id: "local", kind: "local" });
    const result = service.addSource({ id: "local", kind: "local" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "already_exists");
  });

  it("removes a source", () => {
    const service = makeService();
    service.addSource({ id: "local", kind: "local" });
    const result = service.removeSource("local");
    assert.equal(result.ok, true);
    assert.equal(service.sources().length, 0);
  });

  it("refuses to remove a source that is not there", () => {
    const service = makeService();
    const result = service.removeSource("missing");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });
});

describe("repository — refreshing", () => {
  it("writes the manifests of a valid index into the catalogue", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes"), entry("clock")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });

    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.added, 2);
    assert.equal(fs.existsSync(path.join(catalogueDir, "notes.json")), true);
    assert.equal(fs.existsSync(path.join(catalogueDir, "clock.json")), true);
  });

  it("sends no credentials and does not follow a redirect", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });

    const call = fetchImpl.calls[0];
    assert.equal(call.options.credentials, "omit");
    assert.equal(call.options.redirect, "manual");
  });

  it("refuses a redirect rather than chasing it", async () => {
    const fetchImpl = fakeFetch({ status: 302 });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "redirect_refused");
  });

  it("refuses an index that is not JSON", async () => {
    const fetchImpl = fakeFetch({ body: "not json" });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_index");
  });

  it("refuses an index whose manifest names an image by a tag", async () => {
    const bad = entry("notes");
    bad.manifest.runtime.image = "alpine:latest";
    const fetchImpl = fakeFetch({ body: index([bad]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_manifest");
  });

  it("refuses an index that is not served as JSON", async () => {
    const fetchImpl = fakeFetch({ body: "<html></html>", headers: { "content-type": "text/html" } });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_content_type");
  });

  it("refuses an index that declares itself too large", async () => {
    const fetchImpl = fakeFetch({
      body: index([entry("notes")]),
      headers: { "content-length": String(MAX_INDEX_BYTES + 1) },
    });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "index_too_large");
  });

  it("refuses an index whose body is larger than the limit", async () => {
    const fetchImpl = fakeFetch({ body: "x".repeat(MAX_INDEX_BYTES + 1) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "index_too_large");
  });

  it("refuses to refresh a source that is not there", async () => {
    const service = makeService();
    const result = await service.refresh("missing", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });

  it("records the reason a refresh failed on the source", async () => {
    const fetchImpl = fakeFetch({ status: 500 });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });
    const source = service.sources().find((entry) => entry.id === "remote");
    assert.equal(source.error, "fetch_failed");
  });
});

describe("repository — what a refresh may touch", () => {
  it("leaves a manifest the operator placed by hand alone", async () => {
    const handPlaced = manifest("notes");
    fs.writeFileSync(path.join(catalogueDir, "notes.json"), JSON.stringify(handPlaced, null, 2));

    const fetchImpl = fakeFetch({ body: index([entry("notes", "2.0.0")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });

    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.added, 0);

    const written = JSON.parse(fs.readFileSync(path.join(catalogueDir, "notes.json"), "utf8"));
    assert.equal(written.version, "1.0.0");
  });

  it("replaces a manifest it wrote on a later refresh", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes", "1.0.0")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });

    fetchImpl.calls.length = 0;
    const second = fakeFetch({ body: index([entry("notes", "2.0.0")]) });
    const service2 = makeService(second);
    // The state file is what records ownership, so the second service reads it.
    const result = await service2.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.updated, 1);

    const written = JSON.parse(fs.readFileSync(path.join(catalogueDir, "notes.json"), "utf8"));
    assert.equal(written.version, "2.0.0");
  });

  it("removes a manifest it wrote when the index no longer carries it", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });
    assert.equal(fs.existsSync(path.join(catalogueDir, "notes.json")), true);

    const second = fakeFetch({ body: index([]) });
    const service2 = makeService(second);
    const result = await service2.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.removed, 1);
    assert.equal(fs.existsSync(path.join(catalogueDir, "notes.json")), false);
  });

  it("leaves a manifest the operator has edited alone, and drops the claim on it", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });

    // The operator edits the file the service wrote.
    const edited = manifest("notes", "9.9.9");
    fs.writeFileSync(path.join(catalogueDir, "notes.json"), JSON.stringify(edited, null, 2));

    const second = fakeFetch({ body: index([]) });
    const service2 = makeService(second);
    const result = await service2.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.removed, 0);
    assert.equal(fs.existsSync(path.join(catalogueDir, "notes.json")), true);
    const written = JSON.parse(fs.readFileSync(path.join(catalogueDir, "notes.json"), "utf8"));
    assert.equal(written.version, "9.9.9");
  });

  it("removes the manifests a source wrote when the source is removed", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });
    service.removeSource("remote");
    assert.equal(fs.existsSync(path.join(catalogueDir, "notes.json")), false);
  });

  it("does not rewrite a manifest that has not changed", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });
    const before = fs.statSync(path.join(catalogueDir, "notes.json")).mtimeMs;

    const second = fakeFetch({ body: index([entry("notes")]) });
    const service2 = makeService(second);
    const result = await service2.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(result.updated, 0);
    assert.equal(result.added, 0);
    assert.equal(fs.statSync(path.join(catalogueDir, "notes.json")).mtimeMs, before);
  });
});

describe("repository — the listing and the history", () => {
  it("lists the catalogue entries with the source each came from", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("clock")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });

    const listing = service.entries();
    const clock = listing.find((entry) => entry.id === "clock");
    assert.equal(clock.sourceId, "remote");
    assert.equal(clock.image, IMAGE);
  });

  it("records what a refresh did", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });

    const history = service.history();
    assert.equal(history.length, 1);
    assert.equal(history[0].action, "added");
    assert.equal(history[0].id, "notes");
    assert.equal(history[0].sourceId, "remote");
  });

  it("counts the entries a source provides", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes"), entry("clock")]) });
    const service = makeService(fetchImpl);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    await service.refresh("remote", { actor: "tester" });

    const source = service.sources().find((entry) => entry.id === "remote");
    assert.equal(source.entryCount, 2);
  });

  it("refreshes a local source without touching the network", async () => {
    const fetchImpl = fakeFetch();
    const service = makeService(fetchImpl);
    service.addSource({ id: "local", kind: "local" });
    const result = await service.refresh("local", { actor: "tester" });
    assert.equal(result.ok, true);
    assert.equal(fetchImpl.calls.length, 0);
  });
});

describe("repository address rules", () => {
  it("refuses an address that is not public", () => {
    // Loopback, unspecified, private, link-local (where the cloud metadata
    // service lives), carrier-grade NAT, multicast, and reserved.
    for (const address of [
      "127.0.0.1",
      "127.10.20.30",
      "0.0.0.0",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::7f00:1",
    ]) {
      assert.equal(isPublicAddress(address), false, `${address} should not be public`);
    }
  });

  it("accepts an address that is public", () => {
    for (const address of ["93.184.216.34", "8.8.8.8", "1.1.1.1", "2606:2800:220:1::1"]) {
      assert.equal(isPublicAddress(address), true, `${address} should be public`);
    }
  });

  it("refuses a text that is not an address at all", () => {
    for (const value of ["", "example.test", "999.1.1.1", "not an address", null, undefined]) {
      assert.equal(isPublicAddress(value), false);
    }
  });

  it("refuses a host name that can only name a local network", () => {
    for (const name of [
      "localhost",
      "localhost.localdomain",
      "printer.local",
      "metadata.internal",
      "db.home.arpa",
      "host.lan",
      "buildserver",
      "",
    ]) {
      assert.equal(isPublicHostname(name), false, `${name} should not be a public host name`);
    }
  });

  it("accepts a host name that can name a public host", () => {
    for (const name of ["example.test", "registry.example.com", "a.b.c.example.org"]) {
      assert.equal(isPublicHostname(name), true, `${name} should be a public host name`);
    }
  });

  it("refuses a source that names a private address", () => {
    const service = makeService();
    const result = service.addSource({ id: "internal", kind: "http", url: "https://169.254.169.254/index.json" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "address_not_public");
  });

  it("refuses a source that names a local host name", () => {
    const service = makeService();
    const result = service.addSource({ id: "internal", kind: "http", url: "https://metadata.internal/index.json" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "host_not_public");
  });

  it("refuses a refresh whose host resolves to a private address", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl, fakeResolve("10.1.2.3"));
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "address_not_public");
    assert.equal(fetchImpl.calls.length, 0);
  });

  it("refuses a refresh when one of several addresses is not public", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl, async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "address_not_public");
    assert.equal(fetchImpl.calls.length, 0);
  });

  it("refuses a refresh whose host does not resolve", async () => {
    const fetchImpl = fakeFetch({ body: index([entry("notes")]) });
    const service = makeService(fetchImpl, async () => []);
    service.addSource({ id: "remote", kind: "http", url: "https://example.test/index.json" });
    const result = await service.refresh("remote", { actor: "tester" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "host_unresolved");
    assert.equal(fetchImpl.calls.length, 0);
  });
});
