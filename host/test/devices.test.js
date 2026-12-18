/**
 * Stage 6 tests: hardware device access with explicit policy.
 *
 * Built-in node:test only - the service has no npm dependencies.
 *
 * The checks here are the adversarial ones. A device path is a host path, so it
 * has to be canonicalised the way a storage path is: absolute, under the
 * allowed prefix, with no `..`, no control characters, and no backslash. A
 * request must never be able to name a host path of its own. A symlink is not a
 * device. And a policy that nobody has decided is not a grant.
 *
 * The scanner is injected, so no test ever touches the real /dev.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { canonicaliseDevicePath, createDeviceService, deviceRoutes } from "../devices.js";

let workspace;
let stateDir;

const SCANNED = [
  { id: "tty-usb0", path: "/dev/ttyUSB0", kind: "serial", label: "USB serial port" },
  { id: "video0", path: "/dev/video0", kind: "video" },
  { id: "snd-pcm", path: "/dev/snd/pcm0", kind: "audio" },
];

/**
 * A scanner that reports the fixed list, plus whatever the test adds.
 */
function makeScanner(extra = []) {
  return async () => [...SCANNED, ...extra];
}

/**
 * An application registry with one app owned by alice.
 */
const appIdentity = {
  get(id) {
    if (id === "com.example.recorder") return { id, owner: "alice" };
    return null;
  },
};

function makeService({ scanner = makeScanner(), ...rest } = {}) {
  return createDeviceService({
    stateDir,
    scanner,
    appIdentity,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    ...rest,
  });
}

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-devices-"));
  stateDir = path.join(workspace, "state");
  fs.mkdirSync(stateDir, { recursive: true });
});

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

