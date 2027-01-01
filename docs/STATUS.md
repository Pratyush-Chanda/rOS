# rOS implementation status

This file separates checked-in behaviour from the intended future platform. Update it when code changes materially alter the status.

## Summary

**Repository state:** experimental browser desktop prototype. Stage 0 of `PLAN.md`
has been reviewed and accepted as complete for the verified browser scope
(Chromium, Firefox, and WebKit); Safari itself cannot be executed on the Linux
verification host and remains untested.

**Platform state:** Stage 1 (the host-platform contract) is written, Stage 2 (rOS Core
and read-only host integration) is implemented, Stage 3 (the storage broker and the
permission model) is implemented, Stage 4 (initial application management) is
implemented, Stage 5 (container runtime integration) is implemented, Stage 6 (the
eight platform feature tracks) is implemented, Stage 8 (per-user application
management: shared instances with per-user grants, "My apps" / "Shared with me" views,
ownership transfer, per-instance data roots, and collision-free inbound port
allocation) is implemented, Stage 9 (the Compose-to-manifest translator) is
implemented, and Stage 10 (the Files app service: roots, entries, read, range-download,
write, mkdir, move/copy, search, per-root trash with restore and permanent purge,
quota, cross-user isolation) is implemented, all as `host/`, an unprivileged,
loopback-only Node.js service with zero npm dependencies; the Compose translator
parses YAML with a vendored, dependency-free copy of js-yaml 4.1.1 (MIT licence,
published 2025-11-12) loaded through an ESM wrapper that exposes only the safe
schema. The container runtime is off by default and has been verified against a
rootless Docker daemon (6 live checks) and against rootless Podman 6.1.4 (8 live
checks); container execution stays off by default until explicitly enabled.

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
| Host service (`rosd`) | `host/`: HTTP service on 127.0.0.1, session cookie authentication, CSRF and origin enforcement, default-deny permission checks, structured logs, append-only audit stream, read-only host information endpoints | Implemented prototype; verified by `node --test` (32 checks) and by a browser end-to-end check |
| Storage broker | `host/storage.js`: configured roots with a `system`, `user`, or `app` kind and an owner, path canonicalisation, `O_NOFOLLOW` plus a descriptor check, and read, write, list, remove, and `writeFromFile` (disk-spooled atomic publish) operations | Implemented prototype; verified by `node --test` (50 checks) |
| Permission model | `host/grants.js` and `host/appidentity.js`: per-user and per-app grants over a root and path scope, `read-only` and `read-write` modes, revocation with history, and a registered application identity | Implemented prototype; verified by `node --test` (50 checks) |
| Permissions window | `lib/desktop/permissions.js` signs in to the host service, lists the visible storage roots and the grants for the signed-in subject, and revokes a grant | Implemented prototype; verified in headless Chromium, Firefox, and WebKit |
| Application manifest | `host/manifest.js`: versioned JSON schema 1, validation of identity, runtime, permissions, and resources; refusal of requests no runtime can enforce | Implemented prototype; verified by `node --test` (44 checks) |
| Application catalogue | `host/catalogue.js`: a local directory of manifest files, read on every call; invalid and duplicate manifests are skipped and recorded | Implemented prototype; verified by `node --test` (44 checks) |
| Runtime adapter contract | `host/runtime.js`: adapter interface requiring a declared and enforced isolation boundary, and declaring which permission kinds the boundary can actually hold; the `none` adapter runs no code | Implemented prototype; verified by `node --test` (44 checks) |
| Application manager | `host/apps.js`: journalled and recoverable install, update, rollback, and removal; pending permission requests that become real grants on approval; lifecycle and health reporting. Stage 8 adds administrator-installed shared instances with per-user access lists, ownership transfer with a quota re-check for the new owner, per-instance private data roots (`app-data:<id>`), and collision-free inbound port allocation against an operator-configured range. | Implemented prototype; verified by `node --test` (44 checks in apps.test.js, 19 in apps-security.test.js, 18 in apps-shared.test.js, 17 in apps-instance.test.js; 548 checks across the host suite, 0 failures, 91 suites) |
| Compose-to-manifest translator | `host/compose.js`: CasaOS-style Compose YAML translated with a vendored, dependency-free copy of js-yaml 4.1.1 (safe schema; executable tags rejected) into one rOS manifest per service (schemaVersion 1, `oci` runtime with digest-pinned image); volumes → storage grants only inside configured roots, ports → approved inbound ports on loopback only, mem_limit/cpus → resources; privileged mode, host networking, added capabilities, devices, networks, root user, tag images, anonymous/named/relative volumes, out-of-root bind mounts, and unrecognised keys are refused; translated manifests carry `source: "compose"` so the desktop can render a per-app CasaOS compatibility badge (badge rendering is desktop work) | Implemented prototype; verified by `node --test` (59 checks in host/test/compose.test.js plus 7 hardening checks in host/test/yaml-hardening.test.js) and an 11-case acceptance run (8 valid applications, 3 blocked applications, all passed) |
| Applications window | `lib/desktop/appmanager.js` lists the catalogue and the installed applications, shows the runtime isolation boundary and a `compose import` chip for Compose-originated apps, installs, starts, stops, updates and removes, and approves or denies permission requests. The window has four tabs: Catalogue, Installed, Shared with me (applications shared with the caller, not owned by them), and Import a CasaOS/Compose application. Sharing shows the current access list, lets the manager add another user or remove one, and transfers ownership to another user (quota re-checked at operation time). Approving a network permission request carries a loopback-only notice (published ports are reachable at 127.0.0.1 only). Every published port renders as an "Open http://127.0.0.1:<port>/" link. The import tab translates a Compose document with `host/compose.js`, previews each service (image, loopback ports, storage grants), and applies + installs the selected ones through the two-step import flow. | Implemented prototype; verified in headless Chromium, Firefox, and WebKit |
| Container runtime | `host/runtime-container.js`: a rootless Podman or rootless Docker adapter behind the runtime contract; safe defaults applied and then verified against the engine's own description of the container; storage grants translated into bind mounts, approved inbound ports published on loopback over an internal network; digest-pinned images with recorded provenance | Implemented prototype; verified by `node --test` (49 checks) and by live checks against a rootless Docker daemon (6 checks) and rootless Podman 6.1.4 (8 checks) |
| Files app | `host/files.js`: a storage-broker-backed Files app service with `roots()`, `entries()`, `read()`, `write()`, `remove()`, `makeDirectory()`, `move()`, `copy()`, `search()`, `trash()`, `restoreTrash()`, `emptyTrashItem()`, `quota()`; every operation goes through configured roots, canonicalised paths, `O_NOFOLLOW` opens, and per-root grants; byte-exact primitives (`readText`, `writeFromFile`, `openRead`, `copyFile`) live in `host/storage-bytes.js` and are exposed by `host/storage.js`, so `copy`, trash removal, cross-root `move`, and trash restore are byte-exact for binary files too, with SHA-256 verification before a trash copy is deleted. `host/files-upload.js` adds the resumable chunked upload service (`createUploadService` + `uploadRoutes`: `POST /files/upload/{init,chunk,complete}`, `GET/DELETE /files/upload/{id}`): disk-spooled sessions outside every storage root, base64 chunks, offset resume, a per-user session cap (3), 24 h session TTL, a 4 MiB chunk cap and a 2 GiB upload cap, SHA-256 verification at completion, and publication through `storage.writeFromFile` (temp file in the destination directory, 1 MiB streamed chunks, `fsync`, atomic rename, directory `fsync`). `createUploadService` also exposes `cleanupSessions(nowMs)`, which deletes expired sessions and orphan `.part` spool files older than one hour that have no metadata; it runs at service startup (`host/server.js`) and can be scheduled hourly via the `upload-cleanup` task action. Delete moves to a per-root `.trash/` with a `.meta.json` sidecar; restore writes back with `createOnly: true`. The JSON `read` endpoint serves text only: binary or over-large files get `415 not_text`/`too_large` with a hint to use `GET /api/v1/files/content`. Raw bytes stream from `GET/HEAD /api/v1/files/content` with `Range` (`206 Partial Content` or `416 Range Not Satisfiable`), conditional `ETag`/`304`, `Content-Disposition` (inline for safe image/audio/video/text, attachment for SVG and HTML), `X-Content-Type-Options: nosniff`, a sandbox CSP, and `Cache-Control: private, no-store`, capped at 8 concurrent downloads per user. Search is bounded to 256 matches and only reads files `<=1 MiB` for content matching; quota is enforced on home-root writes. Atomic writes publish via temp-file-plus-`fs.link`/`fs.rename`. `host/files-bulk.js` adds `POST /api/v1/files/bulk` (`storage.write`, requires a session): sequential write/remove/mkdir/copy/move through the same code paths as the single-entry endpoints, a 64-operation cap per batch, stops at the first failure, and reports per-item results (`index`, `results`) through the error envelope. `host/files-starred.js` adds `GET /files/starred`, `POST /files/star`, `DELETE /files/star` (all session + `storage.list`/`storage.read`): starred paths are persisted per user at `<stateDir>/user-state/<userId>/starred.json` (an atomic temp-file-plus-rename write), never as a per-root `.starred.json` inside a storage root; `listStarred` filters against the current directory listing so deleted entries are not reported. `host/files-share.js` adds `POST /api/v1/files/shares`, `GET /api/v1/files/shares`, `DELETE /api/v1/files/shares/{id}` (session), and the public routes `GET /s/{token}`, `POST /s/{token}/unlock`, `GET /s/{token}/content`, `GET /s/{token}/list`: expiring, optionally scrypt-password-protected bearer tickets; links persist in `<stateDir>/shares.json` and survive restarts, the raw token is returned once and only SHA-256(token) is stored, and `/s/{token}` never exposes the root id or host path. Share links are opt-in — the `shareLinks` config flag defaults to `false` and the routes are registered only when it is explicitly enabled (every share route returns 404 when off). Typed paths include a MIME type (`mime`) field in entries and read responses. | Implemented prototype; verified by `node --test` (files.test.js 25 checks, files-upload.test.js 11 checks, files-bulk.test.js 7 checks, files-starred.test.js 8 checks, files-share.test.js 22 checks, bytes.test.js 25 checks, 0 failures; full host suite 835 checks, 0 failures, 123 suites) |
| Browser Files app UI | `lib/desktop/files.js`: browser-side Files app consuming every host Files endpoint — roots listing, directory navigation, file read/preview, new file/folder, edit, delete/trash, rename, move, copy, star/unstar, share links (POST /api/v1/files/shares), and search (GET /api/v1/files/search). All values rendered as textContent only (no innerHTML); write actions require authentication and are disabled when the host service is unavailable. Degrades gracefully to an explicit "service unavailable" state. Registered as the "files" app in `ros.apps` so it appears in the dock. | Implemented prototype; verified by `node --check` (syntax) and manual review against host endpoint contract (no browser test harness available in this checkout); host suite remains green (835 checks, 0 failures). |
| Host API contract | `docs/API.md` defines the versioned `/api/v1` endpoints, error envelope, permission vocabulary, limits, and versioning | Proposed; endpoints marked Stage 2, Stage 3, and Stage 4 are implemented, later ones are planned |
| Host platform contract | `docs/HOST_SERVICE.md`, `docs/IDENTITY.md`, `docs/DEPLOYMENT.md` cover responsibilities, threat model, identity, sessions, installation, configuration, logging, and upgrades | Proposed; stable when the matching code is verified |
| Browser host client | `initrd/init/modules/hostclient.js` (`ros.hostclient`) fetches host data and distinguishes live, stale, and unavailable states; the CSRF token is kept in memory only | Implemented prototype; verified in headless Chromium against a running service and with no service running |
| System Status window | `lib/desktop/hoststatus.js` shows host identity, uptime, CPU, memory, and disk with an explicit live/stale/unavailable indicator and update time | Implemented prototype; verified in headless Chromium |
| Browser logic tests | `tests/run.html` and `tests/run.js` cover INI, filesystem, cache, temporary mounts, events/IPC, app/task lifecycle, and ZIP/TAR validation logic | Added; 23 checks pass in headless Chromium, Firefox, and WebKit |
| Users and roles | `host/users.js`: local user records, three roles, role assignment, disabling, password change, removal with preserve/delete/reassign data handling, per-user quotas, and protection for the last administrator | Implemented prototype; verified by `node --test` (46 checks in users.test.js; 548 checks across the host suite, 91 suites) |
| Backups and restore | `host/backup.js`: a backup of the configured roots with a per-file digest manifest, verification, and a restore that refuses to overwrite | Implemented prototype; verified by `node --test` (15 checks) |
| Application repository | `host/repository.js`: named HTTPS sources (`local`, `http`, `casaos-store`) fetched with credentials omitted and redirects refused, checked against a public-address rule before and during the request, validated against the manifest schema, and recorded with a refresh history. `casaos-store` sources name a GitHub repository (`https://github.com/<owner>/<repo>[/tree/<branch>]`); a refresh enumerates `Apps/<app>/docker-compose.yml` paths via the GitHub trees API, fetches each compose (max 256 KB, concurrency 4, 120 s total, 400 app cap), analyses it per-app with failure isolation, and stores an entry with sha256, badge, refusals, and importable flag | Implemented prototype; verified by `node --test` (56 checks) |
| Tasks, notifications, monitoring | `host/tasks.js`: scheduled tasks over a fixed action vocabulary (including `upload-cleanup`, which deletes expired upload sessions and orphan `.part` spool files older than one hour) and target ids, a bounded run history, bounded notifications, and a monitoring report that raises a notification on a state change only | Implemented prototype; verified by `node --test` (52 checks) |
| Remote access | `host/remote.js`: the trusted-proxy list, the allowed public origins, the public host name, the TLS termination mode, a readiness report, and proxy configuration returned as text | Implemented prototype; verified by `node --test` (39 checks) |
| Device policy | `host/devices.js`: a device inventory, a policy layer, a separate per-subject decision layer, revocation, and a bounded history | Implemented prototype; verified by `node --test` (45 checks); it decides and records access but does not yet hand a device to a runtime |
| Updates and recovery | `host/updates.js`: a two-step check and apply, digest pinning enforced, rollback to the previous digest, recovery points, and a bounded journal | Implemented prototype; verified by `node --test` (23 checks) |
| Import and export | `host/portability.js`: export of application definitions and of an allow-listed configuration subset, and a two-step import that validates before it records; an application can only be exported by its owner or an administrator | Implemented prototype; verified by `node --test` (32 checks) |
| Image registry resolution | `host/registry.js`: `parseImageReference` and `createRegistry(resolveDigest)` resolve Compose image tags to digest-pinned references (`<registry>/<repository>@sha256:<hex>`) using only `registryAllowlist` registries (`docker.io`, `ghcr.io`, `lscr.io`, `quay.io`); bearer-token challenges use fixed per-registry realms, redirects are re-validated as public addresses, the body is capped at 4 MiB with a 20 s timeout, resolutions are rate-limited at 20 per minute per user, cached for 5 minutes, and audited; `createSafeFetch` from `host/repository.js` is reused for SSRF protection | Implemented prototype; verified by `node --test host/test/registry.test.js` (26 checks, 0 failures) with a fake `fetch` |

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

