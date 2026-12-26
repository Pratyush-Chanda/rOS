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

function extractImages(obj, path = "") {
  const results = [];
  if (obj && typeof obj === "object") {
    if (typeof obj.image === "string") results.push({ path, image: obj.image });
    if (typeof obj.resolved === "object" && !Array.isArray(obj.resolved)) {
      // resolved might be an object mapping service name to resolution
    }
    if (Array.isArray(obj.resolved)) {
      for (const r of obj.resolved) {
        if (r && typeof r.to === "string") results.push({ path: path + ".resolved[]", image: r.to });
      }
    }
    for (const [key, value] of Object.entries(obj)) {
      results.push(...extractImages(value, path + "." + key));
    }
  }
  return results;
}

async function main() {
  const appName = process.argv[2] || "Filebrowser";

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-image-"));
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
    store: { source: "casaos", app: appName },
  });
  console.log(`${appName} preview status:`, preview.status);
  if (preview.status === 200) {
    const images = extractImages(preview.body);
    for (const { path, image } of images) {
      console.log(`  ${path}: ${image}`);
    }
    // Also print services
    if (preview.body.services) {
      for (const svc of preview.body.services) {
        console.log(`  Service ${svc.name}:`);
        console.log(`    manifest.runtime.image: ${svc.manifest?.runtime?.image}`);
        console.log(`    resolved:`, JSON.stringify(svc.resolved));
      }
    }
  } else {
    console.log("Preview body:", JSON.stringify(preview.body).slice(0, 500));
  }

  server.close();
  fs.rmSync(workspace, { recursive: true, force: true });
}

main().catch(e => { console.error(e); process.exit(1); });
