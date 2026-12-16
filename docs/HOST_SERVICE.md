# rOS host service responsibilities and threat model

Status: proposed.

This document describes the responsibilities, trust boundaries, and threat model
for the future rOS host service, `rosd`. It is a design contract for Stage 1
and a starting point for Stage 2, not a description of running software. It
becomes a stable reference only when the Stage 2 implementation exists and has
been verified; until then, treat every interface described here as proposed.

`rosd` is to be implemented in Stage 2 as a Node.js program with zero npm
dependencies, in a new `host/` directory, bound to `127.0.0.1`, and running
unprivileged under a dedicated service account.

## 1. Scope of `rosd`

`rosd` is the only component that may translate browser requests into host
operations. It is an orchestrator, not an authority in its own right: it
authenticates the caller, asks the permission service for a decision, and
delegates the actual work to the storage broker, the application manager, or a
read-only host-information provider.

### Responsibilities

- Serve the versioned local API under the `/api/v1` prefix.
- Authenticate users and applications and maintain scoped, revocable sessions.
- Evaluate every request against the permission service and apply the
  default-deny rule.
- Route authorised operations to the storage broker, the application manager,
  and the host-information provider.
- Publish service health, structured logs, and an auditable event stream.
- Report the age and provenance of every piece of data it returns, so the
  browser can distinguish live, stale, and unavailable values.
- Validate and normalise every request at the API boundary before it reaches
  any host interface.

### Non-responsibilities

`rosd` must never:

- Run as root, or hold `CAP_SYS_ADMIN` or any equivalent privilege.
- Expose a general-purpose shell endpoint, or pass user-controlled strings to
  a shell, `exec`, or `system`.
- Accept an arbitrary command, script, path, or mount from the browser.
- Hand host root credentials, service credentials, or private keys to the
  browser, to frontend code, to static assets, or to browser storage.
- Perform filesystem access itself outside the storage broker's configured
  roots.
- Treat a permission prompt, a frontend checkbox, or a manifest field as
  enforcement.
- Run untrusted application code in its own process, or in the privileged
  desktop page.

## 2. API surface and permission vocabulary

All host-service routes live under the `/api/v1` prefix and are authenticated.
The permission vocabulary is closed and is the only vocabulary used to
authorise host operations:

| Permission | Meaning |
| --- | --- |
| `host.info.read` | Read host identity, uptime, capacity, and service health. |
| `host.logs.read` | Read service logs and the audit/event stream. |
| `storage.read` | Read file contents within granted roots. |
| `storage.write` | Create, modify, and delete entries within granted roots. |
| `storage.list` | List directory contents within granted roots. |
| `grants.read` | Read permission and grant state. |
| `grants.write` | Create, modify, or revoke grants. |
| `apps.read` | Read application catalogue and lifecycle metadata. |
| `apps.manage` | Install, update, and remove applications. |
| `apps.launch` | Start and stop application instances. |
| `users.manage` | Create, modify, and remove users and roles. |
| `system.admin` | Perform explicitly enumerated administrative operations. |

Default deny applies to every permission above. An operation with no matching
grant is refused, and the refusal is recorded. A UI prompt is never
enforcement: the decision must be made at the service that performs the
operation.

## 3. Trust boundaries

The trust boundaries are the places where data or control crosses from one
trust level to another. Each crossing below is a place where the request must
be authenticated, authorised, and validated.

~~~text
                          (1) authenticated, versioned API
                          origin-checked, CSRF-protected
┌────────────────────────────────────┐        ┌──────────────────────────┐
│ Browser / desktop                   │        │ rosd  (unprivileged      │
│                                    │        │ service account,         │
│ rOS Desktop UI                     │        │ 127.0.0.1)               │
│ app views, settings, shell surface │        │                          │
│                                    │        │ API  · session  · policy │
│ NOT a security boundary            │        │ routing  · audit         │
└────────────────────────────────────┘        └───────┬──────────────────┘
                                                        │
                              (2) authorisation decision │
                                  (subject, object,      │
                                   action, context)     │
                                                        ▼
                            ┌───────────────────────────┐
                            │ Permission service        │
                            │ default deny, explicit    │
                            │ grants, revocable,        │
                            │ audited                   │
                            └───────────┬───────────────┘
                                        │
                    (3) authorised operation, scoped to configured
                        roots and grants — never a host path
                                        │
        ┌───────────────────────────────┼───────────────────────────────┐
        ▼                               ▼                               ▼
