# rOS

**A self-hosted computing environment with a browser-based desktop and an explicit permission model.**

rOS is an independent project exploring a personal server platform that gives its owner a unified interface for managing applications, files, services, and selected host resources. Applications should receive only the data and capabilities that the owner has explicitly granted.

The project is named **rOS**. This repository began as **rOS-WebArcade**; the existing WebArcade desktop is the starting point for the rOS interface, not the definition or limit of the eventual platform.

> **Current state:** experimental browser-based desktop prototype with a first host service. The repository now contains a loopback-only Node.js host service with read-only host information, a storage broker over configured roots, an application manager, an opt-in container runtime, eight platform feature tracks, and an Administration window that presents those tracks on the desktop, but it does not yet contain a production application runtime or a general host filesystem view. The planned platform described below is not fully implemented yet.

## Project principles

- **Owner-controlled access:** application permissions are explicit, scoped, reviewable, and revocable.
- **Least privilege by default:** an application receives no host filesystem, device, or administrative access merely because it is installed.
- **Useful before ambitious:** complete and stabilise the existing desktop and disk-image workflow before introducing a host runtime or container engine.
- **A real boundary between UI and host:** the browser interface must not become a privileged shell. Host operations belong behind a narrow, authenticated service API.

## Intended platform

The long-term rOS platform is expected to have these parts:

| Part | Responsibility |
| --- | --- |
| **rOS Desktop** | Browser-based desktop, launcher, windows, notifications, and management interface. |
| **rOS Core** | Host-side service responsible for identity, API requests, events, and coordinating system services. |
| **rOS Storage** | Controlled access to configured host directories, volumes, and application data. |
| **rOS Apps** | Application catalogue, manifests, installation, lifecycle, and runtime adapters. |
| **rOS Permissions** | Per-user and per-application access policies, approvals, revocation, and audit records. |
| **rOS System** | Read-only system information and carefully scoped host-management operations. |

The first intended host is Linux. The browser remains the user interface; a host-side component will be required for genuine host filesystem access, process management, and application execution. That component must expose a limited API rather than arbitrary root or shell access.

Container support is a later runtime option, not the first milestone. Docker and/or Podman integration must not begin until the current WebArcade baseline work recorded in [PLAN.md](PLAN.md) has been completed and reviewed.

## What exists in this repository today

The current implementation is a JavaScript browser application with an OS-inspired desktop:

- A splash screen and module bootstrapper.
- A configurable module list in `etc/modules.json`.
- A global `ros` JavaScript namespace.
- A desktop window manager with dragging, resizing, minimising, maximising, restoring, focusing, and closing.
- A top panel with a clock, window taskbar, and browser-only reload/close actions in the power menu.
- A desktop with Home, Documents, and Trash icons, a file browser, basic previews, and an application dock.
- Theme configuration through `etc/theme.json`.
- An `.rdi` personal diskette workflow that creates or loads an archive, with password-based AES-GCM encryption for encrypted `.rdi` files.
- A small in-memory filesystem API, cache, event helper, message bus, and simulated process information.
- An optional Tauri detection module that degrades when it is running in a normal browser.
- An optional host service (`host/`, Node.js, no npm dependencies) that exposes a narrow,
  authenticated, loopback-only API for read-only host information, together with a browser
  client and a System Status window that distinguish live, stale, and unavailable data.
- A host storage broker over an explicitly configured list of roots, with per-user and
  per-application grants, a read-only mode, path canonicalisation, symlink refusal, and a
  Permissions window for reviewing and revoking grants.
- A host application manager over a versioned manifest catalogue, with journalled
  install, update, removal, and rollback, and permission requests that stay pending until
  the owner approves them.
- An opt-in container runtime adapter that drives a rootless OCI engine, applies safe
  defaults, and then reads the engine's own description back to check that the boundary it
  claimed is the boundary it got — the mount sources and the published port set as well as
  the isolation settings. It is off by default and is not yet verified against a
  live Podman daemon.
- Eight platform feature tracks in the same host service, each with its own permission and
  its own state file: local users and roles, backups and restore, application repository
  sources, scheduled tasks with notifications and monitoring, remote-access configuration
  for a reverse proxy, hardware device policy, digest-pinned update management with
  recovery points, and import/export of application definitions and platform configuration.
  These are reachable through the host API only; no browser UI was added for them.

