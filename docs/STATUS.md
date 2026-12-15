# rOS implementation status

This file separates checked-in behaviour from the intended future platform. Update it when code changes materially alter the status.

## Summary

**Repository state:** experimental browser desktop prototype with ongoing Stage 0 reliability and validation work.

**Platform state:** the Linux-hosted rOS service architecture is planned, not implemented.

## Implemented in the current repository

| Area | Current implementation | Status |
| --- | --- | --- |
| Entry page | `index.html` with splash screen and module bootstrap script | Implemented |
| Module bootstrap | `vmlinuz.js` imports ordered modules from `etc/modules.json` | Implemented prototype |
| Crash display | `ros.panic` renders a browser crash screen | Implemented prototype |
| Window manager | DOM-built window chrome, pointer/touch move and resize, minimise/restore/maximise/close, viewport bounds, close fallback, preview URL cleanup | Implemented prototype; browser verification pending |
| Desktop panel | Clock, taskbar integration, power menu; duplicate panel initialisation guarded | Implemented prototype; browser verification pending |
| Desktop | Home/Documents/Trash icons, nested folder browsing, basic previews, keyboard-accessible desktop icons and file rows, app dock; repeated desktop rendering guarded | Implemented prototype; browser verification pending |
| File preview | Basic image and text/JSON preview | Limited |
| Theme | JSON configuration mapped to CSS custom properties | Implemented prototype |
| App registry | Validated identifiers, duplicate registration rejection, launch error handling, window-linked task tracking | Implemented prototype; same-page execution |
| `.rdi` diskette | Create/load archive, user settings, nested home folders, optional wallpaper, size and metadata checks | Implemented prototype; browser verification pending |
| `.rdi` encryption | `RDI1` wrapper with PBKDF2-SHA256 and AES-256-GCM | Implemented for encrypted files |
| Archive import | ZIP, USTAR/POSIX TAR, and gzip-compressed TAR parsing with path/type/size limits | Implemented with format limitations; browser verification pending |
| Filesystem | Prototype in-memory file map with replacement, own-key checks, and empty-file handling | Simulated |
| Temporary mounts | In-memory mount map | Simulated |
| Process information | Page uptime and simulated task tracking; app tasks can be removed when windows close | Simulated |
| Shell | `help`, `ls`, and `clear` demonstration commands | Stub |
| Events and IPC | Browser `CustomEvent` helpers | Local page only |
| Power | Reload page; attempt to close browser tab | Browser-only simulation |
| Tauri integration | Detects Tauri and exposes limited window actions | Optional/partial |
| Browser logic tests | `tests/run.html` and `tests/run.js` cover INI, filesystem, cache, temporary mounts, events/IPC, app/task lifecycle, and ZIP/TAR validation logic | Added; not yet run in a real browser |

"Implemented prototype" means that code exists in the repository; it does not mean that the component has completed browser-level verification or is production-ready.

## Important implementation details

### Files and processes are not host resources

- `ros.fs` stores data in a JavaScript object created with a null prototype. It is still in-memory browser state.
- `ros.memfs` stores named in-memory maps.
- `ros.proc` stores simulated task records and derives uptime from page load time.
- `ros.shell` does not invoke a host shell.
- `ros.power` cannot turn off or restart the host computer.

### Applications are not isolated

`ros.apps.register()` stores JavaScript callbacks, and `ros.apps.launch()` calls them in the current browser page. The registry now validates names, rejects duplicate registration, and tracks window-backed tasks, but the execution model remains trusted bundled code. It is not a sandbox for third-party apps.

### `.rdi` is an archive workflow

The diskette manager exports and imports archive data. It does not mount a real block device or provide host filesystem access. The encrypted wrapper uses the Web Crypto API:

- Magic: `RDI1`
- Salt: 16 random bytes
- IV: 12 random bytes
- Key derivation: PBKDF2 with SHA-256 and 210,000 iterations
- Cipher: AES-GCM with a 256-bit key

New diskette creation requires a username of 1–64 characters and a password of at least eight characters. Imported existing encrypted diskettes are still checked using their stored encryption wrapper; the new-password rule is not retroactively applied to them.

The archive importer currently applies these limits:

- Compressed/input archive: 128 MiB.
- Total expanded data: 256 MiB.
- Individual file: 64 MiB.
- Entries: 4,096.
- Path length: 1,024 characters and 32 segments.

It rejects absolute paths, traversal components, malformed paths, reserved object-property names, duplicate/conflicting file paths, unsupported TAR entry types, and malformed TAR checksums. GZIP output is bounded during decompression. The parser currently supports ZIP, USTAR/POSIX TAR, and gzip-compressed TAR. XZ is explicitly unsupported; 7z is not enabled by the default module list.

These limits and format behaviours still require browser-level testing with representative real archives.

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

A browser logic test page is checked in at `tests/run.html`. It is not integrated into CI. Source syntax checks and isolated logic checks have been performed during development, but the browser test page and interactive desktop smoke checks still need to be run against the current checkout.

Do not interpret code being present as evidence that browser verification has passed.
