# rOS architecture

## 1. Product direction

rOS is intended to become a self-hosted computing environment managed through a browser-based desktop. A Linux machine provides the host resources; the browser presents the desktop and management UI.

The defining architectural rule is that the owner controls which users and applications can access which data and capabilities. The UI is not itself a security boundary. Permissions must be enforced by the host service and the operating system.


## 2. Transitional architecture

The current repository contains the browser desktop prototype only. The intended platform adds a host service in a later stage.

~~~text
Current repository
┌────────────────────────────────────────────┐
│ Browser                                    │
│                                            │
│ index.html                                 │
│ vmlinuz.js (module bootstrapper)           │
│ ros namespace and JavaScript modules      │
│ desktop / panel / window manager           │
│ .rdi import/export                         │
└────────────────────────────────────────────┘

Intended future platform
┌────────────────────────────────────────────┐
│ Browser                                    │
│ rOS Desktop                                │
│ windows · launcher · settings · app views │
└─────────────────────┬──────────────────────┘
                      │ authenticated, versioned API
┌─────────────────────▼──────────────────────┐
│ rOS host service                           │
│ identity · API · policy · events           │
├──────────────┬──────────────┬──────────────┤
│ Storage      │ App manager  │ System       │
│ broker       │ and runtime  │ information  │
├──────────────┴──────────────┴──────────────┤
│ Permission evaluation and audit            │
└─────────────────────┬──────────────────────┘
                      │ narrowly scoped OS interfaces
┌─────────────────────▼──────────────────────┐
│ Linux host                                 │
│ filesystems · processes · networking      │
│ services · optional container engine      │
└────────────────────────────────────────────┘
~~~

The future service may be called `rosd`; that name is a proposal, not a current binary or stable interface.

## 3. Current browser implementation

### Entry and bootstrap

- `index.html` supplies the splash screen and loads `vmlinuz.js`.
- `vmlinuz.js` imports `init.js` first, reads `etc/modules.json`, and loads the remaining modules in order.
- String entries in the module list are loaded from `initrd/init/modules/`.
- Object entries provide a name and a path for additional modules such as the desktop and panel.
- A required module failure calls `ros.panic`; an optional userspace module failure is logged and boot continues.
- The bootstrapper removes the splash and emits `kernel:ready`.

The terms `vmlinuz`, `kernel`, and `initrd` are currently part of the project's OS-inspired naming. They do not indicate that the browser is booting a real kernel or using a Linux initramfs.

### Desktop

- `window_manager.js` supplies window creation and lifecycle operations.
- `panel.js` supplies the top panel, window taskbar, clock, and power menu.
- `desktop.js` supplies desktop icons, folder browsing, basic previews, and the app dock.
- `theme.js` loads `etc/theme.json` and publishes CSS custom properties.

### User diskette and data

- `diskman.js` creates and loads `.rdi` archive files.
- `crypto.js` implements the `RDI1` encrypted wrapper using PBKDF2-SHA256 and AES-256-GCM.
- `libarchive.js` handles archive packing and unpacking.
- Loaded archive content is copied into the in-memory `ros.fs` store; this is not a mount of the host filesystem.

### Other modules

- `apps.js` is a registry of JavaScript launch callbacks.
- `fs.js`, `memfs.js`, and `cache.js` are in-memory stores.
- `proc.js` provides simulated task records and uptime.
- `shell.js` implements a small set of demonstration commands.
- `events.js` and `ipc.js` are browser event-based communication helpers.
- `power.js` performs browser-level restart/close behaviour.
- `tauri.js` detects an optional Tauri environment and exposes a limited window-control interface when available.

## 4. Host services

### Contract documents

The host-platform contract is written down in four documents. They are **proposed** until
the matching code is implemented and verified:

- [API.md](API.md) — the versioned local API: endpoint catalogue, error envelope,
  authentication, CSRF, origin rules, permission vocabulary, limits, and versioning.
- [HOST_SERVICE.md](HOST_SERVICE.md) — service responsibilities, trust boundaries, the
  threat model, and the privilege model.
