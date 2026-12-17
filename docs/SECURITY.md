# rOS security model and review notes

## 1. Security objective

rOS is intended to let an owner operate a self-hosted machine without giving every application unrestricted access to that machine.

The target model is least privilege:

- Deny access by default.
- Grant only specific resources and operations.
- Enforce decisions at the host service and operating-system/runtime boundary.
- Make grants visible, auditable, and revocable.
- Keep privileged credentials and host authority out of the browser.

The current repository is a browser prototype. It does not yet implement the host-side enforcement described in this document.

## 2. Current prototype cautions

### Same-page application code

The current app registry invokes JavaScript callbacks in the same page context as the desktop. Such code can access the page's DOM and JavaScript globals, including `window.ros`. It must be considered trusted bundled code.

Do not install or execute untrusted third-party JavaScript through this mechanism. A UI-level permission prompt does not isolate code.

### HTML injection

The window manager now builds its window chrome with DOM nodes and assigns titles through `textContent`. The desktop file browser also creates rows and labels with text nodes, and diskette loading/error messages use text nodes.

The window manager still accepts a string `content` value and inserts it as HTML for built-in application windows. This is currently a trusted-code interface only. Do not pass archive names, file contents, or other untrusted data into that HTML string. For ordinary text, use DOM APIs and `textContent`; for rich content, use a maintained sanitizer with a deliberately narrow allowlist.

### Imported archive files

Treat `.rdi` files and their entries as untrusted. The current importer now performs these checks:

- Reject absolute paths, `..` traversal, drive-qualified paths, null bytes, backslashes, control characters, and malformed path components.
- Reject reserved object-property path components and duplicate/conflicting file paths.
- Detect duplicate ZIP entry paths by parsing the ZIP central directory before extraction; JSZip collapses duplicate names and keeps only the last one, so the archive would otherwise import silently.
- Enforce a 128 MiB input limit, 256 MiB total expanded limit, 64 MiB per-file limit, 4,096-entry limit, and path depth/length limits.
- Verify TAR header checksums and bounds-check TAR entry offsets and sizes.
- Reject TAR links, devices, and unsupported extension records; ZIP symbolic links are rejected when their Unix mode metadata identifies them.
- Bound GZIP output while it is decompressed.
- Treat directory entries as structure only; file data is returned in a prototype-safe file map.
- Accept zero-length ZIP entries, which JSZip represents without size metadata; their size limits are enforced after extraction.

The current parser supports ZIP, USTAR/POSIX TAR, and gzip-compressed TAR. XZ is explicitly unsupported, and 7z is not enabled in the default module list. These checks have been exercised in headless Chromium and Firefox with archives produced by other tools and with malformed fixtures, but coverage of every producer is not claimed. Do not treat them as a security certification.

### Browser storage

Browser-managed storage belongs to the browser origin and its quota/eviction policies. It is not a protected host backup. Do not store server credentials or long-lived host secrets in browser storage.

## 3. Host-service requirements

The Stage 2 service in `host/` implements the authentication, session, CSRF, origin, and
default-deny requirements below. The storage, application, and remote-access requirements
are not yet implemented.

### Authentication and sessions

- Require authentication before any host operation.
- Use secure session handling, session expiry, rotation, and revocation.
- Protect state-changing requests against CSRF.
- Validate the requesting origin and use a narrow CORS policy.
- Avoid bearer secrets embedded in public JavaScript or static assets.
- Apply rate limits and safe failure behaviour to authentication endpoints.

### Authorisation

Each API call must be authorised server-side. Model the decision using:
- Subject: authenticated user or application identity.
- Resource: configured path, service, device, network target, or operation.
- Action: read, write, list, start, stop, connect, or manage.
- Context: relevant ownership, instance, and policy.
- Decision: allow or deny, with an audit event for sensitive operations.

A frontend checkbox is not a security control. The service performing the operation must enforce the permission.

### Host process and privilege boundary

- Run the core service as an unprivileged account wherever possible.
- Do not implement an endpoint that executes arbitrary shell strings.
- Do not pass user-controlled strings to a shell.
- Use fixed, typed operations and allowlisted arguments.
- Keep any privileged helper separate and minimal; do not make the whole daemon root merely for convenience.
- Restrict service files, sockets, configuration, and credentials to the service account.
- Apply OS sandboxing to the service where practical.

### Storage isolation

