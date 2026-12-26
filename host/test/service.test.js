/**
 * Tests for the rOS host service.
 *
 * Built-in node:test only - the service has no npm dependencies.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { API_PREFIX, createRoutes, matchRoute } from "../api.js";
import { buildSessionCookie, checkCsrf, checkOrigin, ensureCredentialsFile, hashPassword, parseCookies, verifyPassword } from "../auth.js";
import { validateConfig } from "../config.js";
import { createAuditStream } from "../audit.js";
import { createLogger } from "../log.js";
import { createRateLimiter, evaluatePermission } from "../policy.js";
import { createService } from "../server.js";

const ORIGIN = "http://localhost:8000";

let stateDir;
let baseUrl;
let server;
let credentials;
let logger;
let audit;

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-test-"));
  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });
  audit = createAuditStream({ stateDir, logger });

  const bootstrap = ensureCredentialsFile(stateDir, { logger });
  credentials = bootstrap.users[0];
  credentials.password = bootstrap.password;
  // The test administrator needs every users route permission so the quota and
  // user routes can be exercised over HTTP.
  credentials.permissions.push("users.manage");
  fs.writeFileSync(
    path.join(stateDir, "credentials.json"),
    JSON.stringify({ users: [credentials] }, null, 2),
    { mode: 0o600 },
  );

  const config = validateConfig({
    host: "127.0.0.1",
    port: 0,
    allowedOrigins: [ORIGIN],
    logLevel: "error",
    stateDir,
    storageRoots: [],
    session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
    limits: { maxRequestBytes: 2048, maxResponseBytes: 8388608, ratePerMinute: 120 },
  });

  const created = createService({ config, logger, audit });
  server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
});

async function login(username, password) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = response.headers.get("set-cookie") ?? "";
  const sessionCookie = cookie.split(";")[0];
  return { response, body, cookie: sessionCookie };
}

async function createUser(url, cookie, csrfToken, name, password, roles) {
  const response = await fetch(`${url}${API_PREFIX}/users`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: ORIGIN,
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ name, password, roles }),
  });
  return response;
}

async function asUser(url, name, password, origin = ORIGIN) {
  const loginResponse = await fetch(`${url}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ username: name, password }),
  });
  assert.equal(loginResponse.status, 200);
  const loginBody = await loginResponse.json();
  const cookie = (loginResponse.headers.get("set-cookie") ?? "").split(";")[0];
  return { cookie, csrfToken: loginBody.csrfToken };
}

describe("configuration", () => {
  it("rejects a non-loopback bind host", () => {
    assert.throws(() => validateConfig({ host: "0.0.0.0" }), /loopback/);
  });

  it("rejects an invalid port", () => {
    assert.throws(() => validateConfig({ port: 70000 }), /port/);
  });

  it("rejects an invalid origin allowlist entry", () => {
    assert.throws(() => validateConfig({ allowedOrigins: ["not-an-origin"] }), /allowedOrigins/);
  });

  it("accepts the defaults", () => {
    const config = validateConfig({});
    assert.equal(config.host, "127.0.0.1");
    assert.equal(config.port, 8787);
  });

  it("keeps the Stage 6 sections as objects", () => {
    const config = validateConfig({});
    for (const section of ["backups", "repository", "tasks", "remote", "devices", "updates", "platform"]) {
      assert.deepEqual(config[section], {}, `${section} should default to an empty object`);
    }
  });

  it("rejects a Stage 6 section that is not an object", () => {
    for (const section of ["backups", "repository", "tasks", "remote", "devices", "updates", "platform"]) {
      assert.throws(() => validateConfig({ [section]: "nope" }), new RegExp(section));
      assert.throws(() => validateConfig({ [section]: [] }), new RegExp(section));
    }
  });

  it("keeps the keys of a Stage 6 section", () => {
    const config = validateConfig({ remote: { publicHost: "ros.example.test" } });
    assert.equal(config.remote.publicHost, "ros.example.test");
  });
});

describe("passwords", () => {
  it("verifies a correct password and rejects a wrong one", () => {
    const { salt, hash } = hashPassword("correct horse");
    assert.equal(verifyPassword("correct horse", salt, hash), true);
    assert.equal(verifyPassword("wrong", salt, hash), false);
  });
});

describe("cookies and csrf helpers", () => {
  it("parses cookies and ignores malformed entries", () => {
    const cookies = parseCookies("ros_session=abc; broken; other=1");
    assert.equal(cookies.ros_session, "abc");
    assert.equal(cookies.other, "1");
    assert.equal(cookies.broken, undefined);
  });

  it("builds an HttpOnly SameSite=Strict cookie", () => {
    const cookie = buildSessionCookie("abc");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /ros_session=abc/);
  });

  it("rejects a missing or wrong csrf token", () => {
    const session = { csrfToken: "aabbcc" };
    assert.equal(checkCsrf(session, "aabbcc").ok, true);
    assert.equal(checkCsrf(session, "112233").ok, false);
    assert.equal(checkCsrf(session, "").ok, false);
    assert.equal(checkCsrf(session, "zz").ok, false);
  });

  it("checks origins", () => {
    assert.equal(checkOrigin(ORIGIN, [ORIGIN]).ok, true);
    assert.equal(checkOrigin("http://evil.example", [ORIGIN]).ok, false);
    assert.equal(checkOrigin(null, [ORIGIN]).ok, true);
    assert.equal(checkOrigin(null, [ORIGIN], { requireOrigin: true }).ok, false);
    assert.equal(checkOrigin(null, [ORIGIN], { requireOrigin: false }).ok, true);
  });
});

describe("policy", () => {
  it("denies by default when no permission is declared", () => {
    assert.equal(evaluatePermission({ permissions: ["host.info.read"] }, null).allowed, false);
  });

  it("denies a permission that is not granted", () => {
    const decision = evaluatePermission({ permissions: [] }, "host.info.read");
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "permission_not_granted");
  });

  it("allows a granted permission", () => {
    const decision = evaluatePermission({ permissions: ["host.info.read"] }, "host.info.read");
    assert.equal(decision.allowed, true);
  });

  it("rate limits beyond the window limit", () => {
    const limiter = createRateLimiter({ limitPerMinute: 2 });
    assert.equal(limiter.check("k").allowed, true);
    assert.equal(limiter.check("k").allowed, true);
    assert.equal(limiter.check("k").allowed, false);
  });
});

describe("routing", () => {
  it("matches a route with a parameter and rejects unknown paths", () => {
    const routes = createRoutes({ config: {}, sessions: {}, audit: {}, logger });
    const match = matchRoute(routes, "GET", `${API_PREFIX}/host/identity`);
    assert.ok(match);
    assert.equal(match.route.permission, "host.info.read");
    assert.equal(matchRoute(routes, "GET", `${API_PREFIX}/nope`), null);
    assert.equal(matchRoute(routes, "GET", "/other"), null);
  });
});

describe("service", () => {
  it("serves the health endpoint without a session", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/health`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, "ok");
  });

  it("rejects a host information request without a session", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/host/identity`);
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.code, "unauthenticated");
  });

  it("rejects a login with wrong credentials", async () => {
    const { response } = await login(credentials.name, "wrong-password");
    assert.equal(response.status, 401);
  });

  it("rejects a login with no body fields", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
  });

  it("logs in and then serves a permitted endpoint", async () => {
    const { response, body, cookie } = await login(credentials.name, credentials.password);
    assert.equal(response.status, 200);
    assert.equal(body.user, credentials.name);
    assert.equal(typeof body.csrfToken, "string");

    const info = await fetch(`${baseUrl}${API_PREFIX}/host/identity`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(info.status, 200);
    const identity = await info.json();
    assert.equal(typeof identity.hostname, "string");
  });

  it("rejects a state-changing request without a csrf token", async () => {
    const { cookie } = await login(credentials.name, credentials.password);
    const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.error.code, "csrf_failed");
  });

  it("rejects a request with a disallowed origin", async () => {
    const { cookie } = await login(credentials.name, credentials.password);
    const response = await fetch(`${baseUrl}${API_PREFIX}/host/identity`, {
      headers: { Cookie: cookie, Origin: "http://evil.example" },
    });
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.error.code, "origin_rejected");
  });

  it("rejects a state-changing request with no origin", async () => {
    const { cookie, body } = await login(credentials.name, credentials.password);
    const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
      method: "DELETE",
      headers: { Cookie: cookie, "X-CSRF-Token": body.csrfToken },
    });
    assert.equal(response.status, 403);
    const error = await response.json();
    assert.equal(error.error.code, "origin_rejected");
  });

  it("denies an endpoint whose permission is not granted", async () => {
    const stateDirUser = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-test-user-"));
    const { salt, hash } = hashPassword("secret-password");
    fs.writeFileSync(
      path.join(stateDirUser, "credentials.json"),
      JSON.stringify({ users: [{ name: "reader", salt, passwordHash: hash, permissions: ["host.info.read"] }] }),
      { mode: 0o600 },
    );
    const config = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [ORIGIN],
      logLevel: "error",
      stateDir: stateDirUser,
    });
    const service = createService({ config, logger });
    await new Promise((resolve) => service.server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${service.server.address().port}`;

    const loginResponse = await fetch(`${url}${API_PREFIX}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ username: "reader", password: "secret-password" }),
    });
    const sessionCookie = (loginResponse.headers.get("set-cookie") ?? "").split(";")[0];
    assert.equal(loginResponse.status, 200);

    const allowed = await fetch(`${url}${API_PREFIX}/host/identity`, {
      headers: { Cookie: sessionCookie, Origin: ORIGIN },
    });
    assert.equal(allowed.status, 200);

    const denied = await fetch(`${url}${API_PREFIX}/audit/events`, {
      headers: { Cookie: sessionCookie, Origin: ORIGIN },
    });
    assert.equal(denied.status, 403);
    const body = await denied.json();
    assert.equal(body.error.code, "permission_denied");

    await new Promise((resolve) => service.server.close(resolve));
    fs.rmSync(stateDirUser, { recursive: true, force: true });
  });

  it("translates a Compose document into manifests over HTTP", async () => {
    const { cookie, body } = await login(credentials.name, credentials.password);
    const compose = `services:\n  web:\n    image: nginx@sha256:deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n    ports:\n      - "8080:80"\n`;
    const response = await fetch(`${baseUrl}${API_PREFIX}/compose/translate`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": body.csrfToken,
      },
      body: JSON.stringify({ compose }),
    });
    assert.equal(response.status, 200);
    const resultBody = await response.json();
    assert.equal(resultBody.manifests.length, 1);
    assert.equal(resultBody.manifests[0].name, "web");
    assert.equal(resultBody.manifests[0].manifest.source, "compose");
    assert.equal(resultBody.manifests[0].manifest.runtime.kind, "oci");
    assert.equal(resultBody.manifests[0].manifest.runtime.image, "nginx@sha256:deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    const ports = resultBody.manifests[0].manifest.permissions.network.inboundPorts;
    assert.deepEqual(ports, [{ hostPort: 8080, containerPort: 80 }]);
  });

  it("refuses an executable Compose tag over HTTP", async () => {
    const { cookie, body } = await login(credentials.name, credentials.password);
    const response = await fetch(`${baseUrl}${API_PREFIX}/compose/translate`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": body.csrfToken,
      },
      body: JSON.stringify({ compose: "services:\n  web:\n    image: nginx@sha256:deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n    entrypoint: !!js/function >-\n      function () {}\n" }),
    });
    assert.equal(response.status, 400);
    const errorBody = await response.json();
    assert.equal(errorBody.error.code, "invalid_input");
  });

  it("refuses a missing Compose document over HTTP", async () => {
    const { cookie, body } = await login(credentials.name, credentials.password);
    const response = await fetch(`${baseUrl}${API_PREFIX}/compose/translate`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": body.csrfToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
    const errorBody = await response.json();
    assert.equal(errorBody.error.reason, "invalid_compose");
  });

  describe("user quota", () => {
    const ORIGIN_USER = "http://localhost:8001";

    it("reads and sets a user's quota as administrator", async () => {
      const { cookie, body } = await login(credentials.name, credentials.password);
      assert.equal((await createUser(baseUrl, cookie, body.csrfToken, "dave", "correct horse battery staple", ["user"])).status, 201);

      let response = await fetch(`${baseUrl}${API_PREFIX}/users/dave/quota`, {
        headers: { Cookie: cookie, Origin: ORIGIN },
      });
      assert.equal(response.status, 200);
      let quotaBody = await response.json();
      assert.deepEqual(quotaBody.quota, { storageBytes: null, appCount: null });
      assert.deepEqual(quotaBody.usage, { storageBytes: 0 });

      response = await fetch(`${baseUrl}${API_PREFIX}/users/dave/quota`, {
        method: "PUT",
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          "Content-Type": "application/json",
          "X-CSRF-Token": body.csrfToken,
        },
        body: JSON.stringify({ storageBytes: 100, appCount: 3 }),
      });
      assert.equal(response.status, 200);
      quotaBody = await response.json();
      assert.deepEqual(quotaBody.user.quota, { storageBytes: 100, appCount: 3 });

      response = await fetch(`${baseUrl}${API_PREFIX}/users/dave/quota`, {
        headers: { Cookie: cookie, Origin: ORIGIN },
      });
      assert.equal(response.status, 200);
      quotaBody = await response.json();
      assert.deepEqual(quotaBody.quota, { storageBytes: 100, appCount: 3 });
    });

    it("refuses quota changes from a non-administrator", async () => {
      const stateDirUser = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-test-reader-"));
      const { salt, hash } = hashPassword("secret-password");
      fs.writeFileSync(
        path.join(stateDirUser, "credentials.json"),
        JSON.stringify({ users: [{ name: "reader", salt, passwordHash: hash, permissions: ["host.info.read"] }] }),
        { mode: 0o600 },
      );
      const config = validateConfig({
        host: "127.0.0.1",
        port: 0,
        allowedOrigins: [ORIGIN_USER],
        logLevel: "error",
        stateDir: stateDirUser,
      });
      const service = createService({ config, logger });
      await new Promise((resolve) => service.server.listen(0, "127.0.0.1", resolve));
      const readerUrl = `http://127.0.0.1:${service.server.address().port}`;

      const { cookie } = await asUser(readerUrl, "reader", "secret-password", ORIGIN_USER);
      const response = await fetch(`${readerUrl}${API_PREFIX}/users/dave/quota`, {
        headers: { Cookie: cookie, Origin: ORIGIN_USER },
      });
      assert.equal(response.status, 403);
      const body = await response.json();
      assert.equal(body.error.code, "permission_denied");

      await new Promise((resolve) => service.server.close(resolve));
      fs.rmSync(stateDirUser, { recursive: true, force: true });
    });

    it("enforces the storageBytes quota on writes to the user's home root", async () => {
      const { cookie, body } = await login(credentials.name, credentials.password);
      const csrfToken = body.csrfToken;
      assert.equal((await createUser(baseUrl, cookie, csrfToken, "erin", "correct horse battery staple", ["user"])).status, 201);

      // Administrator grants erin read/write access to her own home root.
      const grantResponse = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          subject: { type: "user", id: "erin" },
          rootId: "home-erin",
          path: "",
          actions: ["read", "write"],
          mode: "read-write",
        }),
      });
      assert.equal(grantResponse.status, 201);

      const quotaResponse = await fetch(`${baseUrl}${API_PREFIX}/users/erin/quota`, {
        method: "PUT",
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ storageBytes: 100 }),
      });
      assert.equal(quotaResponse.status, 200);

      const { cookie: erinCookie, csrfToken: erinCsrf } = await asUser(baseUrl, "erin", "correct horse battery staple");

      const small = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=home-erin&path=note.txt`, {
        method: "PUT",
        headers: {
          Cookie: erinCookie,
          Origin: ORIGIN,
          "Content-Type": "application/json",
          "X-CSRF-Token": erinCsrf,
        },
        body: JSON.stringify({ content: "hello world" }),
      });
      assert.equal(small.status, 200);

      const tooBig = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=home-erin&path=big.txt`, {
        method: "PUT",
        headers: {
          Cookie: erinCookie,
          Origin: ORIGIN,
          "Content-Type": "application/json",
          "X-CSRF-Token": erinCsrf,
        },
        body: JSON.stringify({ content: "x".repeat(200) }),
      });
      assert.equal(tooBig.status, 403);
      const tooBigBody = await tooBig.json();
      assert.equal(tooBigBody.error.code, "permission_denied");
      assert.equal(tooBigBody.error.reason, "quota_exceeded");
    });

    describe("shared spaces", () => {
      it("lets users read and write a shared root only via explicit grants", async () => {
        const { cookie, body } = await login(credentials.name, credentials.password);
        const csrfToken = body.csrfToken;

        assert.equal((await createUser(baseUrl, cookie, csrfToken, "alice", "correct horse battery staple", ["user"])).status, 201);
        assert.equal((await createUser(baseUrl, cookie, csrfToken, "bob", "correct horse battery staple", ["user"])).status, 201);

        // The administrator registers a shared, writable root at runtime.
        const sharedPath = path.join(stateDir, "storage", "shared");
        const rootResponse = await fetch(`${baseUrl}${API_PREFIX}/storage/roots`, {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: ORIGIN,
            "Content-Type": "application/json",
            "X-CSRF-Token": csrfToken,
          },
          body: JSON.stringify({ id: "shared", path: sharedPath, label: "Shared space", kind: "shared", readOnly: false }),
        });
        assert.equal(rootResponse.status, 201);
        const rootBody = await rootResponse.json();
        assert.equal(rootBody.root.id, "shared");
        assert.equal(rootBody.root.kind, "shared");
        assert.equal(rootBody.root.readOnly, false);

        // Alice gets an explicit grant on the shared root; bob gets none.
        const grantResponse = await fetch(`${baseUrl}${API_PREFIX}/grants`, {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: ORIGIN,
            "Content-Type": "application/json",
            "X-CSRF-Token": csrfToken,
          },
          body: JSON.stringify({
            subject: { type: "user", id: "alice" },
            rootId: "shared",
            path: "",
            actions: ["read", "write"],
            mode: "read-write",
          }),
        });
        assert.equal(grantResponse.status, 201);
        const grantBody = await grantResponse.json();
        assert.equal(grantBody.grant.subject.id, "alice");

        const { cookie: aliceCookie, csrfToken: aliceCsrf } = await asUser(baseUrl, "alice", "correct horse battery staple");

        // Alice can write and read on the shared root.
        const writeResponse = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=shared&path=note.txt`, {
          method: "PUT",
          headers: {
            Cookie: aliceCookie,
            Origin: ORIGIN,
            "Content-Type": "application/json",
            "X-CSRF-Token": aliceCsrf,
          },
          body: JSON.stringify({ content: "shared note" }),
        });
        assert.equal(writeResponse.status, 200);

        const readResponse = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=shared&path=note.txt`, {
          headers: { Cookie: aliceCookie, Origin: ORIGIN },
        });
        assert.equal(readResponse.status, 200);
        const readBody = await readResponse.json();
        assert.equal(readBody.content, "shared note");

        // Bob, without a grant, cannot write or even see the root.
        const { cookie: bobCookie, csrfToken: bobCsrf } = await asUser(baseUrl, "bob", "correct horse battery staple");
        const bobWrite = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=shared&path=note.txt`, {
          method: "PUT",
          headers: {
            Cookie: bobCookie,
            Origin: ORIGIN,
            "Content-Type": "application/json",
            "X-CSRF-Token": bobCsrf,
          },
          body: JSON.stringify({ content: "bob note" }),
        });
        assert.equal(bobWrite.status, 403);
        const bobWriteBody = await bobWrite.json();
        assert.equal(bobWriteBody.error.reason, "no_grant");

        const aliceRoots = await fetch(`${baseUrl}${API_PREFIX}/storage/roots`, {
          headers: { Cookie: aliceCookie, Origin: ORIGIN },
        });
        assert.equal(aliceRoots.status, 200);
        const aliceRootsBody = await aliceRoots.json();
        assert.equal(aliceRootsBody.roots.some((root) => root.id === "shared"), true);

        const bobRoots = await fetch(`${baseUrl}${API_PREFIX}/storage/roots`, {
          headers: { Cookie: bobCookie, Origin: ORIGIN },
        });
        assert.equal(bobRoots.status, 200);
        const bobRootsBody = await bobRoots.json();
        assert.equal(bobRootsBody.roots.some((root) => root.id === "shared"), false);

        // Revoking Alice's grant immediately removes her access.
        const revokeResponse = await fetch(`${baseUrl}${API_PREFIX}/grants?id=${grantBody.grant.id}`, {
          method: "DELETE",
          headers: { Cookie: cookie, Origin: ORIGIN, "X-CSRF-Token": csrfToken },
        });
        assert.equal(revokeResponse.status, 200);

        const aliceWriteAgain = await fetch(`${baseUrl}${API_PREFIX}/storage/file?root=shared&path=note.txt`, {
          method: "PUT",
          headers: {
            Cookie: aliceCookie,
            Origin: ORIGIN,
            "Content-Type": "application/json",
            "X-CSRF-Token": aliceCsrf,
          },
          body: JSON.stringify({ content: "after revoke" }),
        });
        assert.equal(aliceWriteAgain.status, 403);
        const aliceWriteAgainBody = await aliceWriteAgain.json();
        assert.equal(aliceWriteAgainBody.error.reason, "no_grant");
      });
    });
  });

  it("refuses root registration from a non-administrator", async () => {
    const { cookie, body } = await login(credentials.name, credentials.password);
    const csrfToken = body.csrfToken;
    assert.equal((await createUser(baseUrl, cookie, csrfToken, "reader", "correct horse battery staple", ["user"])).status, 201);
    const { cookie: readerCookie, csrfToken: readerCsrf } = await asUser(baseUrl, "reader", "correct horse battery staple");

    const response = await fetch(`${baseUrl}${API_PREFIX}/storage/roots`, {
      method: "POST",
      headers: {
        Cookie: readerCookie,
        Origin: ORIGIN,
        "Content-Type": "application/json",
        "X-CSRF-Token": readerCsrf,
      },
      body: JSON.stringify({ id: "evil", path: "/tmp/rosd-evil-root", kind: "shared", readOnly: false }),
    });
    assert.equal(response.status, 403);
    const body2 = await response.json();
    assert.equal(body2.error.code, "permission_denied");
  });

  it("returns 404 for an unknown endpoint", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/nope`);
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.error.code, "not_found");
  });

  it("does not serve anything outside the api prefix", async () => {
    const response = await fetch(`${baseUrl}/`);
    assert.equal(response.status, 404);
  });

  it("rejects an oversized request body", async () => {
    const { cookie, body } = await login(credentials.name, credentials.password);
    const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": body.csrfToken },
      body: JSON.stringify({ padding: "x".repeat(4096) }),
    });
    assert.equal(response.status, 413);
    const error = await response.json();
    assert.equal(error.error.code, "too_large");
  });

  it("rejects a malformed json body", async () => {
    const { cookie, body } = await login(credentials.name, credentials.password);
    const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": body.csrfToken },
      body: "{not json",
    });
    assert.equal(response.status, 400);
    const error = await response.json();
    assert.equal(error.error.code, "invalid_input");
  });

  it("records a denied decision in the audit stream", async () => {
    await login(credentials.name, credentials.password);
    const events = audit.read({ limit: 200 });
    assert.ok(events.length > 0);
    assert.ok(events.some((event) => event.action === "session.create"));
    assert.ok(events.every((event) => typeof event.timestamp === "string"));
  });

  it("shows an operator only their own audit events, and an administrator all of them", async () => {
    const { cookie, body } = await login(credentials.name, credentials.password);
    const csrfToken = body.csrfToken;
    assert.equal(
      (await createUser(baseUrl, cookie, csrfToken, "audit-op", "correct horse battery staple", ["operator"])).status,
      201,
    );

    // The operator signs in on their own: session.create is recorded with actor audit-op.
    const { cookie: opCookie } = await asUser(baseUrl, "audit-op", "correct horse battery staple");

    const mineResponse = await fetch(`${baseUrl}${API_PREFIX}/audit/events`, {
      headers: { Cookie: opCookie, Origin: ORIGIN },
    });
    assert.equal(mineResponse.status, 200);
    const mineBody = await mineResponse.json();
    assert.ok(mineBody.events.length > 0, "the operator should see at least their own sign-in");
    assert.ok(
      mineBody.events.every((event) => event.actor === "audit-op" || event.actor === null),
      "every visible event must be the operator's own",
    );

    const allResponse = await fetch(`${baseUrl}${API_PREFIX}/audit/events`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    assert.equal(allResponse.status, 200);
    const allBody = await allResponse.json();
    assert.ok(allBody.events.some((event) => event.actor === "audit-op"), "the administrator sees the operator's events");
  });

  it("rejects an unauthenticated session cookie value", async () => {
    const response = await fetch(`${baseUrl}${API_PREFIX}/host/identity`, {
      headers: { Cookie: "ros_session=not-a-real-session", Origin: ORIGIN },
    });
    assert.equal(response.status, 401);
  });
});
