# rOS implementation status

This file separates checked-in behaviour from the intended future platform. Update it when code changes materially alter the status.

## Summary

**Repository state:** experimental browser desktop prototype. Stage 0 of `PLAN.md`
has been reviewed and accepted as complete for the verified browser scope
(Chromium, Firefox, and WebKit); Safari itself cannot be executed on the Linux
verification host and remains untested.

**Platform state:** Stage 1 (the host-platform contract) is written, Stage 2 (rOS Core
and read-only host integration) is implemented, Stage 3 (the storage broker and the
permission model) is implemented, and Stage 4 (initial application management) is
implemented, all as `host/`, an unprivileged, loopback-only Node.js service with no npm
dependencies. The container runtime and the Stage 6 features are not implemented.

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
| Storage broker | `host/storage.js`: configured roots with a `system`, `user`, or `app` kind and an owner, path canonicalisation, `O_NOFOLLOW` plus a descriptor check, and read, write, list, and remove operations | Implemented prototype; verified by `node --test` (50 checks) |
| Permission model | `host/grants.js` and `host/appidentity.js`: per-user and per-app grants over a root and path scope, `read-only` and `read-write` modes, revocation with history, and a registered application identity | Implemented prototype; verified by `node --test` (50 checks) |
| Permissions window | `lib/desktop/permissions.js` signs in to the host service, lists the visible storage roots and the grants for the signed-in subject, and revokes a grant | Implemented prototype; verified in headless Chromium, Firefox, and WebKit |
| Application manifest | `host/manifest.js`: versioned JSON schema 1, validation of identity, runtime, permissions, and resources; refusal of requests no runtime can enforce | Implemented prototype; verified by `node --test` (44 checks) |
| Application catalogue | `host/catalogue.js`: a local directory of manifest files, read on every call; invalid and duplicate manifests are skipped and recorded | Implemented prototype; verified by `node --test` (44 checks) |
| Runtime adapter contract | `host/runtime.js`: adapter interface requiring a declared and enforced isolation boundary; the `none` adapter is the only registered runtime | Implemented prototype; verified by `node --test` (44 checks) |
| Application manager | `host/apps.js`: journalled and recoverable install, update, and removal; pending permission requests that become real grants on approval; lifecycle and health reporting | Implemented prototype; verified by `node --test` (44 checks) |
| Applications window | `lib/desktop/appmanager.js` lists the catalogue and the installed applications, shows the runtime isolation boundary, installs, starts, stops, updates and removes, and approves or denies permission requests | Implemented prototype; verified in headless Chromium, Firefox, and WebKit |
| Host API contract | `docs/API.md` defines the versioned `/api/v1` endpoints, error envelope, permission vocabulary, limits, and versioning | Proposed; endpoints marked Stage 2, Stage 3, and Stage 4 are implemented, later ones are planned |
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

The Stage 4 application manager in `host/apps.js` is a separate thing from
`ros.apps`. It manages applications that live on the host service, and the only
runtime it can install is `none`, which carries no executable code at all. A manifest
that asks for the `web` or `oci` runtime is refused with `runtime_not_supported`.
There is no code path in the service that executes an installed application.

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
- Multi-user administration and role management.
- Per-user and per-application grants, review, and revocation. (Stage 3 implements these for
  the host service's configured storage roots.)
- Storage quotas, snapshots, and backup/restore.
- Real host process/service management.
- Host device monitoring and hardware policy.
- Isolated third-party application execution. (Stage 4 implements the catalogue, the
  install state, the permission requests, and the lifecycle, but the only runtime it
  can install is `none`, which carries no code.)
- Signed app distribution or a network application catalogue. (Stage 4 implements a
  local catalogue directory; manifests are not signed.)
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
  behaviour did not regress.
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