- Configure explicit storage roots.
- Resolve paths safely and enforce containment after canonicalisation.
- Account for symlinks, hard links, mount boundaries, and race conditions.
- Apply permissions on every operation, not only when listing a directory.
- Keep application data isolated from system files and other users' private data.
- Log grants, denials, and permission changes without logging file contents or secrets.

### Application isolation

The future runtime must give each application a distinct identity and a real isolation boundary. The app manifest is a request for permissions, not proof that those permissions are enforced.

Container runtime configuration must be generated by trusted host code. Do not trust a manifest to supply arbitrary mounts, privileged mode, host namespaces, devices, host PID access, or unrestricted capabilities.

### Implemented in the Stage 2 service

- The service binds `127.0.0.1` only; any other bind address is rejected when the
  configuration is validated.
- A session is required for every endpoint except the health probe and session
  establishment. The credential is an opaque random identifier held in an `HttpOnly`,
  `SameSite=Strict` cookie; the CSRF token is returned once at sign-in and kept in the
  page's memory, never in local storage or session storage.
- State-changing requests require the CSRF header, and every request's `Origin` is checked
  against a configured allowlist. CORS responses carry an exact origin, never a wildcard.
- Permissions are default deny: a route declares its permission, and a session that does
  not hold it is refused with `permission_denied` and an audit record.
- There is no endpoint that accepts a host command, script, or path to read. The host
  information endpoints read operating system state only, and the disk endpoint is limited
  to the configured storage roots.
- Passwords are stored as scrypt hashes with a per-user salt in a `0600` credentials file;
  the bootstrap password is reported once on standard error.
- Ordinary logs and the audit stream are separate files; neither records file contents or
  secrets.

These controls are exercised by the test suite in `host/test/` and by a browser
end-to-end check, but they are not a certification: the service has not been reviewed by an
independent party and only loopback use is supported.

### Implemented in the Stage 3 storage broker

- Storage access is refused unless a grant covers the root, the path, and the action.
  A route permission alone never grants file access, and a grant alone never bypasses
  the route permission.
- Nothing is granted by default. Grants are created explicitly, are stored in a `0600`
  file, and can be revoked; a revoked grant stops being honoured immediately and stays
  in the history.
- Roots are separated by kind: `system` roots are read-only for everyone, `user` roots
  belong to one user, and `app` roots belong to one application. A grant never crosses
  that boundary. An application acts for the user that owns it, so an application
  owned by `admin` may use a `user` root owned by `admin` and nothing else.
- Grant issuance is limited as well as grant scope. Only an administrator may hand
  out a grant over a `system` root, and only an administrator or the root's owner may
  grant over the other roots. A `grants.write` permission therefore cannot be used to
  reach host-managed configuration by granting it to oneself.
- A path is canonicalised before use, and the same canonical form is matched against
  the grant scope and opened by the broker. Traversal segments, absolute paths,
  backslashes, control characters, and over-long segments are refused. Percent-encoded
  text is not decoded, so `%2e%2e` is a literal name rather than a traversal.
- Symlinks are never followed. A symlink at the end of a path is refused, and a
  symlinked directory in the middle of a path is refused as an escape.
- The check and the operation are tied together: files and directories are opened with
  `O_NOFOLLOW` and the open descriptor is checked against the root, so a path swapped
  between the check and the operation is rejected rather than followed. A delete
  compares the inspected file with the entry that is about to be unlinked.
- An application acts on the host only through a registered identity owned by the
  signed-in user. The `x-ros-app-id` header is untrusted input: an unknown or
  unowned identity fails the request instead of falling back to the user's own
  permissions, so a forged or misdeclared header cannot widen access.
- Grant creation and revocation, and every denied storage operation, are recorded in
  the audit stream with the reason. File contents are never logged.

Known gaps at the end of Stage 3:

- The permission review window is a client of the same API. It can request a
  revocation, but the service is what enforces it; the window is not a security
  boundary.
- The Stage 3 identity registry is not yet connected to an application manager. There
  is no application lifecycle yet, so there is no code path that can start an
  application and give it an identity by itself. Until Stage 4 and Stage 5 provide a
  real isolation boundary, an application and its owner share one browser session, and
  the identity header is a way of narrowing access, not of separating one.
- Storage roots are configured by the operator, not created by the service. Root
  creation, quotas, and per-root usage accounting are not implemented.
- The session cookie is `SameSite=Strict`, so the desktop must be served from the same
  host name as the service. `localhost` and `127.0.0.1` are different sites; a
  desktop served from one of them cannot use a service on the other. The service
  reports this at startup.

