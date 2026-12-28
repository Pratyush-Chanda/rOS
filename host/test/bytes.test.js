/**
 * Stage C1: byte-exact file I/O and streaming downloads.
 *
 * Covers SPEC C1d: all 256 byte values; a UTF-8 file with accents, emoji and
 * CRLF; a 5 MB random file; copy and trash-restore keeping exact bytes
 * (including a file over 1 MiB); upload->download round trip; the text editor
 * path ("é😀 naïve") unchanged byte for byte; JSON read of a binary file
 * (415 not_text); Range cases (a-b, a-, -n, past the end 416, multi-range 200,
 * If-Range mismatch 200); ETag/304; HEAD; inline vs attachment (SVG and HTML
 * are attachments); another user's file (403/404); symlink and traversal
 * refusal; client abort mid-download with no leaked handles; content search
 * finding a non-ASCII needle; trash restore failure keeping the trash copy;
 * backup/restore round trip of a binary and a text file.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Writable } from "node:stream";

import { API_PREFIX } from "../api.js";
import { ensureCredentialsFile } from "../auth.js";
import { validateConfig } from "../config.js";
import { createAuditStream } from "../audit.js";
import { createLogger } from "../log.js";
import { createService } from "../server.js";

const ORIGIN = "http://localhost:8000";

let workspace;
let benchDir;
let stateDir;
let baseUrl;
let server;
let credentials;
let logger;
let audit;
let adminCookie;
let adminCsrf;
let aliceCookie;
let aliceCsrf;
let bobCookie;

const HELLO = "Hello, rOS Files app!"; // 21 bytes
const UTF8_TEXT = "café 😀 naïve\r\nsecond line\r\n";
const EDITOR_TEXT = "é😀 naïve";

async function countOpenHandles() {
  if (typeof process._getActiveHandles === "function") {
    return process._getActiveHandles().length;
  }
  return -1;
}

async function api(method, endpoint, { body, cookie = adminCookie, csrf = adminCsrf, headers = {} } = {}) {
  const reqHeaders = { Origin: ORIGIN, Cookie: cookie, ...headers };
  if (csrf && method !== "GET" && method !== "HEAD") {
    reqHeaders["X-CSRF-Token"] = csrf;
  }
  let payload = undefined;
  if (body !== undefined) {
    reqHeaders["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${API_PREFIX}${endpoint}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });
  let resBody = null;
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    resBody = await response.json().catch(() => null);
  } else {
    resBody = await response.text().catch(() => null);
  }
  return { status: response.status, headers: response.headers, body: resBody };
}

async function login(name, password) {
  const res = await fetch(`${baseUrl}${API_PREFIX}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: name, password }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `login ${name}: ${text}`);
  const body = JSON.parse(text);
  return {
    cookie: (res.headers.get("set-cookie") ?? "").split(";")[0],
    csrf: body.csrfToken,
  };
}

async function fetchContent(root, rel, { cookie = aliceCookie, ...extraHeaders } = {}) {
  const res = await fetch(`${baseUrl}${API_PREFIX}/files/content?root=${encodeURIComponent(root)}&path=${encodeURIComponent(rel)}`, {
    headers: { Origin: ORIGIN, Cookie: cookie, ...extraHeaders },
  });
  const body = res.body ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
  return { status: res.status, headers: res.headers, body };
}

async function uploadBytes(root, rel, bytes) {
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const init = await api("POST", "/files/upload/init", {
    cookie: aliceCookie, csrf: aliceCsrf,
    body: { root, path: rel, totalSize: bytes.length, sha256: sha },
  });
  assert.equal(init.status, 200, JSON.stringify(init.body));
  const uploadId = init.body.uploadId;
  assert.ok(uploadId);
  const chunkSize = 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    const res = await api("POST", "/files/upload/chunk", {
      cookie: aliceCookie, csrf: aliceCsrf,
      body: { uploadId, offset, chunk: chunk.toString("base64") },
    });
    assert.equal(res.status, 200, `chunk at ${offset}: ${JSON.stringify(res.body)}`);
  }
  const complete = await api("POST", "/files/upload/complete", {
    cookie: aliceCookie, csrf: aliceCsrf,
    body: { uploadId },
  });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  return sha;
}

before(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rosd-bytes-test-"));
  benchDir = path.join(workspace, "bench");
  stateDir = path.join(workspace, "state");
  fs.mkdirSync(benchDir, { recursive: true });

  // Fixtures written directly on disk so binary bytes are under test control.
  fs.writeFileSync(path.join(benchDir, "hello.txt"), HELLO);
  fs.writeFileSync(path.join(benchDir, "poem.txt"), UTF8_TEXT);
  fs.writeFileSync(path.join(benchDir, "all256.bin"), Buffer.from([...Array(256).keys()]));
  fs.writeFileSync(path.join(benchDir, "big.bin"), crypto.randomBytes(5 * 1024 * 1024));
  fs.writeFileSync(path.join(benchDir, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  fs.writeFileSync(path.join(benchDir, "image.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
  fs.writeFileSync(path.join(benchDir, "page.html"), "<html><body>hi</body></html>");
  fs.writeFileSync(path.join(benchDir, "secret.txt"), "top-secret");
  fs.symlinkSync("secret.txt", path.join(benchDir, "link.txt"));

  const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  logger = createLogger({ level: "error", stream: discard });
  audit = createAuditStream({ stateDir, logger });

  const bootstrap = ensureCredentialsFile(stateDir, { logger });
  credentials = bootstrap.users[0];
  credentials.password = bootstrap.password;
  credentials.permissions.push("users.manage", "backups.manage");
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
    storageRoots: [
      { id: "bench", path: benchDir, kind: "user", owner: "alice", readOnly: false },
    ],
    session: { lifetimeSeconds: 3600, idleTimeoutSeconds: 900, maxPerUser: 32 },
    limits: { maxRequestBytes: 65536, maxResponseBytes: 8388608, ratePerMinute: 600 },
  });

  const created = createService({ config, logger, audit });
  server = created.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const admin = await login("admin", credentials.password);
  adminCookie = admin.cookie;
  adminCsrf = admin.csrf;

  for (const [name, password] of [
    ["alice", "password-for-alice-1234"],
    ["bob", "password-for-bob-1234"],
  ]) {
    const res = await api("POST", "/users", {
      body: { name, password, roles: ["user"] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }

  const alice = await login("alice", "password-for-alice-1234");
  aliceCookie = alice.cookie;
  aliceCsrf = alice.csrf;
  bobCookie = (await login("bob", "password-for-bob-1234")).cookie;

  // Give alice a grant on the writable bench root.
  const grant = await api("POST", "/grants", {
    cookie: adminCookie, csrf: adminCsrf,
    body: {
      subject: { type: "user", id: "alice" },
      rootId: "bench", path: "", actions: ["read", "write", "list"], mode: "read-write",
      reason: "test access",
    },
  });
  assert.equal(grant.status, 201, JSON.stringify(grant.body));
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  logger?.close();
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
});

describe("C1: byte-exact file I/O and streaming downloads", () => {
  it("backup/restore round trip keeps a binary and a text file byte-exact", async () => {
    // The bench root lives outside the state directory, so it can be backed up
    // (home roots overlap the state directory and are refused).
    const textContent = "round-trip text 😀";
    const binBytes = Buffer.from([...Array(256).keys()]);
    await api("PUT", "/files/file?root=bench&path=rt-text.txt", {
      cookie: aliceCookie, csrf: aliceCsrf,
      body: { content: textContent, createOnly: false },
    });
    await uploadBytes("bench", "rt-bin.bin", binBytes);
    const created = await api("POST", "/backups", {
      cookie: adminCookie, csrf: adminCsrf,
      body: { rootId: "bench" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const backupId = created.body.backup.id;
    assert.ok(backupId, "backup id must be returned");
    const verify = await api("POST", `/backups/${backupId}/verify`, {
      cookie: adminCookie, csrf: adminCsrf,
    });
    assert.equal(verify.status, 200, JSON.stringify(verify.body));
    assert.equal(verify.body.valid, true, "backup must verify");

    // Remove every regular entry so the restore has no conflicting targets.
    const listing = await api("GET", "/files/entries?root=bench&path=", { cookie: aliceCookie });
    assert.equal(listing.status, 200, JSON.stringify(listing.body));
    for (const entry of listing.body.entries ?? []) {
      if (entry.type === "file") {
        const deleted = await api("DELETE", `/files/file?root=bench&path=${encodeURIComponent(entry.name)}`, {
          cookie: aliceCookie, csrf: aliceCsrf,
        });
        assert.equal(deleted.status, 200, `delete ${entry.name}: ${JSON.stringify(deleted.body)}`);
      }
    }

    const restored = await api("POST", `/backups/${backupId}/restore`, {
      cookie: adminCookie, csrf: adminCsrf,
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    const textBack = await fetchContent("bench", "rt-text.txt", { cookie: aliceCookie });
    assert.equal(textBack.status, 200);
    assert.equal(textBack.body.toString("utf8"), textContent);
    const binBack = await fetchContent("bench", "rt-bin.bin", { cookie: aliceCookie });
    assert.equal(binBack.status, 200);
    assert.deepEqual(binBack.body, binBytes);
    // The delete-then-restore cycle left trashed copies in bench/.trash; remove
    // them so later tests see a clean trash listing.
    const trashDir = path.join(benchDir, ".trash");
    if (fs.existsSync(trashDir)) fs.rmSync(trashDir, { recursive: true, force: true });
    await api("DELETE", `/backups/${backupId}`, { cookie: adminCookie, csrf: adminCsrf });
  });

  it("reads all 256 byte values back byte-exact", async () => {
    const expected = Buffer.from([...Array(256).keys()]);
    const res = await fetchContent("bench", "all256.bin");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, expected);
    assert.equal(
      crypto.createHash("sha256").update(res.body).digest("hex"),
      crypto.createHash("sha256").update(expected).digest("hex"),
    );
  });

  it("reads a UTF-8 file with accents, emoji and CRLF byte-exact", async () => {
    const expected = Buffer.from(UTF8_TEXT, "utf8");
    const res = await fetchContent("bench", "poem.txt");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, expected);
    assert.equal(res.headers.get("content-type"), "text/plain");
  });

  it("text editor path leaves é😀 naïve unchanged byte for byte", async () => {
    const expected = Buffer.from(EDITOR_TEXT, "utf8");
    const write = await api("PUT", "/files/file?root=bench&path=editor.txt", {
      cookie: aliceCookie, csrf: aliceCsrf,
      body: { content: EDITOR_TEXT, createOnly: false },
    });
    assert.equal(write.status, 200, JSON.stringify(write.body));
    const readJson = await api("GET", "/files/file?root=bench&path=editor.txt", { cookie: aliceCookie });
    assert.equal(readJson.status, 200);
    assert.equal(readJson.body.content, EDITOR_TEXT);
    const beforeRead = await fetchContent("bench", "editor.txt");
    assert.deepEqual(beforeRead.body, expected);
    const rewrite = await api("PUT", "/files/file?root=bench&path=editor.txt", {
      cookie: aliceCookie, csrf: aliceCsrf,
      body: { content: EDITOR_TEXT, createOnly: false },
    });
    assert.equal(rewrite.status, 200, JSON.stringify(rewrite.body));
    const afterRead = await fetchContent("bench", "editor.txt");
    assert.deepEqual(afterRead.body, expected);
    assert.equal(afterRead.headers.get("content-type"), "text/plain");
  });

  it("upload then download round trip preserves bytes", async () => {
    const bytes = crypto.randomBytes(2000);
    const expectedSha = await uploadBytes("home-alice", "roundtrip.bin", bytes);
    const res = await fetchContent("home-alice", "roundtrip.bin", { cookie: aliceCookie });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, bytes);
    assert.equal(crypto.createHash("sha256").update(res.body).digest("hex"), expectedSha);
  });

  it("reads a 5 MB random file byte-exact, including ranged reads", async () => {
    const expected = fs.readFileSync(path.join(benchDir, "big.bin"));
    const expectedSha = crypto.createHash("sha256").update(expected).digest("hex");
    const full = await fetchContent("bench", "big.bin");
    assert.equal(full.status, 200);
    assert.equal(full.body.length, expected.length);
    assert.equal(crypto.createHash("sha256").update(full.body).digest("hex"), expectedSha);
    const part1 = await fetchContent("bench", "big.bin", { Range: "bytes=0-999999" });
    const part2 = await fetchContent("bench", "big.bin", { Range: "bytes=1000000-" });
    assert.equal(part1.status, 206);
    assert.equal(part2.status, 206);
    const combined = Buffer.concat([part1.body, part2.body]);
    assert.deepEqual(combined, expected);
    assert.equal(crypto.createHash("sha256").update(combined).digest("hex"), expectedSha);
  });

  it("copyFile keeps exact bytes for a file over 1 MiB", async () => {
    const copy = await api("POST", "/files/copy", {
      cookie: aliceCookie, csrf: aliceCsrf,
      body: { root: "bench", from: "big.bin", to: "big-copy.bin" },
    });
    assert.equal(copy.status, 201, JSON.stringify(copy.body));
    const original = await fetchContent("bench", "big.bin");
    const copied = await fetchContent("bench", "big-copy.bin");
    assert.equal(copied.status, 200);
    assert.deepEqual(copied.body, original.body);
    assert.equal(copy.body.size, original.body.length);
  });

  it("trash-restore keeps exact bytes for a file over 1 MiB", async () => {
    const original = await fetchContent("bench", "big-copy.bin");
    assert.equal(original.status, 200);
    const trashed = await api("DELETE", "/files/file?root=bench&path=big-copy.bin", {
      cookie: aliceCookie, csrf: aliceCsrf,
    });
    assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
    assert.ok(trashed.body.trashName, "trashName must be returned");
    const trashList = await api("GET", "/files/trash?root=bench", { cookie: aliceCookie });
    assert.equal(trashList.status, 200);
    assert.ok(
      trashList.body.entries.some((e) => e.trashName === trashed.body.trashName),
      "trashed item must be listed",
    );
    const restored = await api("POST", `/files/trash/bench/${encodeURIComponent(trashed.body.trashName)}/restore`, {
      cookie: aliceCookie, csrf: aliceCsrf,
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    const after = await fetchContent("bench", "big-copy.bin");
    assert.equal(after.status, 200);
    assert.deepEqual(after.body, original.body);
    const trashList2 = await api("GET", "/files/trash?root=bench", { cookie: aliceCookie });
    assert.equal(trashList2.body.entries.length, 0, "trash must be empty after successful restore");
  });

  it("JSON read of a binary file returns 415 not_text", async () => {
    const res = await api("GET", "/files/file?root=bench&path=all256.bin", { cookie: aliceCookie });
    assert.equal(res.status, 415);
    assert.equal(res.body.error.reason, "not_text");
    assert.ok(/content/i.test(res.body.error.message ?? ""), "message should hint at the content route");
  });

  it("Range bytes=a-b returns 206 with Content-Range", async () => {
    const res = await fetchContent("bench", "hello.txt", { Range: "bytes=0-4" });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), "bytes 0-4/21");
    assert.deepEqual(res.body, Buffer.from("Hello", "utf8"));
  });

  it("Range bytes=a- returns 206 to end of file", async () => {
    const res = await fetchContent("bench", "hello.txt", { Range: "bytes=10-" });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), "bytes 10-20/21");
    assert.deepEqual(res.body, Buffer.from(" Files app!", "utf8"));
  });

  it("Range bytes=-n returns 206 last n bytes", async () => {
    const res = await fetchContent("bench", "hello.txt", { Range: "bytes=-5" });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), "bytes 16-20/21");
    assert.deepEqual(res.body, Buffer.from(" app!", "utf8"));
  });

  it("Range past the end returns 416", async () => {
    const res = await api("GET", "/files/content?root=bench&path=hello.txt", {
      cookie: aliceCookie, headers: { Range: "bytes=100-200" },
    });
    assert.equal(res.status, 416);
    assert.equal(res.headers.get("content-range"), "bytes */21");
    assert.equal(res.body.error.reason, "range_not_satisfiable");
  });

  it("multiple ranges are ignored and return 200", async () => {
    const res = await fetchContent("bench", "hello.txt", { Range: "bytes=0-5,10-15" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-range"), null);
    assert.deepEqual(res.body, Buffer.from(HELLO, "utf8"));
  });

  it("If-Range mismatch returns 200 full file", async () => {
    const res = await fetchContent("bench", "hello.txt", { Range: "bytes=0-4", "If-Range": "bogus" });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, Buffer.from(HELLO, "utf8"));
  });

  it("ETag and 304 Not Modified", async () => {
    const first = await fetchContent("bench", "hello.txt");
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    assert.ok(etag, "ETag header must be present");
    assert.ok(/^W\//.test(etag), "ETag must be weak");
    const second = await fetchContent("bench", "hello.txt", { "If-None-Match": etag });
    assert.equal(second.status, 304);
    assert.equal(second.body.length, 0);
  });

  it("HEAD returns headers with no body", async () => {
    const res = await fetch(`${baseUrl}${API_PREFIX}/files/content?root=bench&path=hello.txt`, {
      method: "HEAD",
      headers: { Origin: ORIGIN, Cookie: aliceCookie },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.ok(res.headers.get("etag"), "ETag present");
    assert.ok(res.headers.get("last-modified"), "Last-Modified present");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.ok(res.headers.get("content-security-policy"), "CSP present");
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    const body = res.body ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
    assert.equal(body.length, 0);
  });

  it("PNG is served inline", async () => {
    const res = await fetchContent("bench", "image.png");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.ok(res.headers.get("content-disposition")?.startsWith("inline"), "PNG must be inline");
  });

  it("SVG is served as attachment", async () => {
    const res = await fetchContent("bench", "image.svg");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/svg+xml");
    assert.ok(res.headers.get("content-disposition")?.startsWith("attachment"), "SVG must be attachment");
  });

  it("HTML is served as attachment", async () => {
    const res = await fetchContent("bench", "page.html");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/html");
    assert.ok(res.headers.get("content-disposition")?.startsWith("attachment"), "HTML must be attachment");
  });

  it("another user's file returns 403 or 404", async () => {
    const mine = await api("PUT", "/files/file?root=home-alice&path=private.txt", {
      cookie: aliceCookie, csrf: aliceCsrf,
      body: { content: "alice-only", createOnly: false },
    });
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    const res = await fetchContent("home-alice", "private.txt", { cookie: bobCookie });
    assert.ok([403, 404].includes(res.status), `expected 403/404, got ${res.status}`);
  });

  it("symlink and traversal are refused", async () => {
    const link = await fetchContent("bench", "link.txt");
    assert.ok([403, 404].includes(link.status), `symlink must be refused, got ${link.status}`);
    const traversal = await api("GET", "/files/file?root=bench&path=../outside.txt", { cookie: aliceCookie });
    assert.equal(traversal.status, 400);
    assert.equal(traversal.body.error.reason, "path_traversal");
    const traversalContent = await fetchContent("bench", "../outside.txt");
    assert.equal(traversalContent.status, 400);
  });

  it("client abort mid-download leaves no leaked handles", async () => {
    const beforeHandles = await countOpenHandles();
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}${API_PREFIX}/files/content?root=bench&path=big.bin`, {
      headers: { Origin: ORIGIN, Cookie: aliceCookie },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    try { await reader.read(); } catch {}
    controller.abort();
    await reader.cancel().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterHandles = await countOpenHandles();
    if (beforeHandles >= 0 && afterHandles >= 0) {
      assert.ok(afterHandles <= beforeHandles + 2, `open handles grew: ${beforeHandles} -> ${afterHandles}`);
    }
  });

  it("content search finds a non-ASCII needle", async () => {
    const res = await api("GET", `/files/search?root=bench&path=&q=${encodeURIComponent("😀")}&content=1`, {
      cookie: aliceCookie,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const names = res.body.entries.map((e) => e.path);
    assert.ok(names.includes("poem.txt"), `poem.txt must be found, got ${JSON.stringify(names)}`);
    assert.ok(!names.includes("all256.bin"), "binary file must be skipped silently");
  });

  it("trash restore failure keeps the trash copy", async () => {
    const pathRel = "keepme.txt";
    const write = await api("PUT", `/files/file?root=bench&path=${pathRel}`, {
      cookie: aliceCookie, csrf: aliceCsrf,
      body: { content: "keep me", createOnly: false },
    });
    assert.equal(write.status, 200, JSON.stringify(write.body));
    const trashed = await api("DELETE", `/files/file?root=bench&path=${pathRel}`, {
      cookie: aliceCookie, csrf: aliceCsrf,
    });
    assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
    const trashList = await api("GET", "/files/trash?root=bench", { cookie: aliceCookie });
    assert.ok(
      trashList.body.entries.some((e) => e.trashName === trashed.body.trashName),
      "item must be in trash",
    );
    // Recreate the original so a restore conflicts.
    await api("PUT", `/files/file?root=bench&path=${pathRel}`, {
      cookie: aliceCookie, csrf: aliceCsrf,
      body: { content: "conflict", createOnly: false },
    });
    const restored = await api("POST", `/files/trash/bench/${encodeURIComponent(trashed.body.trashName)}/restore`, {
      cookie: aliceCookie, csrf: aliceCsrf,
    });
    assert.equal(restored.status, 409, `restore must conflict, got ${restored.status}: ${JSON.stringify(restored.body)}`);
    const trashList2 = await api("GET", "/files/trash?root=bench", { cookie: aliceCookie });
    assert.ok(
      trashList2.body.entries.some((e) => e.trashName === trashed.body.trashName),
      "trash copy must be kept on failure",
    );
  });
});