describe("device inventory", () => {
  it("keeps the devices the scanner reports", async () => {
    const service = makeService();
    const devices = await service.listDevices();
    assert.equal(devices.length, 3);
    const tty = devices.find((device) => device.id === "tty-usb0");
    assert.equal(tty.path, "/dev/ttyUSB0");
    assert.equal(tty.kind, "serial");
    assert.equal(tty.valid, true);
    assert.equal(tty.symlink, false);
  });

  it("keeps an operator-declared device in the inventory", async () => {
    const service = makeService();
    const declared = service.declareDevice({
      id: "printer0",
      path: "/dev/lp0",
      kind: "printer",
      actor: "admin",
    });
    assert.equal(declared.ok, true);
    assert.equal(declared.device.path, "/dev/lp0");

    const devices = await service.listDevices();
    assert.ok(devices.some((device) => device.id === "printer0"));
  });

  it("refuses to declare a device with a path outside the allowed prefix", async () => {
    const service = makeService();
    const result = service.declareDevice({ id: "passwd", path: "/etc/passwd", actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_not_allowed");
  });

  it("refuses to declare a device with a path containing ..", async () => {
    const service = makeService();
    const result = service.declareDevice({ id: "escape", path: "/dev/../etc/shadow", actor: "admin" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_traversal");
  });

  it("refuses a device id that is not a plain name", async () => {
    const service = makeService();
    for (const id of ["../etc", "a/b", "", "a".repeat(65), ".hidden"]) {
      const result = service.declareDevice({ id, path: "/dev/ttyUSB0", actor: "admin" });
      assert.equal(result.ok, false, `expected ${id} to be refused`);
      assert.equal(result.reason, "invalid_device_id");
    }
  });
});

describe("device path canonicalisation", () => {
  it("accepts an absolute path under an allowed prefix", () => {
    const result = canonicaliseDevicePath("/dev/ttyUSB0", ["/dev"]);
    assert.equal(result.ok, true);
    assert.equal(result.path, "/dev/ttyUSB0");
  });

  it("refuses a relative path", () => {
    const result = canonicaliseDevicePath("dev/ttyUSB0", ["/dev"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "relative_path");
  });

  it("refuses a path with a .. segment", () => {
    const result = canonicaliseDevicePath("/dev/../etc/passwd", ["/dev"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_traversal");
  });

  it("refuses a path outside the allowed prefix", () => {
    const result = canonicaliseDevicePath("/etc/passwd", ["/dev"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_not_allowed");
  });

  it("refuses a path that only shares a prefix with the allowed one", () => {
    const result = canonicaliseDevicePath("/devices/ttyUSB0", ["/dev"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "path_not_allowed");
  });

  it("refuses a path with a control character", () => {
    const result = canonicaliseDevicePath("/dev/tty\u0000USB0", ["/dev"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_path");
  });

  it("refuses a path with a backslash", () => {
    const result = canonicaliseDevicePath("/dev\\ttyUSB0", ["/dev"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_path");
  });
});

describe("device access policy", () => {
  it("refuses an access request when no policy matches", async () => {
    const service = makeService();
    const result = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "no_policy");
  });

  it("refuses an access request for a device that is not in the inventory", async () => {
    const service = makeService();
    const result = await service.evaluate({
      deviceId: "no-such-device",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "unknown_device");
  });

  it("refuses a device whose path is outside the allowed prefix", async () => {
    const service = makeService({ scanner: makeScanner([{ id: "rogue", path: "/etc/shadow" }]) });
    const devices = await service.listDevices();
    const rogue = devices.find((device) => device.id === "rogue");
    assert.equal(rogue.valid, false);
    assert.equal(rogue.invalidReason, "path_not_allowed");

    // A policy cannot even be raised for it.
    const created = await service.createPolicy({
      deviceId: "rogue",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    assert.equal(created.ok, false);
    assert.equal(created.reason, "path_not_allowed");

    const result = await service.evaluate({
      deviceId: "rogue",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "path_not_allowed");
  });

  it("refuses a device whose path contains a .. segment", async () => {
    const service = makeService({ scanner: makeScanner([{ id: "escape", path: "/dev/../etc/shadow" }]) });
    const devices = await service.listDevices();
    const escape = devices.find((device) => device.id === "escape");
    assert.equal(escape.valid, false);
    assert.equal(escape.invalidReason, "path_traversal");

    const result = await service.evaluate({
      deviceId: "escape",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "path_traversal");
  });

  it("refuses a symlinked device and records it as a symlink", async () => {
    const service = makeService({
      scanner: makeScanner([{ id: "link0", path: "/dev/ttyUSB1", symlink: true }]),
    });
    const devices = await service.listDevices();
    const link = devices.find((device) => device.id === "link0");
    assert.equal(link.symlink, true);

    const created = await service.createPolicy({
      deviceId: "link0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    assert.equal(created.ok, false);
    assert.equal(created.reason, "symlink_not_allowed");

    const result = await service.evaluate({
      deviceId: "link0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "symlink_not_allowed");
  });

  it("treats a pending decision as not an approval", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    assert.equal(created.ok, true);
    assert.equal(created.policy.decision, "pending");

    const result = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "decision_pending");
  });

  it("allows access once the owner approves the policy", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      mode: "read-only",
      actions: ["read"],
      actor: "alice",
    });
    assert.equal(created.ok, true);

    const decided = service.decidePolicy({
      id: created.policy.id,
      decision: "approved",
      actor: "alice",
    });
    assert.equal(decided.ok, true);
    assert.equal(decided.policy.decision, "approved");

    const result = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, true);
    assert.equal(result.reason, "granted");
  });

  it("refuses access after the owner denies the policy", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    service.decidePolicy({ id: created.policy.id, decision: "denied", actor: "alice" });

    const result = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "decision_denied");
  });

  it("refuses access again after the policy is revoked", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    service.decidePolicy({ id: created.policy.id, decision: "approved", actor: "alice" });

    const before = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(before.allowed, true);

    const revoked = service.revokePolicy({ id: created.policy.id, actor: "alice", reason: "no longer needed" });
    assert.equal(revoked.ok, true);

    const after = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(after.allowed, false);
    assert.equal(after.reason, "no_policy");
  });

  it("keeps the policies of different subjects apart", async () => {
    const service = makeService();
    const alice = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "bob" },
      actor: "bob",
    });
    service.decidePolicy({ id: alice.policy.id, decision: "approved", actor: "alice" });

    const aliceResult = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(aliceResult.allowed, true);

    const bobResult = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "bob" },
      action: "read",
    });
    assert.equal(bobResult.allowed, false);
    assert.equal(bobResult.reason, "decision_pending");
  });

  it("refuses a write action under a read-only policy", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      mode: "read-only",
      actions: ["read"],
      actor: "alice",
    });
    service.decidePolicy({ id: created.policy.id, decision: "approved", actor: "alice" });

    const read = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(read.allowed, true);

    const write = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "write",
    });
    assert.equal(write.allowed, false);
    assert.equal(write.reason, "action_not_allowed");
  });

  it("refuses a policy that asks for write access in read-only mode", async () => {
    const service = makeService();
    const result = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      mode: "read-only",
      actions: ["read", "write"],
      actor: "alice",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_mode");
  });

  it("refuses a policy for an unknown action", async () => {
    const service = makeService();
    const result = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actions: ["format"],
      actor: "alice",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_actions");
  });

  it("does not let one user decide another user's policy", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    const decided = service.decidePolicy({
      id: created.policy.id,
      decision: "approved",
      actor: "bob",
    });
    assert.equal(decided.ok, false);
    assert.equal(decided.reason, "not_owner");

    const result = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "decision_pending");
  });

  it("does not let one user revoke another user's policy", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    const revoked = service.revokePolicy({ id: created.policy.id, actor: "bob" });
    assert.equal(revoked.ok, false);
    assert.equal(revoked.reason, "not_owner");
  });

  it("lets the owner of an application decide its policy", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "app", id: "com.example.recorder" },
      actor: "alice",
    });
    assert.equal(created.ok, true);

    const stranger = service.decidePolicy({
      id: created.policy.id,
      decision: "approved",
      actor: "bob",
    });
    assert.equal(stranger.ok, false);
    assert.equal(stranger.reason, "not_owner");

    const owner = service.decidePolicy({
      id: created.policy.id,
      decision: "approved",
      actor: "alice",
    });
    assert.equal(owner.ok, true);

    const result = await service.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "app", id: "com.example.recorder" },
      action: "read",
    });
    assert.equal(result.allowed, true);
  });

  it("refuses a policy for an unknown application", async () => {
    const service = makeService();
    const result = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "app", id: "com.example.unknown" },
      actor: "alice",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_app");
  });
});

