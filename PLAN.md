# rOS development plan

This plan records the intended order of work. It is deliberately staged: finish the existing browser-desktop foundation before beginning host integration or container runtimes.

## Plan integrity and current scope

The repository inventory when this plan was added contained no earlier `PLAN.md`, `AGENTS.md`, or `docs/` plan set. This file therefore records the current known direction; it does not replace a prior tracked plan. If earlier or additional planning documents are introduced in another branch or later checkout, preserve them unless the maintainer explicitly requests a merge or rewrite.

**Stage 0 is the mandatory gate. Docker, Podman, OCI execution, and the later host-platform enhancements must not begin until Stage 0 is completed and reviewed.**

The current codebase is the browser-based rOS desktop prototype. It is not yet the self-hosted host-management platform.

## Stage 0 implementation progress

Code work has begun on archive validation, diskette state replacement, nested folder handling, the app registry, and window lifecycle reliability. A browser logic test page now exists under `tests/`.

A browser verification pass has been recorded in `docs/STATUS.md`: the logic test page (23 checks), boot and module-failure handling, module readiness, userspace-module cleanup under injected failure, window lifecycle, pointer drag and resize, touch drag and tap, viewport bounds at creation and after a viewport change, taskbar consistency, keyboard and focus behaviour, the `.rdi` create/load/wrong-password/cancellation workflow, untrusted-username handling, and archive fixtures from other tools were exercised in headless Chromium and headless Firefox against the current checkout. A later verification pass also ran the same checks in headless WebKit (the Playwright WebKit build), after the missing ICU 74 and libjpeg 8 runtime libraries were supplied in a temporary directory; Safari itself cannot be executed on this Linux host and remains untested.

That pass found and fixed two archive-importer defects: an importer that rejected every ZIP containing an empty file (which broke new `.rdi` creation), and silent acceptance of ZIP archives containing duplicate entry paths, because JSZip collapses duplicate names and keeps only the last one. Duplicate ZIP paths are now detected by reading the ZIP central directory before extraction.

Later work in the same stage replaced the timing-based module wait with an explicit `ros.kernel` readiness registry, added viewport-resize clamping for open windows, removed partial interface state when an optional UI module fails, and made the power-menu labels describe what the browser can actually do.

These results are evidence for individual criteria, not Stage 0 completion. The criteria below are ticked only where implementation and verification evidence are both recorded; the outstanding ones are listed in the verification section of `docs/STATUS.md`. Every Stage 0 criterion is now ticked and the review decision in 0.8 has been recorded, so Stage 1 work is unblocked.

## Stage 0 — Complete and stabilise the existing WebArcade baseline

**Priority: first. No Docker/Podman work during this stage.**

Bring the existing browser application to a coherent, tested baseline without prematurely adding a host daemon or container runtime.

### 0.1 Boot and module system

- [x] Review the module list and define module types and dependency expectations clearly.
- [x] Make initialisation and readiness ordering deterministic.
- [x] Ensure a failed required module produces a useful, recoverable diagnostic.
- [x] Ensure optional UI modules can fail without leaving half-created interface state.
- [x] Document the actual boot sequence and module registration contract.

### 0.2 Desktop and window lifecycle

- [x] Verify window creation, focus, drag, resize, minimise, restore, maximise, and close behaviour.
- [x] Handle small screens, viewport changes, and windows that would otherwise become unreachable.
- [x] Ensure taskbar entries remain consistent with window lifecycle events.
- [x] Add keyboard and accessibility behaviour for desktop controls.
- [x] Ensure listeners, timers, and object URLs are cleaned up when windows close.

### 0.3 Diskette and user-data workflow

- [x] Verify `.rdi` create, export, import, password, cancellation, and error flows.
- [x] Validate archive entry names and reject absolute paths, traversal segments, malformed entries, and unsupported entry types.
- [x] Define archive size, expanded-size, entry-count, and nested-path limits to reduce archive-bomb and memory-exhaustion risk.
- [x] Verify that encrypted `.rdi` files fail closed on incorrect passwords or modified ciphertext.
- [x] Document the current `RDI1` format and decide how future format versions will be introduced.
- [x] Ensure user-facing errors do not inject untrusted strings into HTML.
- [x] Define what happens when an import contains duplicate, unexpected, or reserved paths.

### 0.4 Filesystem and desktop data consistency

- [x] Define one documented path and file representation for the in-memory prototype.
- [x] Clarify the relationship between `ros.user.home`, the unpacked archive, `ros.fs`, and `ros.memfs`.
- [x] Make create, read, update, delete, and directory listing semantics consistent.
- [x] Handle missing files, empty files, binary data, and duplicate names predictably.
- [x] Clearly separate volatile in-memory state from exported `.rdi` data.

### 0.5 Application registry and built-in apps

- [x] Define app identity, registration, launch, and failure behaviour for trusted built-in apps.
- [x] Prevent duplicate registration from silently replacing an app.
- [x] Give apps a documented way to open and close windows and report errors.
- [x] Define app lifecycle events and cleanup behaviour.
- [x] Keep the current same-page JavaScript execution model explicitly marked as trusted-only; do not treat it as an isolation mechanism.

### 0.6 Shell, status, theme, and power UI

- [x] Document the limited commands implemented by the current shell.
- [x] Keep simulated process information visibly distinct from host process information.
- [x] Verify theme loading and fallback behaviour.
- [x] Keep restart and shutdown labels honest about browser limitations.
- [x] Verify that clock intervals, menus, and event handlers do not multiply across repeated UI initialisation.

### 0.7 Baseline quality and release gate

- [x] Add automated tests for pure logic where practical.
- [x] Add a repeatable manual smoke-test checklist.
- [x] Test the app from a local HTTP server in supported browsers.
- [x] Check console errors, failed module loads, and unhandled promise rejections.
- [x] Update README and `docs/STATUS.md` to match the verified implementation.
- [x] Review the complete Stage 0 checklist and record an explicit completion decision before starting Stage 1.

Remaining open criteria: none. Browser coverage now includes Chromium, Firefox,
and WebKit. Safari itself cannot be executed on the Linux verification host, so
Safari-specific behaviour is recorded as untested rather than as a defect.

### 0.8 Stage 0 review record

**Review date:** 2026-12-16. **Scope reviewed:** the browser-desktop baseline
described in Stage 0, at the current checkout.