The Stage 4 application manager in `host/apps.js` is a separate thing from
`ros.apps`. It manages applications that live on the host service. The `none`
runtime is always registered and carries no executable code. The `oci` container
runtime exists (`host/runtime-container.js`, Stage 5) but is off by default: it
is registered only when `runtimes.oci.enabled` is set in the config, and the
service refuses to start with it if the engine is rootful or the service runs as
root. A manifest that asks for an unregistered or unknown runtime (`web` has no
adapter; `oci` when disabled) is refused with `runtime_not_supported`. With the
container adapter enabled, installed `oci` applications are really started and
stopped through the engine, so there is a code path that executes an installed
application.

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

- Real host filesystem access or storage broker. (Stage 3 implements a storage broker over
  an explicitly configured list of roots; it is not a general host filesystem view.)
- Per-user and per-application grants, review, and revocation. (Stage 3 implements these for
  the host service's configured storage roots.)
- Storage quotas and usage reporting per user (storage bytes and app count), enforced at
  write and install time on the user's home root. (Stage 6 implements backups and a
  restore of the configured roots.)
- Real host process/service management.
- Host device monitoring. (Stage 6 implements a device inventory, a policy, and a decision
  record; it does not open a device and hand it to an application runtime.)
- Isolated third-party application execution in the browser prototype. (Stage 4
  implements the catalogue, the install state, the permission requests, and the
  lifecycle. Stage 5 adds the `oci` container adapter for rootless Podman and rootless
  Docker, disabled by default and run against live rootless Docker and rootless Podman
  daemons; the `none` runtime runs no code.)