### Implemented in the Stage 4 application manager

- A manifest is untrusted input. It is parsed as JSON, validated against a versioned
  schema, and never executed. A manifest that declares an unknown schema version is
  refused rather than guessed at, and a manifest file that does not validate is
  skipped without taking the catalogue down.
- The manifest is a *request*, not a grant. Installing an application creates
  permission requests that are **pending**, and nothing is granted until the owner
  decides. A pending request blocks a start. There is no path from a manifest to an
  active grant without an explicit owner decision.
- A request that no runtime could enforce is refused at parse time rather than
  accepted and ignored. A `none` runtime cannot enforce network or device access or
  resource limits, so a manifest that asks for them is refused with
  `permission_not_enforceable` or `resource_limits_not_enforceable`.
- A request that could never be honoured is refused at install time. A manifest that
  names a `system` root, a root the owner does not own, an unknown root, or asks for
  write access to a read-only root is refused with a specific reason.
- The permission request key includes the access level, not only the root and the
  path. A manifest that asks for more access than before therefore produces a **new
  pending request** rather than inheriting the old decision, and the grant behind the
  replaced request is revoked.
- Approving a request creates a real grant in the Stage 3 grant store, subject to the
  same ownership rules. The window that offers the **Approve** button is a client of
  the same API; the service is what enforces it.
- Removing an application revokes every grant it held before it releases its
  identity, so an application that is removed loses its access immediately.
- Ownership is enforced by the application manager itself, not only by the route
  layer. Deciding a permission request, starting, stopping, updating, and removing an
  application all refuse a caller who does not own it. An administrator is recognised
  explicitly and may act on any application. A caller that supplies no actor is an
  internal call and is not treated as an owner check.
- Only a runtime with a **declared and enforced** isolation boundary may be
  registered. An adapter that does not state a boundary, or that states one that is
  not enforced, is refused at registration and never becomes reachable through a
  manifest. The only registered adapter in this release is the `none` adapter, which
  carries no executable code; a manifest that asks for the `web` or `oci` runtime is
  refused with `runtime_not_supported`.
- Install, update, and removal are journalled and every step is idempotent, so an
  interrupted operation is replayed at startup and ends in the same place as one
  that was never interrupted. A removal that was interrupted revokes the grants
  before it drops the record.
- The application file is written atomically with mode `0600` in a `0700` state
  directory, and the audit stream records the install, update, removal, and permission
  decisions.

Known gaps at the end of Stage 4:

- There is still no runtime that executes an application. The `none` adapter is a
  real adapter — an installed application is a catalogue entry, a registered
  identity, and a set of permission requests — but it runs no code, so the isolation
  boundary it declares is "no code runs". The container runtime is Stage 5 work and
  is refused until an adapter with a tested boundary exists.
- The application identity and its owner still share one browser session. The
  identity header narrows an application's access; it does not separate the
  application from the owner. That separation needs the Stage 5 runtime.
- Manifests are not signed and the catalogue is a local directory the operator
  controls. A publisher name in a manifest proves nothing about where the manifest
  came from. Signing and a network catalogue are later work.
- The permission review window and the applications window are clients of the same
  API. They can request an approval or a revocation, but the service is what
  enforces it; a window is not a security boundary.

## 4. Network exposure

Start with a local-only deployment. Before supporting LAN or Internet access, define:

- TLS requirements and certificate handling.
- Authentication and session protections.
- Origin and CSRF policy.
- Reverse-proxy behaviour and trusted proxy headers.
- Rate limiting and audit logs.
- A safe recovery path if a remote-access configuration locks out the owner.

Never expose an unauthenticated host-control API to the network.

## 5. Encryption and `.rdi`

The current `crypto.js` format uses a random salt and IV, PBKDF2-SHA256 key derivation, and AES-256-GCM. AES-GCM provides authenticated encryption for the encrypted payload. This does not make the archive extraction process safe by itself; path validation and resource limits remain necessary.

Do not change the file format silently. Any future format change should have explicit versioning, compatibility handling, and tests for wrong passwords, truncated data, modified ciphertext, and malformed headers.

## 6. Security review status

This file is a set of requirements and observations, not a security certification. The current prototype has not been hardened for untrusted multi-user or network-facing use. Complete the Stage 0 input-validation and HTML-injection work before expanding the project to host operations.