┌────────────────┐            ┌──────────────────┐          ┌─────────────────────┐
│ Storage broker │            │ App manager and  │          │ Host information     │
│ canonicalises  │            │ runtime adapter  │          │ provider             │
│ paths, enforces│            │ fixed operation  │          │ /proc, statfs        │
│ per-path grants│            │ API only         │          │ read-only            │
└───────┬────────┘            └────────┬─────────┘          └──────────┬──────────┘
        │                              │                               │
 (4) fs calls confined to         (5) runtime boundary:         (6) read-only host
     configured roots, no          separate identity,            interfaces, no
     traversal or symlink          no host PID, no device,        write path
     escape                        no host namespace
        │                              │                               │
        └──────────────────────────────┴───────────────┬───────────────┘
                                                       │ (7) OS-enforced
                                                       │     boundaries
                                                       ▼
                                            ┌────────────────────────────┐
                                            │ Linux host                 │
                                            │ filesystems · processes     │
                                            │ networking · services       │
                                            │ container engine (later)    │
                                            └────────────────────────────┘
~~~

Boundary crossing points:

1. Browser to `rosd`: authenticated, origin-checked, versioned requests under
   `/api/v1`. This is the only path by which the browser reaches the host.
2. `rosd` to the permission service: every operation is authorised
   server-side; denial is the default.
3. Permission service to the storage broker, app manager, and host-information
   provider: only authorised, scoped operations are handed on. The browser
   never supplies a host path or a mount.
4. Storage broker to the host filesystem: file operations are confined to
   configured roots and enforced after canonicalisation.
5. App manager to the application runtime: a real isolation boundary with a
   distinct identity and explicit resource grants.
6. Host-information provider to the host: read-only interfaces only.
7. Operating system to `rosd`: the unprivileged service account, filesystem
   permissions, and (later) container isolation are the last line of defence.

## 4. Threat model

### Assets

The assets worth protecting, in rough order of value:

- Host root credentials, service credentials, and private keys.
- Host filesystem contents outside granted storage roots.
- Permission and grant state, and the audit trail that records changes.
- User sessions and the identities they carry.
- Host integrity: the set of running processes, installed services, and
  container configuration.
- The integrity of the desktop page itself, including the `ros` namespace and
  any host-service client stored in it.
- Application data and the separation between one application's data and
  another's.

### Adversaries

- **A hostile web page in the same browser.** It shares the browser, may
  attempt cross-origin requests to `rosd`, and may try to read or influence
  desktop state.
- **A malicious or compromised application.** It may attempt to reach paths,
  permissions, or runtime features it was not granted.
- **A local unprivileged user.** It may attempt to read `rosd`'s configuration,
  state, socket, or logs, or to authenticate as another user.
- **A network attacker, once remote access exists.** It may attempt to reach
  the API over a network path once the deployment is no longer local-only.

### Trust assumptions

- The Linux host, its kernel, and its filesystem permissions are trusted. `rosd`
  relies on the operating system to enforce the service account's own access.
- The browser is untrusted. Page content, including any page loaded in another
  tab of the same browser, may attempt to interact with the API.
- The service account's own configuration and state directory are trusted
  storage; anything that can write them is already inside the boundary.
- An application's manifest is a request, not a grant. Manifests are treated as
  untrusted input.
- Network transport is not trusted once remote access is enabled. Local-only
  binding is assumed in the first deployment.

### Controls per threat

**Hostile web page in the same browser**

- `rosd` binds to `127.0.0.1` only, so it is not reachable as a network
  service.
- Requests are origin-checked and served with a narrow CORS policy; a request
  from an unexpected origin is refused.
- State-changing requests require CSRF protection in addition to the session
  cookie.
- The API never returns host paths plus unrestricted access, and never returns
  credentials, so cross-origin reads cannot yield usable host material.
- The desktop page holds no host secrets, so a same-origin script injection in
  the page is a compromise of the page, not of the host.

**Malicious or compromised application**

- Applications are granted explicit permissions only, and the default is deny.
- The runtime gives each application a distinct identity and a real isolation
  boundary; applications do not run in the privileged desktop page.
- Runtime configuration is generated by trusted host code. An application
  cannot request host PID, host namespaces, devices, arbitrary mounts, or
  privileged mode.
- The storage broker applies grants per operation, not only when listing, and
  keeps application data separate from user and system data.
- Permission decisions are recorded, so a compromise produces an audit trail.

**Local unprivileged user**

- `rosd` runs under a dedicated unprivileged service account, so another local
  user cannot read its files through the service account's privileges.
- Configuration, state, logs, and the listening socket are restricted to the
  service account.
- Sessions are per-user, expire, rotate, and are revocable; authentication
  endpoints apply rate limits and fail safely.
- Audit records make grant changes and sensitive operations attributable.

**Network attacker, once remote access exists**