- Signed app distribution or a trusted network application catalogue. (Stage 4 implements a
  local catalogue directory and Stage 6 implements HTTPS repository sources; neither signs
  manifests or verifies a publisher.)
- Docker, Podman, OCI runtime, or Compose integration against a live engine as part of
  the browser desktop baseline. (Stage 5 implements the container adapter for rootless
  Podman and rootless Docker, disabled by default; it has been run against live rootless
  Docker and rootless Podman daemons, and container execution stays off by default until
  explicitly enabled.)
- Network service exposure. (Stage 6 implements the remote-access configuration and the
  readiness checks for a reverse-proxy deployment; the service still binds to loopback and
  the proxy is the operator's.)
- Host operating system updates and host service self-update. (Stage 6 updates the
  application images, not the host.)

## Deferred

Container execution (Stage 5) stays deferred until the storage, permission, and application
stages have a reviewed security design, as recorded in `PLAN.md`. The service binds to
loopback only and rejects any other bind address; remote access is through a reverse
proxy that the operator installs.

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

### Storage broker and permission model verification (Stage 3)

Run against the current checkout with Node.js v22:

- `cd host && node --test test/storage.test.js` — 50 checks, 0 failures. They cover
  path canonicalisation (absolute paths, `..` segments, control characters, backslashes,
  percent-encoded text treated as a literal name, and the depth limit); the storage
  broker (traversal refused, symlink in a parent directory refused, symlinked final
  component refused, a read-only root refusing a write, create-only refusing to
  overwrite, an unknown root, and an unknown app identity); the grant store (default
  deny with no grant, a `read-only` mode refusing a write, an invalid action, an invalid
  mode, an invalid subject, an unknown root, a nested scope, a sibling prefix that must
  not match, traversal in a grant scope, user, app, and system separation, revocation
  and its history, a double revocation, and the grant file mode 0600); the storage
  and grant API (no grant gives 403, a created grant is listed, the visible roots are
  returned, a file is read, traversal is refused with 400, a read-only root refuses a
  write, a `read-write` grant permits a write, a revoked grant refuses the write again,
  the grant history is returned, an application identity is registered and then listed,
  the identity registry and the Stage 4 application list answer separately (`/api/v1/apps`
  returns an empty list and `/api/v1/app-identities` still lists the registered identity),
  an unknown app identity gives 400, a non-administrator granting to another user gives
  403, and the
  audit stream records `grant.create`, `grant.revoke`, and `storage.read`); and the
  grant authority rules for a non-administrator (a self-grant over a `system` root is
  refused with `system_root_requires_admin`, a grant over somebody else's root is
  refused with `not_root_owner`, the system root still answers 403 afterwards, the owner
  of an application may use it and revoke that application's grant, and a request that
  declares an application owned by somebody else is refused with `app_not_owned`).
- `cd host && node --test test/service.test.js` — 29 checks, 0 failures, so the Stage 2
  behaviour did not regress. (This file now carries 32 checks: three were added in
  Stage 6 for the configuration sections.)
- Browser end-to-end check against a running `rosd` on 127.0.0.1:8787 with a `user` root
  and a read-only `system` root: the desktop started behind a freshly created rDiskette;
  the Permissions window opened; signing in through the window form returned a live
  session and the window reported the signed-in user; the grants from an earlier run
  were cleared; a grant was issued for the signed-in user and appeared in the window as
  active; a request that declared an unknown application identity was refused with 403
  and the reason `unknown_app`, while the user grant was still active; pressing
  **Revoke** in the window revoked the grant, the window reported the revocation and
  showed the grant as revoked; and the service then answered the covered storage
  request with 403. This check ran in headless Chromium, Firefox, and WebKit — 14
  checks per engine, 42 of 42 in total — with no unexpected console errors.
- The full browser harness was re-run after the new modules were added: 23 of 23 logic
  checks pass in headless Chromium, Firefox, and WebKit, with 0 problems.

Defects found and fixed during this stage. Two were found by the browser verification:
the Permissions window cleared its status line on every refresh, which erased the
"Signed in as" and "Grant revoked" confirmations as soon as they appeared; and the
route-level error body was a flat `{"error":"code"}` rather than the envelope
documented in `docs/API.md`. A later review of the Stage 3 code found seven more, all
fixed and all now covered by the checks above:

- `grants.write` was enough to grant read access to a `system` root to oneself, which
  reached host-managed configuration without administrator authority. Grant issuance is
  now limited by root ownership, and a `system` root is reserved for administrators.
- A grant scope was matched against the raw request path while the broker opened the
  canonical path, so `./notes.txt` was denied a grant on `notes.txt`. The path is now
  canonicalised once and the same string is used for both.
- A request that declared an unknown or unowned application identity silently fell
  back to the user's own permissions, which let an application inherit the user's
  grants by misdeclaring itself. Such a request is now refused.
- An application could never use a `user` root, because the ownership rule only allowed
  the user itself. An application now acts for the user that owns it, and a grant that
  could never be honoured is refused at creation time.
- The `x-ros-app-id` header was not in the CORS allow list, so a browser could never
  send it and the documented application path was unusable.
- The Permissions window and the host status window left a `ros:window:closed`
  listener registered after the window was destroyed.
- The Permissions window offered **Revoke** for grants the service would refuse, and a
  delete compared nothing between the inspected file and the unlinked entry.

Still outstanding: interactive checks in non-headless browsers, Safari coverage, and the
Stage 3 gaps listed in `docs/SECURITY.md`.

### Application management verification (Stage 4)

Run against the current checkout with Node.js v22:

- `node --test host/test/apps.test.js` — 44 checks, 0 failures. They cover the manifest
  (a well formed manifest is accepted, an unknown or missing schema version is refused,
  an invalid id and an invalid version are refused, text that is not JSON is refused,
  network and device permissions for a runtime that runs no code are refused with
  `permission_not_enforceable`, resource limits that no runtime can enforce are refused
  with `resource_limits_not_enforceable`, a traversal path in a storage permission is
  refused, every request has a stable key, and versions compare numerically); the
  catalogue (a valid manifest is read, a broken manifest is skipped with its reason, a
  duplicate id keeps the first file and records the second, and a missing directory
  yields an empty catalogue); the runtime contract (an adapter with no boundary is
  refused, an adapter whose boundary is not enforced is refused, an incomplete adapter
  is refused, a refused adapter is not registered, and a registered adapter reports its
  boundary); and the application manager (an install leaves the permission request
  pending, a second install is refused, an application that is not in the catalogue is
  refused, no grant exists before approval, a start is refused while a request is
  pending, an approval creates a real read-write grant, a request cannot be decided
  twice, an invalid decision is refused, a start of a runtime that runs no code is
  refused with `runtime_not_startable`, the health report says `not_applicable`, a
  removal takes the grant with it, an interrupted install is replayed at startup and
  ends installed with a pending request, a manifest that names a system root is
  refused, and a manifest that names an unknown root is refused).
- `node --test host/test/apps-security.test.js` — 19 checks, 0 failures. They run
  against a real service with two accounts, an administrator and an ordinary member,
  each with their own user root. The checks cover: an application that asks for
  another user's root is refused with `permission_root_not_owned`; an application that
  asks for a system root is refused with `system_root_not_grantable`; an application
  that asks for the caller's own root installs with a pending request; one user's
  application list does not contain another user's application; reading, deciding the
  permission requests of, removing, starting, and updating another user's application
  are all refused with 403; a second user cannot take over an installed application;
  an administrator can decide another user's permission requests and remove the
  application; an approval grants exactly the actions the manifest asked for — the
  application can read its owner's root, cannot read the other user's root, and cannot
  write; a manifest that asks for more access produces a new pending request and the
  old grant is revoked, so the write stays refused until it is approved again; a
  removal revokes the grant; a storage path that escapes the root is refused; a
  manifest cannot reach the prototype chain; a manifest cannot inject a permission
  kind that is not declared; a broken catalogue file is reported with its file name
  only and does not leak the host path; and a broken file does not hide the valid
  entries.
- `node --test host/test/service.test.js host/test/storage.test.js host/test/apps.test.js
  host/test/apps-security.test.js` — 142 checks, 0 failures, so the Stage 2 and Stage 3
  behaviour did not regress. One Stage 3 check was updated because `/api/v1/apps` is
  now the Stage 4 application list rather than a reserved path; it now asserts that the
  identity registry and the application list answer separately.
- Browser end-to-end check against a running `rosd` on 127.0.0.1:8787 with a `user`
  root, a read-only `system` root, and a catalogue directory holding one manifest: the
  desktop started behind a freshly created rDiskette; the Applications window opened;
  signing in through the window form returned a live session and the window reported
  the signed-in user; an application left behind by an earlier run was removed; the
  catalogue entry was listed with its `no-code` isolation boundary shown as enforced;
  pressing **Install** installed the application and the window reported that its
  permission requests needed review; the request was shown as pending; a storage
  request that declared the application was refused with 403 before approval; a start
  was refused with `permissions_pending`; pressing **Approve** created the grant and
  the request was shown as approved; a storage request that declared the application
  then returned 200; pressing **Remove** removed the application and the window
  reported that its grants were revoked; and the storage request was refused with 403
  again. This check ran in headless Chromium, Firefox, and WebKit — 21 checks per
  engine, 63 of 63 in total — with no unexpected console errors.
- The Stage 3 browser end-to-end check was re-run after the new modules were added:
  42 of 42 checks passed, so the Permissions window did not regress.
- The full browser harness was re-run after the new modules were added: 23 of 23 logic
  checks pass in headless Chromium, Firefox, and WebKit, with 0 problems.

Defects found and fixed during this stage. Two were found by the browser verification:
the Applications window listed the installed application before the list had been
refreshed, so the request state was read from a stale render; and the browser check
itself raced that refresh, which showed up as a WebKit-only failure. The remaining
defects were found by a review of the Stage 4 code:

- The application manager used `await` inside functions that were not `async`, so the
  install, update, and removal paths threw rather than completing. Every asynchronous
  step is now awaited properly.
- A permission request was keyed by the root and the path alone, so a manifest that
  asked for more access than before inherited the old decision. The access level is
  now part of the key, and the grant behind the replaced request is revoked.
- The catalogue was read once and cached, so a manifest the operator fixed was not
  picked up. It is now read on every call.
- The `apps.launch` permission was in the vocabulary but not in the bootstrap
  administrator's permission list, so the start and stop endpoints were unreachable
  for a fresh install.
- The application manager checked ownership only for update and removal, so deciding a
  permission request, starting, and stopping relied entirely on the route layer. The
  manager now refuses a caller who does not own the application for all five
  operations, and an administrator is recognised explicitly.
- The start and stop audit records named the application's owner rather than the
  caller, so an administrator acting on somebody else's application was recorded as
  the owner. The audit actor is now the caller in every case.

Still outstanding: interactive checks in non-headless browsers, Safari coverage, and the
Stage 4 gaps listed in `docs/SECURITY.md`.

### Application sharing, transfer, and per-instance resources verification (Stage 8)

Run against the current checkout with Node.js v24:

- `host/test/apps.test.js` — 44 checks, 0 failures: manifest validation, catalogue behaviour, the runtime adapter contract, and the application manager (install leaves permission requests pending, repeat installs are refused, unknown applications and roots are refused, grants are created on approval, removals take grants with them, interrupted installs replay at startup, system and unknown roots are refused).
- `host/test/apps-security.test.js` — 19 checks, 0 failures: cross-user boundaries over a real service — foreign and system roots refused, another user's application absent from listings, read/decide/start/update/remove refused with 403, administrator override, approval grants exactly the manifest's requests, escalating access creates a new pending request and revokes the old grant, removal revokes the grant, untrusted manifest input (traversal, prototype chain, undeclared permission kinds, broken catalogue files) is handled safely.
- `host/test/apps-shared.test.js` — 18 checks, 0 failures: administrator-installed shared instances with per-user grants (13 checks: hidden from non-access-listed users, use refused before sharing, sharing and list normalization, shared-user see/use, `?mine`/`?shared` listings, shared users cannot manage, storage served through the app grant, access revocation, removal for everyone, quota counting) and ownership transfer (5 checks: owner transfer, administrator transfer of any application, non-owner refused with 403, transfer to an unknown user refused with 404 `unknown_user`, transfer blocked at the new owner's app-count quota with 403 `quota_exceeded`).
- `host/test/apps-instance.test.js` — 17 checks, 0 failures: every installed instance provisions a private `app-data:<id>` storage root (read-write, owned by the app id) before the record exists; installs refuse duplicates and ports already claimed by another instance, install with a different free port, ports and the data root travel with the instance on ownership transfer, update re-claims ports and frees the old ones, removal releases ports while preserving the data directory, the operator port range accepts a valid `[min, max]` and `null` and rejects inverted and out-of-bounds ranges, and the application view over HTTP exposes `storageRootId`, `dataRoot`, and `allocatedPorts`.
- `node --test host/test/*.test.js` — 548 checks, 0 failures (91 suites), glob form; the whole host suite regresses clean. `tests/run.html` is untouched (no browser code changed in Stage 8). Live container checks remain off by default and were previously verified against rootless Docker (6 checks) and rootless Podman 6.1.4 (8 checks); the `oci` adapter still refuses rootful engines and uid 0.

Still outstanding: interactive checks in non-headless browsers, Safari coverage, and the Stage 4, Stage 5, and Stage 8 gaps listed in `docs/SECURITY.md`.

### Compose-to-manifest translator verification (Stage 9)

Run against the current checkout with Node.js v24:

- `node --test host/test/*.test.js` — 671 checks, 0 failures (548 before Stage 9). The glob form is required; `node --test host/test/` fails with `MODULE_NOT_FOUND` on this Node version.
- `host/test/compose.test.js` — 51 checks, 0 failures: document shape, digest-pinned images (tag images refused with `image_not_pinned`), storage grants only inside configured roots, port publication on loopback only, `mem_limit`/`cpus` resources, and every refusal category (privileged mode, host networking, added capabilities, devices, networks, root user, unrecognised keys).
- `host/test/compose-corpus.test.js` — 32 checks, 0 failures: the R3.1 Compose import analyser over CasaOS-pattern fixtures — tagged images resolved to digests (note recorded), digest-pinned images passed through, `/DATA/AppData/$AppID` mapped to `@app-data`, `/DATA/<folder>` mapped to `@home`, named volumes stored under `@app-data/volumes/<name>`, loopback-only TCP ports, deploy limits, `command`, `x-casaos` display metadata with hostile-icon rejection, variables (`$AppID`, `$PUID`, `$PGID`, `$TZ`, `$$`), and every refusal category (unresolvable image, unknown variable, privileged mode, host networking, devices, added capabilities, out-of-root bind mounts including the Docker socket, UDP/non-loopback/bare/range ports, invalid service names, unsupported deploy keys, `deploy.replicas` > 1).
- Acceptance run (throwaway script kept outside the repository): 8 valid applications (web, db, cache, worker, proxy, api, tool, queue) translate to valid manifests, and 3 blocked applications (tag-named image, bind mount outside configured roots, privileged mode) are refused with the expected reasons.

Not verified: browser UI compatibility badge rendering (plan item 9.8 — desktop work tracked in R4; manifests carry `source: "compose"` so the desktop can identify Compose-originated apps), and end-to-end install of a translated manifest through the `oci` container adapter (container execution is off by default; translated output is validated by `validateManifest` instead). Neither blocks Stage 9 exit criteria; both are recorded for the final report.

### Image registry resolution verification (R3.7)

Run against the current checkout with Node.js v22/v24:

- `node --test host/test/*.test.js` — 700 checks, 0 failures, 112 suites. The glob form is required; `node --test host/test/` fails with `MODULE_NOT_FOUND` on this Node version. The count includes the 26 checks in `host/test/registry.test.js`: reference defaults (docker.io, the `library/` prefix for single-component repositories, `latest` when no tag is given), digest-pinned references passed through unchanged, digest taken from the `Docker-Content-Digest` header or computed as SHA-256 of the body, OCI image index / Docker manifest list digest pinning, the bearer `WWW-Authenticate` realm fetch with exactly one retry, refusal of registries not on `registryAllowlist`, refusal of bearer realms not on the fixed per-registry list (`auth.docker.io` for docker.io, `ghcr.io`, `quay.io`; lscr.io follows ghcr.io), refusal of redirects to private addresses (every hop re-validated), the 4 MiB body cap, the 20 s overall timeout, malformed-digest rejection, hostile tag strings, the 20 resolutions per minute per-user rate limit, the 5-minute in-memory cache, and a cache hit that skips re-validation. One Docker Hub live test exists behind `ROS_LIVE_REGISTRY=1` and was not run; the suite does not assume live network access.
- `host/repository.js` still exports `isPublicAddress`, `isPublicHostname`, `isPublicIpv4`, `isPublicIpv6`; `createSafeFetch` is now exported so the registry resolver reuses the same SSRF-safe fetch (public DNS lookup, no redirect following, no credentials, size-capped body) instead of duplicating it.

### Import API verification (R3.9)

`host/import.js` implements `createImportService({registry, users, apps, audit, config, fetch, now, logger})` with an in-memory preview store (per-actor, 256-bit `previewId`, 15-minute TTL, at most 20 live previews per user). `POST /api/v1/apps/import/preview` (permission `apps.manage`) translates a CasaOS/Compose document, resolves tagged images to digests through the registry resolver, and returns a preview bound to the actor; `POST /api/v1/apps/import/commit` re-validates the manifest and walks the same journalled installation path as `POST /api/v1/apps/{id}/install`, with the owner set to the actor and permission requests left pending. A blocked preview commits with `409` `blocked`; an unknown/expired/wrong-actor preview id returns `404` `not_found`; quota overage returns `403` `permission_denied`/`quota_exceeded`. Audit events `apps.import.preview` and `apps.import.commit` are recorded with the actor; the install is audited as `app.install`. `host/server.js` `errorEnvelope` now forwards the optional `detail` field; `host/api.js` `appView` exposes `runtime` as `{kind, image}`.

Run against the current checkout with Node.js v24:

- `node --test host/test/import.test.js` — 20 checks, 0 failures, 2 suites. End-to-end over HTTP as non-admin users alice and bob over the real server stack with a fake `fetch` (no network): session auth, CSRF, origin checks, rate limiting, permission checks, registry resolution (tag → digest, bearer challenge, non-allowlisted registry refused), blocked previews, cross-user preview refusal, unknown/expired preview, quota at commit, preview TTL, preview cap per user, and no stack traces or secrets in error responses.
- `node --test host/test/*.test.js` — 720 checks, 0 failures, 114 suites. The glob form is required; `node --test host/test/` fails with `MODULE_NOT_FOUND` on this Node version. The import service is wired into `createService` via `createImportService` and exposed through `createRoutes`; existing routes regress clean, including `service.test.js` and `apps.test.js`.

### Container runtime verification (Stage 5)

Run against the current checkout with Node.js v24:

- `node --test host/test/container.test.js` — 49 checks, 0 failures. The fake engine
  parses mount arguments the way the real engine does (comma-separated fields, the
  last value of a repeated key wins, a bare field other than `ro` rejected), so the
  argument grammar is exercised rather than assumed. The checks cover the
  runtime contract (the container adapter satisfies the adapter interface, declares an
  enforced container boundary, refuses to run when the service is uid 0, and declares
  that it holds storage permissions and loopback-bound inbound ports but not outbound
  network or device access); the safe defaults (the read-only root, `--cap-drop=ALL`,
  `--security-opt=no-new-privileges`, `--userns=keep-id`, the `1000:1000` user, the
  disabled network, the process, memory, and CPU limits, the scratch tmpfs, and the
  management labels are all actually passed to the engine, and the writable scratch
  area carries `nosuid` and `noexec`); the read-back (a container reported as
  privileged, without dropped capabilities, running as root, with a writable root
  filesystem, with a network, in a host PID namespace, or without its memory limit is
  refused with `isolation_not_enforced` and removed again — one check per setting);
  image pinning (an image that is not pinned by digest never reaches the engine, the
  pinned reference is what is pulled, the resolved digest is recorded, and a container
  whose image was replaced underneath the service reports `image_digest_mismatch`);
  grant translation (only an approved grant produces a mount, a read-only grant is
  mounted read-only, no grant produces no mount, a system root is refused with
  `system_root_not_mountable`, and a revoked grant causes the container to be rebuilt
  on the next start); the mount read-back (a mount path the engine would read
  differently is refused with `unsupported_mount_path`, a mount the adapter did not
  ask for is refused with `unexpected_mount:<path>`, and a mount whose source is not
  the granted path is refused with `mount_source_mismatch:<path>`); the network rules
  (an approved inbound port is published as
  `127.0.0.1:<port>:<port>/tcp` over an internal network, and a port that was not
  approved is not published and leaves the container with no network; the published
  set is read back, so an unapproved published port, an approved port that was not
  published, and a binding off loopback are each refused); the engine
  itself (a rootful engine is refused with `engine_not_rootless`, an unknown engine is
  refused with `unsupported_engine`, a multi-service application is refused on Docker
  with `multi_service_unsupported`, and on Podman the services are placed in one pod);
  the manifest rules for `oci` runtimes (a missing image, a tagged image, a tagged
  service image, and an unsafe service name are each refused, and the permission
  requests for a network are produced with their enforceability); the configuration
  rules (the runtime is off by default, Docker requires an endpoint, a rootless Podman
  endpoint is accepted, and an unknown engine is refused); and rollback (the replaced
  version is kept and restored, the image that was named is restored by digest, a
  rollback with no history is refused, and a caller who does not own the application is
  refused).
- `node --test host/test/service.test.js host/test/storage.test.js host/test/apps.test.js
  host/test/apps-security.test.js host/test/container.test.js` — 191 checks, 0 failures:
  142 from Stages 1–4 and 49 from Stage 5, so the earlier behaviour did not regress.
- Live check against a running rootless Docker daemon
  (`DOCKER_HOST=unix:///run/user/1000/docker-rootless.sock`, `ROS_CONTAINER_ENGINE=docker`,
  `ROS_CONTAINER_IMAGE=alpine@sha256:d9e853e8…`) —
  `node --test host/test/container-live.test.js` — 6 checks, 0 failures. The container is
  created with the isolation verified; the engine's own description agrees with the
  isolation that was asked for — read-only root filesystem, `CapDrop: ["ALL"]`,
  `no-new-privileges` in `SecurityOpt`, `NetworkMode: "none"`, not privileged, no host
  PID or IPC namespace, `Config.User: "1000:1000"`, `Memory: 268435456`,
  `PidsLimit: 128`; the container runs the image that was pinned, resolved back to its
  digest; the application starts and the engine reports it running and healthy; the
  application stops and the container is removed; and a grant whose path the engine
  would read differently is refused. The rootless daemon used for this run
  was started by hand for the verification; the service does not manage it.
- Live check against a running rootless Podman daemon
  (`ROS_LIVE_CONTAINER=1`, socket at `/run/user/1000/podman/podman.sock`) —
  `node --test host/test/container-live.test.js` — 8 checks, 0 failures. Installed an
  OCI application as non-admin user cara, approved its storage grant, started and
  stopped the container, updated the image to busybox by pinned digest and restarted,
  rolled back to alpine by digest, removed the application and its container, and
  verified that disabling cara (decided by administrator alice) stops cara's running
  container. Images were pulled only by pinned digest, only rootless Podman was used,
  and only temporary directories were mounted.

Defects found and fixed during this stage. All were found by running the new code —
the last three by running it against a real engine:

- The adapter's cleanup path called a method on the returned object as if it were a
  plain function, so undoing a partially created container threw a
  `ReferenceError` and the container was left behind. Cleanup is now a plain function
  that the creation path can call.
- The engine names a container's image by tag rather than by digest, so a check that
  compared the reported name with the pinned reference was comparing the wrong thing.
  The image the container runs is now resolved back to its digest and compared with the
  pinned one.
- **A comma in a mounted path could redirect the mount.** The engine keeps the last
  value of a repeated key, so a host path containing `,source=/etc` was parsed as two
  `source` fields and the container was given the host's `/etc` instead of the granted
  directory. The read-back accepted it, because it compared only the destination and
  the access mode. Each mount field is now quoted, a path that cannot be expressed
  safely is refused with `unsupported_mount_path`, and the reported mount source is
  compared with the granted host path. The same reproduction now returns
  `unsupported_mount_path` instead of installing.
- **A read-write grant could never install.** The adapter wrote `rw` as a bare access
  field, but the engine's mount grammar requires `key=value` for anything other than
  `ro` and rejects a bare `rw` as malformed. The access field is now omitted for the
  writable case, which is the engine's default; a read-write grant installs with
  `RW: true`.
- **A mount the adapter never asked for went unnoticed.** An image that declares a
  `VOLUME` makes the engine add an anonymous writable mount, and the read-back only
  checked that requested mounts were present. A reported mount that was not requested
  is now refused with `unexpected_mount:<path>`.

The same pass added verification of the published port set, which had been requested
but never checked.

**Podman against a live daemon — verified.** Rootless Podman 6.1.4 was run against the
live acceptance checks: 8 checks, 0 failures, covering install, start, stop, image
update and rollback by pinned digest, removal, and container stop when the owning user
is disabled, all as a non-admin user. Cgroup limits (memory, CPU, pids) are not
requested for rootless engines — the engine refuses them without cgroup delegation — so
they are not part of the rootless read-back; every limit that is applied is still read
back and checked. Image digest pinning was verified: each start runs the pinned digest
and rollback restores the recorded digest. The Docker path remains verified separately
(6 checks).

Regression re-run before committing Stage 5. The container work touched
`host/apps.js`, `host/api.js`, `host/manifest.js`, and `host/runtime.js`, which the
browser checks exercise, so all three browser harnesses were re-run against the same
service and static server as the earlier stages:

- `tests/run.html`: 23 passed, 0 failed in Chromium, Firefox, and WebKit.
- The Stage 3 browser end-to-end check: 42 of 42 checks passed.
- The Stage 4 browser end-to-end check: 63 of 63 checks passed, with no unexpected
  console errors.
- The live container check was re-run against the rootless Docker daemon: 6 of 6
  checks passed, and against rootless Podman: 8 of 8 checks passed.

No browser code changed in Stage 5, and no regression was found.

Still outstanding: interactive checks in non-headless browsers, Safari coverage, and the
Stage 4 and Stage 5 gaps listed in `docs/SECURITY.md`.

### Platform features verification (Stage 6)

Run against the current checkout with Node.js v22:

- `node --test host/test/users.test.js` — 46 checks, 0 failures. They cover the user
  store: the role vocabulary is fixed, a user is created with a password of at least
  twelve characters, a short password is refused, an invalid user name is refused, a
  duplicate user is refused, the roles are replaced, an invalid role is refused, a
  user can be disabled and re-enabled, a disabled user cannot sign in, the password
  can be changed and the old one stops working, the last administrator cannot be
  removed or demoted, a user cannot remove themselves, the password is never returned
  by the store, and the state file is written with mode 0600.
- `node --test host/test/backup.test.js` — 15 checks, 0 failures. They cover the
  backup: the configured roots are copied into the backup, a manifest records a digest
  per file, the backup verifies, a changed file fails the verification, a restore puts
  the files back, a restore that would overwrite an existing file is refused, a
  symlink is recorded as skipped and is not restored, a path that escapes the root is
  refused, a backup that does not exist is refused, and the state file is written with
  mode 0600.
- `node --test host/test/repository.test.js` — 46 checks, 0 failures. They cover the
  repository: a source is added and listed, a source with a non-HTTPS URL is refused,
  a source with credentials in the URL is refused, a source with an unsupported scheme
  is refused, a refresh fetches with credentials omitted and redirects refused, the
  content type and the length are checked before the body is read, an entry that is
  not a valid manifest is refused, an entry whose image is not pinned by digest is
  refused, a duplicate entry is refused, the refresh history is recorded, and a source
  that does not exist is refused; and the public-address rule (a loopback, private,
  link-local, carrier-grade NAT, multicast, reserved, unique-local, or IPv4-mapped
  address is refused, a public address is accepted, a local-only host name is
  refused, a source that names a private address is refused when it is added, and a
  refresh is refused when the host resolves to a private address, to a mix that
  includes one, or to nothing at all).
- `node --test host/test/tasks.test.js` — 41 checks, 0 failures. They cover the task
  store: a task is created with a known action, an unknown action is refused, a task
  that carries a command, a script, or an argument list is refused with
  `command_not_allowed`, the target is an id that the service resolves and an unknown
  target is refused, the interval is bounded, a task belongs to its owner and another
  user may not read, change, run, or delete it, a run is recorded in the history, the
  history is bounded, the notifications are bounded, a notification is raised when a
  monitored application's state changes and not when it stays the same, and the state
  file is written with mode 0600.
- `node --test host/test/remote.test.js` — 39 checks, 0 failures. They cover the
  remote-access configuration: a trusted proxy must be an IPv4 address or an IPv4
  CIDR and anything else is refused, a wildcard origin is refused, the public host
  name is validated, the forwarded-for header is believed only from a trusted proxy,
  the readiness report lists its checks and is not ready while one of them fails, the
  generated nginx and Caddy configurations forward to `127.0.0.1` and are returned as
  text, and the service never writes a proxy configuration file.
- `node --test host/test/devices.test.js` — 45 checks, 0 failures. They cover the
  device policy: a path must be absolute, a path with `..` is refused, a path outside
  the allowed prefix is refused, a prefix look-alike is refused, a control character
  and a backslash are refused, a symlinked device is refused, a request that carries
  a path is refused, a policy with no decision is refused, an approval permits the
  access, a denial refuses it, a revocation refuses it again and withdraws the
  decision, one user cannot see or decide another user's policy, an administrator can
  see every policy and deny or revoke but cannot approve on somebody else's behalf,
  the history is bounded, and the state file is written with mode 0600.
- `node --test host/test/updates.test.js` — 23 checks, 0 failures. They cover the
  update service: an image that is not pinned by digest is refused with
  `image_not_pinned`, a check records what it found, an apply acts on a checked
  result, a rollback restores the previous digest, a rollback with no history is
  refused, a recovery point id that does not match the accepted pattern is refused,
  the journal is bounded, and the state file is written with mode 0600.
- `node --test host/test/portability.test.js` — 32 checks, 0 failures. They cover the
  portability service: an application definition is exported and can be read back, the
  configuration export carries only the allow-listed keys and not the host path of the
  catalogue directory, an export of the configuration can be imported again, an
  application document that is not valid is refused, an import is recorded and is not
  applied until it is explicitly applied, an invalid document is recorded as rejected,
  and the state file is written with mode 0600; and the ownership rule on the export
  (the owner may export an application, another user may not, an administrator may,
  and a caller that is not identified at all is refused).
- `node --test host/test/*.test.js` — 481 checks, 0 failures: 191 from Stages 2–5 and
  290 from Stage 6, so the earlier behaviour did not regress. The command is the glob
  form; `node --test host/test/` asks Node to load the directory as a module and
  fails with `MODULE_NOT_FOUND` on this Node version, which is an argument quirk
  rather than a test failure.

### Administration UI verification

The Administration window is browser-side code at `lib/desktop/administration.js`.
It is loaded as a userspace module (`etc/modules.json`, before `panel`) and registers
itself as the `administration` app. Verified:

- `node --check lib/desktop/administration.js` — parses without error.
- All eight Stage 6 tracks have a tab: Users & roles, Tasks & notifications,
  Devices, Updates & recovery, Backups, Repository, Remote access, Import & export.
- Every untrusted value from the host service is rendered as `textContent`; the
  module never uses `innerHTML`. A tab whose permission the caller does not hold
  shows an error instead of invented data.
- A sign-in form authenticates against `/api/v1/session`; the password is used for
  the request only and is dropped from the field afterwards. The CSRF token and
  session stay in module memory only, never in `localStorage`.
- A refresh button and a 15-second poll refresh the current tab; both stop when
  the window closes (`ros:window:closed`).

Defects found and fixed during this stage. All were found by running the new code:

- The portability export carried a `version` key that the import side did not accept,
  so an exported configuration could not be imported back. The export now returns
  only the allow-listed keys, and the importable subset is computed as the
  intersection of the two lists.
- The portability export mapped an application's permission requests onto a
  `rootId` field, while the application record uses `root`. The exported permission
  requests did not match the records they came from. The mapping now matches the
  record shape, including the `device` field.
- The backup test shared one fixture root across its cases, so files left by an
  earlier case made a later restore fail with `already_exists`. The fixture now
  empties the root and the state directory before each case.
- The task monitor did not persist the states it had already seen, so every poll
  looked like a first sighting. The seen states are now part of the state file.
- The task monitor then still missed a real state change, because raising a
  notification loads and saves the state file itself and overwrote the in-memory
  seen map. The seen states are now written before the notifications are raised.
- The remote readiness check compared the public host name with the service's bind
  host, which can never match behind a reverse proxy. The same-site check now
  delegates to the public-origin check, because behind a proxy both the desktop and
  the API are reached at the public host.

Two further defects were found by a security review of the Stage 6 code after it
was first committed, and were fixed in the same stage:

- **The single-application export did not check ownership.** The export of every
  application filtered by owner, but the export of one application did not, so any
  caller holding `apps.read` could export an application belonging to somebody
  else. The export now applies the same rule as every other operation on an
  application: only the owner or an administrator may export it, and a caller who
  does not own it is told the application does not exist, so the refusal does not
  confirm that the id is a real one. A caller that supplies no owner at all is
  refused too.
- **A repository source could reach a host-internal address.** The fetch
  required HTTPS and refused a redirect, but nothing stopped a source from naming
  a loopback, private, or link-local address — including the cloud metadata
  address. The service runs on the host and can reach host-internal services that
  the browser cannot, so a source could have used the service as a proxy into
  them. A source is now checked against a public-address rule when it is added
  and again before every fetch: the host name must be one that can only mean a
  public host, and every address it resolves to must be public. The request is
  made with `node:https` and a `lookup` that checks the address as it is used,
  so a name that resolved to a public address when it was checked and to a
  private one when the connection was made is refused rather than connected to.

Known limitations at the end of Stage 6. These are recorded rather than glossed over:

- **The device policy decides and records; it does not hand out a device.** There is
  no path yet from an approved device policy to an open device file descriptor in an
  application runtime.
- **The service does not scan the host by itself.** The device inventory comes from
  an injected scanner, so the inventory is empty unless an operator supplies one.
- **The backup covers the configured roots only.** It is not a host image backup and
  not a system restore.
- **The update track updates application images only.** It does not update the
  operating system and does not update the host service itself.
- **The remote track does not configure a proxy.** It produces the configuration as
  text for an operator to install, and the readiness report cannot verify the
  proxy's own certificate or cipher policy.
- **The repository track is not a signed distribution channel.** A digest pins
  content, not provenance.
- **The Stage 5 Podman limitation still stands.** Podman was not verified against a
  live daemon; see the Stage 5 section above.

Still outstanding: interactive checks in non-headless browsers, Safari coverage, and the
Stage 4, Stage 5, and Stage 6 gaps listed in `docs/SECURITY.md`.

### Files app verification (Stage 10)

Run against the current checkout with Node.js v24:

- `node --test host/test/*.test.js` — 835 checks, 0 failures (123 suites), glob form.
- `host/test/files.test.js` — 25 checks, 0 failures. They run against a real service with `createService` + `server.listen(0, "127.0.0.1")` with `shareLinks: true` in the test config, and cover: user provisioning with a registered home root and owner grant, roots listing with free/total space, write then read a text file, range requests returning `206 Partial Content`, `createOnly` write refused with `409 Conflict` when the file exists, `mkdir` of a single directory and of a nested path after the parent exists, copy then move a file, search by name, delete moves to trash rather than unlinking, restore from trash (refused with `409` if the target exists), permanent purge from trash, quota usage reported for a home root, path-traversal refused with `400`, cross-user access to another user's home root refused with `403` (the root is known to the grant store but the caller holds no grant, so `wrong_owner`, not `unknown_root`), atomic write replace over an existing file, bulk batch that stops at the first failure (failure reported via the error envelope), self-quota (`GET /users/me/quota` with `storage.read`), chunked upload init/chunk/complete, resume from an earlier offset, double-complete refusal, star/unstar/list-starred (starred state persisted at `<stateDir>/user-state/<userId>/starred.json`, never inside a root), ticket-based share-link create/resolve/unlock/expire (wrong password → `403`, expired → `410`), share-link routes absent when `shareLinks` is disabled, and MIME type in entries and read responses (`typed paths`).
- `host/test/files-upload.test.js` — 11 checks, 0 failures. They run against a real service and cover: a 3-chunk upload of all 256 byte values read back byte-identical through `GET /files/file` (binary-safe), the session info endpoint exposing no `content` (constant memory), a wrong offset refused with `409` and the current offset returned, a duplicate chunk accepted idempotently, an oversize chunk (decoded > 4 MiB) refused with `413`, the 4th session for one user refused with `403`, cross-user access to another user's session refused with `404`, a SHA-256 mismatch at completion refused with `400` and nothing published, a traversal path in init refused with `400`, and cancel deleting the session (`200`, then `410`/`404` on the info endpoint).
- `host/test/files-bulk.test.js` — 7 checks, 0 failures. They run against a real service and cover: provisioning a test user with a home root, writing a seed file, a mixed 5-operation batch (write, mkdir, copy, move, remove) completing successfully and verified by subsequent reads, a batch that stops at the first failure with per-item results and index reported through the error envelope while completed operations persist, an empty batch rejected with `400 invalid_input empty_batch`, a batch exceeding the 64-operation cap rejected with `400 invalid_input too_many_operations`, and an unknown operation rejected with `400 bulk_failed unknown_operation`.
- `host/test/files-starred.test.js` — 8 checks, 0 failures. They run against a real service and cover: provisioning a test user with a home root and seed files, starring a path and verifying idempotency, listing starred paths filtered against the current directory (deleted entries excluded), unstarring a path, verifying starred state is persisted at `<stateDir>/user-state/<userId>/starred.json` (atomic temp-file-plus-rename) and never as a per-root `.starred.json` inside a storage root, rejecting a star with missing fields with `400 invalid_input invalid_path`, and returning `404` for an unknown root.
- `host/test/files-share.test.js` — 22 checks, 0 failures. They run against a real service with `shareLinks: true` in the test config and cover: flag off → every share route returns 404; creating an unprotected link returns the raw token once and only SHA-256(token) is in storage; creating a password-protected link (scrypt, min 8 chars); resolving `GET /s/{token}` without a session returns name/kind/size/passwordRequired/expiresAt but never root id or path; wrong password → 403 `share_password_mismatch`; correct password → memory-only ticket bound to the token, 10 min TTL; ticket required for `/content` and `/list`; ticket bound to the wrong token is rejected; unknown token → 404; expired link → 410 `share_expired` and is purged on access; restart survival with no raw token in storage; non-owner cannot create or revoke; traversal and symlink escape refused; Range requests and ETag on content; revoked link → 404; the 100 live-links-per-user cap; 429 `share_unlock_rate_limited` with `Retry-After` after repeated failures per token and per IP.
- `host/test/storage.test.js` — added container symlink non-following test (10.18): a symlink mounted inside a root pointing outside is never followed for list, read, or write; the outside file is untouched.
- The full host suite regresses clean: `host/test/service.test.js`, `host/test/storage.test.js`, `host/test/apps.test.js`, `host/test/apps-security.test.js`, `host/test/apps-shared.test.js`, `host/test/apps-instance.test.js`, `host/test/compose.test.js`, `host/test/users.test.js`, `host/test/backup.test.js`, `host/test/repository.test.js`, `host/test/tasks.test.js`, `host/test/remote.test.js`, `host/test/devices.test.js`, `host/test/updates.test.js`, `host/test/portability.test.js`, `host/test/container.test.js`, `host/test/isolation.test.js`, and `host/test/import.test.js` all pass with 0 failures.
- `tests/run.html` is untouched (no browser code changed in Stage 10); the browser harness still passes 23 of 23 in headless Chromium, Firefox, and WebKit.

Not verified: previews/thumbnails decoded out of rosd (10.13 — thumbnailing is a desktop concern), WebDAV (10.16 — opt-in WebDAV surface was not built), and browser-level end-to-end checks of the Files app routes. Per-user backup/restore is wired into the Files app (10.17 — `host/backup.js` restore refuses to overwrite; committed as 9fda87f). These are recorded in `docs/FINAL_REPORT.md`; 10.13 and 10.16 are left unticked in `PLAN.md`.

Still outstanding: interactive checks in non-headless browsers, Safari coverage, and the Stage 4, Stage 5, Stage 6, and Stage 10 gaps listed in `docs/SECURITY.md`.

### CasaOS live acceptance test (container runtime end-to-end)

Run against a live rootless Podman 6.1.4 daemon with the eight CasaOS-pattern compose applications pinned by digest:

- `ROS_LIVE_ACCEPTANCE=1 node --test host/test/casaos-live.test.js` — the test pre-pulls the images it needs, then for each application runs preview → commit → approve → start → HTTP health check → stop → remove, and verifies blocked applications are refused at commit time. Session re-authentication is retried on 401 so long runs do not lose the session.

Result on 2026-12-26: 56 passed, 1 failed:

| Application | Result | Notes |
| --- | --- | --- |
| Vaultwarden (10380:80) | passed | full flow green |
| Memos (5230:80) | passed | full flow green |
| Uptime Kuma (3001:3001) | passed | full flow green |
| BentoPDF (3000:80) | passed | full flow green |
| Navidrome (4533:80) | passed | full flow green |
| Filebrowser (8000:80) | passed | full flow green |
| FreshRSS | HTTP check failed | image entrypoint `./Docker/entrypoint.sh` is missing in the image — a container-image problem, not an rOS code issue; preview/commit/approve/start/stop/remove all passed |
| AdGuardHome | blocked | refused with `protocol_not_supported` |
| Portainer | blocked | refused with `bind_mount_outside_root` |

Key code changes that made the live run green:

- `host/runtime-container.js`: removed the forced `--workdir /` override from `serviceArgs()` because it breaks images whose entrypoint is relative to the image's default WORKDIR (e.g. Uptime Kuma's `/server/server.js` from `/server`). The root filesystem is read-only; writable scratch remains available through the tmpfs mount.
- `host/test/casaos-live.test.js`: `call()` re-authenticates and retries once on a 401 response, since sessions expire during long runs (900 s idle timeout).

Results are recorded in `docs/ACCEPTANCE.md` (auto-written by the test's `after()` hook) along with per-app check details. CasaOS port mapping uses `published:target` (host:container) form on loopback only; `--cap-add=NET_BIND_SERVICE` is added when any published container port is below 1024 so a non-root container user can bind it.
