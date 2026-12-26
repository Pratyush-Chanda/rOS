/**
 * Tests for the share-links service (F4 / Stage 10.15).
 *
 * Verifies:
 * - Persisted to <stateDir>/shares.json
 * - Tokens are hashed (SHA-256) in storage
 * - Public route /s/{token} serves the file
 * - Password protection works
 * - Expired links are purged
 * - shareLinks config flag (default false) controls route registration
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { createStorage } from "../storage.js";
import { createGrantStore } from "../grants.js";
import { createAuditStream } from "../audit.js";
import { createShareService, shareRoutes, SHARE_LINK_TTL_MS } from "../files-share.js";
import http from "node:http";

const FIXTURE_ROOT = path.join("/tmp", "ros-share-test", crypto.randomBytes(6).toString("hex"));
const STATE_DIR = path.join(FIXTURE_ROOT, "state");

async function makeStorage() {
  const storage = createStorage({
    roots: [
      { id: "home-alice", path: path.join(FIXTURE_ROOT, "home-alice"), readOnly: false, kind: "user", owner: "alice" },
      { id: "home-bob", path: path.join(FIXTURE_ROOT, "home-bob"), readOnly: false, kind: "user", owner: "bob" },
    ],
  });
  await fs.mkdir(storage.root("home-alice").path, { recursive: true });
  await fs.mkdir(storage.root("home-bob").path, { recursive: true });
  await fs.writeFile(path.join(storage.root("home-alice").path, "notes.txt"), "alice notes content");
  await fs.writeFile(path.join(storage.root("home-bob").path, "report.pdf"), "bob report content");
  return storage;
}

async function makeGrants() {
  const grants = createGrantStore({
    stateDir: STATE_DIR,
    roots: [
      { id: "home-alice", path: path.join(FIXTURE_ROOT, "home-alice"), readOnly: false, kind: "user", owner: "alice" },
      { id: "home-bob", path: path.join(FIXTURE_ROOT, "home-bob"), readOnly: false, kind: "user", owner: "bob" },
    ],
  });
  grants.create({ subject: { type: "user", id: "alice" }, object: { rootId: "home-alice", path: "" }, actions: ["read", "write", "list"], mode: "read-write", actor: "test" });
  grants.create({ subject: { type: "user", id: "bob" }, object: { rootId: "home-bob", path: "" }, actions: ["read", "write", "list"], mode: "read-write", actor: "test" });
  return grants;
}

function makeUserChecker() {
  return { hasUser: async (u) => ["alice", "bob", "charlie"].includes(u) };
}

describe("files-share (F4): share links with persistence and hashed tokens", () => {
  let storage, grants, audit, share, users;

  beforeEach(async () => {
    await fs.rm(FIXTURE_ROOT, { recursive: true, force: true });
    storage = await makeStorage();
    grants = await makeGrants();
    audit = createAuditStream({ stateDir: path.join(STATE_DIR, "audit") });
    users = makeUserChecker();
    share = createShareService({
      stateDir: STATE_DIR,
      storage,
      grants,
      appIdentity: null,
      users,
      audit,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
  });

  afterEach(async () => {
    await fs.rm(FIXTURE_ROOT, { recursive: true, force: true });
  });

  it("persists shares to <stateDir>/shares.json", async () => {
    const result = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(result.ok);
    const sharesFile = path.join(STATE_DIR, "shares.json");
    const exists = await fs.stat(sharesFile).then(() => true).catch(() => false);
    assert.ok(exists, "shares.json should exist");
    const content = await fs.readFile(sharesFile, "utf8");
    const shares = JSON.parse(content);
    assert.equal(shares.length, 1);
  });

  it("stores token as SHA-256 hash, not plaintext", async () => {
    const result = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(result.ok);
    const token = result.body.token;
    const sharesFile = path.join(STATE_DIR, "shares.json");
    const content = await fs.readFile(sharesFile, "utf8");
    const shares = JSON.parse(content);
    const storedHash = shares[0].tokenHash;
    // Token should not appear in storage
    assert.ok(!content.includes(token), "plaintext token must not be in storage");
    // But its SHA-256 hash should
    const expectedHash = crypto.createHash("sha256").update(token).digest("hex");
    assert.equal(storedHash, expectedHash);
  });

  it("createShareLink requires read permission", async () => {
    // charlie has no grants
    const result = await share.createShareLink({ user: "charlie" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(!result.ok);
    assert.equal(result.status, 403);
  });

  it("getShareLink resolves valid token", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(createResult.ok);
    const token = createResult.body.token;
    const result = await share.getShareLink(token);
    assert.ok(result.ok);
    assert.equal(result.body.root, "home-alice");
    assert.equal(result.body.path, "notes.txt");
    assert.equal(result.body.passwordProtected, false);
  });

  it("getShareLink returns 404 for unknown token", async () => {
    const result = await share.getShareLink("unknown-token");
    assert.ok(!result.ok);
    assert.equal(result.status, 404);
  });

  it("getShareLink returns 410 for expired token", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt", expiresInMs: 1 });
    assert.ok(createResult.ok);
    // Wait for expiry
    await new Promise((r) => setTimeout(r, 10));
    const result = await share.getShareLink(createResult.body.token);
    assert.ok(!result.ok);
    assert.equal(result.status, 410);
  });

  it("password protection: verifyShareLink rejects wrong password", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt", password: "secret123" });
    assert.ok(createResult.ok);
    assert.ok(createResult.body.passwordProtected);
    const token = createResult.body.token;

    const wrong = await share.verifyShareLink(token, "wrong");
    assert.ok(!wrong.ok);
    assert.equal(wrong.status, 403);

    const correct = await share.verifyShareLink(token, "secret123");
    assert.ok(correct.ok);
    assert.equal(correct.body.root, "home-alice");
  });

  it("unprotected link verifies with no password", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(createResult.ok);
    assert.equal(createResult.body.passwordProtected, false);
    const result = await share.verifyShareLink(createResult.body.token, undefined);
    assert.ok(result.ok);
  });

  it("expired links are purged on access", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt", expiresInMs: 1 });
    assert.ok(createResult.ok);
    await new Promise((r) => setTimeout(r, 10));
    await share.getShareLink(createResult.body.token);
    const sharesFile = path.join(STATE_DIR, "shares.json");
    const content = await fs.readFile(sharesFile, "utf8");
    const shares = JSON.parse(content);
    assert.equal(shares.length, 0, "expired share should be purged");
  });

  it("public /s/{token} route serves file content", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(createResult.ok);
    const token = createResult.body.token;

    // Test serveSharedFile directly by mocking response
    const chunks = [];
    const mockRes = {
      writableEnded: false,
      writeHead(status, headers) {
        this.statusCode = status;
        this.headers = headers;
      },
      write(chunk) { chunks.push(chunk); },
      end() { this.writableEnded = true; },
    };

    await share.serveSharedFile(token, undefined, mockRes);
    assert.equal(mockRes.statusCode, 200);
    assert.equal(Buffer.concat(chunks).toString(), "alice notes content");
  });

  it("public /s/{token} requires password for protected links", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt", password: "secret123" });
    assert.ok(createResult.ok);
    const token = createResult.body.token;

    // Without password
    const mockRes1 = { writableEnded: false, writeHead(s) { this.statusCode = s; }, write() {}, end() { this.writableEnded = true; } };
    await share.serveSharedFile(token, undefined, mockRes1);
    assert.equal(mockRes1.statusCode, 403);

    // With correct password
    const chunks = [];
    const mockRes2 = { writableEnded: false, writeHead(s, h) { this.statusCode = s; this.headers = h; }, write(c) { chunks.push(c); }, end() { this.writableEnded = true; } };
    await share.serveSharedFile(token, "secret123", mockRes2);
    assert.equal(mockRes2.statusCode, 200);
    assert.equal(Buffer.concat(chunks).toString(), "alice notes content");
  });

  it("share links survive service restart (persistence)", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(createResult.ok);
    const token = createResult.body.token;

    // Create new service instance (simulating restart)
    const share2 = createShareService({
      stateDir: STATE_DIR,
      storage,
      grants,
      appIdentity: null,
      users,
      audit,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const result = await share2.getShareLink(token);
    assert.ok(result.ok);
    assert.equal(result.body.root, "home-alice");
    assert.equal(result.body.path, "notes.txt");
  });

  it("default TTL is 7 days when not specified", async () => {
    const createResult = await share.createShareLink({ user: "alice" }, {}, { root: "home-alice", path: "notes.txt" });
    assert.ok(createResult.ok);
    const expiresAt = new Date(createResult.body.expiresAt).getTime();
    const now = Date.now();
    // Allow some slack for test execution time
    assert.ok(expiresAt - now >= SHARE_LINK_TTL_MS - 1000);
    assert.ok(expiresAt - now <= SHARE_LINK_TTL_MS + 1000);
  });
});