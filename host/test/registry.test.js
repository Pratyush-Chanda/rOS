/**
 * Stage 9 tests: image reference parsing and tag-to-digest resolution (R3.7).
 *
 * Network calls are injected through a fake `fetch`, so these tests never
 * touch the network. The single live test is gated behind ROS_LIVE_REGISTRY=1.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";

import { createRegistry, parseImageReference } from "../registry.js";

const DIGEST = "sha256:" + "c".repeat(64);

function fakeFetch(handler) {
  const calls = [];
  async function fetch(url, options = {}) {
    calls.push({ url, headers: options.headers || {} });
    const response = await (typeof handler === "function"
      ? handler(url, options)
      : handler);
    return {
      ok: response.ok !== undefined ? response.ok : true,
      status: response.status,
      headers: {
        get: (name) => (response.headers || {})[String(name).toLowerCase()] ?? null,
      },
      text: async () => response.body ?? "",
    };
  }
  return { fetch, calls };
}

function sequence(responses) {
  const remaining = [...responses];
  return () => remaining.shift();
}

function manifestBody() {
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", size: 1024, digest: DIGEST },
    layers: [],
  });
}

function bodyDigest(body) {
  return `sha256:${crypto.createHash("sha256").update(body).digest("hex")}`;
}

describe("parseImageReference", () => {
  it("defaults to docker.io/library and latest with a note", () => {
    const parsed = parseImageReference("nginx");
    assert.equal(parsed.registry, "docker.io");
    assert.equal(parsed.repository, "library/nginx");
    assert.equal(parsed.tag, "latest");
    assert.equal(parsed.digest, null);
    assert.equal(parsed.note, "tag defaulted to latest");
  });

  it("keeps an explicit tag and drops the note", () => {
    const parsed = parseImageReference("nginx:1.2.3");
    assert.equal(parsed.registry, "docker.io");
    assert.equal(parsed.repository, "library/nginx");
    assert.equal(parsed.tag, "1.2.3");
    assert.equal(parsed.note, null);
  });

  it("parses a digest reference on Docker Hub", () => {
    const parsed = parseImageReference(`nginx@${DIGEST}`);
    assert.equal(parsed.registry, "docker.io");
    assert.equal(parsed.repository, "library/nginx");
    assert.equal(parsed.tag, null);
    assert.equal(parsed.digest, DIGEST);
    assert.equal(parsed.note, null);
  });

  it("parses a non-Docker-Hub registry without library/", () => {
    const parsed = parseImageReference("ghcr.io/owner/name:tag");
    assert.equal(parsed.registry, "ghcr.io");
    assert.equal(parsed.repository, "owner/name");
    assert.equal(parsed.tag, "tag");
  });

  it("parses a registry with a port", () => {
    const parsed = parseImageReference("registry.example.com:5000/team/app:3");
    assert.equal(parsed.registry, "registry.example.com:5000");
    assert.equal(parsed.repository, "team/app");
    assert.equal(parsed.tag, "3");
  });

  it("recognises docker.io by name", () => {
    const parsed = parseImageReference("docker.io/nginx:1");
    assert.equal(parsed.registry, "docker.io");
    assert.equal(parsed.repository, "library/nginx");
  });

  it("rejects empty and non-string references", () => {
    assert.throws(() => parseImageReference(""), /non-empty/);
    assert.throws(() => parseImageReference(null), /non-empty/);
    assert.throws(() => parseImageReference(42), /non-empty/);
  });

  it("rejects whitespace, '..', and overlong references", () => {
    assert.throws(() => parseImageReference(" nginx"), /whitespace/);
    assert.throws(() => parseImageReference("nginx /tag"), /whitespace/);
    assert.throws(() => parseImageReference("nginx/.."), /\.\./);
    assert.throws(() => parseImageReference("x".repeat(300)), /255/);
  });

  it("rejects URLs and schemes", () => {
    assert.throws(() => parseImageReference("https://nginx"), /scheme/);
    assert.throws(() => parseImageReference("http://nginx:5000/repo"), /scheme/);
    assert.throws(() => parseImageReference("docker://nginx"), /scheme/);
  });

  it("rejects uppercase repositories", () => {
    assert.throws(() => parseImageReference("Nginx"), /repository/);
    assert.throws(() => parseImageReference("docker.io/Nginx"), /repository/);
  });

  it("rejects empty tags, bad digests, and tag-plus-digest", () => {
    assert.throws(() => parseImageReference("nginx:"), /empty tag/);
    assert.throws(() => parseImageReference(`nginx@sha256:short`), /digest/);
    assert.throws(
      () => parseImageReference(`nginx:1@${DIGEST}`),
      /both a tag and a digest/,
    );
  });
});

describe("resolveDigest (fake fetch)", () => {
  it("returns a pinned image without any network call", async () => {
    const { fetch } = fakeFetch({ status: 200 });
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest(`nginx@${DIGEST}`, { fetch });
    assert.equal(result.ok, true);
    assert.equal(result.digest, DIGEST);
    assert.equal(result.pinned, `docker.io/library/nginx@${DIGEST}`);
  });

  it("uses the Docker-Content-Digest header when present", async () => {
    const { fetch, calls } = fakeFetch({
      status: 200,
      headers: { "docker-content-digest": DIGEST },
    });
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("nginx", { fetch });
    assert.equal(result.ok, true);
    assert.equal(result.digest, DIGEST);
    assert.equal(result.pinned, `docker.io/library/nginx@${DIGEST}`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://registry-1.docker.io/v2/library/nginx/manifests/latest");
    assert.match(calls[0].headers.accept, /vnd.oci.image.index/);
  });

  it("computes the digest from the body when the header is absent", async () => {
    const body = manifestBody();
    const expected = bodyDigest(body);
    const { fetch } = fakeFetch({ status: 200, body });
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("nginx", { fetch });
    assert.equal(result.ok, true);
    assert.equal(result.digest, expected);
    assert.equal(result.pinned, `docker.io/library/nginx@${expected}`);
  });

  it("pins the index/list digest from the header", async () => {
    const { fetch } = fakeFetch({
      status: 200,
      headers: {
        "docker-content-digest": DIGEST,
        "content-type": "application/vnd.oci.image.index.v1+json",
      },
    });
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("nginx", { fetch });
    assert.equal(result.ok, true);
    assert.equal(result.digest, DIGEST);
    assert.equal(result.pinned, `docker.io/library/nginx@${DIGEST}`);
  });

  it("runs the bearer token flow and retries once", async () => {
    const challenge =
      'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"';
    const { fetch, calls } = fakeFetch(sequence([
      { status: 401, headers: { "www-authenticate": challenge } },
      { status: 200, body: JSON.stringify({ token: "fake-token" }) },
      { status: 200, headers: { "docker-content-digest": DIGEST } },
    ]));
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("nginx", { fetch });
    assert.equal(result.ok, true);
    assert.equal(result.digest, DIGEST);
    assert.equal(calls.length, 3);
    const tokenUrl = new URL(calls[1].url);
    assert.equal(tokenUrl.hostname, "auth.docker.io");
    assert.equal(tokenUrl.protocol, "https:");
    assert.equal(tokenUrl.searchParams.get("service"), "registry.docker.io");
    assert.equal(tokenUrl.searchParams.get("scope"), "repository:library/nginx:pull");
    assert.equal(calls[2].headers.authorization, "Bearer fake-token");
  });

  it("refuses a registry that is not on the allowlist", async () => {
    const { fetch, calls } = fakeFetch({ status: 200 });
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("evil.example.io/app:tag", { fetch });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unsupported_registry");
    assert.equal(calls.length, 0);
  });

  it("refuses a bearer realm that is not the fixed host", async () => {
    const { fetch, calls } = fakeFetch(sequence([
      { status: 401, headers: { "www-authenticate": 'Bearer realm="https://evil.example/token"' } },
    ]));
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("nginx", { fetch });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "auth_realm_not_allowed");
    assert.equal(calls.length, 1);
  });

  it("refuses a redirect to a private address", async () => {
    const { fetch, calls } = fakeFetch({
      status: 302,
      headers: { location: "https://127.0.0.1/v2/library/nginx/manifests/latest" },
    });
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("nginx", { fetch });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "redirect_refused");
    assert.equal(result.detail, "address_not_public");
    assert.equal(calls.length, 1);
  });

  it("refuses an oversize body", async () => {
    const { fetch } = fakeFetch({
      status: 200,
      body: "x".repeat(5 * 1024 * 1024),
    });
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("nginx", { fetch });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "body_too_large");
  });

  it("times out when the fetch never settles", async () => {
    let release;
    const never = new Promise((resolve) => { release = resolve; });
    const { fetch } = fakeFetch(() => never);
    const registry = createRegistry({ fetch, timeoutMs: 50 });
    const result = await registry.resolveDigest("nginx", { fetch, timeoutMs: 50 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "fetch_failed");
    release();
  });

  it("refuses a malformed content digest header", async () => {
    const { fetch } = fakeFetch({ status: 200, headers: { "docker-content-digest": "not-a-digest" } });
    const registry = createRegistry({ fetch });
    const result = await registry.resolveDigest("nginx", { fetch });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_digest");
  });

  it("refuses hostile tag strings before any network call", async () => {
    const { fetch, calls } = fakeFetch({ status: 200 });
    const registry = createRegistry({ fetch });
    for (const ref of ["nginx; rm -rf /", "../../etc/passwd", "http://evil/x", " nginx "]) {
      const result = await registry.resolveDigest(ref, { fetch });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_reference");
    }
    assert.equal(calls.length, 0);
  });

  it("limits resolutions to 20 per user per minute", async () => {
    let nowValue = 1000000;
    const { fetch, calls } = fakeFetch({ status: 200, headers: { "docker-content-digest": DIGEST } });
    const registry = createRegistry({ fetch, now: () => nowValue });
    for (let i = 0; i < 20; i += 1) {
      const result = await registry.resolveDigest(`app${i}:tag`, { fetch });
      assert.equal(result.ok, true);
    }
    assert.equal(calls.length, 20);
    const result = await registry.resolveDigest("app21:tag", { fetch });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "rate_limited");
    assert.equal(calls.length, 20);
  });

  it("caches a resolution for five minutes", async () => {
    let nowValue = 1000000;
    const { fetch, calls } = fakeFetch({ status: 200, headers: { "docker-content-digest": DIGEST } });
    const registry = createRegistry({ fetch, now: () => nowValue });
    const first = await registry.resolveDigest("nginx", { fetch });
    assert.equal(first.ok, true);
    const second = await registry.resolveDigest("nginx", { fetch });
    assert.equal(second.ok, true);
    assert.equal(calls.length, 1);

    nowValue += 300001; // past the 5-minute TTL
    const third = await registry.resolveDigest("nginx", { fetch });
    assert.equal(third.ok, true);
    assert.equal(calls.length, 2);
  });

  it("returns a cached result without re-validating", async () => {
    let nowValue = 1000000;
    let fetches = 0;
    const fetch = async () => {
      fetches += 1;
      return { status: 200, headers: { "docker-content-digest": DIGEST } };
    };
    const { fetch: request, calls } = fakeFetch(fetch);
    const registry = createRegistry({ fetch: request, now: () => nowValue });
    await registry.resolveDigest("nginx", { fetch: request });
    await registry.resolveDigest("nginx", { fetch: request });
    assert.equal(fetches, 1);
    assert.equal(calls.length, 1);
  });
});

if (process.env.ROS_LIVE_REGISTRY === "1") {
  describe("resolveDigest live (ROS_LIVE_REGISTRY=1)", () => {
    it("resolves a small real image from Docker Hub", async () => {
      const registry = createRegistry();
      const result = await registry.resolveDigest("hello-world:latest");
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.match(result.digest, /^sha256:[a-f0-9]{64}$/);
      assert.equal(
        result.pinned,
        `docker.io/library/hello-world@${result.digest.slice(7)}`,
      );
    });
  });
}