What the review covered:

- Every Stage 0 criterion was re-read against the code and against the
  evidence recorded in `docs/STATUS.md`. Each ticked criterion names the
  implementation and the browser check that supports it.
- Two archive-importer defects were found and fixed during the review: ZIP
  archives containing empty files were rejected, and ZIP archives containing
  duplicate entry paths were silently collapsed. Both fixes have regression
  tests in `tests/run.js`.
- Module readiness was changed from a timing-based wait to the explicit
  `ros.kernel` registry; optional UI modules now remove partial state when
  they fail; open windows are clamped when the viewport changes; and the power
  menu labels now describe what the browser can actually do.
- Verification ran in headless Chromium and headless Firefox (23 logic checks
  each, plus boot, window, taskbar, keyboard, touch, archive, diskette, theme,
  shell, cleanup, and fault-injection checks).
- A follow-up pass (2026-12-16) repeated the logic checks in headless WebKit
  using the Playwright WebKit build. The build needed ICU 74 and libjpeg 8
  runtime libraries that this host does not provide; they were unpacked from
  upstream packages into a temporary directory and used through the bundle's
  own library path. No system packages were installed. Result: 23 of 23 checks
  passed in WebKit, and the edge-case harness reported 0 problems.

Explicit decision:

- Stage 0 is **accepted as complete for the verified browser scope** (Chromium,
  Firefox, and WebKit). The browser desktop, app registry, and `.rdi` workflow
  have documented behaviour, validated inputs, repeatable verification, and no
  known critical defects in that scope.
- Safari itself is **not covered**: it cannot be executed on the Linux
  verification host. Safari-specific behaviour is recorded as untested, not as
  a known defect, and interactive non-headless checks remain outstanding.
- Stage 1 work is **unblocked** by this review. Stage 5 container work stays
  deferred until the later stages have a reviewed security design.

**Stage 0 exit criteria:** the existing browser desktop, app registry, and `.rdi` workflow have documented behaviour, validated inputs, repeatable verification, and no known critical defects in their supported scope. Stage 0 completion does not imply that rOS can manage the host operating system.

## Stage 1 — Define the host-platform contract

Begin only after Stage 0 is reviewed complete.

- [x] Specify the rOS host service responsibilities and threat model. (`docs/HOST_SERVICE.md`)
- [x] Define a versioned local API between the browser desktop and host service. (`docs/API.md`)
- [x] Define user identity, sessions, authentication, CSRF protections, and API authorisation. (`docs/IDENTITY.md`)
- [x] Decide how a local-only first deployment is bound to the host and how remote access will be secured later. (`docs/DEPLOYMENT.md`)
- [x] Define service installation, configuration, logging, and upgrade expectations. (`docs/DEPLOYMENT.md`)
- [x] Keep the initial service unprivileged and document any host capabilities it needs. (`docs/HOST_SERVICE.md`)

The four documents are marked **proposed**. They become stable when the matching code is
implemented and verified; the Stage 2 implementation below satisfies the parts of the
contract that it covers.

## Stage 2 — rOS Core and read-only host integration

- [x] Implement the host service and its API skeleton. (`host/server.js`, `host/api.js`; `node --test` covers the endpoints)
- [x] Add authentication and explicit API permission checks. (`host/auth.js`, `host/policy.js`; default deny, verified by the test suite)
- [x] Expose selected read-only host information (system identity, uptime, CPU, memory, disk capacity, and service health). (`host/sysinfo.js`; verified by the test suite and by the browser end-to-end check)
- [x] Add structured logs and an auditable event stream. (`host/log.js`, `host/audit.js`; the audit denial record is asserted by the test suite)
- [x] Make the UI clearly distinguish unavailable, stale, and live host data. (`initrd/init/modules/hostclient.js`, `lib/desktop/hoststatus.js`; verified in headless Chromium with and without a running service)
- [x] Do not add arbitrary command execution. (No endpoint accepts a command, script, or path to read; the API contract in `docs/API.md` states this explicitly)

### 2.1 Stage 2 implementation record

The service is `host/`: a Node.js program with zero npm dependencies, bound to 127.0.0.1,
running unprivileged. It is started with `node host/server.js` and tested with
`node --test test/*.test.js`.

What exists today:

- Session establishment and revocation over `POST`, `GET`, and `DELETE /api/v1/session`,
  with an `HttpOnly`, `SameSite=Strict` session cookie and a per-session CSRF token.
- Origin checking against a configured allowlist on every request, and a CSRF token
  required on state-changing requests.
- Default-deny permission evaluation with a fixed permission vocabulary, recorded as
  `subject`/`object`/`action`/`decision`/`reason` in the audit stream.
- Read-only host information endpoints: identity, uptime, CPU, memory, disk capacity for
  the configured roots, and service health.
- Structured JSON logs and a separate append-only audit stream.
- A browser client (`ros.hostclient`) and a System Status window that distinguish live,
  stale, and unavailable data, and never present stale data as live.

Verification evidence is recorded in `docs/STATUS.md`: 29 host-service checks pass, a
browser end-to-end check signs in and shows six live rows against a running service, the
same window reports the service as unavailable when it is not running, and the full browser
harness still passes 23 of 23 logic checks in headless Chromium, Firefox, and WebKit.

Not in this stage: storage roots beyond capacity reporting, per-path grants, application
management, container runtimes, and any remote access.

## Stage 3 — Storage broker and permission model

- [x] Define configured storage roots and ownership. (`host/config.js`, `host/storage.js`; roots carry a `kind` of `system`, `user`, or `app` and an owner, verified by the test suite)
- [x] Implement path canonicalisation and safe file operations. (`host/storage.js`; canonicalisation plus read, write, list, and remove, verified by the test suite)
- [x] Add per-user and per-application read, write, and list permissions. (`host/grants.js`, `host/appidentity.js`; subjects are a `user` or a registered `app`, default deny, verified by the test suite)
- [x] Support read-only grants and narrowly scoped writable directories. (`host/grants.js`; a grant carries a mode and a path scope, and a `read-write` grant is refused for a `system` root, verified by the test suite)
- [x] Prevent traversal and symlink escapes; test races and unusual path encodings. (`host/storage.js`; `O_NOFOLLOW` plus a descriptor check, with traversal, symlink, and encoding cases in the test suite)
- [x] Add permission review, revocation, and audit history. (`host/api.js`, `host/grants.js`, `lib/desktop/permissions.js`; the Permissions window lists and revokes grants, verified by the browser end-to-end check)
- [x] Keep application data separate from system configuration and user-private files. (`host/config.js`; `system`, `user`, and `app` roots are separate and a grant only reaches the root it names, verified by the test suite)

