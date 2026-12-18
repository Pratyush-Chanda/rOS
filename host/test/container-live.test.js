/**
 * Stage 5 integration check against a real container engine.
 *
 * This file is skipped unless the environment names an engine, so the ordinary
 * test run needs no container engine at all:
 *
 *   ROS_CONTAINER_ENGINE=docker \
 *   DOCKER_HOST=unix:///run/user/1000/docker-rootless.sock \
 *     node --test host/test/container-live.test.js
 *
 * The engine must be the rootless one. The adapter refuses a rootful engine,
 * and this file checks that it does.
 *
 * The checks here are the ones that cannot be made with a fake engine: that
 * the real engine accepts the isolation flags, that the real engine's own
 * description of the container agrees with what was asked for, and that the
 * real engine reports the application as running.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { after, before, describe, it } from "node:test";

import { createContainerAdapter } from "../runtime-container.js";
import { createGrantStore } from "../grants.js";
import { createStorage } from "../storage.js";

const ENGINE = process.env.ROS_CONTAINER_ENGINE ?? null;
const IMAGE = process.env.ROS_CONTAINER_IMAGE ?? null;

const describeEngine = ENGINE && IMAGE ? describe : describe.skip;

describeEngine("container adapter — against a real engine", () => {
  let workspace;
  let adapter;
  let app;
  let containerName;

  before(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-container-live-"));
    const userRoot = path.join(workspace, "alice");
    fs.mkdirSync(userRoot, { recursive: true });
    const roots = [{ id: "user-alice", path: userRoot, kind: "user", owner: "alice", readOnly: false }];
    const stateDir = path.join(workspace, "state");
    const storage = createStorage({ roots });
    const grants = createGrantStore({ stateDir, roots });
    adapter = createContainerAdapter({
      binary: ENGINE,
      endpoint: process.env.DOCKER_HOST ?? process.env.CONTAINER_HOST ?? null,
      storage,
      grants,
      roots,
      stateDir,
      uid: process.getuid(),
    });
    app = {
      id: "notes",
      version: "1.0.0",
      identityId: "notes",
      owner: "alice",
      manifest: {
        schemaVersion: 1,
        id: "notes",
        name: "Notes",
        version: "1.0.0",
        // A command that stays alive, so that the engine reports a running
        // container rather than one that has already exited.
        runtime: { kind: "oci", image: IMAGE, entrypoint: ["sleep", "300"] },
        permissions: { storage: [] },
      },
      permissions: [],
    };
  });

  after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it("creates a container whose isolation the engine confirms", async () => {
    const result = await adapter.create(app);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.digest, IMAGE.split("@")[1]);
    assert.equal(result.containers[0], "ros-notes-notes");
    containerName = result.containers[0];
  });

  it("the engine's own description agrees with the isolation that was asked for", () => {
    const env = { ...process.env };
    if (process.env.DOCKER_HOST) env.DOCKER_HOST = process.env.DOCKER_HOST;
    if (process.env.CONTAINER_HOST) env.CONTAINER_HOST = process.env.CONTAINER_HOST;
    const inspected = JSON.parse(
      execFileSync(ENGINE, ["inspect", containerName], { env, encoding: "utf8" }),
    )[0];

    assert.equal(inspected.HostConfig.ReadonlyRootfs, true);
    assert.ok((inspected.HostConfig.CapDrop ?? []).includes("ALL"));
    assert.ok(
      (inspected.HostConfig.SecurityOpt ?? []).some((entry) => entry.includes("no-new-privileges")),
    );
    assert.equal(String(inspected.HostConfig.NetworkMode), "none");
    assert.equal(inspected.HostConfig.Privileged, false);
    assert.notEqual(String(inspected.HostConfig.PidMode).toLowerCase(), "host");
    assert.notEqual(String(inspected.HostConfig.IpcMode).toLowerCase(), "host");
    assert.equal(inspected.Config.User, "1000:1000");
    assert.equal(Number(inspected.HostConfig.Memory), 256 * 1024 * 1024);
    assert.equal(Number(inspected.HostConfig.PidsLimit), 128);
  });

  it("the container runs the image that was pinned, not merely a tag", () => {
    const env = { ...process.env };
    if (process.env.DOCKER_HOST) env.DOCKER_HOST = process.env.DOCKER_HOST;
    if (process.env.CONTAINER_HOST) env.CONTAINER_HOST = process.env.CONTAINER_HOST;
    const inspected = JSON.parse(
      execFileSync(ENGINE, ["inspect", containerName], { env, encoding: "utf8" }),
    )[0];
    // The engine names the image by tag, so the image the container runs is
    // resolved back to its digest and compared with the pinned one.
    const image = JSON.parse(
      execFileSync(ENGINE, ["image", "inspect", inspected.Image], { env, encoding: "utf8" }),
    )[0];
    const digests = (image.RepoDigests ?? []).map((entry) => String(entry).split("@")[1]);
    assert.ok(digests.includes(IMAGE.split("@")[1]), digests.join(", "));
  });

  it("starts the application and the engine reports it running", async () => {
    const started = await adapter.start(app);
    assert.equal(started.ok, true, JSON.stringify(started));
    const status = await adapter.status(app);
    assert.equal(status.state, "running", JSON.stringify(status));
    const health = await adapter.health(app);
    assert.equal(health.ok, true, JSON.stringify(health));
    assert.equal(health.status, "healthy");
  });

  it("stops and removes the container", async () => {
    const stopped = await adapter.stop(app);
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    const removed = await adapter.remove(app);
    assert.equal(removed.ok, true, JSON.stringify(removed));
  });

  it("refuses a grant whose path the engine would read differently", async () => {
    // The engine's mount specification is comma-separated and keeps the last
    // value of a repeated key, so a path containing a comma could otherwise
    // mount a different host directory than the one that was granted.
    const awkwardRoot = path.join(workspace, "alice,source=/etc");
    fs.mkdirSync(awkwardRoot, { recursive: true });
    const awkwardRoots = [{ id: "user-alice", path: awkwardRoot, kind: "user", owner: "alice", readOnly: false }];
    const awkwardState = path.join(workspace, "awkward-state");
    const awkwardStorage = createStorage({ roots: awkwardRoots });
    const awkwardGrants = createGrantStore({ stateDir: awkwardState, roots: awkwardRoots });
    awkwardGrants.create({
      subject: { type: "app", id: "notes" },
      object: { rootId: "user-alice", path: "" },
      actions: ["read"],
      mode: "read-only",
      actor: "alice",
    });
    const awkwardAdapter = createContainerAdapter({
      binary: ENGINE,
      endpoint: process.env.DOCKER_HOST ?? process.env.CONTAINER_HOST ?? null,
      storage: awkwardStorage,
      grants: awkwardGrants,
      roots: awkwardRoots,
      stateDir: awkwardState,
      uid: process.getuid(),
    });
    const result = await awkwardAdapter.create(app);
    assert.equal(result.ok, false, "a path that cannot be written safely must be refused");
    assert.equal(result.reason, "unsupported_mount_path");
  });
});
