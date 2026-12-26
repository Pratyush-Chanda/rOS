/**
 * End-to-end HTTP tests for the Compose import API (R3.9).
 *
 * POST /api/v1/apps/import/preview and POST /api/v1/apps/import/commit are
 * exercised as a non-admin user over the real server stack: session auth, CSRF,
 * origin checks, rate limiting, permission checks, the registry resolver, and
 * the application manager all run for real. The registry is backed by a fake
 * fetch so no network is used.
 *
 * Built-in node:test only - the service has no npm dependencies.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { after, before, describe, it } from "node:test";

import { API_PREFIX } from "../api.js";
import { ensureCredentialsFile, hashPassword } from "../auth.js";
import { validateConfig } from "../config.js";
import { createAuditStream } from "../audit.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";

const ORIGIN = "http://localhost:8000";

const DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const PINNED = `docker.io/library/nginx@${DIGEST}`;

const composePinned = `services:
  web:
    image: nginx@${DIGEST}
    ports:
      - "8080:80"
`;

const composePinnedAlt = `services:
  web-alt:
    image: nginx@${DIGEST}
    ports:
      - "8085:80"
`;

const composeTag = `services:
  web:
    image: nginx
    ports:
      - "8081:80"
`;

const composeBlocked = `services:
  web:
    image: nginx@${DIGEST}
    ports:
      - "8082:80"
  db:
    image: nginx@${DIGEST}
    privileged: true
`;

const composeOther = `services:
  other:
    image: nginx@${DIGEST}
    ports:
      - "8084:80"
`;

const composeBadRegistry = `services:
  web:
    image: evil.example/bad:1.0
    ports:
      - "8083:80"
`;

let stateDir;
let serviceNow;
let registryCalls;
let server;
let baseUrl;
let adminCookie;
let aliceCookie;
let aliceCsrf;
let bobCookie;
let bobCsrf;

// The permissions of the "user" role, so a record written straight into the
// credentials file carries the same permissions a session would be created with.
const USER_PERMISSIONS = [
  "host.info.read",
  "storage.read",
  "storage.list",
  "storage.write",
  "grants.read",
  "apps.read",
  "apps.manage",
  "apps.launch",
];

function discardStream() {
  return new Writable({ write(_chunk, _encoding, callback) { callback(); } });
}

function fakeFetch(handlers) {
  const calls = [];
  async function fetch(url, options = {}) {
    const record = { url: String(url), headers: options.headers ?? {} };
    calls.push(record);
    for (const handler of handlers) {
      const match = handler(record);
      if (match) return match;
    }
    return {
      status: 404,
      headers: { get: () => null },
      text: async () => JSON.stringify({ error: "no handler for " + record.url }),
    };
  }
  return { fetch, calls };
}

function registryHandlers() {
  return [
    (record) => {
      if (record.url === `https://registry-1.docker.io/v2/library/nginx/manifests/latest`) {
        return {
          status: 200,
          headers: { get: (name) => (name === "docker-content-digest" ? DIGEST : null) },
          text: async () => "{}",
        };
      }
      return null;
    },
  ];
}

function ociAdapter() {
  return {
    kind: "oci",
    isolation: {
      boundary: "container",
      description: "test-only oci boundary",
      enforced: true,
    },
    enforces: () => true,
    create: async (app) => ({
      ok: true,
      image: app.manifest.runtime.image,
      digest: app.manifest.runtime.image,
    }),
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    status: async () => ({ ok: true, state: "installed" }),
    health: async () => ({ ok: true, status: "passing" }),
    remove: async () => ({ ok: true }),
  };
}

function buildConfig(dir) {
  return validateConfig({
    host: "127.0.0.1",
    port: 0,
    allowedOrigins: [ORIGIN],
    logLevel: "error",
    stateDir: dir,
    storageRoots: [],
    session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
    limits: { maxRequestBytes: 2048, maxResponseBytes: 8388608, ratePerMinute: 120 },
  });
}

function writeUsers(dir, users) {
  fs.writeFileSync(path.join(dir, "credentials.json"), JSON.stringify({ users }), { mode: 0o600 });
}

async function login(url, username, password) {
  const response = await fetch(`${url}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { response, body, cookie, csrfToken: body && body.csrfToken };
}

async function startService(dir, { fetch: customFetch = null, now = null, adapters = null } = {}) {
  const logger = createLogger({ level: "error", stream: discardStream() });
  const audit = createAuditStream({ stateDir: dir, logger });
  const bootstrap = ensureCredentialsFile(dir, { logger });
  const admin = bootstrap.users[0];
  admin.password = bootstrap.password;
  admin.permissions.push("users.manage");
  const { salt, hash } = hashPassword("correct horse battery staple");
  writeUsers(dir, [
    admin,
    { name: "alice", salt, passwordHash: hash, roles: ["user"], permissions: USER_PERMISSIONS },
    { name: "bob", salt, passwordHash: hash, roles: ["user"], permissions: USER_PERMISSIONS },
  ]);
  const config = buildConfig(dir);
  const created = createService({
    config,
    logger,
    audit,
    fetch: customFetch,
    now,
    adapters,
  });
  await new Promise((resolve) => created.server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${created.server.address().port}`;
  return { url, service: created, stateDir: dir };
}

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-import-test-"));
  serviceNow = Date.now();
  const { fetch, calls } = fakeFetch(registryHandlers());
  registryCalls = calls;
  const started = await startService(stateDir, {
    fetch,
    now: () => serviceNow,
    adapters: [ociAdapter()],
  });
  server = started.service.server;
  baseUrl = started.url;

  const admin = await login(baseUrl, "admin", bootstrapPassword(stateDir));
  assert.equal(admin.response.status, 200);
  adminCookie = admin.cookie;

  const aliceLogin = await login(baseUrl, "alice", "correct horse battery staple");
  assert.equal(aliceLogin.response.status, 200);
  aliceCookie = aliceLogin.cookie;
  aliceCsrf = aliceLogin.csrfToken;

  const bobLogin = await login(baseUrl, "bob", "correct horse battery staple");
  assert.equal(bobLogin.response.status, 200);
  bobCookie = bobLogin.cookie;
  bobCsrf = bobLogin.csrfToken;
});

function bootstrapPassword(dir) {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
  return raw.users[0].password;
}

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("POST /api/v1/apps/import/preview", () => {
  it("requires a session", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/apps/import/preview`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ compose: composePinned }),
    });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.code, "unauthenticated");
  });

  it("rejects a missing compose document", async () => {
    const response = await postPreview(aliceCookie, {});
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, "invalid_input");
    assert.equal(body.error.reason, "invalid_compose");
  });

  it("rejects a store source (not configured in this stage)", async () => {
    const response = await postPreview(aliceCookie, { store: { source: "github", app: "x" }, compose: composePinned });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.reason, "store_not_configured");
  });

  it("rejects an invalid appId", async () => {
    const response = await postPreview(aliceCookie, { compose: composePinned, appId: "Bad Id" });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.reason, "invalid_app_id");
  });

  it("previews a digest-pinned compose document without touching the registry", async () => {
    const response = await postPreview(aliceCookie, { compose: composePinned });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.badge, "works with changes");
    assert.equal(typeof body.previewId, "string");
    assert.equal(body.previewId.length, 64);
    assert.equal(body.appId, "import");
    assert.match(body.expiresAt, /\d{4}-\d{2}-\d{2}T/);
    assert.equal(body.services.length, 1);
    assert.equal(body.services[0].name, "web");
    assert.equal(body.services[0].status, "changed");
    assert.equal(body.services[0].blocked, false);
    assert.equal(body.services[0].manifest.runtime.kind, "oci");
    // A digest reference is pinned exactly as written: no registry is implied.
    assert.equal(body.services[0].manifest.runtime.image, `nginx@${DIGEST}`);
    assert.deepEqual(body.services[0].resolved, []);
    assert.deepEqual(body.permissionsRequested.network.inboundPorts, [8080]);
    assert.equal(body.permissionsRequested.network.outbound, true);
    assert.deepEqual(body.quota.appCount, { owned: 0, limit: null });
    assert.equal(registryCalls.length, 0, "a pinned image must not call the registry");
  });

  it("resolves a tag to a digest through the registry", async () => {
    const response = await postPreview(aliceCookie, { compose: composeTag });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.badge, "works with changes");
    assert.equal(body.services.length, 1);
    assert.equal(body.services[0].status, "changed");
    assert.equal(body.services[0].manifest.runtime.image, PINNED);
    assert.deepEqual(body.services[0].resolved, [{ from: "nginx", to: PINNED }]);
    assert.equal(body.services[0].notes[0].kind, "image");
    assert.equal(registryCalls.length, 1);
  });

  it("uses the bearer token flow when the registry challenges", async () => {
    const token = "fake-registry-token";
    let challenged = false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-bearer-"));
    const { fetch, calls } = fakeFetch([
      (record) => {
        if (
          record.url === `https://registry-1.docker.io/v2/library/nginx/manifests/latest` &&
          !challenged
        ) {
          challenged = true;
          return {
            status: 401,
            headers: {
              get: (name) =>
                name === "www-authenticate"
                  ? 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"'
                  : null,
            },
            text: async () => "{}",
          };
        }
        if (
          record.url ===
          `https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull`
        ) {
          return {
            status: 200,
            headers: { get: () => "application/json" },
            text: async () => JSON.stringify({ token }),
          };
        }
        if (
          record.url === `https://registry-1.docker.io/v2/library/nginx/manifests/latest` &&
          record.headers.authorization === `Bearer ${token}`
        ) {
          return {
            status: 200,
            headers: { get: (name) => (name === "docker-content-digest" ? DIGEST : null) },
            text: async () => "{}",
          };
        }
        return null;
      },
    ]);
    const started = await startService(dir, { fetch, now: () => Date.now(), adapters: [ociAdapter()] });
    try {
      const loginResponse = await login(started.url, "alice", "correct horse battery staple");
      assert.equal(loginResponse.response.status, 200);
      const response = await postPreview(loginResponse.cookie, { compose: composeTag }, started.url, loginResponse.body.csrfToken);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.services[0].manifest.runtime.image, PINNED);
      assert.deepEqual(body.services[0].resolved, [{ from: "nginx", to: PINNED }]);
      const urls = calls.map((call) => call.url);
      assert.ok(urls.some((url) => url.includes("auth.docker.io/token")), "token endpoint was called");
      assert.ok(
        calls.some(
          (call) =>
            call.url.includes("/manifests/latest") && call.headers.authorization === `Bearer ${token}`,
        ),
        "the manifest request was retried with the bearer token",
      );
    } finally {
      await new Promise((resolve) => started.service.server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a tag from a registry outside the allowlist", async () => {
    const response = await postPreview(aliceCookie, { compose: composeBadRegistry });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.badge, "blocked");
    assert.equal(body.services[0].name, "web");
    assert.equal(body.services[0].status, "blocked");
    assert.equal(body.services[0].manifest, null);
    assert.equal(body.services[0].refusals[0].reason, "image_not_resolvable");
  });

  it("reports per-service refusals with a blocked badge", async () => {
    const response = await postPreview(aliceCookie, { compose: composeBlocked });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.badge, "blocked");
    assert.equal(body.services[0].name, "web");
    assert.equal(body.services[0].blocked, false);
    assert.equal(body.services[0].manifest.runtime.image, `nginx@${DIGEST}`);
    assert.equal(body.services[1].name, "db");
    assert.equal(body.services[1].blocked, true);
    assert.equal(body.services[1].manifest, null);
    assert.equal(body.services[1].refusals[0].reason, "privileged_not_supported");
  });

  it("returns a 256-bit preview id and an expiresAt in the future", async () => {
    const response = await postPreview(aliceCookie, { compose: composePinned });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(/^[0-9a-f]{64}$/.test(body.previewId), true);
    assert.equal(new Date(body.expiresAt) > new Date(), true);
  });

  async function postPreview(cookie, payload, url = baseUrl, csrfToken = null) {
    const headers = { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" };
    if (!csrfToken) {
      csrfToken = cookie === aliceCookie ? aliceCsrf : cookie === bobCookie ? bobCsrf : null;
    }
    if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
    return fetch(`${url}${API_PREFIX}/apps/import/preview`, { method: "POST", headers, body: JSON.stringify(payload) });
  }
});

describe("POST /api/v1/apps/import/commit", () => {
  let previewId;

  before(async () => {
    const response = await postPreview(aliceCookie, { compose: composePinned });
    assert.equal(response.status, 200);
    previewId = (await response.json()).previewId;
  });

  async function postPreview(cookie, payload, url = baseUrl, csrfToken = null) {
    const headers = { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" };
    if (!csrfToken) {
      csrfToken = cookie === aliceCookie ? aliceCsrf : cookie === bobCookie ? bobCsrf : null;
    }
    if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
    return fetch(`${url}${API_PREFIX}/apps/import/preview`, { method: "POST", headers, body: JSON.stringify(payload) });
  }

  async function commit(cookie, payload, url = baseUrl, csrfToken = null) {
    const headers = { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" };
    if (!csrfToken) {
      csrfToken = cookie === aliceCookie ? aliceCsrf : cookie === bobCookie ? bobCsrf : null;
    }
    if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
    return fetch(`${url}${API_PREFIX}/apps/import/commit`, { method: "POST", headers, body: JSON.stringify(payload) });
  }

  it("installs the previewed application", async () => {
    const response = await commit(aliceCookie, { previewId });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.apps.length, 1);
    assert.equal(body.apps[0].id, "web");
    assert.equal(body.apps[0].name, "web");
    assert.equal(body.apps[0].owner, "alice");
    assert.equal(body.apps[0].runtime.kind, "oci");
    assert.equal(body.apps[0].runtime.image, `nginx@${DIGEST}`);
    assert.equal(body.apps[0].state, "installed");
    assert.equal(body.apps[0].source, "compose");
    assert.deepEqual(body.apps[0].allocatedPorts, [8080]);

    const list = await fetch(`${baseUrl}${API_PREFIX}/apps?mine=1`, {
      headers: { Cookie: aliceCookie, Origin: ORIGIN },
    });
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.equal(listBody.apps.length, 1);
    assert.equal(listBody.apps[0].id, "web");
  });

  it("refuses to commit another user's preview", async () => {
    const response = await commit(bobCookie, { previewId });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.error.code, "not_found");
    assert.equal(body.error.reason, "unknown_preview");
  });

  it("refuses an unknown preview id", async () => {
    const response = await commit(aliceCookie, { previewId: "0".repeat(64) });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.error.reason, "unknown_preview");
  });

  it("refuses to commit an already installed application", async () => {
    const response = await commit(aliceCookie, { previewId });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.error.code, "conflict");
    assert.equal(body.error.reason, "already_installed");
  });

  it("refuses to commit a blocked preview", async () => {
    const preview = await postPreview(aliceCookie, { compose: composeBlocked });
    assert.equal(preview.status, 200);
    const blockedPreview = (await preview.json()).previewId;
    const commitResponse = await commit(aliceCookie, { previewId: blockedPreview });
    assert.equal(commitResponse.status, 409);
    const commitBody = await commitResponse.json();
    assert.equal(commitBody.error.reason, "blocked");
  });

  it("records import audit events with the actor", async () => {
    const preview = await postPreview(aliceCookie, { compose: composePinnedAlt });
    assert.equal(preview.status, 200);
    const freshPreviewId = (await preview.json()).previewId;
    const commitResponse = await commit(aliceCookie, { previewId: freshPreviewId });
    assert.equal(commitResponse.status, 201);

    const events = await fetch(`${baseUrl}${API_PREFIX}/audit/events`, {
      headers: { Cookie: adminCookie, Origin: ORIGIN },
    });
    assert.equal(events.status, 200);
    const eventsBody = await events.json();
    const byActor = (actor) => eventsBody.events.filter((event) => event.actor === actor);
    assert.ok(
      byActor("alice").some((event) => event.action === "apps.import.preview"),
      "apps.import.preview is audited with actor alice",
    );
    assert.ok(
      byActor("alice").some((event) => event.action === "apps.import.commit"),
      "apps.import.commit is audited with actor alice",
    );
    assert.ok(
      byActor("alice").some((event) => event.action === "app.install"),
      "the import install is audited as app.install with actor alice",
    );
  });

  it("expires a preview after its TTL", async () => {
    const preview = await postPreview(aliceCookie, { compose: composePinned });
    assert.equal(preview.status, 200);
    const expiredPreviewId = (await preview.json()).previewId;

    serviceNow += 16 * 60 * 1000;
    const commitResponse = await commit(aliceCookie, { previewId: expiredPreviewId });
    assert.equal(commitResponse.status, 404);
    const commitBody = await commitResponse.json();
    assert.equal(commitBody.error.reason, "unknown_preview");
  });

  it("caps previews per user at twenty", async () => {
    for (let i = 0; i < 20; i += 1) {
      const response = await postPreview(bobCookie, { compose: composePinned });
      assert.equal(response.status, 200, `preview ${i} should be accepted`);
    }
    // Bob's 21st preview is refused; alice has her own separate limit.
    const overLimit = await postPreview(bobCookie, { compose: composePinned });
    assert.equal(overLimit.status, 429);
    const overBody = await overLimit.json();
    assert.equal(overBody.error.code, "rate_limited");
    assert.equal(overBody.error.reason, "preview_limit_exceeded");
    const stillFine = await postPreview(aliceCookie, { compose: composePinned });
    assert.equal(stillFine.status, 200);
  });

  it("enforces the app count quota at commit time", async () => {
    const admin = await login(baseUrl, "admin", bootstrapPassword(stateDir));
    assert.equal(admin.response.status, 200);
    await fetch(`${baseUrl}${API_PREFIX}/users/alice/quota`, {
      method: "PUT",
      headers: {
        Cookie: admin.cookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": admin.body.csrfToken,
      },
      body: JSON.stringify({ appCount: 1 }),
    });

    const response = await postPreview(aliceCookie, { compose: composeOther });
    assert.equal(response.status, 200);
    const otherPreviewId = (await response.json()).previewId;

    const commitResponse = await commit(aliceCookie, { previewId: otherPreviewId });
    assert.equal(commitResponse.status, 403);
    const commitBody = await commitResponse.json();
    assert.equal(commitBody.error.code, "permission_denied");
    assert.equal(commitBody.error.reason, "quota_exceeded");
    assert.equal(commitBody.error.detail, "app count limit of 1 reached");
  });

  it("leaves no stack traces or secrets in error responses", async () => {
    // "not: yaml" parses fine as a mapping: an unclosed flow collection is
    // genuinely unreadable YAML and is refused as invalid_compose.
    const response = await postPreview(aliceCookie, { compose: "services: [" });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, "invalid_input");
    assert.equal(body.error.reason, "invalid_compose");
    assert.equal(body.error.stack, undefined);
    assert.equal(JSON.stringify(body).indexOf("stack"), -1);
  });
});
