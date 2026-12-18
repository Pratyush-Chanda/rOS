# rOS development guide

## 1. Prerequisites

For the current browser prototype:

- A modern browser with ES module support. The prototype has been verified in
  headless Chromium, Firefox, and WebKit. Safari cannot be run on the Linux
  development host and is untested.
- Python 3 or another simple static HTTP server.
- A text editor and Git.

The repository currently has no package manifest, dependency installation step, bundler, build command, or automated test command.

## 2. Run locally

From the repository root:

~~~sh
python3 -m http.server 8000
~~~

Open `http://localhost:8000/`. Serve the files over HTTP rather than opening `index.html` directly from the filesystem. Localhost is generally treated as a secure context by browsers for APIs such as Web Crypto.

## 3. Module loading

`vmlinuz.js` imports `initrd/init/modules/init.js` first. It then reads `etc/modules.json` and imports entries in array order.

- A string such as `fs` resolves to `./initrd/init/modules/fs.js`.
- An object entry specifies a name and a path, as currently used for the desktop and panel modules.
- Required modules are treated as fatal if loading fails.
- Optional userspace modules log a warning and allow boot to continue.

Maintain dependency order. Do not introduce timing-based assumptions where explicit dependency declarations or readiness events are more appropriate.

### 3.1 Module types and registration contract

| Entry form | Type | Path | Failure behaviour |
| --- | --- | --- | --- |
| `"fs"` | Required (kernel) | `initrd/init/modules/fs.js` | Fatal: `ros.panic` shows the crash screen and stops the boot sequence |
| `{ "name": "panel", "path": "/lib/desktop/panel.js" }` | Optional (userspace) | The given path | Warning in the console; the boot sequence continues |

Contract for every module:

- A module publishes its API under the `ros` namespace during evaluation, for
  example `ros.fs` or `ros.windows`. Consumers read that API, never the
  module file itself.
- A module must not read a `ros.*` namespace that a later entry in
  `etc/modules.json` provides. Either order the module list so the dependency
  comes first, or require it explicitly with `ros.kernel.require()`.
- `ros.kernel` is the readiness registry created by `vmlinuz.js` before the
  module list is loaded. `ros.kernel.loaded` is the set of module names that
  evaluated successfully, and `ros.kernel.require(name)` returns `ros[name]`
  or panics with the list of modules that did load. `diskman.js` uses it for
  `libarchive`, `lzma`, `ini-parser`, and `crypto`; there is no polling or
  timing-based wait left in the module set.
- A module that fails to publish its API leaves later modules without a
  dependency. Treat that as a required-module failure and panic rather than
  continuing in a half-initialised state.
- An optional UI module that fails while building its interface must remove
  what it already created. `lib/desktop/panel.js` and `lib/desktop/desktop.js`
  build their DOM inside a `try` block and, on failure, remove the elements
  they created, cancel their timers and event subscriptions, revoke any object
  URL, and log the error. Do the same in a new optional module.
- Modules should clean up their own timers, listeners, and object URLs when
  the UI they own is torn down.

### 3.2 Boot sequence and readiness events

1. `index.html` loads `vmlinuz.js`.
2. `vmlinuz.js` imports `init.js`, which creates the `ros` namespace and the
   `ros.panic` crash screen.
3. `vmlinuz.js` creates the `ros.kernel` readiness registry and fetches
   `etc/modules.json`.
4. `vmlinuz.js` imports each entry in order and records each successful module
   in `ros.kernel.loaded`. A failed required module panics; a failed optional
   userspace module logs a warning and is skipped.
5. When every module has loaded, the splash screen fades and `kernel:ready` is
   dispatched on `window`.
6. `diskman.js` takes over. It shows the rDiskette loader, requires the
   archive and crypto modules through `ros.kernel.require()`, and mounts or
   creates a diskette.
7. After a diskette is mounted or created, the loader fades and `ros:ui:start`
   is dispatched. `boot.js` logs this hand-off.

`kernel:ready` means "the module list finished loading". It does not mean the
desktop is ready: the desktop only exists after a diskette has been mounted
and `ros:ui:start` has been dispatched.

## 4. Current source map