describe("policy visibility", () => {
  it("does not show one user's policies to another user", async () => {
    const service = makeService();
    await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    await service.createPolicy({
      deviceId: "video0",
      subject: { type: "user", id: "bob" },
      actor: "bob",
    });

    const aliceView = service.listPolicies({ requester: "alice" });
    assert.equal(aliceView.length, 1);
    assert.equal(aliceView[0].subject.id, "alice");

    const bobView = service.listPolicies({ requester: "bob" });
    assert.equal(bobView.length, 1);
    assert.equal(bobView[0].subject.id, "bob");

    const anonymous = service.listPolicies({ requester: null });
    assert.equal(anonymous.length, 0);
  });

  it("shows an administrator every policy", async () => {
    const service = makeService();
    await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    await service.createPolicy({
      deviceId: "video0",
      subject: { type: "user", id: "bob" },
      actor: "bob",
    });

    const adminView = service.listPolicies({ requester: "admin", isAdmin: true });
    assert.equal(adminView.length, 2);
    const subjects = adminView.map((policy) => policy.subject.id).sort();
    assert.deepEqual(subjects, ["alice", "bob"]);
  });

  it("shows an application policy to the owner of the application", async () => {
    const service = makeService();
    await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "app", id: "com.example.recorder" },
      actor: "alice",
    });
    const aliceView = service.listPolicies({ requester: "alice" });
    assert.equal(aliceView.length, 1);
    const bobView = service.listPolicies({ requester: "bob" });
    assert.equal(bobView.length, 0);
  });

  it("does not let one user read another user's policy", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    assert.equal(service.getPolicy({ id: created.policy.id, requester: "bob" }), null);
    assert.equal(service.getPolicy({ id: created.policy.id, requester: "alice" }).id, created.policy.id);
    assert.equal(service.getPolicy({ id: created.policy.id, requester: "admin", isAdmin: true }).id, created.policy.id);
  });
});

describe("revocation history", () => {
  it("records a revocation in the history", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    service.decidePolicy({ id: created.policy.id, decision: "approved", actor: "alice" });
    service.revokePolicy({ id: created.policy.id, actor: "alice", reason: "device removed" });

    const history = service.history({ requester: "alice" });
    assert.equal(history.length, 1);
    assert.equal(history[0].policyId, created.policy.id);
    assert.equal(history[0].deviceId, "tty-usb0");
    assert.equal(history[0].subject.id, "alice");
    assert.equal(history[0].decision, "approved");
    assert.equal(history[0].reason, "device removed");
  });

  it("keeps the history bounded", async () => {
    const service = makeService({ historyLimit: 5 });
    for (let index = 0; index < 12; index += 1) {
      const created = await service.createPolicy({
        deviceId: "tty-usb0",
        subject: { type: "user", id: "alice" },
        actor: "alice",
      });
      service.revokePolicy({ id: created.policy.id, actor: "alice" });
    }
    const history = service.history({ requester: "alice" });
    assert.equal(history.length, 5);
  });

  it("does not show one user's revocations to another user", async () => {
    const service = makeService();
    const alice = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    service.revokePolicy({ id: alice.policy.id, actor: "alice" });
    const bob = await service.createPolicy({
      deviceId: "video0",
      subject: { type: "user", id: "bob" },
      actor: "bob",
    });
    service.revokePolicy({ id: bob.policy.id, actor: "bob" });

    assert.equal(service.history({ requester: "alice" }).length, 1);
    assert.equal(service.history({ requester: "bob" }).length, 1);
    assert.equal(service.history({ requester: "admin", isAdmin: true }).length, 2);
  });

  it("refuses to revoke a policy twice", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    assert.equal(service.revokePolicy({ id: created.policy.id, actor: "alice" }).ok, true);
    const again = service.revokePolicy({ id: created.policy.id, actor: "alice" });
    assert.equal(again.ok, false);
    assert.equal(again.reason, "already_revoked");
  });
});

