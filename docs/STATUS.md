# rOS implementation status

This file separates checked-in behaviour from the intended future platform. Update it when code changes materially alter the status.

## Summary

**Repository state:** experimental browser desktop prototype. Stage 0 of `PLAN.md`
has been reviewed and accepted as complete for the verified browser scope
(Chromium, Firefox, and WebKit); Safari itself cannot be executed on the Linux
verification host and remains untested.

**Platform state:** Stage 1 (the host-platform contract) is written and Stage 2 (rOS Core
and read-only host integration) is implemented as `host/`, an unprivileged, loopback-only
Node.js service with no npm dependencies. The storage broker, permission service, application
manager, and container runtime are not implemented.

## Implemented in the current repository

| Area | Current implementation | Status |
| --- | --- | --- |
| Entry page | `index.html` with splash screen and module bootstrap script | Implemented |
| Module bootstrap | `vmlinuz.js` imports ordered modules from `etc/modules.json` and records them in the `ros.kernel` readiness registry | Implemented prototype |
| Crash display | `ros.panic` renders a browser crash screen | Implemented prototype |
| Window manager | DOM-built window chrome, pointer/touch move and resize, minimise/restore/maximise/close, viewport bounds at creation and on viewport resize, close fallback, preview URL cleanup | Implemented prototype; verified in headless Chromium, Firefox, and WebKit |
| Desktop panel | Clock, taskbar integration, power menu with browser-honest labels; duplicate panel initialisation guarded; partial state removed if initialisation fails | Implemented prototype; verified in headless Chromium, Firefox, and WebKit |
| Desktop | Home/Documents/Trash icons, nested folder browsing, basic previews, keyboard-accessible desktop icons and file rows, app dock; repeated desktop rendering guarded; partial state removed if initialisation fails | Implemented prototype; verified in headless Chromium, Firefox, and WebKit |
| File preview | Basic image and text/JSON preview | Limited |
| Theme | JSON configuration mapped to CSS custom properties | Implemented prototype; verified in headless Chromium |
| App registry | Validated identifiers, duplicate registration rejection, launch error handling, window-linked task tracking | Implemented prototype; same-page execution; contract documented in `docs/APP_MODEL.md` |
| `.rdi` diskette | Create/load archive, user settings, nested home folders, optional wallpaper, size and metadata checks | Implemented prototype; verified in headless Chromium, Firefox, and WebKit |
| `.rdi` encryption | `RDI1` wrapper with PBKDF2-SHA256 and AES-256-GCM | Implemented for encrypted files |
| Archive import | ZIP, USTAR/POSIX TAR, and gzip-compressed TAR parsing with path/type/size limits | Implemented with format limitations; verified against browser fixtures, broader archive coverage still pending |
| Filesystem | Prototype in-memory file map with replacement, own-key checks, and empty-file handling | Simulated |
| Temporary mounts | In-memory mount map | Simulated |
| Process information | Page uptime and simulated task tracking; app tasks can be removed when windows close; `ps` and `uptime` label their output as simulated | Simulated |
| Shell | `help`, `ls`, `ps`, `uptime`, and `clear` demonstration commands | Stub |
| Events and IPC | Browser `CustomEvent` helpers | Local page only |
| Power | Reload page; attempt to close browser tab | Browser-only simulation |
| Tauri integration | Detects Tauri and exposes limited window actions | Optional/partial |
| Host service (`rosd`) | `host/`: HTTP service on 127.0.0.1, session cookie authentication, CSRF and origin enforcement, default-deny permission checks, structured logs, append-only audit stream, read-only host information endpoints | Implemented prototype; verified by `node --test` (29 checks) and by a browser end-to-end check |
| Host API contract | `docs/API.md` defines the versioned `/api/v1` endpoints, error envelope, permission vocabulary, limits, and versioning | Proposed; endpoints marked Stage 2 are implemented, later ones are planned |
| Host platform contract | `docs/HOST_SERVICE.md`, `docs/IDENTITY.md`, `docs/DEPLOYMENT.md` cover responsibilities, threat model, identity, sessions, installation, configuration, logging, and upgrades | Proposed; stable when the matching code is verified |
| Browser host client | `initrd/init/modules/hostclient.js` (`ros.hostclient`) fetches host data and distinguishes live, stale, and unavailable states; the CSRF token is kept in memory only | Implemented prototype; verified in headless Chromium against a running service and with no service running |
| System Status window | `lib/desktop/hoststatus.js` shows host identity, uptime, CPU, memory, and disk with an explicit live/stale/unavailable indicator and update time | Implemented prototype; verified in headless Chromium |
| Browser logic tests | `tests/run.html` and `tests/run.js` cover INI, filesystem, cache, temporary mounts, events/IPC, app/task lifecycle, and ZIP/TAR validation logic | Added; 23 checks pass in headless Chromium, Firefox, and WebKit |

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

