import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { API_PREFIX } from "./host/api.js";
import { hashPassword } from "./host/auth.js";
import { validateConfig } from "./host/config.js";
import { createLogger } from "./host/log.js";
import { createService } from "./host/server.js";
import { PERMISSIONS } from "./host/policy.js";

const ORIGIN = "http://localhost:8000";
const ADMIN = "alice";
const USER = "cara";
const ADMIN_PASS = "alice-password";
const USER_PASS = "cara-password";

async function signIn(baseUrl, username, password) {
  const response = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json().catch(() => null);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { status: response.status, cookie, csrf: body?.csrfToken ?? null };
}

async function call(baseUrl, session, method, apiPath, body = null) {
  const headers = { Cookie: session.cookie, Origin: ORIGIN, "X-CSRF-Token": session.csrf };
  const options = { method, headers };
  if (body !== null && method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${API_PREFIX}${apiPath}`, options);
  const parsed = await response.json().catch(() => null);
  return { status: response.status, body: parsed };
}

async function httpCheck(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const text = await response.text();
    return { ok: true, status: response.status, body: text.slice(0, 200) };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-diag-uptime-kuma-"));
  const stateDir = path.join(workspace, "state");
  const catalogueDir = path.join(workspace, "catalogue");
  const userDir = path.join(workspace, "user");
  fs.mkdirSync(catalogueDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const discard = new Writable({ write(_c, _e, cb) { cb(); } });
  const logger = createLogger({ level: "error", stream: discard });

  const adminHash = hashPassword(ADMIN_PASS);
  const userHash = hashPassword(USER_PASS);
  fs.writeFileSync(
    path.join(stateDir, "credentials.json"),
    JSON.stringify({
      users: [
        { name: ADMIN, salt: adminHash.salt, passwordHash: adminHash.hash, permissions: [...PERMISSIONS], roles: ["admin"] },
        { name: USER, salt: userHash.salt, passwordHash: userHash.hash, permissions: ["host.info.read","storage.read","storage.list","storage.write","grants.read","apps.read","apps.manage","apps.launch"], roles: ["user"] },
      ],
    }, null, 2),
    { mode: 0o600 },
  );

  const config = validateConfig({
    host: "127.0.0.1", port: 0, allowedOrigins: [ORIGIN], logLevel: "error",
    stateDir, catalogueDir,
    storageRoots: [{ id: USER, path: userDir, kind: "user", owner: USER }],
    runtimes: { oci: { enabled: true, binary: "podman", endpoint: null } },
    session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
    limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 100000 },
  });

  const created = createService({ config, logger });
  const server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const adminSession = await signIn(baseUrl, ADMIN, ADMIN_PASS);
  const userSession = await signIn(baseUrl, USER, USER_PASS);

  await call(baseUrl, adminSession, "POST", "/repository/sources", {
    id: "casaos", label: "CasaOS AppStore", kind: "casaos-store",
    url: "https://github.com/IceWhaleTech/CasaOS-AppStore", branch: "main",
  });
  await call(baseUrl, adminSession, "POST", "/repository/sources/casaos/refresh", {});

  const preview = await call(baseUrl, userSession, "POST", "/apps/import/preview", {
    store: { source: "casaos", app: "UptimeKuma" },
  });
  console.log("Preview status:", preview.status);

  const commit = await call(baseUrl, userSession, "POST", "/apps/import/commit", {
    previewId: preview.body.previewId,
    services: preview.body.services.map(s => s.name),
  });
  console.log("Commit status:", commit.status, JSON.stringify(commit.body).slice(0, 500));
  const appId = commit.body.apps?.[0]?.id;
  console.log("App ID:", appId);

  // Approve all permissions
  const permResult = await call(baseUrl, userSession, "GET", `/apps/${appId}/permissions`);
  const decisions = permResult.body.permissions
    .filter(p => p.decision === "pending")
    .map(p => ({ key: p.key, decision: "approved" }));
  console.log("Pending permissions:", decisions.length);
  const decideResult = await call(baseUrl, userSession, "POST", `/apps/${appId}/permissions`, { decisions });
  console.log("Decide status:", decideResult.status);

  // Start
  const startResult = await call(baseUrl, userSession, "POST", `/apps/${appId}/start`, {});
  console.log("Start status:", startResult.status, JSON.stringify(startResult.body).slice(0, 500));

  // Get app info
  const appInfo = await call(baseUrl, userSession, "GET", `/apps/${appId}`);
  console.log("App info:", JSON.stringify(appInfo.body.app, null, 2).slice(0, 1000));

  const allocatedPorts = appInfo.body.app.allocatedPorts ?? [];
  const port = allocatedPorts[0];
  console.log("Allocated ports:", allocatedPorts);

  // Check container status via podman
  const containerName = `ros-${appId}-${appId}`;
  const ps = spawnSync("podman", ["ps", "-a", "--filter", `name=${containerName}`, "--format", "{{.Names}} {{.Status}} {{.Ports}}"]);
  console.log("Podman ps:", ps.stdout.toString().trim(), ps.stderr.toString().trim());

  // Check container logs
  const logs = spawnSync("podman", ["logs", "--tail", "50", containerName]);
  console.log("Podman logs:", logs.stdout.toString().slice(0, 2000));
  console.log("Podman logs stderr:", logs.stderr.toString().slice(0, 2000));

  // Wait and retry HTTP check
  let httpOk = false;
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 5000));
    const ps2 = spawnSync("podman", ["ps", "-a", "--filter", `name=${containerName}`, "--format", "{{.Status}}"]);
    console.log(`T+${(i+1)*5}s status:`, ps2.stdout.toString().trim());
    const check = await httpCheck(`http://127.0.0.1:${port}`, 5000);
    console.log(`T+${(i+1)*5}s HTTP:`, JSON.stringify(check));
    if (check.ok) { httpOk = true; break; }
  }

  const logs2 = spawnSync("podman", ["logs", "--tail", "50", containerName]);
  console.log("Podman logs:", logs2.stdout.toString().slice(0, 3000));
  console.log("Podman logs stderr:", logs2.stderr.toString().slice(0, 3000));

  // Inspect container network settings
  const inspect = spawnSync("podman", ["inspect", containerName, "--format", "{{json .NetworkSettings}} {{json .HostConfig.PortBindings}}"]);
  console.log("Inspect:", inspect.stdout.toString().slice(0, 2000));

  // Stop and cleanup
  await call(baseUrl, userSession, "POST", `/apps/${appId}/stop`, {});
  server.close();
  fs.rmSync(workspace, { recursive: true, force: true });
  console.log("Done");
}

main().catch(e => { console.error(e); process.exit(1); });
