# Container runtime integration (Stage 5)

This document records the Stage 5 evaluation of container engines, the choice of
backend, the shape of the adapter, and — most importantly — the permissions that
the chosen backends **cannot** enforce. It is the reference for
`host/runtime-container.js`.

Status: **implemented** for the scope described here. The adapter is shipped and
verified; see [Verification](#verification) for the recorded evidence.

---

## 1. Why an adapter, and not an engine call

The browser desktop never talks to a container engine. The application manager
never talks to a container engine. The manager talks to a *runtime adapter*
(`host/runtime.js`), and the container adapter (`host/runtime-container.js`) is
the only module in the service that knows how a container is built.

This is the same rule the rest of the service follows: the frontend never
receives a shell, the API never accepts an arbitrary host command, and the
storage broker is the only thing that opens a host path. The engine is another
privileged neighbour, so it gets the same treatment — a narrow, fixed
interface, reached through one module.

## 2. Evaluation of the two candidate engines

The evaluation was performed on the host that would run the service.

### Rootless Podman 5.8.9

- Available in the Nobara 44 repositories under `Apache-2.0 AND BSD-2-Clause
  AND BSD-3-Clause AND ISC AND MIT AND MPL-2.0`.
- **Not installed on the evaluation host**, and it could not be installed
  without a password-bearing `sudo`. The Podman path is therefore implemented
  and unit-tested against a faithful fake engine, but **not** exercised against
  a live Podman daemon. This is recorded honestly rather than glossed over.
- Its per-user socket (`$XDG_RUNTIME_DIR/podman/podman.sock`) belongs to the
  unprivileged user by default. There is no rootful Podman socket to
  accidentally reach.
- Podman supports **pods**, which is what a Compose-like multi-service
  application needs.

### Rootless Docker 29.10.1

- Installed, but the installed daemon was **rootful**: `dockerd` ran as root
  and used `/var/lib/docker`.
- The rootless tooling was present and complete: `dockerd-rootless.sh`,
  `rootlesskit`, `rootlessctl`, `rootlesskit-docker-proxy`, `pasta`, `runc`,
  `/dev/fuse`, `newuidmap`, `newgidmap`.
- The prerequisites for rootless operation were confirmed:
  `/etc/subuid` and `/etc/subgid` both contain `user:524288:65536`,
  `/proc/sys/kernel/unprivileged_userns_clone` is `1`, and
  `/proc/sys/user/max_user_namespaces` is `62109`.
- A rootless daemon was brought up for the verification run:

  ```
  dockerd-rootless.sh --data-root=$HOME/.local/share/docker-rootless \
    --host=unix:///run/user/1000/docker-rootless.sock \
    --exec-root=/run/user/1000/docker-rootless-exec
  ```

  with `DOCKERD_ROOTLESS_ROOTLESSKIT_NET=pasta`,
  `DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=implicit`, and
  `DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false`. The daemon reported
  "Daemon has completed initialization" and
  `docker info --format '{{json .SecurityOptions}}'` returned
  `["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]`.
- Docker has **no pod support**. A multi-service application is therefore
  refused on Docker rather than given a weaker boundary.

### The decision

**Both are supported. Rootless Podman is the primary backend; rootless Docker
is accepted. Rootful Docker is rejected.**

| Criterion | Rootless Podman | Rootless Docker |
| --- | --- | --- |
| Rootless by default | Yes, per-user socket | Requires `dockerd-rootless.sh` |
| Distribution support | Common on Fedora/Nobara/RHEL, Debian/Ubuntu | Common everywhere Docker is |
| API stability | Stable CLI, stable socket API | Stable CLI, stable socket API |
| Operational cost | One daemon per user, started on demand | One daemon per user, started on demand |
| Pods (multi-service) | Supported | **Not supported** |
| Licence | Apache-2.0 plus permissive components | Apache-2.0 (Engine), Apache-2.0 (CLI) |

Podman is primary because its default socket is already per-user and
unprivileged, and because it is the only one of the two that can host a
multi-service application in a pod. Docker is accepted because it is more
widely deployed and because its rootless mode is well supported, but a Docker
deployment must point at its rootless socket explicitly: the configuration
refuses a Docker backend with no endpoint, because Docker's *default* socket
belongs to root.

Neither backend is coupled to the UI or to the API. The engine is chosen by a
configuration value, and the adapter detects the engine family from the binary
name.

## 3. Configuration

The container runtime is **off by default**. A service that has not been
configured cannot reach a container engine at all.

```json
{
  "runtimes": {
    "oci": {
      "enabled": true,
      "binary": "podman",
      "endpoint": "unix:///run/user/1000/podman/podman.sock",
      "limits": {
        "memory": "256M",
        "cpu": 1,
        "pids": 128,
        "scratchSize": "64m"
      }
    }
  }
}
```

- `binary` must be `podman` or `docker`.
- `endpoint` is required when `binary` is `docker`.
- The limits are validated at startup: `memory` must be a size such as `256M`,
  `cpu` a number between 0 and 64, `pids` an integer, `scratchSize` a size.

## 4. The isolation boundary, and how it is checked

The adapter applies its safe defaults unconditionally and then **reads the
engine's own description of the container back** and compares it with what it
asked for. A container that does not match is removed and the operation fails
with `isolation_not_enforced`. Declaring a boundary is cheap; this is the part
that makes the claim true.

### What every container gets

| Setting | Value | Why |
| --- | --- | --- |
| Root filesystem | read-only | The image cannot modify itself |
| Capabilities | `--cap-drop=ALL` | No capability is inherited |
| Privilege escalation | `--security-opt=no-new-privileges` | A setuid binary cannot gain privileges |
| User | `1000:1000` | The application never runs as root inside the container |
| User namespace | `keep-id` on Podman | The host user is mapped in, not a synthetic root |
| Host namespaces | none | No host PID, IPC, or network namespace |
| Network | `none` | No route off the host |
| Processes | `--pids-limit 128` | A fork bomb is bounded |
| Memory | `--memory 256M` | A memory hog is bounded |
| CPU | `--cpus 1` | A CPU hog is bounded |
| Scratch | `--tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m` | Writable space without setuid or exec |
| Labels | `ros.app=<id>`, `ros.managed=true` | rOS-managed containers are identifiable |

### What the read-back checks

`checkIsolation()` reads `docker inspect` / `podman inspect` output and reports
a problem for each of these:

- `privileged` — the container is privileged.
- `writable_root_filesystem` — the root filesystem is writable.
- `capabilities_not_dropped` — `ALL` is not in `CapDrop`.
- `no_new_privileges_missing` — `no-new-privileges` is not in `SecurityOpt`.
- `host_pid_namespace`, `host_ipc_namespace`, `host_network_namespace` — a host
  namespace was joined.
- `network_not_disabled` — the container is on a network it should not be on.
- `memory_limit_mismatch`, `pids_limit_mismatch` — a limit was not applied.
- `container_user_is_root` — the container user is root.
- `missing_mount:<path>`, `mount_access_mismatch:<path>` — a granted mount is
  absent, or is more writable than the grant allows.
- `mount_source_mismatch:<path>` — the mount is present but is bound to a
  different host path than the grant resolved to.
- `unexpected_mount:<path>` — the container has a mount the adapter never
  asked for. An image that declares a `VOLUME` produces one of these.
- `unexpected_publish:<port>`, `missing_publish:<port>` — the published port
  set is not exactly the approved set.
- `publish_not_loopback:<port>` — a published port is bound to an address
  other than loopback.

Any problem at all means the container is removed and the operation fails.

The read-back is deliberately a *whitelist* check rather than a spot check.
It asks the engine what it actually did and compares the answer against what
was authorised, field by field: every requested mount must be present, at the
right path, with the right access, and bound to the right host source; no
other mount may be present; and the set of published ports must be exactly the
approved set, each bound to loopback. A check that only confirms the
*presence* of what was requested would accept a container that also holds
something it was never given.

### The engine itself is checked too

A rootful daemon socket is equivalent to root on the host. The adapter
therefore refuses two things before it creates anything:

- **The service must not be root.** `uid === 0` is refused with
  `refusing_root_privilege`.
- **The engine must be the rootless one.** The adapter asks the engine what it
  is — `podman info --format '{{.Host.Security.Rootless}}'` or
  `docker info --format '{{json .SecurityOptions}}'` — and refuses with
  `engine_not_rootless` unless the answer says rootless.

## 5. Translating rOS permissions into runtime configuration

The rule is that **the manifest never grants access**. A manifest may ask for a
mount; only a *grant* can produce one.

### Storage

Mounts come from the grant store — the same store the Permissions window
reviews and revokes — filtered to the application's identity and excluding
revoked grants.

- Each approved grant becomes one bind mount under `/mnt/ros/<root>/<path>`.
- A read-only grant becomes a read-only mount; a read-write grant is left at
  the engine's default, which is read-write. The access field is expressed by
  *omission* for the writable case rather than by writing a flag, because the
  engine's mount grammar accepts `ro` as a bare field but rejects a bare `rw`
  as malformed. Writing `rw` would make every writable grant fail to install.
- The path is resolved through the Stage 3 storage broker, so the host path
  that reaches the engine is the canonicalised one, and a symlink escape is
  refused before it can happen.
- A grant on a **system** root is refused outright
  (`system_root_not_mountable`). Host-managed configuration is never handed to
  an application.
- The read-back checks that every mount is present with the right access and
  the right host source, and that the container has no mount that was not
  asked for.

#### Mount arguments are quoted, and some paths cannot be expressed

The engine's `--mount` grammar is comma-separated `key=value` fields, and a
repeated key keeps the **last** value it sees. A path containing a comma
would therefore be read as two fields, and the second one could carry a
different `source` than the one that was authorised. This is not a
hypothetical: a host path containing `,source=/etc` was confirmed against a
live engine to mount the host's `/etc` instead of the granted directory.

Two rules follow, and both are enforced:

1. Every field of every mount argument is quoted, so that no field can be
   split across a comma.
2. A path that cannot be represented unambiguously at all — one containing a
   double quote, a comma, or a control character — is refused with
   `unsupported_mount_path` rather than being passed to the engine in a form
   the engine might read differently. Storage canonicalisation permits such
   characters in a path segment, so the refusal is a runtime decision, not a
   path-validation one.

The quoting rules are engine-specific and only one engine's parser has been
verified here, which is why the second rule refuses rather than quotes: it
does not depend on the engine's parser agreeing with the expectation.

The read-back compares the mount source the engine reports against the host
path the grant resolved to, so even a mis-parsed argument cannot pass as
authorised.

**A revoked grant takes effect.** `start()` re-reads the grant store first. If
the mount set changed since the container was prepared, the container is
removed and rebuilt rather than started with access it no longer has.

#### Command

The manifest's `entrypoint` and `command` become the container's argument
vector: the image reference, then the command parts (entrypoint applied through
the engine's `--entrypoint` flag). The adapter builds the engine's argument
vector directly and never constructs a shell string, so nothing in a manifest
can influence what runs beyond the arguments it names.

### Network

| Request | Outcome |
| --- | --- |
| Inbound port | Enforceable. Published as `127.0.0.1:<hostPort>:<port>/tcp`. |
| Outbound connection | Enforceable. A per-instance network that is not internal; its published ports remain on `127.0.0.1` only. |
| Device access | **Not enforceable.** Refused at install time. |

The refusal happens at install time, not at run time. The manager asks the
adapter what it can hold (`adapter.enforces(request)`); a request the boundary
cannot hold is refused with `permission_not_enforceable` rather than granted
and quietly ignored.

**Why inbound is enforceable.** Publishing a port requires a network
namespace, so the adapter creates a per-application network with
`--internal`, which the engine reports as having no route off the host, and
publishes the port on the loopback interface only. The result is narrow in
both directions: the port is reachable from the host's loopback interface and
from nowhere else, and the container has no route to the internet.

**Why outbound is enforceable.** The adapter cannot narrow an allowed
egress to a set of destinations — a "permit this one host" rule would need a
filtering proxy, an egress firewall, or a network policy the engine does not
offer portably. What it can decide, per application, is whether the
container has a route off the host at all: an approved outbound connection
gets a per-instance network that is not internal, while a container without
that approval gets no network or an internal one only. The choice is applied
when the container is created, and the read-back verifies the network the
engine actually attached. Granting outbound access means exactly one thing:
the container may reach other networks; its published ports still remain on
`127.0.0.1` only.

The published set is verified after the fact rather than assumed. The
read-back asks the engine for its port bindings and requires that the set be
exactly the approved set, with every binding on `127.0.0.1` or `::1`. An
approved port that the engine did not publish, a port the adapter never asked
for, and a binding on a non-loopback address are each refused.

**Why devices are not.** `--device` gives a container the raw device node.
There is no narrower, portable form of that: either the application can talk
to the device or it cannot. rOS does not offer device access through the
container runtime.

### What this means for the permission model

The manifest schema already refused network and device requests for a runtime
that runs no code. Stage 5 extends the same rule to the container runtime: the
`none` adapter holds storage permissions only, and the container adapter holds
storage permissions, loopback-bound inbound ports, and outbound network
access only.

## 6. Image provenance, digest pinning, and rollback

### Digest pinning

A manifest that names an image by tag is refused with `image_not_pinned`. The
image reference must be `name@sha256:<64 hex digits>`. A tag can be pointed at
different content later; a digest cannot.

The image is pulled by its pinned reference, and the digest the engine resolved
is recorded in the state file and reported through the API as the application's
`provenance`.

### Integrity at run time

The health check compares the image that is running with the image that was
recorded. If the container's image resolves to a different digest, the health
report fails with `image_digest_mismatch` rather than reporting a healthy
application.

### Update and rollback

An update replaces the manifest in place, which would lose the version that was
there before. The manager therefore keeps a bounded history (ten entries) of
the replaced versions, each carrying the **whole manifest** — not just its
version — because the catalogue holds only the newest manifest for an
application. The manifest names its image by digest, so restoring it restores
the exact image that was running, not a tag that may have moved.

`POST /api/v1/apps/{id}/rollback` restores the last replaced version. A
rollback can itself be rolled back: the version being left takes the place of
the one being restored in the history. A caller who does not own the
application is refused with `not_owner`, and an application with no history is
refused with `no_rollback_available`.

## 7. Multi-service applications

A manifest may declare up to eight services. Each service is a container with
its own digest-pinned image; the whole set is one application.

**Multi-service support requires Podman.** A multi-service application is
placed in a **pod**, so that the services share a network namespace and a
lifetime. Docker has no pod support, so a multi-service application on Docker
is refused with `multi_service_unsupported` rather than given a weaker
boundary — for example, several containers on a shared bridge network.

Podman was not available on the verification host, so this path is implemented
and unit-tested against the fake engine but **not** exercised against a live
Podman daemon. This limitation is recorded here and in `docs/STATUS.md`.

## 8. What the container runtime cannot enforce

This is the honest list. Each of these is refused rather than approximated.

| Permission | Status | Why |
| --- | --- | --- |
| Storage read | Enforceable | A bind mount, read-only |
| Storage write | Enforceable | A bind mount, read-write, from a grant |
| Inbound loopback port | Enforceable | Published on `127.0.0.1` over an internal network |
| Outbound network | Enforceable | A per-instance network that is not internal; published ports stay loopback-only |
| Device access | **Not enforceable** | Device nodes cannot be scoped further |
| Host namespaces | **Not enforceable** | The container boundary refuses them outright; there is no partial grant |
| Kernel modules | **Not enforceable** | Requires host privilege |
| Time or host-clock manipulation | **Not enforceable** | Requires host privilege |
| Windows / GPU passthrough | **Not enforceable** | Requires host privilege and an engine-specific device path |

The pattern is consistent: a permission is offered only when the boundary can
hold it *narrowly*. Everything else is refused at install time with
`permission_not_enforceable`.

## 9. Verification

### Unit and integration checks

```
node --test host/test/service.test.js host/test/storage.test.js \
  host/test/apps.test.js host/test/apps-security.test.js \
  host/test/container.test.js
```

**214 checks, 214 pass, 0 fail** — service 41, storage 50, apps 44, apps-security 27, container 52.

`host/test/container.test.js` covers the adapter against a fake engine that
answers `inspect` from what it was told. The fake parses the mount arguments
the way the real engine does — comma-separated fields, last value of a
repeated key wins, bare fields rejected unless they are `ro` — so that the
round trip the adapter relies on is exercised honestly rather than against a
strawman:

- the safe defaults are actually passed to the engine;
- a container whose isolation does not match is refused and removed — one test
  per setting (privileged, capabilities, root user, writable root, network,
  host PID namespace, memory limit);
- an unpinned image never reaches the engine;
- mounts come from the grant store, not the manifest, and a revoked grant
  causes a rebuild;
- a mount path the engine would read differently is refused before anything
  is created;
- a mount the adapter did not ask for, or a mount whose source is not the
  granted path, is refused by the read-back;
- an approved inbound port is published on loopback over an internal network,
  and an unapproved one is not published at all;
- an approved outbound connection gets a per-instance network that is not
  internal, its published ports stay loopback-only, and a network the engine
  made internal is refused;
- a published port set that is not exactly the approved set, or that is bound
  off loopback, is refused by the read-back;
- a rootful engine, a non-rootless engine, and an unknown engine are all
  refused;
- a multi-service application is refused on Docker and placed in a pod on
  Podman;
- the manifest rules for `oci` runtimes;
- the configuration rules for the runtime;
- rollback restores the version and the digest that was pinned.

### Live check against a real engine

`host/test/container-live.test.js` is skipped unless the environment names an
engine, so the ordinary test run needs no container engine:

```
DOCKER_HOST=unix:///run/user/1000/docker-rootless.sock \
ROS_CONTAINER_ENGINE=docker \
ROS_CONTAINER_IMAGE=alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc \
  node --test host/test/container-live.test.js
```

**6 checks, 6 pass, 0 fail** against the running rootless Docker daemon:

- the container is created with the isolation verified;
- the engine's own description agrees with the isolation that was asked for —
  read-only root, `CapDrop: ["ALL"]`, `no-new-privileges`, `NetworkMode:
  "none"`, not privileged, no host PID or IPC namespace, `Config.User:
  "1000:1000"`, `Memory: 268435456`, `PidsLimit: 128`;
- the container runs the image that was pinned, resolved back to its digest;
- the application starts and the engine reports it running and healthy;
- the application stops and the container is removed;
- a grant whose path the engine would read differently is refused.

### Defects found by the live check and fixed

The live run against a real engine was what exposed the mount grammar. Three
defects were reproduced against the running daemon and then fixed:

1. **A comma in a mounted path could redirect the mount.** The engine keeps
   the last value of a repeated key, so a host path containing
   `,source=/etc` was parsed as two `source` fields and the container was
   given the host's `/etc` instead of the granted directory. The read-back
   accepted it, because it compared only the destination and the access
   mode. Fixed by quoting each field, refusing paths that cannot be
   expressed safely (`unsupported_mount_path`), and comparing the reported
   mount source against the granted host path. The same reproduction now
   returns `unsupported_mount_path` instead of installing.
2. **A read-write grant could never install.** The adapter wrote `rw` as a
   bare access field, but the engine's grammar requires `key=value` for
   anything other than `ro` and rejects a bare `rw` as malformed. Fixed by
   omitting the access field for the writable case, which is the engine's
   default. A read-write grant now installs with `RW: true`.
3. **A mount the adapter never asked for went unnoticed.** An image that
   declares a `VOLUME` makes the engine add an anonymous writable mount, and
   the read-back only checked that requested mounts were present. Fixed by
   rejecting any reported mount that was not requested
   (`unexpected_mount:<path>`).

The same pass added verification of the published port set, which had been
requested but never checked.

### Not verified

- **Podman.** Not installed on the evaluation host and not installable without
  a password-bearing `sudo`. The Podman-specific behaviour — `keep-id`, pods,
  and the `--internal` network — is implemented and unit-tested against the
  fake engine, but has not been run against a live Podman daemon. The quoted
  mount-argument format was likewise verified against Docker only; it follows
  the shared `--mount` grammar, but that is an expectation rather than a
  measurement for Podman.
- **The rootless Docker daemon used for the live check was started by hand**
  for the verification run. It is not part of the service, and the service
  does not manage it.

## 10. Operational notes

- The service never starts, stops, or reconfigures a container engine. If the
  engine is not running, the container runtime reports `engine_unavailable`.
- The engine is reached as an argument vector, never through a shell, so
  nothing in a manifest or a grant can become a command.
- Container state is kept in `<stateDir>/containers.json`, written atomically
  with mode `0600`.
- A container that fails its isolation check is removed before the operation
  returns, so a container that was not safe never runs.