| Path | Responsibility |
| --- | --- |
| `index.html` | Entry point and splash screen |
| `vmlinuz.js` | JavaScript bootstrapper |
| `etc/modules.json` | Ordered module list |
| `etc/theme.json` | Theme configuration |
| `initrd/init/modules/init.js` | `ros` namespace and panic handler |
| `initrd/init/modules/boot.js` | Final boot event hooks |
| `initrd/init/modules/window_manager.js` | Window lifecycle and window controls |
| `initrd/init/modules/apps.js` | Prototype app registry |
| `initrd/init/modules/diskman.js` | `.rdi` create/load/login workflow |
| `initrd/init/modules/crypto.js` | Password-based `.rdi` encryption |
| `initrd/init/modules/libarchive.js` | Archive packing/unpacking wrapper |
| `initrd/init/modules/fs.js` | In-memory file map |
| `initrd/init/modules/memfs.js` | In-memory named mounts |
| `initrd/init/modules/proc.js` | Simulated process/task information |
| `initrd/init/modules/shell.js` | Demonstration shell commands |
| `initrd/init/modules/theme.js` | Theme loading and CSS variables |
| `initrd/init/modules/power.js` | Browser-level restart/close actions |
| `initrd/init/modules/tauri.js` | Optional Tauri detection/window controls |
| `lib/desktop/desktop.js` | Desktop icons, file browser, previews, app dock |
| `lib/desktop/panel.js` | Panel, clock, taskbar, power menu |
| `lib/desktop/hoststatus.js` | System Status window |
| `lib/desktop/permissions.js` | Permissions window: sign-in, grant review, revocation |
| `tests/run.html`, `tests/run.js` | Browser-side logic test runner |

## 4.1 Host service

The host service lives in `host/` and needs Node.js 20 or newer. It has no npm
dependencies, so there is no install step:

```sh
node host/server.js                       # 127.0.0.1:8787
node host/server.js --config rosd.json    # with a configuration file
cd host && node --test test/*.test.js     # the test suite
```

On first start the service creates `<stateDir>/credentials.json` with mode `0600` and one
bootstrap user named `admin`, and prints the generated password once. Change it before
using the service.

The desktop reaches the service through `ros.hostclient`
(`initrd/init/modules/hostclient.js`); the System Status window is
`lib/desktop/hoststatus.js`, the Permissions window is
`lib/desktop/permissions.js`, and the Applications window is
`lib/desktop/appmanager.js`. The browser origin must appear in the service's
`allowedOrigins` configuration, otherwise every request is refused with `origin_rejected`.

### 4.2 Storage roots

The storage broker only sees the roots that the configuration file lists:

```json
{
  "storageRoots": [
    { "id": "user",  "path": "/srv/ros/users/admin", "kind": "user",  "owner": "admin", "readOnly": false },
    { "id": "system","path": "/srv/ros/system",       "kind": "system", "readOnly": true }
  ]
}
```

Each root needs an `id`, a host `path`, and a `kind` of `system`, `user`, or `app`. A
`user` or `app` root also needs an `owner`. A `system` root is always read-only, and a
read-write grant for one is refused. Paths outside these roots are not reachable through
the API at all.

Access to a root needs both the route permission and an active grant that covers the
path. Grants are created with `POST /api/v1/grants` and revoked with
`DELETE /api/v1/grants?id=<grant id>`; the Permissions window does both. The grant and
application-identity files live in the state directory with mode `0600`.

Who may issue a grant is part of the model. An administrator may grant over any root.
Anyone else may grant only over a root they own, and only to themselves or to an
application they own; a `system` root is reserved for administrators. An application
acts for the user that owns it, so an application owned by `admin` may use a `user` root
owned by `admin`.

The desktop and the service must be served from the same host name, because the
session cookie is `SameSite=Strict` and `localhost` and `127.0.0.1` are different
sites. The service warns at startup when an allowed origin uses a different host name.

### 4.3 Application catalogue

The application catalogue is a directory of JSON manifests, set with `catalogueDir`:

```json
{
  "catalogueDir": "/srv/ros/catalogue"
}
```

The catalogue is read on every call, so a manifest the operator adds or fixes is
picked up without restarting the service. A manifest that does not validate is
skipped and reported by `GET /api/v1/catalogue` rather than taking the catalogue
down.