It rejects absolute paths, traversal components, malformed paths, reserved object-property names, duplicate/conflicting file paths, unsupported TAR entry types, and malformed TAR checksums. GZIP output is bounded during decompression. Zero-length ZIP entries are accepted: JSZip represents them without size metadata, so their size limits are enforced after extraction. Duplicate ZIP entry paths are detected by reading the ZIP central directory directly, because JSZip silently collapses duplicate names and keeps only the last one. The parser currently supports ZIP, USTAR/POSIX TAR, and gzip-compressed TAR. XZ is explicitly unsupported; 7z is not enabled by the default module list.

These limits and format behaviours have been exercised against browser fixtures and archives produced by other tools; coverage of every third-party archive producer is not claimed.

## Not implemented

The following platform capabilities are not currently present:

- Real host filesystem access or storage broker.
- Multi-user administration and role management.
- Per-user and per-application grants, review, and revocation.
- Real host process/service management.
- Host device monitoring and hardware policy.
- Isolated third-party application execution.
- Application catalogue, package manager, or signed app distribution.
- Docker, Podman, OCI runtime, or Compose integration.
- Network service exposure and remote administration.
- Backup/restore and platform update management.

## Deferred

Container execution (Stage 5) stays deferred until the storage, permission, and application
stages have a reviewed security design, as recorded in `PLAN.md`. Remote access to the host
service is not implemented; the service binds to loopback only and rejects any other bind
address.

## Verification status

A browser logic test page is checked in at `tests/run.html`. It is not integrated into CI.

The following checks were run against the current checkout with Playwright 1.66
against headless Chromium and headless Firefox for Linux, served from
`python3 -m http.server` on localhost:

- `tests/run.html`: 23 passed, 0 failed in Chromium and 23 passed, 0 failed in
  Firefox. This includes regression checks for ZIP entries that carry no size
  metadata and for duplicate ZIP paths in the central directory.
- Boot: all modules loaded in the order in `etc/modules.json`, the splash screen
  was removed, and the `ros` namespaces were present.
- Readiness: `ros.kernel.loaded` recorded every module that evaluated
  successfully, `ros.kernel.require()` returned a loaded module, and requiring a
  module that was never loaded panicked immediately with the list of loaded
  modules. No polling or timing-based wait remains in the module set.
- Module failure handling: a failing required module produced the crash screen
  naming that module; a failing optional module produced a warning and the boot
  continued to a working desktop.
- Optional module cleanup: fault injection made the panel module fail after it
  had already appended its panel, and made the desktop module fail after it had
  appended its icon layer. In both cases no half-created panel, power menu,
  icon layer, or dock was left in the document, the failure was logged, and the
  other userspace module still initialised.
- Window lifecycle: create, minimise, restore, maximise, restore from
  maximised, and close all behaved as expected; the window element was removed
  from the DOM after close.
- Window movement: a pointer drag moved the window from (200, 150) to
  (400, 250), and a pointer drag on the resize handle changed the window from
  400×300 to 522×372.
- Touch input: a CDP touch drag moved the window from (40, 120) to (120, 184),
  and a touch tap on the minimise control minimised the window.
- Viewport bounds: a window requested at 2000×2000 was constrained to a
  360×640 viewport and stayed inside it; shrinking the browser window while a
  window was open clamped that window back inside the new viewport.
- Taskbar: an entry appeared on open, recorded the minimised state, restored the
  window when activated, and was removed on close.
- Focus and keyboard: activating a window raised its stacking order, <kbd>Tab</kbd>
  moved focus to a window control, and <kbd>Enter</kbd> on a focused desktop icon
  opened a window.
- Unreachable windows: a window positioned outside the viewport was recovered
  through its taskbar entry.