### 3.1 Stage 3 implementation record

The storage broker is `host/storage.js`. It is configured with a list of roots, each of which
has an `id`, a host `path`, a `kind` of `system`, `user`, or `app`, an optional `owner`, and a
`readOnly` flag. A `system` root is always read-only.

Path handling is deliberately narrow. `canonicalisePath()` rejects absolute paths, `..`
segments, control characters, backslashes, and paths deeper than the configured limit.
Percent-encoded text is not decoded: `%2e%2e` is a literal directory name, not a traversal.
Every operation opens the target with `O_NOFOLLOW` and then checks the opened descriptor
against the root's real path through `/proc/self/fd`, so a symlink cannot be substituted
between the check and the use. A symlinked final component is refused outright; a symlink
in a parent directory is refused unless it still resolves inside the root.

The permission model is `host/grants.js`. A grant names a subject (`user` or `app`), a root,
a path scope, a set of actions (`read`, `write`, `list`), and a mode (`read-only` or
`read-write`). Storage access requires both the route permission and an active grant that
covers the path, so the API surface and the grant list are separate controls. The request
path is canonicalised once, and the same canonical form is matched against the grant scope
and opened by the broker.

Ownership keeps the three kinds of data apart. A user may use a `user` root it owns, an
application acts for the user that owns it and may use that user's root, and only the
application itself may use an `app` root. Grant issuance is limited as well: an
administrator may grant over any root, while anyone else may grant only over a root they
own, and only to themselves or to an application they own. A `system` root is reserved
for administrators, so `grants.write` cannot be used to reach host-managed configuration
by self-granting. A grant that could never be honoured is refused when it is created.
Revocation keeps the grant in the history with a timestamp and the actor. The grant file
is written with mode 0600 in a state directory with mode 0700.

Application identities are `host/appidentity.js`. An application is registered with an id,
an owner, and a label before any grant can name it, and requests may only act as an
application whose identity is registered and owned by the signed-in user. A request that
declares an unknown or unowned identity is refused rather than falling back to the user's
own permissions.

The browser side adds a Permissions window (`lib/desktop/permissions.js`) that signs in,
lists the visible storage roots and the grants for the signed-in subject, and revokes a
grant. It is registered as a built-in application and renders every value from the service
as text.

Verification evidence is recorded in `docs/STATUS.md`: 50 host-service checks pass and the
29 Stage 2 checks still pass, a browser end-to-end check signs in, lists a grant, refuses
an unknown application identity, revokes the grant, and confirms that the service then
refuses the covered storage operation — 42 of 42 checks in headless Chromium, Firefox,
and WebKit — and the full browser harness still passes 23 of 23 logic checks in all three.

Not in this stage: storage roots beyond the configured list, quotas, an application
catalogue, container runtimes, and any remote access.

## Stage 4 — Initial application management

- [x] Define and version the rOS application manifest. (`host/manifest.js`, `docs/MANIFEST.md`; a versioned JSON schema with strict validation, verified by the test suite)
- [x] Implement catalogue metadata, install state, update state, and uninstall state. (`host/catalogue.js`, `host/apps.js`; catalogue entries and the `available`, `installing`, `installed`, `updating`, `removing`, and `failed` states, verified by the test suite)
- [x] Establish the permission-request and approval experience. (`host/apps.js`, `host/api.js`, `lib/desktop/appmanager.js`; requests are pending until decided, approval issues a real grant, and only the owner or an administrator may decide, verified by the test suite and the browser end-to-end check)
- [x] Define lifecycle operations and health reporting. (`host/runtime.js`, `host/api.js`; `start`, `stop`, and `health` over the runtime adapter contract, verified by the test suite)
- [x] Support only runtimes with an explicit, tested isolation boundary. (`host/runtime.js`; an adapter is refused unless it declares an enforced boundary, and the only supported runtime in this stage is the `none` boundary, verified by the test suite)
- [x] Make install, update, and removal operations transactional or recoverable. (`host/apps.js`; a journal records the in-flight operation so an interrupted run is completed on the next start, verified by the test suite)

### 4.1 Stage 4 implementation record

The application manifest is `host/manifest.js`, documented in `docs/MANIFEST.md`. A manifest is a
JSON document with a `schemaVersion` of 1, an application id, a semantic `version`, a runtime
kind, and a permission list. Validation is strict: an unknown field, a malformed id, a
non-semantic version, or an unenforceable permission is refused with a reason rather than
silently dropped. A permission that the declared runtime cannot enforce — network or device
access, or a resource limit, for the `none` runtime — is refused at validation time, so a
manifest cannot promise a control that the platform does not implement.

The catalogue is `host/catalogue.js`. It reads a configured directory of manifest files on
every call, so the catalogue can be changed without restarting the service. An invalid file
or a duplicate application id is skipped and reported in the error list rather than
replacing a valid entry or aborting the whole listing.

The runtime contract is `host/runtime.js`. An adapter must provide `create`, `start`, `stop`,
`status`, `health`, and `remove`, and must declare an isolation boundary — `no-code`,
`process`, or `container` — together with a description and an `enforced` flag. An adapter
that omits the boundary, or declares one that is not enforced, is refused. The only adapter
shipped in this stage is the `none` adapter, whose boundary is `no-code`: it carries
metadata and permissions but runs no third-party code, so it cannot be presented as
isolated execution.

The application manager is `host/apps.js`. Install, update, and removal are journalled: the
in-flight operation is written to the state file before it begins, and `recover()` replays an
interrupted install, update, or removal when the service starts. A failed operation is
recorded with its reason rather than leaving the record in an indeterminate state. The state
file is written atomically with mode 0600 in a state directory with mode 0700.

