# rOS implementation status

This file separates checked-in behaviour from the intended future platform. Update it when code changes materially alter the status.

## Summary

**Repository state:** experimental browser desktop prototype.

**Platform state:** the Linux-hosted rOS service architecture is planned, not implemented.

## Implemented in the current repository

| Area | Current implementation | Status |
| --- | --- | --- |
| Entry page | `index.html` with splash screen and module bootstrap script | Implemented |
| Module bootstrap | `vmlinuz.js` imports ordered modules from `etc/modules.json` | Implemented prototype |
| Crash display | `ros.panic` renders a browser crash screen | Implemented prototype |
| Window manager | Open, drag, resize, minimise, maximise, restore, focus, close | Implemented prototype |
| Desktop panel | Clock, taskbar integration, power menu | Implemented prototype |
| Desktop | Home/Documents/Trash icons, desktop files, dock | Implemented prototype |
| File preview | Basic image and text/JSON preview | Limited |
| Theme | JSON configuration mapped to CSS custom properties | Implemented prototype |
| App registry | Registers and launches JavaScript callbacks (`test`, `files`) | Limited; same-page execution |
| `.rdi` diskette | Create/load archive, user settings, home folders, optional wallpaper | Implemented prototype |
| `.rdi` encryption | `RDI1` wrapper with PBKDF2-SHA256 and AES-256-GCM | Implemented for encrypted files |
| Filesystem | In-memory key/value file map | Simulated |
| Temporary mounts | In-memory mount map | Simulated |
| Process information | Local task list and elapsed page uptime | Simulated |
| Shell | `help`, `ls`, and `clear` demonstration commands | Stub |
| Events and IPC | Browser `CustomEvent` helpers | Local page only |
| Power | Reload page; attempt to close browser tab | Browser-only simulation |
| Tauri integration | Detects Tauri and exposes limited window actions | Optional/partial |

"Implemented prototype" means that code exists in the repository; it does not mean that the component has a formal test suite, hardened error handling, or production readiness.

## Important implementation details

### Files and processes are not host resources

- `ros.fs` stores data in a JavaScript object.
- `ros.memfs` stores named in-memory maps.
- `ros.proc` stores simulated task records and derives uptime from page load time.
- `ros.shell` does not invoke a host shell.
- `ros.power` cannot turn off or restart the host computer.

### Applications are not isolated

`ros.apps.register()` stores JavaScript callbacks, and `ros.apps.launch()` calls them in the current browser page. This is suitable only for trusted bundled code. It is not a sandbox for third-party apps.

### `.rdi` is an archive workflow

The diskette manager exports and imports archive data. It does not mount a real block device or provide host filesystem access. The encrypted wrapper uses the Web Crypto API:

- Magic: `RDI1`
- Salt: 16 random bytes
- IV: 12 random bytes
- Key derivation: PBKDF2 with SHA-256 and 210,000 iterations
- Cipher: AES-GCM with a 256-bit key

The archive format and its validation still need a dedicated hardening and versioning review.

## Not implemented

The following platform capabilities are not currently present:

- Linux host daemon or service.
- Real host filesystem access or storage broker.
- User authentication or multi-user administration.
- Server-side permission enforcement.
- Real host process/service management.
- Host CPU, memory, disk, or device monitoring.
- Isolated third-party application execution.
- Application catalogue, package manager, or signed app distribution.
- Docker, Podman, OCI runtime, or Compose integration.
- Network service exposure and remote administration.
- Backup/restore and platform update management.

## Deferred

Container execution and the larger host-platform enhancements are deliberately deferred until the existing browser-desktop baseline in Stage 0 of `PLAN.md` is complete and reviewed.

## Verification status

The repository currently has no checked-in automated test suite, package manifest, build script, or CI test workflow. Do not interpret the presence of source code as evidence that tests have passed.

The baseline should be manually exercised from a local HTTP server and receive automated tests for pure logic as Stage 0 progresses.
