# Instructions for contributors and coding agents

These instructions apply to changes in this repository.

## 1. Understand the project before editing

Read these files before making architectural or cross-cutting changes:

1. `README.md`
2. `PLAN.md`
3. `docs/STATUS.md`
4. `docs/ARCHITECTURE.md`
5. `docs/SECURITY.md`
6. The relevant source modules

The repository began as rOS-WebArcade and is now the foundation for the independently named **rOS** project. Preserve the existing browser desktop while it is being completed and stabilised.

## 2. Do not misrepresent the current implementation

The existing code is a browser application, not an operating-system kernel.

- `vmlinuz.js` is a JavaScript bootstrapper.
- `ros.fs` is an in-memory object store, not a host filesystem.
- `ros.proc` is simulated process information, not host process management.
- `ros.apps` launches JavaScript callbacks in the current page context; this is not a security sandbox.
- The `.rdi` workflow imports and exports archive files; it does not mount a host disk or create a real filesystem mount.
- The current power controls can reload the page and attempt to close the browser tab; they cannot shut down or restart the host.
- The Tauri module is optional detection/window integration, not the planned rOS host service.

Update `docs/STATUS.md` whenever a feature's implementation state materially changes. Distinguish implemented, partial, experimental, planned, and deferred work.

## 3. Respect the project plan and stage gate

`PLAN.md` is the source of truth for implementation order.

**Do not start Docker, Podman, OCI execution, or later container-based application work until the existing browser-desktop baseline stage is completed against its acceptance criteria and explicitly reviewed.**

Do not bypass, reorder, or silently mark plan items complete. If a task reveals a necessary change to the plan, explain the reason and update the plan deliberately. Do not discard historical or existing plan documents when they are present in a checkout; preserve their content unless the maintainer explicitly asks for changes.

## 4. Architectural direction

The intended rOS platform is a Linux-hosted, self-hosted computing environment with a browser-based desktop.

Keep these responsibilities separate:

- The browser frontend renders the UI and sends authenticated, narrowly scoped requests.
- A future host-side rOS service coordinates host operations.
- Storage services enforce directory and file permissions.
- The permission service decides which user or application may perform an operation.
- Application runtimes execute apps behind real isolation boundaries.

The browser must never receive host root credentials, unrestricted shell access, or an API that accepts arbitrary host commands. Do not place host secrets in frontend code, static assets, local storage, or browser-visible configuration.

The current project is not based on CasaOS source code. Do not copy CasaOS implementation, branding, UI assets, or documentation. General ideas in the self-hosted application-platform category are not project-specific code.

SAND and WEMU are separate projects. Do not introduce dependencies on either project or describe them as components of rOS.

## 5. Security requirements

- Default to deny for host and application permissions.
- Grant access to explicitly configured paths and operations, not broad host directories.
- Treat imported archives, filenames, metadata, themes, and application-provided content as untrusted input.
- Canonicalise and validate paths; prevent traversal and symlink escapes when host storage support is introduced.
- Do not use `innerHTML` with untrusted values. Prefer DOM construction and `textContent`; sanitise intentional rich content with a maintained, appropriately configured sanitizer.
- Do not execute third-party app code in the privileged desktop page and call it sandboxed.
- Do not expose a general-purpose shell endpoint.
- Require authentication, authorisation, request validation, and audit records for host operations.
- Keep privileged host operations minimal and narrowly scoped. Prefer an unprivileged service account; if a privileged helper ever proves necessary, define a small fixed operation API rather than arbitrary command execution.
- Document security limitations honestly. Do not describe a control as secure until its enforcement boundary has been implemented and tested.

See `docs/SECURITY.md`.

## 6. JavaScript and module conventions

- Preserve the module loading order in `etc/modules.json` unless there is a tested reason to change it.
- Core modules must not assume that later modules have loaded. Use explicit dependency ordering or an explicit readiness mechanism rather than timing loops where practical.
- Keep modules focused and expose stable APIs under `ros`.
- Avoid unnecessary global variables outside the existing `ros` namespace and browser event interface.
- Clean up event listeners, timers, object URLs, and DOM nodes when their owning UI is destroyed.
- Validate values at module boundaries. Do not assume archive paths, filenames, MIME types, or app metadata are safe.
- Keep comments accurate; remove comments that describe behaviour that no longer exists.
- Prefer small, reviewable changes over broad rewrites.

## 7. Tests and verification

There is currently no established automated test suite or build pipeline in the repository. Do not claim tests pass unless they were actually run.

For changes to the browser prototype, perform relevant manual checks at minimum:

- Load the page from a local HTTP server and inspect the console.
- Verify module loading and the expected boot hand-off.
- Exercise the affected desktop, window, panel, app, or diskette flow.
- Test both valid and invalid input for import, parsing, and permission-sensitive paths.
- Test the supported browsers and note any API requirements.

When automated tests are added, keep them runnable with documented commands and prefer tests for pure logic (path handling, archive validation, permission evaluation, and state transitions).

## 8. Documentation and repository hygiene

- Keep documentation aligned with actual code.
- Mark proposals and future interfaces as proposed; do not present them as stable APIs.
- Update the relevant architecture, status, security, storage, or application documentation when behaviour changes.
- Do not add generated build output, private diskette images, secrets, credentials, or user data.
- Preserve the existing AGPL-3.0 licence and third-party notices.
- Avoid introducing a dependency until its purpose, maintenance status, licence, and browser/runtime requirements have been checked.