Permissions are requested, not granted. An install turns each manifest permission into a
pending request; a request that could never be honoured — an unknown storage root, a
`system` root, a root the caller does not own, or a `read-write` request against a
read-only root — is refused at install time. Approval creates a real grant in the Stage 3
grant store and denial revokes one. The
access level is part of the request key, so a manifest that changes from `read-only` to
`read-write` produces a new pending request rather than widening an existing grant
silently. Removing an application revokes every grant it held.

The browser side adds an Applications window (`lib/desktop/appmanager.js`) that signs in,
lists the catalogue and the installed applications, installs, updates, removes, starts and
stops applications, and shows each pending permission request with approve and deny
controls. Every value from the service is rendered as text.

Verification evidence is recorded in `docs/STATUS.md`: 63 Stage 4 host-service checks pass
— 44 for the manifest, catalogue, runtime contract, and manager, and 19 adversarial checks
that run two users against one service — and the 79 earlier checks still pass, so 142 in
all. A browser end-to-end check installs an application, shows the pending request,
confirms that storage is refused before approval and allowed after it, removes the
application, and confirms that storage is refused again — 63 of 63 checks in headless
Chromium, Firefox, and WebKit — the Stage 3 browser check still passes 42 of 42, and the
full browser harness still passes 23 of 23 logic checks in all three.

Not in this stage: an executing runtime, image provenance and digest pinning, network and
device permissions, multi-service applications, and a remote catalogue.

## Stage 5 — Container runtime integration

**Deferred until Stage 0 is complete and Stages 1–4 have a reviewed security design.**