describe("persistence", () => {
  it("keeps the state file private", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    service.decidePolicy({ id: created.policy.id, decision: "approved", actor: "alice" });

    const mode = fs.statSync(service.file).mode & 0o777;
    assert.equal(mode, 0o600);
  });

  it("reads the policies back from the state file", async () => {
    const service = makeService();
    const created = await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    service.decidePolicy({ id: created.policy.id, decision: "approved", actor: "alice" });

    // A second service over the same state directory sees the same decision.
    const reopened = makeService();
    const result = await reopened.evaluate({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      action: "read",
    });
    assert.equal(result.allowed, true);
  });
});

describe("device routes", () => {
  it("builds routes that all need the devices.manage permission", () => {
    const service = makeService();
    const routes = deviceRoutes({ devices: service });
    assert.ok(routes.length > 0);
    for (const route of routes) {
      assert.equal(route.permission, "devices.manage");
      assert.ok(route.path.startsWith("/api/v1/devices"));
      assert.equal(typeof route.handler, "function");
    }
  });

  it("refuses an access request that carries a host path", async () => {
    const service = makeService();
    const routes = deviceRoutes({ devices: service });
    const access = routes.find((route) => route.method === "POST" && route.path === "/api/v1/devices/access");
    const result = await access.handler({
      session: { user: "alice", permissions: ["devices.manage"] },
      body: { deviceId: "tty-usb0", action: "read", path: "/etc/passwd" },
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.reason, "path_not_allowed");
  });

  it("does not let a user ask about another user's device access", async () => {
    const service = makeService();
    const routes = deviceRoutes({ devices: service });
    const access = routes.find((route) => route.method === "POST" && route.path === "/api/v1/devices/access");
    const result = await access.handler({
      session: { user: "alice", permissions: ["devices.manage"] },
      body: { deviceId: "tty-usb0", action: "read", subject: { type: "user", id: "bob" } },
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.reason, "not_owner");
  });

  it("returns the refusal reason for a refused access request", async () => {
    const service = makeService();
    const routes = deviceRoutes({ devices: service });
    const access = routes.find((route) => route.method === "POST" && route.path === "/api/v1/devices/access");
    const result = await access.handler({
      session: { user: "alice", permissions: ["devices.manage"] },
      body: { deviceId: "tty-usb0", action: "read" },
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.reason, "no_policy");
  });

  it("lets a user approve their own policy through the routes", async () => {
    const service = makeService();
    const routes = deviceRoutes({ devices: service });
    const create = routes.find(
      (route) => route.method === "POST" && route.path === "/api/v1/devices/policies",
    );
    const created = await create.handler({
      session: { user: "alice", permissions: ["devices.manage"] },
      body: { deviceId: "tty-usb0", mode: "read-only", actions: ["read"] },
    });
    assert.equal(created.status, 201);

    const decide = routes.find(
      (route) => route.method === "POST" && route.path === "/api/v1/devices/policies/{id}/decision",
    );
    const decided = await decide.handler({
      session: { user: "alice", permissions: ["devices.manage"] },
      params: { id: created.body.policy.id },
      body: { decision: "approved" },
    });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.policy.decision, "approved");

    const access = routes.find((route) => route.method === "POST" && route.path === "/api/v1/devices/access");
    const allowed = await access.handler({
      session: { user: "alice", permissions: ["devices.manage"] },
      body: { deviceId: "tty-usb0", action: "read" },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.allowed, true);
  });

  it("shows an administrator every policy through the routes", async () => {
    const service = makeService();
    await service.createPolicy({
      deviceId: "tty-usb0",
      subject: { type: "user", id: "alice" },
      actor: "alice",
    });
    const routes = deviceRoutes({ devices: service });
    const list = routes.find((route) => route.method === "GET" && route.path === "/api/v1/devices/policies");

    const userView = await list.handler({
      session: { user: "alice", permissions: ["devices.manage"] },
    });
    assert.equal(userView.body.policies.length, 1);

    const adminView = await list.handler({
      session: { user: "admin", permissions: ["devices.manage", "system.admin"] },
    });
    assert.equal(adminView.body.policies.length, 1);
    assert.equal(adminView.body.policies[0].subject.id, "alice");
  });
});
