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

async function main() {
  const apps = ["Filebrowser", "Filedrop", "FreshRSS", "Vaultwarden", "Memos", "Navidrome", "BentoPDF", "UptimeKuma"];

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-prepull-"));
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

  for (const appName of apps) {
    const preview = await call(baseUrl, userSession, "POST", "/apps/import/preview", {
      store: { source: "casaos", app: appName },
    });
    if (preview.status !== 200) {
      console.log(`${appName}: preview failed (${preview.status})`);
      continue;
    }
    const services = preview.body.services ?? [];
    for (const svc of services) {
      const image = svc.manifest?.runtime?.image ?? svc.resolved?.[0]?.to;
      console.log(`${appName} / ${svc.name}: image=${image}`);
      if (image && image.includes("@sha256:")) {
        const start = Date.now();
        const pull = spawnSync("podman", ["pull", "--quiet", image], { timeout: 300000 });
        const elapsed = ((Date.now() - start) / 1000).toFixed(1);
        if (pull.status === 0) {
          console.log(`  pulled in ${elapsed}s`);
        } else {
          console.log(`  PULL FAILED (${elapsed}s): ${pull.stderr?.toString().slice(0, 200)}`);
        }
      }
    }
  }

  server.close();
  fs.rmSync(workspace, { recursive: true, force: true });
  console.log("Done");
}

main().catch(e => { console.error(e); process.exit(1); });