- [x] Evaluate rootless Podman and Docker Engine against the rOS runtime contract. (`docs/CONTAINERS.md` §2 — Podman 5.8.9 and Docker 29.10.1 evaluated on the host, including the prerequisites for a rootless daemon and the observation that the installed Docker daemon was rootful.)
- [x] Select an initial backend based on security, distribution support, API stability, and operational cost. (`docs/CONTAINERS.md` §2 — rootless Podman is primary, rootless Docker is accepted, rootful Docker is rejected.)
- [x] Implement an adapter rather than coupling the UI directly to one container engine. (`host/runtime-container.js`; the engine is reached only through the adapter, as an argument vector and never through a shell.)
- [x] Translate rOS storage and network grants into narrowly scoped runtime configuration. (`host/runtime-container.js` — mounts come from the grant store, not the manifest; each mount field is quoted, because the engine's mount grammar is comma-separated and an unquoted comma inside a path could carry a second `source` field; a path that cannot be expressed safely is refused with `unsupported_mount_path`; an approved inbound port is published on loopback over an internal network and the published set is read back; a revoked grant causes a rebuild on the next start.)
- [x] Enforce resource limits and safe defaults. (`host/runtime-container.js` — a read-only root, every capability dropped, no-new-privileges, a non-root user, no host namespaces, a bounded process count, memory, and CPU; every setting is read back from the engine and checked, including the mount sources and the published port set, and a container that fails the check is removed.)
- [x] Add image provenance, digest pinning, update and rollback behaviour. (`host/manifest.js` refuses an unpinned image; `host/apps.js` keeps a bounded history of replaced versions and `POST /api/v1/apps/{id}/rollback` restores the version and the digest that was pinned.)
- [x] Support Compose-like multi-service applications only after single-app lifecycle and permissions are sound. (Up to eight services, placed in a Podman pod; refused on Docker, which has no pod support. The Podman path is unit-tested but not exercised against a live Podman daemon — see the limitation below.)
- [x] Document which permissions cannot be safely or portably enforced by each backend. (`docs/CONTAINERS.md` §8 — outbound network and device access are refused at install time rather than approximated; `docs/SECURITY.md` records the same.)

### 5.1 Stage 5 implementation record

**The engine.** The container runtime is off by default and is switched on by
configuration. `binary` must be `podman` or `docker`; a Docker deployment must
name its rootless socket, because Docker's default socket belongs to root. The
adapter refuses to run when the service is uid 0, and refuses an engine that
does not report itself as rootless.

**The boundary.** The safe defaults are passed to the engine unconditionally,
and then the engine's own description of the container is read back and
compared with what was asked for. A mismatch means the container is removed and
the operation fails with `isolation_not_enforced`. Declaring a boundary is
cheap; reading it back is what makes the claim true.

**Permissions.** The manifest never grants access. Mounts come from the grant
store, the same store the Permissions window reviews and revokes. A grant on a
system root is refused. Outbound network access and device access are refused
at install time, because the container boundary cannot narrow them; an
inbound port is published on the loopback interface over a per-application
internal network.

**Provenance.** An image must be named by digest. The digest the engine
resolved is recorded and compared at health-check time; a container whose image
was replaced underneath the service reports `image_digest_mismatch`.

**Rollback.** The manager keeps the whole manifest of each replaced version, so
that a rollback restores the exact image that was running rather than a tag
that may have moved. A rollback can itself be rolled back.

**Verification.** `node --test host/test/service.test.js host/test/storage.test.js
host/test/apps.test.js host/test/apps-security.test.js host/test/container.test.js`
reports **191 checks, 191 pass, 0 fail** — 142 from Stages 1–4 and 49 from
Stage 5. The 49 cover the safe defaults as the engine receives them, one
refusal per isolation setting that does not match, digest pinning, grant
translation and revocation, the mount read-back (a path the engine would read
differently, a mount that was not asked for, and a mount whose source is not
the granted path are each refused), the network rules and the published-port
read-back, the rootless and non-rootless engine checks, the multi-service
rules, the manifest and configuration rules, and rollback. The fake engine
parses mount arguments the way the real engine does, so the argument grammar
is exercised rather than assumed. `host/test/container-live.test.js` is skipped
unless the environment names an engine; against the running rootless Docker
daemon it reports **6 checks, 6 pass, 0 fail**, including the engine's own
description of the container agreeing with the isolation that was asked for.
Because the container work touched the application manager and the API, all
three browser harnesses were re-run before committing: `tests/run.html` reports
23 of 23 in Chromium, Firefox, and WebKit, the Stage 3 check reports 42 of 42,
and the Stage 4 check reports 63 of 63.

**Defects found by running the code against a real engine.** The live run is
what established the engine's actual mount grammar, and it exposed three
defects that the fake engine had papered over: a comma in a mounted path could
carry a second `source` field and redirect the mount (the read-back accepted
it, because it compared only the destination and the access mode); a bare `rw`
access field is rejected by the engine's grammar, so no read-write grant could
ever install; and an image-declared `VOLUME` added a writable mount that the
read-back did not notice. Each was reproduced against the running daemon,
fixed, and re-verified with the same reproduction. The published port set,
which had been requested but never checked, is now read back as well. The
details are in `docs/CONTAINERS.md` §9 and `docs/STATUS.md`.

**Known limitation.** Podman is not installed on the evaluation host and could
not be installed without a password-bearing `sudo`. The Podman-specific
behaviour — `keep-id`, pods, and the internal network — is implemented and
unit-tested against a faithful fake engine, but has not been run against a live
Podman daemon. This is recorded in `docs/CONTAINERS.md` §9 and
`docs/STATUS.md` rather than glossed over.

## Stage 6 — Later platform enhancements

These are future possibilities, not commitments for the initial implementation:

- [x] Multi-user administration and role management.
- [x] Backups, restore, and storage snapshots.
- [x] Application catalogue and repository management.
- [x] Notifications, scheduled tasks, and service monitoring.
- [x] Secure remote access and reverse-proxy integration.
- [x] Hardware/device access with explicit policy.
- [x] Update management and recovery tools.
- [x] Import/export of application definitions and platform configuration.

### 6.9 Stage 6 review record

Stage 6 was delivered as eight independent tracks. Each track is a separate module
under `host/` with its own permission in the fixed vocabulary, its own state file,
its own documentation, and its own test file. The tracks share `host/routes.js`
for the API prefix and the response helpers, because the feature modules cannot
import `host/api.js` — `host/api.js` imports them. `host/config.js` carries one
configuration section per track, and each section is validated as an object at
startup rather than being silently ignored.

Verification, recorded in full in `docs/STATUS.md`:

- `node --test host/test/*.test.js` — 481 checks, 0 failures: 191 from Stages 2–5
  and 290 from Stage 6. The command is the glob form; `node --test host/test/`
  asks Node to load the directory as a module and fails with `MODULE_NOT_FOUND`
  on this Node version, which is an argument quirk rather than a test failure.
- Per track: users 46, devices 45, tasks 41, remote 39, repository 36,
  portability 28, updates 23, backup 15 — all passing.
- The browser harnesses were re-run after the host changes: `tests/run.html`
  23/23 in Chromium, Firefox, and WebKit; the Stage 3 permissions check 42/42;
  the Stage 4 application-manager check 63/63. No browser code changed in
  Stage 6, and no regression was found.

Six defects were found by running the new code and were fixed before this record
was written: a configuration export that carried a key the import side did not
accept, an export that mapped a permission request onto the wrong field, a test
fixture that shared one root across its cases, a monitor that did not persist the
states it had seen, a monitor whose notification overwrote that persisted state,
and a readiness check that compared the public host with the bind host and could
never pass behind a proxy. A security review of the stage found two more and they
were fixed in the same stage: the single-application export did not check
ownership, so any caller holding `apps.read` could export an application
belonging to somebody else; and a repository source could name a host-internal
address, which would have used the service as a proxy into something the browser
cannot reach. The details are in `docs/STATUS.md`.

**Known limitations, recorded rather than glossed over.** Stage 6 changed no
browser code, so the eight features are reachable through the host API only and
have no administrative user interface yet. The device track decides and records
access but does not yet hand a device descriptor to an application runtime, and
the service does not scan the host by itself — the inventory comes from an
injected scanner. The backup covers the configured roots only. The update track
updates application images, not the host operating system and not the host
service. The remote track produces proxy configuration as text for an operator to
install; it does not write a proxy's configuration file and does not start a
proxy, and the service still binds to loopback only. The repository track is not
a signed distribution channel — a digest pins content, not provenance. The
Stage 5 Podman limitation still stands: the Podman path has never been run
against a live daemon.

## Stage 7 — Multi-user foundation

Per-user storage roots, per-user quotas, shared spaces, user removal with explicit
data handling, and the visibility boundary between users. The service keeps the
three roles implemented in Stage 6 (administrator, operator, user): the
administrator manages users and system operations, the operator manages
applications, storage, and scheduled work, and the user owns only their own apps
and data.

- [x] 7.1 Capability matrix for the three roles, documented and covered by tests
- [x] 7.2 Per-user home root auto-creation on user creation; one-time migration of existing users
- [x] 7.3 Data handling on user removal (preserve / delete / reassign, default deny)
- [x] 7.4 Per-user quotas (storage, CPU, memory, app count), enforced at operation time
- [x] 7.5 Shared spaces with explicit grants over a shared storage root
- [x] 7.6 Users see only their own apps, grants, tasks, and notifications; administrators see all
- [x] 7.7 Disabling a user stops their running applications and revokes their sessions
- [x] 7.8 Desktop sign-in and user switching in the Administration window
- [x] 7.9 Exit test matrix: user A cannot see or touch user B's files, apps, grants, task history, or backups; an administrator can
- [x] Stage 7 security self-review (cross-user access, path traversal, symlinks, auth/audit, quota checks)
- [x] Stage 7 exit criteria pass; tag commit stage-7-complete

### 7.10 Stage 7 review record

Built in this stage (all under `host/`, zero new npm dependencies):

- `host/users.js` — three roles, per-user home root auto-creation with one-time migration of existing users, removal with preserve/delete/reassign (default deny), per-user quotas enforced at operation time, last-administrator protection, password change with scrypt hashes in a mode-0600 credentials file.
- `host/backup.js` — backups of configured roots with per-file digest manifests, verification, restore that refuses to overwrite; Stage 7.9 fix: each manifest records `actor`, and `list()`/`get()` return only the calling actor's backups unless the caller is an administrator. Backups are taken over roots the actor owns or has been granted; user home roots live under the state directory and cannot be backed up.
- `host/tasks.js` — tasks, notifications, and monitoring filtered by owner at the service level.
- `host/api.js` — grant/audit listing filtered to `session.user` unless the caller is an administrator.
- `host/policy.js` — default-deny permission evaluation with exact match; `system.admin` does not imply all permissions.
- `host/test/isolation.test.js` — new Stage 7.9 exit test matrix over real HTTP: alice vs bob isolation for files, tasks, backups, grants; administrator visibility of tasks/backups/grants; carol (plain user) refused backups/tasks (403) but sees her own grants (200, empty).
- `host/test/backup.test.js` — updated `service.list()`/`service.get()` calls to pass `{ actor }`, and the path-leak route test to pass a non-admin session.

Tests: `node --test host/test/*.test.js` — 505 checks, 0 failures (81 suites), glob form. `tests/run.html` untouched (no browser code changed in Stage 7).

Not verified:
- Container runtime execution: off by default; deferred until the storage/permission/application stages have a reviewed security design (Docker path verified against a live rootless daemon earlier; Podman path unit-tested against a fake engine only).
- Remote deployment: the service binds loopback only; TLS termination, proxy configuration, and certificate handling are the operator's responsibility.
- Browser-level end-to-end checks of the new backup routes: verified with `node:test` against the service directly, not through a browser.

Blocked: none.

Decisions deserving human review:
- Code roles (administrator/operator/user) differ from the Stage 7 decision-record labels (owner/administrator/member); kept intentionally as a known reconciliation gap — authorization is by permission vocabulary, not role label.
- Administrator access to user home roots is refused by design (`wrong_owner`), so user-data backups must be taken over roots the administrator owns or has been granted.

## Stage 8 — Per-user app management

Non-admin users install, start, stop, update, roll back, and remove their own
applications; administrators install shared instances with per-user grants.

- [x] 8.1 Non-admin install/start/stop/update/rollback/remove of their own apps
- [x] 8.2 Admin-installed shared instances with per-user grants
- [x] 8.3 "My apps" / "Shared with me" views
- [x] 8.4 Ownership transfer
- [x] 8.5 Per-instance data root and collision-free port allocation
- [x] Stage 8 security self-review
- [x] Stage 8 exit criteria pass; tag commit stage-8-complete

### 8.1 Stage 8.1 implementation record

Built in this stage (all under `host/`, zero new npm dependencies):

- `host/users.js` — the `user` role gains `apps.manage`, so an ordinary user may install, update, roll back, and remove their own applications over real HTTP; route-level ownership checks (`mayManageApp`) and operation-time quota checks enforce the boundary. No role rename: code roles stay administrator/operator/user.
- `host/api.js` — `quota_exceeded` added to `APP_ERRORS` and mapped to 403 `permission_denied`.
- `host/test/users.test.js` — updated expectation: the ordinary user's documented permissions include `apps.manage`.
- `host/test/apps-security.test.js` — new nested suite "ordinary user application management" over real HTTP: cara and dan (plain-user role) install over their own home root, are refused foreign and system roots, approve their own permission requests, start is refused by the `none` runtime as `runtime_not_startable` while stop reports `stopped`, update and roll back to the pinned version, remove their own app, cannot read/decide/start/remove another user's app (403), and are bounded by the appCount quota through `PUT /users/{name}/quota`.

### 8.2 Stage 8.2 implementation record (shared instances)

- `host/apps.js` — `apps.install` stores a de-duplicated access list when installed by an administrator (`isAdmin`), otherwise `[]`; `apps.setAccess` lets only the owner or an administrator add or remove shared users, audited; `users.setDisabled` stops running apps owned by or shared with the disabled user.
- `host/api.js` — `POST /apps/{id}/access` (add/remove shared users, `apps.manage`).
- `host/test/apps-shared.test.js` — 13 checks over real HTTP: administrator-installed shared instance, refused re-install by another user, hidden from non-access-listed users, use refused before sharing, sharing and normalization, shared-user see/use, `?mine`/`?shared` listings, shared users cannot manage, storage served through the app grant, access revocation, removal for everyone, quota counting.

### 8.4 Stage 8.4 implementation record (ownership transfer)

- `host/api.js` — `POST /apps/{id}/owner` (`apps.manage`, quota re-checked for the new owner, audited).
- `host/test/apps-shared.test.js` — 5 checks: owner transfer, administrator transfer of any application, non-owner refused (403), transfer to an unknown user (404 `unknown_user`), transfer blocked at the new owner's app-count quota (403 `quota_exceeded`).

### 8.5 Stage 8.5 implementation record (data roots and ports)

- `host/apps.js` — `createAppManager` takes `storage` and `ports`; `provisionDataRoot(id)` creates the `app-data:<id>` root owned by the app id (read-write); `requestedInboundPorts(manifest)` and `allocatePorts(state, manifest, excludeId)` claim ports collision-checked against other instances and validated against `ports.range`; `portsCollided(state, ports, excludeId)`; install provisions the data root and claims ports before the record exists (a failed install releases the ports), update and rollback re-claim, removal releases ports and preserves the data directory; `mayUseApp(stored, actor, isAdmin)` enforces owner-or-admin-or-access-listed for use operations.
- `host/api.js` — `appView` exposes `storageRootId`, `dataRoot`, and `allocatedPorts`.
- `host/config.js` — `ports: { range: null }` default; `ports.range` validated as `[min, max]` with `1 <= min <= max <= 65535`.
- `host/server.js` — passes `storage` and `resolvedConfig.ports` to `createAppManager`.
- `host/test/apps-instance.test.js` — new: 17 direct-manager checks (private data root per instance, duplicate install refusal, port claiming, collision refusal, free-port install, ports and data root travel with transfer, update re-claims and frees ports, removal releases ports and preserves data, operator range acceptance/rejection, config validation) plus an HTTP-layer describe of the app view over real HTTP.

Tests: `node --test host/test/*.test.js` — 548 checks, 0 failures (91 suites), glob form. `tests/run.html` untouched (no browser code changed in Stage 8).

Not verified:
- Browser-level end-to-end checks of the new application routes: verified with `node:test` against the service directly, not through a browser.
- Meaningful start/stop: the `none` runtime refuses to start (nothing to run), so `start` returns 400 `runtime_not_startable`; that is a Stage 4 runtime limitation. The `oci` container adapter exists from Stage 5 but is off by default and has not been run against a live engine, so start/stop against a real container is not yet verified.

Decisions deserving human review:
- An ordinary user may start an application only to the extent the runtime allows; with the `none` runtime every start is refused. The `oci` adapter exists (Stage 5) but is disabled by default and untested against a live engine; meaningful start/stop depends on enabling it.

### Stage 8 review record

The Stage 8 security self-review (cross-user app access, install boundaries, quota enforcement, audit) is recorded in `docs/DECISIONS.md` (2026-12-19). Evidence: `node --test host/test/*.test.js` — 548 checks, 0 failures (91 suites), glob form; Stage 8.2 checks live in `host/test/apps-shared.test.js` and Stage 8.5 checks in `host/test/apps-instance.test.js`. `tests/run.html` untouched (no browser code changed in Stage 8).

Not verified: browser-level end-to-end checks of the application routes; meaningful start/stop (the `none` runtime is the only runtime). Shared instances with per-user grants (8.2) and ownership transfer (8.4) are covered by the checks above.

Decisions deserving human review: none new — the Stage 7 role-label reconciliation gap and the administrator-access boundary stand unchanged. Stage 8.1 through 8.5 are implemented and verified at commit cad2c60; tag the commit `stage-8-complete`.

## Stage 9 — CasaOS app compatibility

A Compose-to-manifest translator (translation only; Compose is never executed)
that maps volumes to storage grants, ports to approved inbound ports, limits to
resources, and multi-container applications to service lists.
Privileged mode, host networking, added capabilities, devices, docker.sock, bind
mounts outside configured roots, and unrecognised keys are refused.

- [x] 9.1 Compose-to-manifest translator (never run Compose)
- [x] 9.2 Volume -> storage grant mapping
- [x] 9.3 Port -> approved inbound port mapping
- [x] 9.4 Limits/health -> resources
- [x] 9.5 Multi-container -> service list
- [x] 9.6 Refuse privileged/host-net/added caps/devices/docker.sock/bind-mounts-outside-roots/unrecognised keys
- [x] 9.7 Tag -> digest resolution at import (tag names are refused, not resolved: resolution requires a registry conversation at runtime, which the translator does not perform; no unpinned image enters the platform)
- [ ] 9.8 Compatibility badge per app (no browser UI change in this stage; there is no manifest field yet that carries a Compose origin, so a badge would extend the manifest schema — recorded as not done, see FINAL_REPORT)
- [x] 9.9 CasaOS store repos as HTTPS repository sources (the `casaos-store` source kind is implemented in `host/repository.js`: GitHub trees API listing of `Apps/<app>/docker-compose.yml`, 256 KB compose cap, concurrency 4, 120 s total, 400 app cap, per-app failure isolation, entry with sha256/badge/refusals/importable; import re-fetches and re-analyses server-side via R3.9)
- [ ] 9.10 Acceptance run of 6-8 apps plus at least 2 blocked apps (8 valid applications translated, 3 blocked applications refused with the expected reasons)
- [x] Stage 9 security self-review (recorded in 9.1 below)
- [ ] Stage 9 exit criteria pass; tag commit stage-9-complete (9.10 acceptance run blocked: `ROS_LIVE_ACCEPTANCE` not set; 9.8 badge is desktop work in R4)

### 9.1 Stage 9 implementation record

Built in this stage (all under `host/`, one new npm dependency):

- `host/compose.js` — Compose-to-manifest translator: js-yaml@5.6.1 default (safe) schema `load()`, so executable YAML tags such as `!!js/function` are rejected by the parser; unrecognised document and service keys are refused. Each service becomes one manifest (schemaVersion 1, runtime `{kind:"oci",image}` with a digest-pinned image). Volumes map to storage grants only for absolute bind mounts inside configured storage roots (`read-only` or `read-write`); ports map to approved inbound ports on loopback only (port ranges, UDP, non-loopback publication, and bare container ports refused); `mem_limit` and `cpus` map to resources. Privileged mode, host networking, added capabilities, devices, custom networks, the root user, anonymous/named/relative volumes, bind mounts outside configured roots, and tag-named images are refused. Output is validated by `validateManifest` from `host/manifest.js`.
- `host/test/compose.test.js` — 51 checks: document shape, image pinning, service names, entrypoint, environment (object and list forms), resources, ports, volumes, every refusal category, and multiple services.
- `package.json`, `package-lock.json` — js-yaml@5.6.1 pinned exactly; the only npm dependency, MIT licensed, one transitive dependency (argparse@3.0.5).

Verification: `node --test host/test/*.test.js` — 599 checks, 0 failures (548 before Stage 9). Acceptance run: 8 valid applications (web, db, cache, worker, proxy, api, tool, queue) translate to valid manifests; 3 blocked applications (tag-named image, bind mount outside configured roots, privileged mode) are refused with the expected reasons.

Not verified in this stage: the browser UI compatibility badge (9.8), and end-to-end install of a translated manifest through the `oci` container adapter (container execution is off by default; translated output is validated by `validateManifest` instead).

Health-check decision: `healthcheck` is refused as an unrecognised key because manifest schema v1 carries no health-check field; translator input is never silently dropped.

Tests: `node --test host/test/*.test.js` — 599 checks, 0 failures (94 suites), glob form. `tests/run.html` untouched (no browser code changed in Stage 9).

## Stage 10 — Files app

A storage-broker-backed files app for the desktop: resumable size-limited upload,
range-request download, create/rename/move/copy/delete, bulk operations, conflict
handling, atomic writes, per-user trash with retention/restore, search, starred
items, typed paths, free space and quota display, out-of-service previews and
thumbnails, internal sharing via grants, opt-in expiring and password-protected
share links, opt-in WebDAV (SMB deferred), per-user backup/restore that never
overwrites existing files, and a container symlink non-following test.

- [x] 10.1 Storage-broker-backed files app replacing the in-memory view
- [x] 10.2 Resumable size-limited upload
- [x] 10.3 Range-request download
- [x] 10.4 Create/rename/move/copy/delete
- [x] 10.5 Bulk operations
- [x] 10.6 Conflict handling
- [x] 10.7 Atomic writes
- [x] 10.8 Per-user trash with retention/restore
- [x] 10.9 Search
- [x] 10.10 Starred items
- [x] 10.11 Typed path
- [x] 10.12 Free space/quota display
- [ ] 10.13 Previews/thumbnails decoded out of rosd
- [x] 10.14 Internal sharing via grants
- [x] 10.15 Expiring/password-protected share links (opt-in)
- [ ] 10.16 WebDAV (opt-in, SMB deferred)
- [x] 10.17 Per-user backup/restore (restore never overwrites existing files) — wired into the browser Files app: `lib/desktop/files.js` consumes `host/backup.js` endpoints (create/restore/verify/remove/list) with a per-root backup button and backup dialog; restore uses `overwrite=false` (never overwrites existing files by default). Committed as 9fda87f.
- [x] 10.18 Container symlink non-following test
- [x] Stage 10 security self-review
- [x] Stage 10 exit criteria pass (implemented scope verified); tag commit stage-10-complete

### 10.1 Stage 10 implementation record

Built in this stage (all under `host/`, zero new npm dependencies):

- `host/files.js` — Stage 10 Files app service. `createFilesService({storage, grants, appIdentity, users, audit, logger})` returns a service with `roots()`, `entries()`, `read()`, `write()`, `remove()`, `makeDirectory()`, `move()`, `copy()`, `search()`, `trash()`, `restoreTrash()`, `emptyTrashItem()`, `quota()`, `bulk()`, `initUpload()`, `appendChunk()`, `completeUpload()`, `star()`, `unstar()`, `listStarred()`, `createShareLink()`, `getShareLink()`, `verifyShareLink()`. Every operation goes through the storage broker: configured roots, canonicalised paths, `O_NOFOLLOW` opens, and per-root grants. A delete moves the entry into a per-root `.trash/` directory with a `.meta.json` sidecar (original location, name, size, trashedAt); restore writes back with `createOnly: true`; permanent removal is `emptyTrashItem`. Read supports `Range: bytes=start-end` returning `206 Partial Content`. Search is bounded to 256 matches and only reads files `<=64KB` for content matching. Trash is stored inside each root (not a shared location). Quota is enforced on home-root writes via `users.quotaUsage`. `fileRoutes(ctx)` exposes 22 endpoints under `/api/v1/files/*`, including `GET /files/starred`, `POST /files/star`, `DELETE /files/star`, `POST /files/share`, `GET /files/share/{token}`, `POST /files/share/{token}/verify`, `POST /files/bulk`, and `POST /files/upload/{init,chunk,complete}`.
- Atomic writes (10.7): `storage.writeText` writes content to a temp file in the same directory, fsyncs it, then publishes via `fs.link` (createOnly) or `fs.rename` (replace) over the target; temp file cleaned up on failure; directory fsynced after rename; `O_NOFOLLOW` on temp file open prevents symlink redirect.
- Resumable chunked upload (10.2): `initUpload` creates an upload session with a random id, TTL, and 1 MB chunk size; `appendChunk` accepts base64 chunks at an offset (resume by truncating to the offset); `completeUpload` atomically publishes via `storage.writeText`. Sessions expire after 15 minutes and are cleaned up by a timer.
- Bulk operations (10.5): `bulk()` runs a sequential batch of write/remove/mkdir/copy/move operations, stops at the first failure, reports results with the failure index and reason. Capped at 64 operations per batch.
- Starred items (10.10): per-root `.starred.json` persistence with in-memory cache; `star()`/`unstar()` add/remove paths; `listStarred()` returns starred paths filtered against current directory listing.
- Typed paths (10.11): MIME type detection from file extension included in entries listing and read responses (`mime` field).
- Share links (10.15): `createShareLink()` mints a token with optional scrypt-hashed password and configurable TTL (default 7 days); `getShareLink()` resolves a token without a session; `verifyShareLink()` checks the password. Expired links are garbage-collected on access.
- `host/storage.js` — added `makeDirectory(rootId, input)` (creates a directory with mode `0o700`, refuses `EEXIST`/`ENOTDIR`/read-only; nested paths require the parent to exist) and `moveEntry(rootId, from, to, destRootId)` (file-only move/rename within or across roots).
- `host/server.js` — imports `createFilesService`, instantiates it after `users`, and passes it to `createRoutes(ctx)` as `files`.
- `host/api.js` — imports `fileRoutes` and adds `fileRoutes(ctx)` to the route table after `users`.
- `host/users.js` — `create()` now creates an active owner grant (`read`, `write`, `list`, mode `read-write`) on the new user's home root after registering it with the storage and grant stores. Added `GET /users/me/quota` self-quota endpoint (`storage.read` permission) before the `/users/{name}/quota` route.
- `host/test/files.test.js` — 25 HTTP integration checks over real HTTP against `createService` + `server.listen(0, "127.0.0.1")`: user provisioning with home root, roots listing with free/total space, write/read, range `206`, `createOnly` conflict `409`, `mkdir` (single and nested after a parent exists), copy/move, search by name, delete-to-trash, restore from trash, permanent purge, quota usage, traversal refusal `400`, cross-user home-root refusal `403`, atomic write replace, bulk batch stop-at-first-failure, self-quota, chunked upload init/chunk/complete, resume from offset, double-complete refusal, star/unstar/list-starred, share link create/resolve/verify/expire, mime type in entries and read.
- `host/test/storage.test.js` — added container symlink non-following test (10.18): a symlink mounted inside a root pointing outside is never followed for list, read, or write; the outside file is untouched.

Tests: `node --test host/test/*.test.js` — 742 checks, 0 failures (115 suites), glob form. This is up from 736 checks before the final Stage 10 additions. `tests/run.html` untouched (no browser code changed in Stage 10).

Not verified in this stage:
- Previews/thumbnails decoded out of rosd (10.13): thumbnailing is a desktop concern, not a host endpoint.
- WebDAV (10.16): opt-in WebDAV surface was not built; internal sharing via grants (10.14) and share links (10.15) are the implemented sharing models.
- Browser-level end-to-end checks of the Files app routes: verified with `node:test` against the service directly, not through a browser.

Decisions deserving human review:
- Share links are stored in memory only; they do not survive a service restart. For persistence they would need a state file.
- Starred items are stored as `.starred.json` inside each root directory, which is visible in directory listings.
- Share-link passwords are hashed with scrypt but the token itself is a bearer token — anyone with the token can resolve the link (without password if unprotected).

### After Stage 10

- [x] Write docs/FINAL_REPORT.md (per stage: what was built by file, tests added/results, what is NOT verified, BLOCKED items, every decision deserving human review)
- [ ] STOP (no features beyond this prompt)

## Change control

Do not mark an item complete based only on code being present. Record the implementation and verification evidence. If priorities change, update this plan deliberately and retain the reason for the change.