These are prototype features. The current `ros.fs` is an in-memory JavaScript object, `ros.proc` is simulated information, and applications registered through `ros.apps` execute JavaScript callbacks in the same page context. They are not host filesystem, operating-system process, or application-isolation facilities. The host storage broker reaches only the roots the administrator lists; it is not a general view of the host filesystem.

See [docs/STATUS.md](docs/STATUS.md) for the implementation inventory and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the transition plan.

## Repository layout

| Path | Purpose |
| --- | --- |
| `index.html` | Browser entry page and splash-screen container. |
| `vmlinuz.js` | Current JavaScript module bootstrapper. Its name is conceptual; it is not a Linux kernel. |
| `etc/modules.json` | Ordered module loading list. |
| `etc/theme.json` | Default desktop theme. |
| `boot/` | Boot artwork. |
| `initrd/init/modules/` | Current core JavaScript modules, including the diskette manager. |
| `lib/desktop/` | Desktop and panel UI modules. |
| `AGENTS.md` | Instructions for contributors and coding agents. |
| `PLAN.md` | Ordered project plan and stage gates. |
| `docs/` | Architecture, security, storage, application-model, development, and status documentation. |
| `tests/` | Browser-run logic checks for archive, storage, event, and application helpers. |

## Running the current prototype

The repository currently has no build system or package-install step. Serve the repository root over HTTP from a local development environment:

~~~sh
python3 -m http.server 8000
~~~

Then open `http://localhost:8000/` in a modern browser. A local HTTP origin is preferable to opening the page directly as a `file://` URL because the application loads JavaScript modules and JSON resources. Browser cryptography and other APIs may have secure-context requirements; localhost is generally treated as a secure development context.

This is a development serving method, not a production deployment guide. The current prototype has not yet been packaged as a host-managed service.

To run the browser-side logic checks, open `http://localhost:8000/tests/run.html` in the same browser. The prototype has been verified in headless Chromium, Firefox, and WebKit; Safari is untested because it cannot run on a Linux host.

## Documentation

- [AGENTS.md](AGENTS.md) — contributor and agent rules.
- [PLAN.md](PLAN.md) — implementation order, completion criteria, and deferred work.
- [Architecture](docs/ARCHITECTURE.md) — current structure and intended host/platform architecture.
- [Status](docs/STATUS.md) — implemented, partial, missing, and deferred capabilities.
- [Security](docs/SECURITY.md) — present limitations and future security requirements.
- [Storage](docs/STORAGE.md) — current `.rdi` workflow and intended host storage broker.
- [Application model](docs/APP_MODEL.md) — application manifests, permissions, and future runtime adapters.
- [Containers](docs/CONTAINERS.md) — the Stage 5 container runtime: engine evaluation, the isolation boundary, and what cannot be enforced.
- [Users and roles](docs/USERS.md) — the Stage 6 multi-user administration track.
- [Backups](docs/BACKUP.md) — the Stage 6 backup, verification, and restore track.
- [Repository](docs/REPOSITORY.md) — the Stage 6 application repository source track.
- [Tasks](docs/TASKS.md) — the Stage 6 scheduled task, notification, and monitoring track.
- [Remote access](docs/REMOTE.md) — the Stage 6 reverse-proxy and trusted-proxy track.
- [Devices](docs/DEVICES.md) — the Stage 6 hardware device policy track.
- [Updates](docs/UPDATES.md) — the Stage 6 update management and recovery track.
- [Portability](docs/PORTABILITY.md) — the Stage 6 import and export track.
- [Administration window](lib/desktop/administration.js) — the Stage 6 desktop UI that presents the eight platform tracks in one signed-in window.
- [Development guide](docs/DEVELOPMENT.md) — module loading, repository conventions, and manual checks.

## License

The repository currently includes the GNU Affero General Public License, version 3 (AGPL-3.0), in `LICENSE`. Preserve the existing license and third-party notices when changing or distributing the project. Check dependency licences before adding bundled libraries.

## Project status

rOS is experimental and is not ready to manage a real host, expose services to a network, or run untrusted third-party applications. Do not treat the planned architecture as implemented functionality.