- [IDENTITY.md](IDENTITY.md) — identity model, sessions, authentication, CSRF protection,
  and API authorisation.
- [DEPLOYMENT.md](DEPLOYMENT.md) — installation, configuration, logging, upgrade
  expectations, and how remote access will be added later.

### Implemented service (Stage 2)

`host/` contains `rosd`, the first part of this architecture: an unprivileged, loopback-only
Node.js service with no npm dependencies. It implements the session endpoints, the read-only
host information endpoints, and the audit event stream from the API catalogue. It performs no
arbitrary command execution and exposes no general-purpose shell. The browser-side client is
`initrd/init/modules/hostclient.js` (`ros.hostclient`), and the System Status window is
`lib/desktop/hoststatus.js`.

### Implemented storage broker and permission model (Stage 3)

The next part of `host/` is the storage broker and the permission model that guards it.

- `host/storage.js` is the storage broker. It works over an explicitly configured list of
  roots and never over the host filesystem at large. Each root carries an `id`, a host
  `path`, a `kind` of `system`, `user`, or `app`, an optional `owner`, and a `readOnly`
  flag; a `system` root is always read-only. Paths are canonicalised before use, and each
  operation opens the target with `O_NOFOLLOW` and then checks the opened descriptor
  against the root's real path, so a symlink cannot be substituted between the check and
  the use.
- `host/grants.js` is the permission service for storage. A grant names a subject, a root,
  a path scope, a set of actions (`read`, `write`, `list`), and a mode (`read-only` or
  `read-write`). A storage request needs both the route permission and an active grant
  that covers the path, so the API surface and the grant list stay separate controls.
  The request path is canonicalised once, and the same canonical form is matched
  against the grant scope and opened by the broker. Revocation keeps the grant in the
  history with a timestamp and the actor.
  Ownership keeps the kinds of data apart: a user uses a `user` root it owns, an
  application acts for the user that owns it, and only the application itself uses an
  `app` root. Grant issuance is limited too — an administrator may grant over any root,
  anyone else only over a root they own, and a `system` root is reserved for
  administrators.
- `host/appidentity.js` is the application identity registry. An application is registered
  with an id, an owner, and a label before any grant can name it, and a request may only
  act as an application whose identity is registered and owned by the signed-in user. A
  request that declares an unknown or unowned identity is refused rather than falling
  back to the user's own permissions.
- `lib/desktop/permissions.js` is the browser-side review and revocation window. It signs
  in, lists the visible roots and the grants for the signed-in subject, and revokes a
  grant.

### Implemented application management (Stage 4)

The next part of `host/` is the application management layer. It is where the
permission model stops being a list of grants and becomes something an owner
decides about.

- `host/manifest.js` is the versioned application manifest schema. A manifest is JSON,
  declares `schemaVersion`, and describes an application: its identity, its version,
  the runtime it needs, the permissions it asks for, and the resource limits it wants.
  A manifest is untrusted input and is never executed. A request that no runtime
  could enforce is refused at parse time rather than accepted and ignored. The schema
  is documented in [MANIFEST.md](MANIFEST.md).
- `host/catalogue.js` is the catalogue. It is a local directory of manifest files that
  is read on every call, so a manifest the operator adds or fixes is picked up without
  restarting the service. A manifest that does not validate is skipped and recorded
  with its reason rather than taking the catalogue down.
- `host/runtime.js` is the runtime adapter contract. The application manager never
  talks to a runtime directly; it talks to an adapter that declares an isolation
  boundary and states that the boundary is enforced. An adapter that does not is
  refused at registration. The `none` adapter, which carries no executable code,
  is always registered. The container adapter is registered only when the
  container runtime is enabled in the configuration.