- Remote access is explicitly deferred. The first deployment is local-only.
- Before any remote exposure, TLS and certificate handling, session
  protections, origin and CSRF policy, trusted-proxy behaviour, rate limiting,
  and a recovery path for a lock-out configuration must be defined, as
  described in `docs/SECURITY.md`.
- An unauthenticated host-control API is never exposed to the network.

### Residual risks

These controls are a design, not a proven boundary, and the following risks
remain:

- A compromise of the service account, or of anything that can write the
  service's configuration or state directory, defeats the model. The operating
  system's own account and file-permission hygiene is a prerequisite.
- A same-origin script injection inside the desktop page inherits the page's
  session. CSRF and origin checks stop cross-site abuse, not a compromised
  page.
- The browser-side prompt flow is a usability and review aid. It is not an
  enforcement point, and a user who approves a grant cannot be protected from
  the consequences of that grant.
- The application isolation boundary depends on the runtime that is eventually
  selected. Until a backend is evaluated and tested, no claim can be made that
  a compromised application is contained.
- Denial of service against `rosd` — request flooding, slow clients, or large
  legitimate responses — is not yet specified in detail.
- Audit records are only as trustworthy as the account protecting them; a
  service-account compromise can rewrite history.

## 5. Privilege model

`rosd` runs unprivileged under a dedicated service account. It must not be
made root merely for convenience.

Host capabilities it needs, and why:

| Capability | Purpose |
| --- | --- |
| Read access to selected `/proc` entries | System identity, uptime, CPU, and memory figures for `host.info.read`. |
| `statfs` on configured storage roots | Disk capacity for the same roots the storage broker exposes, without opening the roots for arbitrary access. |
| Read access to its own configuration file | Startup configuration such as configured storage roots and bind address. |
| Read and write access to its own state and log directory | Session state, health state, structured logs, and the audit stream. |
| Listen on `127.0.0.1` on a configured port | Serving the `/api/v1` API to the local browser. |

These are the whole list. Everything outside it is excluded.

Capabilities it must never hold:

- Root, or any equivalent of root.
- `CAP_SYS_ADMIN`, `CAP_SYS_PTRACE`, or capability sets that would allow
  privilege escalation.
- Any mechanism for arbitrary command execution. There is no endpoint that
  accepts a command, and no path by which a user-controlled string reaches a
  shell.
- Ownership of, or write access to, storage roots that belong to applications
  or to other users.
- Privileged container options such as host namespaces, host PID, devices, or
  `privileged` mode.

If a privileged helper is ever required, it must be a separate, minimal
program with a small fixed operation API, and the main service must not be
granted its privileges.

## 6. Failure and isolation behaviour

When `rosd` is unavailable, slow, or returning an error:

- The browser must state plainly that host data is unavailable and why. It
  must not silently fall back to simulated values, and it must not present
  previously received values as if they were live.
- Every value returned by the service carries its age. The UI distinguishes
  live, stale, and unavailable, and marks stale data as stale with the time it
  was collected.
- Errors from the service are surfaced as errors. They are not converted into
  empty results that read as "nothing found".
- A failed authorisation is presented as a refusal and is not retried
  automatically.
- Loss of the service must not damage stored data. Storage operations are
  transactional or recoverable, and a service restart must leave no
  half-written state.
- Failures inside one component must not take down the whole desktop. The
  browser-side modules that talk to `rosd` are optional in the same sense as
  other optional UI modules: a failure removes partial interface state and
  leaves the rest of the desktop working.
- An application whose runtime fails is reported as failed. The failure is
  contained to that instance and does not affect other applications or the
  desktop.

## 7. Not implemented yet

Stage 1 of `PLAN.md` defines the contract. It does not deliver a running
service. The following do not exist in the current repository and are not
claimed here:

- No `rosd` binary, no `host/` directory, and no Node.js host program.
- No running API, and no `/api/v1` routes.
- No user authentication, session handling, CSRF protection, or origin checking.
- No server-side permission enforcement and no grant storage.
- No storage broker, no real host filesystem access, and no path
  canonicalisation.
- No isolated application runtime, no application manager, and no catalogue.
- No host information provider, so uptime, CPU, memory, and disk capacity
  remain simulated in the browser.
- No structured logging, audit stream, or service health reporting.
- No live/stale/unavailable distinction for host data, because there is no
  live host data.
- No installation, packaging, upgrade, or service-unit definitions.

Stage 0 items that are complete in the browser prototype — archive validation,
the `.rdi` workflow, window and desktop lifecycle — are recorded in
`docs/STATUS.md` and are unaffected by this proposal.

The API prefix, permission vocabulary, privilege model, and boundary structure
described here are proposed. They become a stable reference only when the
Stage 2 implementation exists and has been verified against this document.