- Desktop: icons rendered, and <kbd>Enter</kbd> on a focused desktop icon opened
  a window.
- `.rdi` workflow: creating a diskette exported an `.rdi`, mounted it, populated
  `ros.fs`, and rendered the desktop; the exported file reloaded to the same
  user; a wrong password produced an error and mounted no user session;
  dismissing the password prompt returned to the diskette loader with no error
  and no user session.
- Untrusted input: a username containing markup was stored as data and was not
  inserted into the page as HTML (no injected element, no injected script
  execution).
- Archive handling against fixtures produced by other tools: a plain TAR and a
  gzip-compressed TAR imported; a ZIP with an empty entry, a streamed entry, and
  a stored entry imported; TAR traversal, absolute-path, and symlink archives
  were rejected; a ZIP containing duplicate entry paths was rejected; an archive
  without `user.ini` was rejected; a tampered `.rdi` and a malformed `.rdi`
  failed closed and mounted no user session.
- Theme: `etc/theme.json` was applied as CSS custom properties, and the desktop
  still rendered with default window colours when `etc/theme.json` returned 404.
- Shell: `help`, `ls`, `ps`, `uptime`, `clear`, and an unknown command returned
  the documented results; the `ps` and `uptime` output is labelled as simulated
  and explicitly not host process information.
- Power UI: the power menu opens with two keyboard-focusable buttons labelled
  "Restart desktop (reloads page)" and "Close desktop (closes tab)"; the
  restart overlay reads "Reloading desktop…" and the close overlay reads
  "Closing desktop…". Neither implies that the host computer is restarted or
  powered off.
- Preview cleanup: the object URL backing an image preview stopped resolving
  after the preview window closed.
- Repeated rendering: opening the home view twice more did not duplicate
  desktop icons, dock items, or the panel clock.

A later verification pass (2026-12-16) repeated the logic checks in headless
WebKit. The bundled Playwright WebKit build needs ICU 74 and libjpeg 8 runtime
libraries that this host does not provide; the missing libraries were unpacked
from upstream Ubuntu and Fedora packages into a temporary directory and used
through the bundle's own library path. No system packages were installed and
nothing outside `/tmp` was changed.

- WebKit: 23 of 23 logic checks passed; the edge-case harness (required-module
  failure, optional-module failure, diskette cancellation, hostile username,
  duplicate archive paths, missing `user.ini`, focus z-index, tab focus,
  off-screen window recovery) reported 0 problems.
- Chromium, Firefox, and WebKit all reported 23 of 23 checks passed and 0
  problems in the same run.

Safari itself is not covered: it cannot be executed on the Linux verification
host. Safari-specific behaviour is recorded as untested, not as a known defect.

### Host service verification (Stage 2)

Run against the current checkout with Node.js v22:

- `cd host && node --test test/*.test.js` — 29 checks, 0 failures. They cover
  configuration validation (a non-loopback bind host, an invalid port, and an invalid
  origin entry are all rejected), scrypt password verification, cookie parsing and
  issuance, CSRF comparison, origin checks, default-deny permission evaluation, rate
  limiting, route matching, and the live service: the health endpoint without a session,
  a rejected unauthenticated request, a rejected wrong-password login, a permitted
  request after login, a state-changing request refused without a CSRF token, a request
  refused with a disallowed origin, a state-changing request refused with no origin, a
  permission denial with the reason recorded in the audit stream, a 404 for an unknown
  endpoint, a 404 outside `/api/v1`, a 413 for an oversized body, a 400 for malformed
  JSON, and a rejected fake session cookie.
- Browser end-to-end check against a running `rosd` on 127.0.0.1:8787: sign-in returned a
  live session; the System Status window showed six live rows with real host identity,
  uptime, CPU, memory, disk, and service health, each with an update timestamp; a wrong
  password returned `unauthenticated`.
- Browser check with no service running: `ros.hostclient.get(...)` returned the
  `unavailable` state with reason `service_unreachable`, and the window reported the
  service as unavailable rather than showing stale data as live.
- The full browser harness was re-run after the new modules were added: 23 of 23 logic
  checks pass in headless Chromium, Firefox, and WebKit, with 0 problems.

Still outstanding: interactive checks in non-headless browsers, and Safari
coverage.

Do not interpret code being present as evidence that browser verification has passed.
