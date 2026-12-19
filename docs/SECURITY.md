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
  manifest. The `none` adapter runs no executable code; a manifest that asks for the
  `web` runtime is refused with `runtime_not_supported`. The `oci` runtime is served
  by the container adapter, which is registered only when the configuration switches
  it on.
- An adapter must also declare what its boundary can actually hold. The manager asks
  `adapter.enforces(request)` for each permission request, and a request the boundary
  cannot hold is refused at install time with `permission_not_enforceable` rather
  than granted and quietly ignored.
- Install, update, and removal are journalled and every step is idempotent, so an
  interrupted operation is replayed at startup and ends in the same place as one
  that was never interrupted. A removal that was interrupted revokes the grants
  before it drops the record.
- The application file is written atomically with mode `0600` in a `0700` state
  directory, and the audit stream records the install, update, removal, and permission
  decisions.

Known gaps at the end of Stage 4:

- Manifests are not signed and the catalogue is a local directory the operator
  controls. A publisher name in a manifest proves nothing about where the manifest
  came from. Signing and a network catalogue are later work.
- The permission review window and the applications window are clients of the same
  API. They can request an approval or a revocation, but the service is what
  enforces it; a window is not a security boundary.

### Implemented in the Stage 5 container runtime

The full evaluation, the choice of backend, and the reasoning are in
`docs/CONTAINERS.md`. This section records the security properties.

- The container runtime is **off by default** and is switched on only by
  configuration. A service that has not been configured cannot reach a container
  engine at all. The engine is named explicitly (`podman` or `docker`), and a
  Docker deployment must name its **rootless** socket, because Docker's default
  socket belongs to root.
- The service must not be root. The adapter refuses to create or start anything
  when the effective user id is 0, with `refusing_root_privilege`. A rootful
  service would defeat the whole boundary.
- The engine must be the rootless one. The adapter asks the engine what it is
  before it creates anything and refuses with `engine_not_rootless` unless the
  answer says rootless. A rootful daemon socket is equivalent to root on the
  host, so this is a boundary condition and not a preference.
- The engine is reached as an argument vector, never through a shell, so nothing
  in a manifest or a grant can become a command.
- **The isolation is applied and then verified.** The safe defaults — a
  read-only root filesystem, every capability dropped, `no-new-privileges`, a
  non-root user, no host namespaces, a disabled network, a bounded process
  count, memory, and CPU — are passed to the engine unconditionally, and then the
  engine's own description of the container is read back and compared with what
  was asked for. A container that does not match is removed and the operation
  fails with `isolation_not_enforced`. Declaring a boundary is cheap; reading it
  back is what makes the claim true.
- **The manifest never grants access.** Mounts come from the Stage 3 grant store
  — the same store the Permissions window reviews and revokes — not from the
  manifest. A grant on a `system` root is refused outright, and the mount's host
  path is resolved through the storage broker, so a symlink escape is refused
  before it can happen.
- **Mount arguments are quoted, and unrepresentable paths are refused.** The
  engine's mount grammar is comma-separated `key=value` fields with the last
  value of a repeated key winning, so a path containing a comma could carry a
  different `source` than the one that was authorised. This was reproduced
  against a live engine: a host path containing `,source=/etc` mounted the
  host's `/etc` instead of the granted directory. Every field is now quoted,
  and a path that cannot be expressed safely — one containing a double quote, a
  comma, or a control character — is refused with `unsupported_mount_path`
  rather than passed to the engine in a form the engine would read differently.
  The read-back additionally compares the mount source the engine reports
  against the host path the grant resolved to, so a mis-parsed argument cannot
  pass as authorised.
- **The read-back is a whitelist check.** It verifies that every requested
  mount is present with the right access and the right host source, that the
  container holds no mount the adapter did not ask for — an image that declares
  a `VOLUME` produces one of these — and that the published port set is exactly
  the approved set with every binding on loopback. Checking only that what was
  requested is *present* would accept a container that also holds something it
  was never given.
- **A revoked grant takes effect.** The grants are read again when the
  application starts. If the mount set changed since the container was prepared,
  the container is removed and rebuilt rather than started with access it no
  longer has.
- **Network access is narrow or refused.** An approved inbound port is published
  on the loopback interface only, over a per-application network that the engine
  reports as internal, so the container has no route off the host. The
  published set is verified after the fact rather than assumed: a port that was
  not published, a port that was never approved, and a binding on an address
  other than loopback are each refused. **Outbound
  network access and device access are refused at install time**, because the
  container boundary cannot narrow them: it can deny egress or allow it, but it
  cannot allow egress to a set of destinations, and a device node cannot be
  scoped further. These are refused rather than approximated. The full list of
  permissions that cannot be enforced is in `docs/CONTAINERS.md` §8.
- **An image must be pinned by digest.** A manifest that names an image by tag
  is refused with `image_not_pinned`. The digest the engine resolved is recorded
  and compared at health-check time; a container whose image was replaced
  underneath the service reports `image_digest_mismatch` rather than healthy.