Installing an application creates permission requests that stay **pending** until the
owner approves them. Approving a request creates a real grant in the same grant store
the storage API uses; removing an application revokes every grant it held. The
Applications window offers the install, start, stop, update, and remove controls and
the approve and deny controls.

The only runtime the service can install is `none`, which carries no executable code.
A manifest that asks for the `web` runtime is refused with `runtime_not_supported`.
The `oci` runtime is available when the container runtime is enabled; see
[CONTAINERS.md](CONTAINERS.md). See [MANIFEST.md](MANIFEST.md) for the schema.

### 4.4 Container runtime

The container adapter is off by default and is enabled by configuration:

```json
{
  "runtimes": {
    "oci": {
      "enabled": true,
      "binary": "podman",
      "endpoint": null,
      "limits": { "memory": "256M", "cpu": 1, "pids": 128, "scratchSize": "64m" }
    }
  }
}
```

The engine must be rootless and must not be the root Docker socket. The adapter
refuses to run when the service is running as root or the engine reports itself
as rootful.

The unit tests cover the adapter against a fake engine that records the exact
argument vector and answers `inspect` from what it was told, so the
read-back verification is exercised honestly:

```sh
cd host && node --test test/*.test.js
```

An opt-in integration test runs against a real rootless engine. It is skipped
unless the environment names the engine and a pinned image:

```sh
cd host && ROS_CONTAINER_ENGINE=docker \
  ROS_CONTAINER_IMAGE=alpine@sha256:<digest> \
  DOCKER_HOST=unix:///run/user/1000/docker-rootless.sock \
  node --test test/container-live.test.js
```

The live test creates a container, reads the engine's own inspect output back,
starts it, checks it is healthy, and removes it. It leaves nothing behind
except the pulled image.

## 5. Browser logic checks

With the local HTTP server running, open `http://localhost:8000/tests/run.html`. The page exercises the INI parser, in-memory filesystem replacement, bounded ZIP/TAR archive handling, the cache, temporary mounts, events, IPC, and the application and task lifecycle. It reports individual passes and failures in the browser. This runner is not wired into CI and does not exercise the complete desktop interface.

The most recent recorded run against the current checkout is listed in [docs/STATUS.md](STATUS.md). Record the browser/version and the pass/fail summary whenever the page is re-run.

## 5.1 Shell commands

The demonstration shell in `initrd/init/modules/shell.js` supports only `help`,
`ls`, `ps`, `uptime`, and `clear`. `ls` lists the flat paths in the in-memory
`ros.fs` store, `ps` lists the prototype's simulated page-local tasks, `uptime`
reports the simulated page uptime, and `clear` returns the `__clear` marker for
the caller to interpret. Any other input returns a "Command not found" message.
It never runs a host shell.

`ps` and `uptime` always label their output as simulated and state that it is
not host process or host uptime information. Keep that labelling if the
commands are extended.

## 6. Manual smoke checks

The browser logic runner does not replace interactive checks. For changes that affect the corresponding area, check:

- The page starts from a local HTTP server.
- Required modules load in the intended order.
- The crash screen displays a useful message if a required module cannot load.
- The desktop starts after the diskette flow completes.
- Nested folders can be opened recursively from Home, Documents, and the desktop.
- Desktop icons and file-browser rows can be focused and activated with Enter or Space.
- Windows open, move, resize, minimise, restore, maximise, and close.
- Taskbar entries track window state.
- Theme configuration and fallback styling work.
- `.rdi` creation and export work.
- Valid `.rdi` files load, and invalid files or passwords fail safely.
- File and folder views handle empty, binary, and text content.
- The power menu entries say what the browser can actually do ("Reload" and
  "Close tab" behaviour); no entry implies that the host is restarted or shut
  down.
- Browser console has no new uncaught errors or unhandled rejections.

Record browser/version and exact steps when reporting a failure.

## 7. Change guidelines

- Keep changes focused.
- Update `docs/STATUS.md` when implemented behaviour changes.
- Update `docs/SECURITY.md` when new input or trust boundaries are introduced.
- Update `docs/ARCHITECTURE.md` when modules or service boundaries change.
- Keep proposed APIs visibly marked as proposals until implemented and tested.
- Do not introduce Docker/Podman or container runtime work before the Stage 0 exit gate in `PLAN.md`.
