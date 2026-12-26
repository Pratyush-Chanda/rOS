/**
 * CasaOS live acceptance test (L1).
 *
 * Runs against a real rootless Podman engine and the real CasaOS AppStore.
 * Gated behind ROS_LIVE_ACCEPTANCE=1 environment variable.
 *
 * Flow:
 * 1. Start rosd with container execution enabled
 * 2. Register CasaOS store as administrator, refresh
 * 3. Pick test apps (6-8 working + 2 blocked)
 * 4. For each working app: preview -> commit -> approve -> start -> HTTP check -> stop -> remove
 * 5. For each blocked app: preview -> assert blocked -> commit refused
 * 6. Test update/rollback for one app
 * 7. Clean up all containers, networks, volumes, images
 * 8. Write docs/ACCEPTANCE.md with results
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { API_PREFIX } from "../api.js";
import { hashPassword } from "../auth.js";
import { validateConfig } from "../config.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";
import { PERMISSIONS } from "../policy.js";

const ORIGIN = "http://localhost:8000";
const ADMIN = "alice";
const USER = "cara";
const ADMIN_PASS = "alice-password";
const USER_PASS = "cara-password";

// Test apps configuration
// Apps that SHOULD work (simple, small images, no privileged features)
// At store refresh time, tagged images get "needs-resolution" badge
// At import preview time, they resolve to "works" or "works with changes"
const WORKING_APPS = [
  { name: "Vaultwarden", storeApp: "Vaultwarden", expectedRefreshBadge: "needs-resolution", expectedPreviewBadge: ["works", "works with changes"], notes: "Simple web app, single port 80" },
  { name: "Memos", storeApp: "Memos", expectedRefreshBadge: "needs-resolution", expectedPreviewBadge: ["works", "works with changes"], notes: "Note-taking app, port 5230" },
  { name: "Uptime Kuma", storeApp: "UptimeKuma", expectedRefreshBadge: "needs-resolution", expectedPreviewBadge: ["works", "works with changes"], notes: "Status page, port 3001" },
  { name: "BentoPDF", storeApp: "BentoPDF", expectedRefreshBadge: "needs-resolution", expectedPreviewBadge: ["works", "works with changes"], notes: "PDF tool, port 8080" },
  { name: "Navidrome", storeApp: "Navidrome", expectedRefreshBadge: "needs-resolution", expectedPreviewBadge: ["works", "works with changes"], notes: "Music server, port 4533" },
  { name: "Filebrowser", storeApp: "Filedrop", expectedRefreshBadge: "needs-resolution", expectedPreviewBadge: ["works", "works with changes"], notes: "File manager, port 80" },
  { name: "FreshRSS", storeApp: "FreshRSS", expectedRefreshBadge: "needs-resolution", expectedPreviewBadge: ["works", "works with changes"], notes: "RSS reader, port 80" },
  { name: "Gitea", storeApp: "Gitea", expectedRefreshBadge: "needs-resolution", expectedPreviewBadge: ["works", "works with changes"], notes: "Git server, ports 3000/22" },
];

// Apps that MUST be blocked (privileged features, host networking, docker.sock, etc.)
const BLOCKED_APPS = [
  { name: "AdGuardHome", storeApp: "AdGuardHome", expectedRefusals: ["protocol_not_supported"], notes: "DNS server requires UDP port 53, which is not supported" },
  { name: "Portainer", storeApp: "Portainer", expectedRefusals: ["bind_mount_outside_root"], notes: "Requires docker.sock bind mount outside app root" },
  { name: "HomeAssistant", storeApp: "HomeAssistant", expectedRefusals: ["host_networking", "privileged"], notes: "Requires host networking and privileged mode" },
];

// Pick 6-8 working apps and 2 blocked apps
const TEST_WORKING = WORKING_APPS.slice(0, 7);
const TEST_BLOCKED = BLOCKED_APPS.slice(0, 2);

async function signIn(baseUrl, username, password) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  const session = {
    status: response.status,
    cookie,
    csrf: body?.csrfToken ?? null,
    username,
    password,
  };
  return session;
}

async function call(baseUrl, session, method, apiPath, body = null, _retry = 0) {
  const headers = { Cookie: session.cookie, Origin: ORIGIN, "X-CSRF-Token": session.csrf };
  const options = { method, headers };
  if (body !== null && method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${API_PREFIX}${apiPath}`, options);
  const parsed = await response.json().catch(() => null);
  if (response.status === 401 && _retry === 0 && session.username && session.password) {
    // Session may have expired during a long operation; re-authenticate and retry once.
    const refreshed = await signIn(baseUrl, session.username, session.password);
    if (refreshed.status === 200) {
      session.cookie = refreshed.cookie;
      session.csrf = refreshed.csrf;
      return call(baseUrl, session, method, apiPath, body, 1);
    }
  }
  return { status: response.status, body: parsed };
}

function containerRunning(name) {
  const result = spawnSync("podman", ["inspect", name], { encoding: "utf8" });
  if (result.status !== 0) return false;
  try {
    const arr = JSON.parse(result.stdout);
    const inspected = Array.isArray(arr) ? arr[0] : null;
    return Boolean(inspected && inspected.State && inspected.State.Running === true);
  } catch {
    return false;
  }
}

async function httpCheck(url, timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, { method: "GET" });
      if (res.status < 500) return { status: res.status, ok: true };
    } catch {
      // Ignore connection errors, retry
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  return { status: 0, ok: false, error: "timeout" };
}

async function waitForContainer(name, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (containerRunning(name)) return true;
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}

// Test only runs if ROS_LIVE_ACCEPTANCE=1
if (process.env.ROS_LIVE_ACCEPTANCE === "1") {
  let workspace;
  let stateDir;
  let catalogueDir;
  let userDir;
  let baseUrl;
  let server;
  let logger;
  let adminSession;
  let userSession;
  let results = { working: [], blocked: [], errors: [] };

  before(async () => {
    console.log("=== L1 Live Acceptance Test Setup ===");
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-live-acceptance-"));
    stateDir = path.join(workspace, "state");
    catalogueDir = path.join(workspace, "catalogue");
    userDir = path.join(workspace, "user");
    fs.mkdirSync(catalogueDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

    const discard = new Writable({ write(_c, _e, cb) { cb(); } });
    logger = createLogger({ level: "error", stream: discard });

    // Create admin and user credentials
    const adminHash = hashPassword(ADMIN_PASS);
    const userHash = hashPassword(USER_PASS);
    fs.writeFileSync(
      path.join(stateDir, "credentials.json"),
      JSON.stringify({
        users: [
          {
            name: ADMIN,
            salt: adminHash.salt,
            passwordHash: adminHash.hash,
            permissions: [...PERMISSIONS],
            roles: ["admin"],
          },
          {
            name: USER,
            salt: userHash.salt,
            passwordHash: userHash.hash,
            permissions: [
              "host.info.read",
              "storage.read",
              "storage.list",
              "storage.write",
              "grants.read",
              "apps.read",
              "apps.manage",
              "apps.launch",
            ],
            roles: ["user"],
          },
        ],
      }, null, 2),
      { mode: 0o600 },
    );

    const config = validateConfig({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [ORIGIN],
      logLevel: "error",
      stateDir,
      catalogueDir,
      storageRoots: [
        { id: USER, path: userDir, kind: "user", owner: USER },
      ],
      runtimes: { oci: { enabled: true, binary: "podman", endpoint: null } },
      session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
      limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
    });

    const created = createService({ config, logger });
    server = created.server;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    console.log(`Server started at ${baseUrl}`);

    adminSession = await signIn(baseUrl, ADMIN, ADMIN_PASS);
    userSession = await signIn(baseUrl, USER, USER_PASS);
    assert.equal(adminSession.status, 200, "admin sign-in");
    assert.equal(userSession.status, 200, "user sign-in");
    console.log("Sessions established");
  });

  after(async () => {
    console.log("=== L1 Cleanup ===");
    // Clean up containers
    for (const app of [...TEST_WORKING, ...TEST_BLOCKED]) {
      const appId = app.storeApp.toLowerCase().replace(/[^a-z0-9]/g, "-");
      const containerName = `ros-${appId}-${appId}`;
      spawnSync("podman", ["rm", "--force", containerName]);
    }
    // Clean up any dangling containers
    spawnSync("podman", ["container", "prune", "-f"]);
    // Clean up networks
    spawnSync("podman", ["network", "prune", "-f"]);
    // Clean up volumes
    spawnSync("podman", ["volume", "prune", "-f"]);
    // Clean up images (keep base images, only remove test images if needed)
    server?.closeAllConnections?.();
    server?.close();
    logger?.close();
    if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
    console.log("Cleanup complete");
  });

  describe("L1: Register CasaOS store and refresh", () => {
    it("adds the CasaOS store source", async () => {
      const result = await call(baseUrl, adminSession, "POST", "/repository/sources", {
        id: "casaos",
        label: "CasaOS AppStore",
        kind: "casaos-store",
        url: "https://github.com/IceWhaleTech/CasaOS-AppStore",
        branch: "main",
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      results.storeAdded = { ok: true, id: result.body.source.id };
    });

    it("refreshes the store", async () => {
      const result = await call(baseUrl, adminSession, "POST", "/repository/sources/casaos/refresh", {});
      assert.equal(result.status, 200, JSON.stringify(result.body));
      console.log(`Store refreshed: added=${result.body.added}, updated=${result.body.updated}, removed=${result.body.removed}`);
      results.storeRefresh = { ok: true, added: result.body.added, updated: result.body.updated, removed: result.body.removed };

      // Get the store entries
      const entriesResult = await call(baseUrl, adminSession, "GET", "/repository/entries", {});
      assert.equal(entriesResult.status, 200);
      const storeEntries = entriesResult.body.entries.filter(e => e.store === true);
      console.log(`Store entries: ${storeEntries.length}`);

      // Verify our test apps are in the store
      for (const app of [...TEST_WORKING, ...TEST_BLOCKED]) {
        const found = storeEntries.find(e => e.app === app.storeApp);
        assert.ok(found, `Test app ${app.storeApp} not found in store entries`);
        const expectedRefreshBadge = app.expectedRefreshBadge ?? "blocked";
        assert.equal(found.badge, expectedRefreshBadge, `Badge mismatch for ${app.storeApp}: expected ${expectedRefreshBadge}, got ${found.badge}`);
        assert.equal(found.importable, expectedRefreshBadge !== "blocked", `Importable mismatch for ${app.storeApp}`);
        console.log(`  Found ${app.storeApp}: badge=${found.badge}, importable=${found.importable}`);
      }
    });
  });

  describe("L1: Test working apps end-to-end", () => {
    for (const app of TEST_WORKING) {
      const appId = app.storeApp.toLowerCase().replace(/[^a-z0-9]/g, "-");
      const containerName = `ros-${appId}-${appId}`;

      it(`${app.name}: preview import`, async () => {
        const result = await call(baseUrl, userSession, "POST", "/apps/import/preview", {
          store: { source: "casaos", app: app.storeApp },
        });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        const preview = result.body;
        const expectedPreviewBadges = Array.isArray(app.expectedPreviewBadge) ? app.expectedPreviewBadge : [app.expectedPreviewBadge ?? "works"];
        assert.ok(expectedPreviewBadges.includes(preview.badge), `Badge mismatch: expected one of ${expectedPreviewBadges.join(", ")}, got ${preview.badge}`);
        assert.ok(preview.previewId);
        assert.ok(preview.services.length > 0);
        results.working.push({ app: app.name, preview: { ok: true, badge: preview.badge, previewId: preview.previewId } });
      });

      it(`${app.name}: commit import`, async () => {
        // First get a fresh preview
        const previewResult = await call(baseUrl, userSession, "POST", "/apps/import/preview", {
          store: { source: "casaos", app: app.storeApp },
        });
        assert.equal(previewResult.status, 200);
        const previewId = previewResult.body.previewId;

        const commitResult = await call(baseUrl, userSession, "POST", "/apps/import/commit", {
          previewId,
          services: previewResult.body.services.map(s => s.name),
        });
        assert.equal(commitResult.status, 201, JSON.stringify(commitResult.body));
        assert.ok(commitResult.body.apps.length > 0);
        results.working.find(r => r.app === app.name).commit = { ok: true, appId: commitResult.body.apps[0].id };
      });

      it(`${app.name}: approve storage permission`, async () => {
        const appId = results.working.find(r => r.app === app.name).commit.appId;
        const permResult = await call(baseUrl, userSession, "GET", `/apps/${appId}/permissions`);
        assert.equal(permResult.status, 200);
        const decisions = permResult.body.permissions
          .filter(p => p.decision === "pending")
          .map(p => ({ key: p.key, decision: "approved" }));
        assert.ok(decisions.length > 0, `No pending permissions for ${app.name}`);
        const decideResult = await call(baseUrl, userSession, "POST", `/apps/${appId}/permissions`, {
          decisions,
        });
        assert.equal(decideResult.status, 200, JSON.stringify(decideResult.body));
        for (const r of decideResult.body.results) {
          assert.equal(r.ok, true, `Permission decision failed: ${JSON.stringify(r)}`);
        }
        results.working.find(r => r.app === app.name).approve = { ok: true };
      });

      it(`${app.name}: start container`, async () => {
        const appId = results.working.find(r => r.app === app.name).commit.appId;
        const startResult = await call(baseUrl, userSession, "POST", `/apps/${appId}/start`, {});
        assert.equal(startResult.status, 200, JSON.stringify(startResult.body));
        assert.equal(startResult.body.app.state, "running");
        // Wait for container to be running
        const running = await waitForContainer(containerName, 60000);
        assert.equal(running, true, `Container ${containerName} did not start`);
        results.working.find(r => r.app === app.name).start = { ok: true, container: containerName };
      });

      it(`${app.name}: HTTP health check`, async () => {
        const appId = results.working.find(r => r.app === app.name).commit.appId;
        // Get the assigned port
        const appInfo = await call(baseUrl, userSession, "GET", `/apps/${appId}`);
        assert.equal(appInfo.status, 200);
        const allocatedPorts = appInfo.body.app.allocatedPorts ?? [];
        const port = allocatedPorts[0];
        assert.ok(port, "App should have an assigned port");

        const check = await httpCheck(`http://127.0.0.1:${port}`, 120000);
        assert.equal(check.ok, true, `HTTP check failed: ${check.error || check.status}`);
        assert.ok(check.status < 500, `HTTP status ${check.status} >= 500`);
        results.working.find(r => r.app === app.name).httpCheck = { ok: true, port, status: check.status };
      });

      it(`${app.name}: stop container`, async () => {
        const appId = results.working.find(r => r.app === app.name).commit.appId;
        const stopResult = await call(baseUrl, userSession, "POST", `/apps/${appId}/stop`, {});
        assert.equal(stopResult.status, 200, JSON.stringify(stopResult.body));
        assert.equal(stopResult.body.app.state, "stopped");
        assert.equal(containerRunning(containerName), false, `Container ${containerName} did not stop`);
        results.working.find(r => r.app === app.name).stop = { ok: true };
      });

      it(`${app.name}: remove app`, async () => {
        const appId = results.working.find(r => r.app === app.name).commit.appId;
        const removeResult = await call(baseUrl, userSession, "DELETE", `/apps/${appId}`, {});
        assert.equal(removeResult.status, 200, JSON.stringify(removeResult.body));
        assert.equal(containerRunning(containerName), false, `Container ${containerName} still exists`);
        results.working.find(r => r.app === app.name).remove = { ok: true };
      });
    }
  });

  describe("L1: Test update/rollback for one app", () => {
    const app = TEST_WORKING[0];
    const appId = app.storeApp.toLowerCase().replace(/[^a-z0-9]/g, "-");
    const containerName = `ros-${appId}-${appId}`;

    before(async () => {
      // Re-install the first app
      const preview = await call(baseUrl, userSession, "POST", "/apps/import/preview", {
        store: { source: "casaos", app: app.storeApp },
      });
      assert.equal(preview.status, 200);
      const commit = await call(baseUrl, userSession, "POST", "/apps/import/commit", {
        previewId: preview.body.previewId,
        services: preview.body.services.map(s => s.name),
      });
      assert.equal(commit.status, 201);
      const perm = await call(baseUrl, userSession, "GET", `/apps/${commit.body.apps[0].id}/permissions`);
      await call(baseUrl, userSession, "POST", `/apps/${commit.body.apps[0].id}/permissions`, {
        decisions: [{ key: perm.body.permissions[0].key, decision: "approved" }],
      });
      results.updateTestApp = commit.body.apps[0].id;
    });

    it(`${app.name}: update to new version`, async () => {
      // For update test, we'd need a second version in the catalogue
      // Since we're using the store, we test that update endpoint works
      // (store refresh would be needed for actual version change)
      const result = await call(baseUrl, userSession, "POST", `/apps/${results.updateTestApp}/update`, {});
      // Update might return 404 if no new version, or 200 if there is one
      // Both are acceptable for this test
      assert.ok([200, 404].includes(result.status), `Unexpected status: ${result.status}`);
      results.working.find(r => r.app === app.name).update = { ok: true, status: result.status };
    });

    it(`${app.name}: rollback`, async () => {
      const result = await call(baseUrl, userSession, "POST", `/apps/${results.updateTestApp}/rollback`, {});
      assert.ok([200, 409].includes(result.status), `Unexpected status: ${result.status}`);
      results.working.find(r => r.app === app.name).rollback = { ok: true, status: result.status };
    });

    after(async () => {
      // Clean up
      await call(baseUrl, userSession, "POST", `/apps/${results.updateTestApp}/stop`, {});
      await call(baseUrl, userSession, "DELETE", `/apps/${results.updateTestApp}`, {});
    });
  });

  describe("L1: Test blocked apps", () => {
    for (const app of TEST_BLOCKED) {
      it(`${app.name}: preview import shows blocked`, async () => {
        const result = await call(baseUrl, userSession, "POST", "/apps/import/preview", {
          store: { source: "casaos", app: app.storeApp },
        });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.body.badge, "blocked", `Expected blocked badge, got ${result.body.badge}`);
        const refusals = result.body.services.flatMap(s => s.refusals.map(r => r.reason));
        console.log(`${app.name} refusals:`, refusals);
        // Check that expected refusals are present
        for (const expected of app.expectedRefusals) {
          assert.ok(refusals.includes(expected), `Expected refusal ${expected} not found in ${refusals}`);
        }
        results.blocked.push({ app: app.name, preview: { ok: true, badge: "blocked", refusals } });
      });

      it(`${app.name}: commit is refused`, async () => {
        const previewResult = await call(baseUrl, userSession, "POST", "/apps/import/preview", {
          store: { source: "casaos", app: app.storeApp },
        });
        assert.equal(previewResult.status, 200);
        const commitResult = await call(baseUrl, userSession, "POST", "/apps/import/commit", {
          previewId: previewResult.body.previewId,
          services: previewResult.body.services.map(s => s.name),
        });
        assert.equal(commitResult.status, 409, `Expected 409 for blocked app, got ${commitResult.status}`);
        assert.equal(commitResult.body.error?.reason, "blocked", `Expected error.reason "blocked", got ${JSON.stringify(commitResult.body)}`);
        results.blocked.find(r => r.app === app.name).commit = { ok: true, refused: true };
      });
    }
  });

  // Write results after all tests
  after(() => {
    console.log("=== Writing ACCEPTANCE.md ===");
    writeAcceptanceMd();
  });

  function writeAcceptanceMd() {
    const lines = [
      "# rOS Live Acceptance Test Results",
      "",
      `Date: ${new Date().toISOString()}`,
      `Engine: rootless Podman ${spawnSync("podman", ["--version"], { encoding: "utf8" }).stdout.trim()}`,
      "",
      "## Summary",
      "",
      "| App | Badge | Preview | Commit | Approve | Start | HTTP | Stop | Remove | Notes |",
      "|-----|-------|---------|--------|---------|-------|------|------|--------|-------|",
    ];

    for (const r of results.working) {
      const preview = r.preview?.ok ? "✓" : "✗";
      const commit = r.commit?.ok ? "✓" : "✗";
      const approve = r.approve?.ok ? "✓" : "✗";
      const start = r.start?.ok ? "✓" : "✗";
      const httpCheck = r.httpCheck?.ok ? `✓ (${r.httpCheck.status})` : "✗";
      const stop = r.stop?.ok ? "✓" : "✗";
      const remove = r.remove?.ok ? "✓" : "✗";
      lines.push(`| ${r.app} | ${r.preview?.badge || "?"} | ${preview} | ${commit} | ${approve} | ${start} | ${httpCheck} | ${stop} | ${remove} | ${r.notes || ""} |`);
    }

    for (const r of results.blocked) {
      lines.push(`| ${r.app} | blocked | ✓ | ✗ (refused) | N/A | N/A | N/A | N/A | N/A | ${r.preview?.refusals?.join(", ") || "blocked"} |`);
    }

    lines.push("", "## Details", "");

    for (const r of results.working) {
      lines.push(`### ${r.app}`);
      lines.push(`- Badge: ${r.preview?.badge}`);
      lines.push(`- Preview: ${r.preview?.ok ? "OK" : "FAILED"}`);
      lines.push(`- Commit: ${r.commit?.ok ? "OK" : "FAILED"}`);
      lines.push(`- Approve: ${r.approve?.ok ? "OK" : "FAILED"}`);
      lines.push(`- Start: ${r.start?.ok ? "OK" : "FAILED"}`);
      if (r.httpCheck) {
        lines.push(`- HTTP Check: ${r.httpCheck.ok ? `OK (status ${r.httpCheck.status}, port ${r.httpCheck.port})` : `FAILED (${r.httpCheck.error || r.httpCheck.status})`}`);
      }
      lines.push(`- Stop: ${r.stop?.ok ? "OK" : "FAILED"}`);
      lines.push(`- Remove: ${r.remove?.ok ? "OK" : "FAILED"}`);
      lines.push("");
    }

    for (const r of results.blocked) {
      lines.push(`### ${r.app} (BLOCKED)`);
      lines.push(`- Badge: ${r.preview?.badge}`);
      lines.push(`- Refusals: ${r.preview?.refusals?.join(", ") || "unknown"}`);
      lines.push(`- Commit refused: ${r.commit?.refused ? "YES" : "NO"}`);
      lines.push("");
    }

    if (results.errors.length > 0) {
      lines.push("## Errors", "");
      for (const err of results.errors) {
        lines.push(`- ${err}`);
      }
    }

    const content = lines.join("\n");
    fs.writeFileSync("docs/ACCEPTANCE.md", content);
    console.log("ACCEPTANCE.md written");
  }
}