- **Rollback restores the pinned image, not a tag.** The manager keeps the whole
  manifest of each replaced version, so restoring it restores the exact image
  that was running.
- A container that fails its isolation check is removed before the operation
  returns, so a container that was not safe never runs. The container state file
  is written atomically with mode `0600`.

Known gaps at the end of Stage 5:

- **Podman was not verified against a live daemon.** Podman 5.8.9 is available
  in the Nobara 44 repositories but is not installed on the verification host,
  and it could not be installed without a password-bearing `sudo`. The
  Podman-specific behaviour — `keep-id`, pods for a multi-service application,
  and the internal network — is implemented and unit-tested against a faithful
  fake engine, but has not been run against a real Podman daemon. The Docker
  path was verified against a live rootless daemon.
- **The multi-service path is Podman-only.** Docker has no pod support, so a
  multi-service application on Docker is refused with
  `multi_service_unsupported` rather than given a weaker boundary.
- The container runtime does not manage the engine. It never starts, stops, or
  reconfigures a container engine; if the engine is not running, the runtime
  reports `engine_unavailable`. An operator who starts a rootful engine and
  points the service at it is refused by the rootless check, but the operator
  remains responsible for which engine is running.
- The application identity and its owner still share one browser session. The
  identity header narrows an application's access; it does not separate the
  application from the owner. A container is separated from the host, not from
  the browser session that installed it.
- There is no signing of images and no signature verification of manifests. A
  digest pins *content*, not *provenance*: it proves that the bytes are the
  bytes that were pinned, not that they came from a trustworthy publisher.
- Outbound network access, device access, GPU passthrough, and any host
  namespace remain unenforceable and are refused.
- The service binds to loopback only and the container runtime does not change
  that. A container that publishes a port on `127.0.0.1` is reachable from the
  host, and a remote deployment would need the Stage 6 remote-access work first.

### Implemented in the Stage 6 platform features

Stage 6 added eight feature tracks. Each one is described in detail in its own
document — `docs/USERS.md`, `docs/BACKUP.md`, `docs/REPOSITORY.md`,
`docs/TASKS.md`, `docs/REMOTE.md`, `docs/DEVICES.md`, `docs/UPDATES.md`, and
`docs/PORTABILITY.md`. This section records the security properties that hold
across all of them.

- **One permission per track, default deny.** The seven new permissions are part
  of the fixed vocabulary in `host/policy.js`. A route without a declared
  permission is unreachable, and a permission that is not granted is refused with
  a recorded reason.
- **Ownership is enforced in the service, not only in the route layer.** The
  user store, the task store, the device policy store, and the update service
  each check ownership themselves. A route-level check alone would leave the
  service callable by anything that reaches it.
- **No track executes caller-supplied code.** A scheduled task names an action
  from a fixed vocabulary and a target *id*, which the service resolves itself. A
  body carrying `command`, `cmd`, `script`, `shell`, `args`, `argv`, or `exec` is
  refused with `command_not_allowed` rather than ignored, so a caller cannot
  believe a command was scheduled when it was not.
- **State is private on disk.** Each track keeps its state in its own file under
  the state directory, written with mode 0600 in a 0700 directory, and written
  atomically through a temporary file and a rename.
- **Every retained list is bounded.** History, journal, notification, and task
  run lists have fixed caps, so a caller cannot grow the service's state without
  limit.
- **The service does not write outside its own state directory.** The remote
  track returns a proxy configuration as text; it never writes a proxy's
  configuration file and never starts a proxy. The portability track writes only
  its own import records.
- **Fetched content is untrusted and validated.** The repository track fetches
  over HTTPS with credentials omitted, refuses redirects, and checks the
  content type and length before reading. Every entry is validated against the
  manifest schema before it is recorded as usable. An import document is
  validated before it is recorded, and an invalid document is recorded as
  rejected and never applied.
- **A repository source can only name a public host.** The service runs on the
  host, so a source that pointed at a loopback, private, or link-local address
  would use the service as a proxy into host-internal services the browser
  cannot reach. A source is checked when it is added and again before every
  fetch: the scheme must be HTTPS, the host name must be one that can only mean
  a public host, and every address the name resolves to must be public. The
  request is made with `node:https` and a `lookup` that checks the address as
  it is used, so a name that resolved to a public address when it was checked
  and to a private one when the connection was made — a rebinding answer — is
  refused rather than connected to.
- **An application is exported only by its owner.** The single-application
  export applies the same ownership rule as every other operation on an
  application: only the owner or an administrator may export it, and a caller
  who does not own it is told the application does not exist, so the refusal
  does not confirm that the id is a real one.
- **An import is a two-step operation.** `POST /api/v1/portability/import` records
  a document and returns an id; nothing takes effect until
  `POST /api/v1/portability/imports/{id}/apply`. A configuration export carries
  only an allow-listed set of keys, and the host path of the catalogue directory
  is not among them.