- `host/apps.js` is the application manager. It owns the installed applications, their
  state, their permission requests, and the grants behind an approved request.
  Installing an application creates permission requests that are *pending*; nothing is
  granted until the owner decides, and an application with a pending request cannot
  start. Approving a request creates a real grant in the Stage 3 grant store, subject
  to the same ownership rules. Removing an application revokes every grant it held
  before it releases its identity. Install, update, and removal are journalled and
  every step is idempotent, so an interrupted operation is replayed at startup and
  ends in the same place as one that was never interrupted.
- `lib/desktop/appmanager.js` is the browser-side applications window. It lists the
  catalogue and the installed applications, shows the isolation boundary each runtime
  actually enforces, and offers the install, start, stop, update, and remove controls
  and the approve and deny controls for permission requests.

### Implemented container runtime (Stage 5)

- `host/runtime-container.js` is the container adapter. It is the only code that
  talks to the OCI engine; the browser and the API never do. The engine is
  invoked as an argument vector with no shell, so a manifest cannot inject a
  command.
- The adapter drives a **rootless** engine (Podman preferred, rootless Docker
  accepted, rootful Docker rejected) and refuses to run when the service is
  running as root or the engine reports itself as rootful.
- Safe defaults are applied unconditionally: read-only root filesystem, all
  capabilities dropped, `no-new-privileges`, a non-root user, a PID limit, a
  memory limit, a CPU limit, a small noexec tmpfs for scratch space, no host
  PID or IPC namespace, and no network unless an inbound port was approved.
- The defaults are then **read back** from the engine's own inspect output and
  compared against what was requested. A container whose inspected state does
  not match is removed and the install is refused with
  `isolation_not_enforced`. The boundary is verified, not assumed. The read-back
  is a whitelist check: every requested mount must be present with the right
  access and host source, the container must hold no mount that was not
  requested, and the published port set must be exactly the approved set, each
  bound to loopback.
- Storage grants become bind mounts under `/mnt/ros/<root>`; system roots are
  refused as not mountable. Each mount field is quoted, because the engine's
  mount grammar is comma-separated and an unquoted comma inside a path could
  carry a second `source` field; a path that cannot be expressed safely is
  refused with `unsupported_mount_path`. Approved inbound ports are published
  on the loopback interface over an internal (no outbound) network. Outbound
  network and device access are refused as not enforceable.
- Images must be pinned by digest (`name@sha256:...`). The resolved digest is
  recorded with the installation, is checked on every health check, and is
  restored by a rollback.
- Multi-service applications are supported through a Podman pod. Docker is
  refused for multi-service applications because it has no equivalent
  construct.
- The adapter records what it created in a state file so that a failed install
  can be cleaned up and an interrupted operation can be replayed.

See `docs/CONTAINERS.md` for the engine evaluation, the exact boundary, the
permission translation, and what cannot be enforced.

### Implemented platform features (Stage 6)

Stage 6 added eight independent feature tracks to the same host service. Each track
is a separate module with its own permission, its own state file, and its own
documentation, and each one is created only when its configuration section is present.
The eight feature tracks are reachable through the host API only; a ninth piece of
browser code, the Administration window (`lib/desktop/administration.js`), presents
them on the desktop. None of the Stage 6 changes alters the service's loopback-only
binding; remote access is still through an operator-installed reverse proxy.

| Track | Module | Permission | Document |
| --- | --- | --- | --- |
| Multi-user administration and roles | `host/users.js` | `users.manage` | `docs/USERS.md` |
| Backups, restore, snapshots | `host/backup.js` | `backups.manage` | `docs/BACKUP.md` |
| Application repository management | `host/repository.js` | `repository.manage` | `docs/REPOSITORY.md` |
| Tasks, notifications, monitoring | `host/tasks.js` | `tasks.manage` | `docs/TASKS.md` |
| Remote access and reverse proxy | `host/remote.js` | `remote.manage` | `docs/REMOTE.md` |
| Hardware device policy | `host/devices.js` | `devices.manage` | `docs/DEVICES.md` |
| Update management and recovery | `host/updates.js` | `updates.manage` | `docs/UPDATES.md` |
| Import and export | `host/portability.js` | `platform.manage` | `docs/PORTABILITY.md` |
| Administration window | `lib/desktop/administration.js` | (uses the eight above) | — |

