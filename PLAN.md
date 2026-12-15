# rOS development plan

This plan records the intended order of work. It is deliberately staged: finish the existing browser-desktop foundation before beginning host integration or container runtimes.

## Plan integrity and current scope

The repository inventory when this plan was added contained no earlier `PLAN.md`, `AGENTS.md`, or `docs/` plan set. This file therefore records the current known direction; it does not replace a prior tracked plan. If earlier or additional planning documents are introduced in another branch or later checkout, preserve them unless the maintainer explicitly requests a merge or rewrite.

**Stage 0 is the mandatory gate. Docker, Podman, OCI execution, and the later host-platform enhancements must not begin until Stage 0 is completed and reviewed.**

The current codebase is the browser-based rOS desktop prototype. It is not yet the self-hosted host-management platform.

## Stage 0 implementation progress

Code work has begun on archive validation, diskette state replacement, nested folder handling, the app registry, and window lifecycle reliability. A browser logic test page now exists under `tests/`. These changes are not considered verified Stage 0 completion until the browser test page and the manual smoke checks have been run against the current checkout. Keep the Stage 0 acceptance checkboxes open until that verification is recorded.

## Stage 0 — Complete and stabilise the existing WebArcade baseline

**Priority: first. No Docker/Podman work during this stage.**

Bring the existing browser application to a coherent, tested baseline without prematurely adding a host daemon or container runtime.

### 0.1 Boot and module system

- [ ] Review the module list and define module types and dependency expectations clearly.
- [ ] Make initialisation and readiness ordering deterministic.
- [ ] Ensure a failed required module produces a useful, recoverable diagnostic.
- [ ] Ensure optional UI modules can fail without leaving half-created interface state.
- [ ] Document the actual boot sequence and module registration contract.

### 0.2 Desktop and window lifecycle

- [ ] Verify window creation, focus, drag, resize, minimise, restore, maximise, and close behaviour.
- [ ] Handle small screens, viewport changes, and windows that would otherwise become unreachable.
- [ ] Ensure taskbar entries remain consistent with window lifecycle events.
- [ ] Add keyboard and accessibility behaviour for desktop controls.
- [ ] Ensure listeners, timers, and object URLs are cleaned up when windows close.

### 0.3 Diskette and user-data workflow

- [ ] Verify `.rdi` create, export, import, password, cancellation, and error flows.
- [ ] Validate archive entry names and reject absolute paths, traversal segments, malformed entries, and unsupported entry types.
- [ ] Define archive size, expanded-size, entry-count, and nested-path limits to reduce archive-bomb and memory-exhaustion risk.
- [ ] Verify that encrypted `.rdi` files fail closed on incorrect passwords or modified ciphertext.
- [ ] Document the current `RDI1` format and decide how future format versions will be introduced.
- [ ] Ensure user-facing errors do not inject untrusted strings into HTML.
- [ ] Define what happens when an import contains duplicate, unexpected, or reserved paths.

### 0.4 Filesystem and desktop data consistency

- [ ] Define one documented path and file representation for the in-memory prototype.
- [ ] Clarify the relationship between `ros.user.home`, the unpacked archive, `ros.fs`, and `ros.memfs`.
- [ ] Make create, read, update, delete, and directory listing semantics consistent.
- [ ] Handle missing files, empty files, binary data, and duplicate names predictably.
- [ ] Clearly separate volatile in-memory state from exported `.rdi` data.

### 0.5 Application registry and built-in apps

- [ ] Define app identity, registration, launch, and failure behaviour for trusted built-in apps.
- [ ] Prevent duplicate registration from silently replacing an app.
- [ ] Give apps a documented way to open and close windows and report errors.
- [ ] Define app lifecycle events and cleanup behaviour.
- [ ] Keep the current same-page JavaScript execution model explicitly marked as trusted-only; do not treat it as an isolation mechanism.

### 0.6 Shell, status, theme, and power UI

- [ ] Document the limited commands implemented by the current shell.
- [ ] Keep simulated process information visibly distinct from host process information.
- [ ] Verify theme loading and fallback behaviour.
- [ ] Keep restart and shutdown labels honest about browser limitations.
- [ ] Verify that clock intervals, menus, and event handlers do not multiply across repeated UI initialisation.