- **A password is never returned.** The user store returns a password *age*, not
  a password or a hash, and a new password is at least twelve characters.
- **Device paths never come from a request.** The access route names a device by
  id; the path comes from the inventory and is re-validated at the point of use.
  A body carrying a `path` is refused outright. A symlinked device is never
  granted.
- **A device policy has two layers.** A policy says which subject may do what;
  a separate decision record says whether the subject's owner has approved it.
  Pending is explicitly not approval, and a missing decision is pending.
- **Remote access does not change the binding.** The service still binds to
  loopback. A reverse proxy is the component that terminates TLS and forwards to
  `127.0.0.1`, and the desktop must be served from the same host name as the
  service so that the `SameSite=Strict` session cookie still applies. The
  forwarded-for header is believed only from a proxy address that the operator
  has explicitly trusted, and only IPv4 addresses and IPv4 CIDRs are accepted.
  A wildcard origin is refused.
- **A trusted proxy entry is not a blanket trust.** Only the exact address or
  CIDR the operator listed is believed. An entry that does not parse as an IPv4
  address or an IPv4 CIDR is refused rather than stored.
- **Updates are digest-pinned and two-step.** A check records what it found; an
  apply acts on a checked result. An image that is not pinned by digest is
  refused with `image_not_pinned`. A rollback restores the previous digest.
  A recovery point id is validated before it is used.
- **The Administration window renders untrusted values as text.** The browser-side
  `lib/desktop/administration.js` never uses `innerHTML`. Every value that comes
  from the host service is rendered with `textContent` through a shared `el()`
  helper, so a malicious service response cannot inject markup into the desktop.
  The CSRF token and the signed-in user stay in module memory only and are never
  written to `localStorage` or `sessionStorage`. The sign-in password is used for
  the request only and is cleared from the field afterwards. Each tab is gated by
  the corresponding host-service permission; a caller that holds no permission
  sees an error instead of invented data. Timers, listeners, object URLs, and DOM
  nodes are cleaned up when the window closes.

Known gaps at the end of Stage 6:

- **The device policy decides and records; it does not hand out a device.** The
  module does not open a device file descriptor and give it to an application
  runtime. That enforcement point is later work, so the device endpoints are a
  decision record and not yet an enforced access path.
- **The host service does not scan the host by itself.** The device inventory
  comes from an injected scanner. Without one, the inventory is empty.
- **A remote deployment is only as safe as the proxy.** The service checks that
  TLS is terminated by the proxy, that the public host is set, that the public
  origin is allowed, that the trusted proxies are configured, and that the
  service is still on loopback. It does not verify the proxy's own
  configuration, its certificate, or its cipher policy.
- **The backup track backs up the configured roots, not the host.** A restore
  puts files back into the roots it was taken from. It is not a host image
  backup and not a system restore.
- **The update track updates application images, not the host.** It does not
  update the operating system and does not update the host service itself.
- **The remote track does not start or configure a proxy.** It produces the
  configuration as text for an operator to install.
- **The repository track is not a signed distribution channel.** A digest pins
  content, not provenance: it proves the bytes are the pinned bytes, not that
  they came from a trustworthy publisher.
- **The user store does not replace the session model.** A user is a local
  account record with roles; the identity registry and the application owner
  still share one browser session, and an application is separated from the host
  but not from the browser session that installed it.

## 4. Network exposure

Start with a local-only deployment. Before supporting LAN or Internet access, define:

- TLS requirements and certificate handling.
- Authentication and session protections.
- Origin and CSRF policy.
- Reverse-proxy behaviour and trusted proxy headers.
- Rate limiting and audit logs.
- A safe recovery path if a remote-access configuration locks out the owner.

Never expose an unauthenticated host-control API to the network.

Stage 6 addressed part of this. The remote-access track defines the trusted-proxy
list, the allowed public origins, the public host name, and the TLS termination
mode, and it reports whether a proxied deployment is ready. The service still binds
to loopback only; a reverse proxy in front of it terminates TLS and forwards to
`127.0.0.1`. The remaining items above — certificate handling, the proxy's own
configuration, and a recovery path for a configuration that locks out the owner —
are still the operator's responsibility, and the service does not verify them.
See `docs/REMOTE.md`.

## 5. Encryption and `.rdi`

The current `crypto.js` format uses a random salt and IV, PBKDF2-SHA256 key derivation, and AES-256-GCM. AES-GCM provides authenticated encryption for the encrypted payload. This does not make the archive extraction process safe by itself; path validation and resource limits remain necessary.

Do not change the file format silently. Any future format change should have explicit versioning, compatibility handling, and tests for wrong passwords, truncated data, modified ciphertext, and malformed headers.

## 6. Security review status

This file is a set of requirements and observations, not a security certification. The current prototype has not been hardened for untrusted multi-user or network-facing use. Complete the Stage 0 input-validation and HTML-injection work before expanding the project to host operations.