The Administration window loads as a userspace module (`etc/modules.json`, before
`panel`) and registers itself as the `administration` app. It signs in against the
host service, then opens one tab per track. Every value from the service is rendered
as `textContent`; the module never uses `innerHTML`. A tab whose permission the
caller does not hold shows an error instead of invented data.

The shared design points across the tracks:

- **The route contract lives in `host/routes.js`.** The feature modules do not import
  `host/api.js`, because `host/api.js` imports them. `host/routes.js` holds the API
  prefix and the two response helpers that the modules need, so there is no import
  cycle.
- **Default deny, one permission per track.** The seven new permissions are part of
  the fixed vocabulary in `host/policy.js`. A route without a declared permission is
  unreachable.
- **State is on disk, private, and bounded.** Every track keeps its state in its own
  file under the state directory, written with mode 0600 in a 0700 directory, and
  every list it keeps (history, journal, notifications) has a fixed cap.
- **No track executes anything the caller wrote.** A scheduled task names an action
  and a target id; a command, a script, or an argument list is refused. The update
  track checks a digest through an injected checker. The repository track fetches
  over HTTPS with credentials omitted and redirects refused.
- **Imported and fetched content is untrusted.** Repository entries and import
  documents are validated against the manifest schema before anything is recorded as
  usable.
- **The service does not write outside its own state.** The remote track returns a
  proxy configuration as text; it never writes a proxy's configuration file and never
  starts a proxy.

### Intended services

#### rOS Core

Responsibilities:
- Authenticate users and issue scoped sessions.
- Expose a versioned API for the desktop.
- Route requests to policy-controlled services.
- Track service health, events, and audit history.
- Coordinate app lifecycle operations.

It must not provide arbitrary shell execution to the browser.

#### Storage broker

Responsibilities:
- Expose only administrator-configured roots.
- Authorise operations per user and application.
- Support read-only and read/write grants.
- Validate canonical paths and prevent traversal and symlink escape.
- Keep application-private data separate from user data and system files.

The browser must not receive arbitrary host paths plus unrestricted filesystem access.

#### Permission service

Every privileged operation should have a clear subject, object, action, and decision. For example:

- Subject: user or application identity.
- Object: a configured storage root, network destination, service, or device.
- Action: read, write, list, bind, connect, or manage.
- Decision: allowed or denied by policy, with an audit record where appropriate.

Default to deny. Permissions should be explicit, visible to the owner, revocable, and enforced by the service that performs the operation.

#### Application manager

The application manager will own app metadata, installation state, permissions, lifecycle, health, and runtime adapters. The UI should communicate through the rOS API rather than talking directly to Docker or Podman.

## 5. Application runtime direction

The container runtime is implemented and is off by default. It is enabled only by an explicit configuration change, and only against a rootless engine.

Rootless Podman is the preferred backend and rootless Docker is accepted. The engine choice is configuration, not code: the adapter takes the engine binary and endpoint as configuration, and the rOS-level application contract (`host/runtime.js`) keeps UI and permission logic independent of either engine. See `docs/CONTAINERS.md`.

## 6. Trust boundaries

1. Browser UI to host API: authenticated, origin-checked, versioned requests.
2. Host API to policy layer: every operation is authorised server-side.
3. Policy layer to host resources: narrowly scoped OS interfaces.
4. Application runtime to host: isolated process/container boundaries and explicit resource grants.
5. Imported content to rOS: untrusted until validated.

A permission control displayed in the browser is not enforcement. Enforcement must happen at the host service and, where possible, the operating system/runtime boundary.

## 7. Architectural constraints

- Linux is the initial host target.
- The browser is the management interface, not the host authority.
- Keep the host service unprivileged by default.
- Never expose host root credentials or arbitrary commands to the frontend.
- Keep storage, policy, app lifecycle, and system reporting as distinct services/modules.
- Do not begin Docker/Podman work before the Stage 0 exit criteria in `PLAN.md` are met.