### 0.7 Baseline quality and release gate

- [ ] Add automated tests for pure logic where practical.
- [ ] Add a repeatable manual smoke-test checklist.
- [ ] Test the app from a local HTTP server in supported browsers.
- [ ] Check console errors, failed module loads, and unhandled promise rejections.
- [ ] Update README and `docs/STATUS.md` to match the verified implementation.
- [ ] Review the complete Stage 0 checklist and record an explicit completion decision before starting Stage 1.

**Stage 0 exit criteria:** the existing browser desktop, app registry, and `.rdi` workflow have documented behaviour, validated inputs, repeatable verification, and no known critical defects in their supported scope. Stage 0 completion does not imply that rOS can manage the host operating system.

## Stage 1 — Define the host-platform contract

Begin only after Stage 0 is reviewed complete.

- [ ] Specify the rOS host service responsibilities and threat model.
- [ ] Define a versioned local API between the browser desktop and host service.
- [ ] Define user identity, sessions, authentication, CSRF protections, and API authorisation.
- [ ] Decide how a local-only first deployment is bound to the host and how remote access will be secured later.
- [ ] Define service installation, configuration, logging, and upgrade expectations.
- [ ] Keep the initial service unprivileged and document any host capabilities it needs.

## Stage 2 — rOS Core and read-only host integration

- [ ] Implement the host service and its API skeleton.
- [ ] Add authentication and explicit API permission checks.
- [ ] Expose selected read-only host information (system identity, uptime, CPU, memory, disk capacity, and service health).
- [ ] Add structured logs and an auditable event stream.
- [ ] Make the UI clearly distinguish unavailable, stale, and live host data.
- [ ] Do not add arbitrary command execution.

## Stage 3 — Storage broker and permission model

- [ ] Define configured storage roots and ownership.
- [ ] Implement path canonicalisation and safe file operations.
- [ ] Add per-user and per-application read, write, and list permissions.
- [ ] Support read-only grants and narrowly scoped writable directories.
- [ ] Prevent traversal and symlink escapes; test races and unusual path encodings.
- [ ] Add permission review, revocation, and audit history.
- [ ] Keep application data separate from system configuration and user-private files.

## Stage 4 — Initial application management

- [ ] Define and version the rOS application manifest.
- [ ] Implement catalogue metadata, install state, update state, and uninstall state.
- [ ] Establish the permission-request and approval experience.
- [ ] Define lifecycle operations and health reporting.
- [ ] Support only runtimes with an explicit, tested isolation boundary.
- [ ] Make install, update, and removal operations transactional or recoverable.

## Stage 5 — Container runtime integration

**Deferred until Stage 0 is complete and Stages 1–4 have a reviewed security design.**

- [ ] Evaluate rootless Podman and Docker Engine against the rOS runtime contract.
- [ ] Select an initial backend based on security, distribution support, API stability, and operational cost.
- [ ] Implement an adapter rather than coupling the UI directly to one container engine.
- [ ] Translate rOS storage and network grants into narrowly scoped runtime configuration.
- [ ] Enforce resource limits and safe defaults.
- [ ] Add image provenance, digest pinning, update and rollback behaviour.
- [ ] Support Compose-like multi-service applications only after single-app lifecycle and permissions are sound.
- [ ] Document which permissions cannot be safely or portably enforced by each backend.

## Stage 6 — Later platform enhancements

These are future possibilities, not commitments for the initial implementation:

- [ ] Multi-user administration and role management.
- [ ] Backups, restore, and storage snapshots.
- [ ] Application catalogue and repository management.
- [ ] Notifications, scheduled tasks, and service monitoring.
- [ ] Secure remote access and reverse-proxy integration.
- [ ] Hardware/device access with explicit policy.
- [ ] Update management and recovery tools.
- [ ] Import/export of application definitions and platform configuration.

## Change control

Do not mark an item complete based only on code being present. Record the implementation and verification evidence. If priorities change, update this plan deliberately and retain the reason for the change.
