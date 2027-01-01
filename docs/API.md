# rOS host API contract

**Status: proposed.** This document defines the contract between the browser desktop and
the future host service (`rosd`). It becomes stable only when the matching implementation
exists and has recorded verification evidence in [STATUS.md](STATUS.md). Endpoint paths and
permission names defined here are canonical: other documents refer to them.

## 1. Scope and non-goals

The API gives the browser desktop a narrow, authenticated, permission-checked view of the
host. It is not a remote shell and will not grow into one.

Non-goals, deliberately:

- No arbitrary command execution, and no endpoint that accepts a host command, script, or
  shell string.
- No endpoint that returns the contents of arbitrary host paths by default. Host file
  access goes through the storage broker and its grants, not through this API.
- No endpoint that returns host credentials, raw secrets, or privileged file contents.
- No streaming of unbounded data: every response is bounded by a documented limit.

## 2. Transport and binding

- HTTP over loopback. The first deployment binds `127.0.0.1` only, on a configurable high
  port (default `8787`). Binding to a non-loopback address is not supported in the first
  deployment; see [DEPLOYMENT.md](DEPLOYMENT.md) for how remote access will be added later
  without weakening this contract.
- Versioned prefix: every path starts with `/api/v1`. The version is in the path, not in a
  header, so that a mismatched client fails visibly.
- Request and response bodies are JSON (`application/json`). Requests with an unknown
  `Content-Type` are rejected with `415`.
- Responses carry `X-Request-Id`; the same value appears in the log line and in the audit
  record for that request.

## 3. Error envelope

Every non-2xx response uses the same shape:

```json
{
  "error": {
    "code": "permission_denied",
    "message": "Permission 'storage.write' is required for this operation.",
    "requestId": "b3f1c0de-..."
  }
}
```

- `code` is a stable lowercase identifier (`snake_case`). Clients branch on it; the
  `message` is human-readable and may change.
- `requestId` matches the `X-Request-Id` header.
- `reason` is an optional, stable, machine-readable sub-reason that clients may branch
  on when a single `code` covers several failure modes (for example `quota_exceeded`
  under `permission_denied`).
- `detail` is an optional, human-readable string with additional context. It never
  contains stack traces, secrets, or host paths.
- The stable code vocabulary: `bad_request`, `unauthenticated`, `permission_denied`,
  `not_found`, `conflict`, `invalid_input`, `too_large`, `rate_limited`,
  `unsupported_media_type`, `method_not_allowed`, `origin_rejected`, `csrf_failed`,
  `internal_error`.

## 4. Authentication, CSRF, and origin rules

- Every endpoint except the health probe requires an authenticated session.
- The session credential is held in an `HttpOnly`, `SameSite=Strict` cookie named
  `ros_session`. Page scripts cannot read it, and it is never written to local storage,
  session storage, or any browser-visible configuration.
- State-changing methods (`POST`, `PUT`, `PATCH`, `DELETE`) additionally require a CSRF
  token in the `X-CSRF-Token` header. The token is issued with the session, is bound to
  that session, and is returned to the desktop in the session-establishment response so
  the page can keep it in memory only. A missing, mismatched, or expired token is
  rejected with `csrf_failed`.
- The `Origin` header of every request is checked against the configured allowlist of
  browser origins. A request with a missing or unlisted origin is rejected with
  `origin_rejected`; this is what stops a hostile page in the same browser from driving
  the loopback service.
- Credentials are never accepted in query strings. `GET` endpoints are side-effect free.
- CORS responses allow only the configured origins, with `Access-Control-Allow-Credentials`
  enabled and no wildcard origin. The allowed request headers are `Content-Type`,
  `x-csrf-token`, and `x-ros-app-id`.

Session details, credential storage, and rotation are specified in
[IDENTITY.md](IDENTITY.md).

## 5. Authorisation model

- Authorisation is default deny. A route with no declared permission is unreachable.
- The permission vocabulary is fixed:

| Permission | Meaning |
| --- | --- |
| `host.info.read` | Read read-only host information (identity, uptime, CPU, memory, disk) |
| `host.logs.read` | Read the service log and audit event stream |
| `storage.read` | Read file contents inside granted roots |
| `storage.list` | List directory entries inside granted roots |
| `storage.write` | Create, modify, or delete files inside granted roots |
| `grants.read` | View grants and their decision history |
| `grants.write` | Create, change, or revoke grants |
| `apps.read` | Read application catalogue and lifecycle state |
| `apps.manage` | Install, update, and remove applications |
| `apps.launch` | Start and stop applications |
| `users.manage` | Manage local users and roles |
| `system.admin` | Administrative operations that are not covered above |
| `backups.manage` | Create, verify, restore, and delete backups |
| `repository.manage` | Manage application repository sources and refresh them |
| `tasks.manage` | Create, change, run, and delete scheduled tasks |
| `remote.manage` | Configure the remote-access proxy trust, origins, and TLS |
| `devices.manage` | Manage hardware device declarations and device policy |
| `updates.manage` | Check for, apply, and roll back platform updates |
| `platform.manage` | Import and export platform configuration and application definitions |

- Grants are scoped: per user, per application, per path or storage root, and may be
  read-only. A grant never widens beyond its scope.
- A UI prompt is never enforcement. The service evaluates permissions itself and records
  the decision (subject, object, action, decision, reason) in the audit stream.

## 6. Endpoint catalogue

`Stage` marks the delivery stage. "planned" rows are part of the contract but are not
implemented yet; they must not be called before their stage ships.

### 6.1 Service and session

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/health` | none | 2 | Liveness and version probe; returns no host details |
| POST | `/api/v1/session` | none (establishes) | 2 | Establish a session; returns the session id, expiry, and CSRF token |
| GET | `/api/v1/session` | authenticated | 2 | Current session identity, expiry, and granted permissions |
| DELETE | `/api/v1/session` | authenticated | 2 | End the session and revoke the credential |

### 6.2 Read-only host information (Stage 2)

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/host/identity` | `host.info.read` | 2 | Host name, OS identifier, kernel release, architecture |
| GET | `/api/v1/host/uptime` | `host.info.read` | 2 | Host uptime and boot time |
| GET | `/api/v1/host/cpu` | `host.info.read` | 2 | CPU model, core count, current load |
| GET | `/api/v1/host/memory` | `host.info.read` | 2 | Total, used, and available memory |
| GET | `/api/v1/host/disk` | `host.info.read` | 2 | Capacity and usage of configured storage roots |
| GET | `/api/v1/host/service-health` | `host.info.read` | 2 | Service state, uptime, config/state paths, version |

### 6.3 Logs and audit (Stage 2)

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/audit/events` | `host.logs.read` | 2 | Bounded, filtered read of the auditable event stream |

### 6.4 Storage and grants (Stage 3)

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/storage/roots` | `storage.list` | 3 | Configured storage roots visible to the caller |
| GET | `/api/v1/storage/entries` | `storage.list` | 3 | List a directory inside a granted root |
| GET | `/api/v1/storage/file` | `storage.read` | 3 | Read a file inside a granted root |
| PUT | `/api/v1/storage/file` | `storage.write` | 3 | Write a file inside a granted writable path |
| DELETE | `/api/v1/storage/file` | `storage.write` | 3 | Delete a file inside a granted writable path |
| GET | `/api/v1/grants` | `grants.read` | 3 | List grants and their decision history |
| POST | `/api/v1/grants` | `grants.write` | 3 | Create a grant |
| DELETE | `/api/v1/grants` | `grants.write` | 3 | Revoke a grant |
| GET | `/api/v1/app-identities` | `apps.read` | 3 | Registered application identities owned by the caller |
| POST | `/api/v1/app-identities` | `apps.manage` | 3 | Register an application identity |

Storage requests carry two query parameters:

- `root` — the configured root id.
- `path` — a path relative to that root. It never starts with `/`.

`PUT /api/v1/storage/file` takes `{"content": "<text>"}` and an optional
`{"createOnly": true}` flag that refuses to overwrite an existing file.

A storage request needs **both** the route permission and an active grant that covers
the root, the path, and the action. Without a grant the answer is `403`
`permission_denied`; the reason is reported in the `reason` field of the error
envelope (`no_grant`, `wrong_owner`, `root_read_only`, `symlink_escape`,
`symlink_not_allowed`, `path_traversal`, `unknown_app`, `app_not_owned`).

The `path` parameter is canonicalised once, before the grant is consulted and before
the file is opened. `.`, empty segments and repeated separators are removed, so
`./notes.txt`, `notes.txt` and `notes//../notes.txt` — the last of which is refused —
describe the same entry. The path that is matched against the grant scope is exactly
the path that the broker opens.

A grant has this shape:

```json
{
  "id": "8c1f…",
  "subject": { "type": "user", "id": "admin" },
  "object": { "rootId": "documents", "path": "reports" },
  "actions": ["read", "list"],
  "mode": "read-only",
  "createdAt": "2026-12-16T18:00:00.000Z",
  "revokedAt": null
}
```

- `subject.type` is `user` or `app`; `subject.id` is the user name or the registered
  application id.
- `object.path` is empty for the whole root, or a relative path prefix. A grant covers
  that path and everything below it, and nothing else.
- `actions` is a subset of `read`, `write`, `list`.
- `mode` is `read-only` or `read-write`. A `write` action requires `read-write`.
- Revoked grants stay in the list with a `revokedAt` timestamp so that the history is
  reviewable. `GET /api/v1/grants?includeRevoked=false` hides them.

An application acts on behalf of the user that owns it:

- A `user` subject may use a `user` root only when it is that root's owner.
- An `app` subject may use a `user` root only when the application is registered and
  its owner is that root's owner.
- An `app` subject may use an `app` root only when it is that root's owner. A user
  never reaches an application's private root directly.
- A `system` root is read-only for everyone, and only an administrator may hand out a
  grant over it.

A request may declare an application identity with the `x-ros-app-id` header. The
header is honoured only for an application that is registered and owned by the
signed-in user. A declared identity that is unknown (`unknown_app`) or owned by
somebody else (`app_not_owned`) makes the request fail with `403`; it does not fall
back to the user's own permissions, because a silent fallback would let an
application inherit the user's grants by misdeclaring itself.

`POST /api/v1/app-identities` takes `{"id": "notes", "label": "Notes"}` and answers
`201` with `{"app": {"id": "notes", "owner": "admin", "label": "Notes"}}`. The owner is
always the signed-in user, so a caller cannot register an identity for someone else.
The id matches `^[a-z0-9][a-z0-9._-]{0,63}$`. `GET /api/v1/app-identities` answers
`{"apps": [...]}` with the identities the caller owns, or all of them for an
administrator.

`POST /api/v1/grants` takes:

```json
{
  "subject": { "type": "user", "id": "admin" },
  "rootId": "user",
  "path": "",
  "actions": ["read", "write", "list"],
  "mode": "read-write",
  "reason": "why this grant exists"
}
```

`path` is optional and defaults to the whole root. The answer is `201` with the grant
object.

Who may issue a grant:

- An administrator may grant over any root.
- Anyone else may grant only over a root they own, and only to themselves or to an
  application they own. A grant over somebody else's root is refused with `403` and
  the reason `not_root_owner`; a grant over a `system` root is refused with the reason
  `system_root_requires_admin`.

`DELETE /api/v1/grants?id=<grant id>` revokes one grant. The optional `reason` query
parameter is stored with the revocation. A non-administrator may revoke a grant made
to itself or to an application it owns.

### 6.5 Applications (Stage 4, implemented)

The application endpoints are implemented in `host/apps.js` and described in detail in
`docs/MANIFEST.md`. The manifest schema is versioned and a manifest is untrusted
input: the service validates it, shows the requests to the owner, and grants nothing
until the owner decides.

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/catalogue` | `apps.read` | 4 | The catalogue entries and any refused manifest files |
| GET | `/api/v1/runtimes` | `apps.read` | 4 | The runtime kinds the service can run, with their isolation boundaries |
| GET | `/api/v1/apps` | `apps.read` | 4 | The installed applications |
| GET | `/api/v1/apps/{id}` | `apps.read` | 4 | Detail for one installed application |
| POST | `/api/v1/apps/{id}/install` | `apps.manage` | 4 | Install an application from the catalogue |
| POST | `/api/v1/apps/{id}/update` | `apps.manage` | 4 | Update an installed application |
| POST | `/api/v1/apps/{id}/rollback` | `apps.manage` | 5 | Restore the version that the last update replaced |
| DELETE | `/api/v1/apps/{id}` | `apps.manage` | 4 | Remove an installed application |
| POST | `/api/v1/apps/{id}/start` | `apps.launch` | 4 | Start an installed application |
| POST | `/api/v1/apps/{id}/stop` | `apps.launch` | 4 | Stop an installed application |
| GET | `/api/v1/apps/{id}/health` | `apps.read` | 4 | The runtime's health report for one application |
| GET | `/api/v1/apps/{id}/permissions` | `apps.read` | 4 | The permission requests of one application |
| POST | `/api/v1/apps/{id}/permissions` | `apps.manage` | 4 | Decide the pending permission requests |
| POST | `/api/v1/apps/import/preview` | `apps.manage` | 9 | Translate a CasaOS/Compose document into manifests and return a short-lived preview id bound to the actor |
| POST | `/api/v1/apps/import/commit` | `apps.manage` | 9 | Install the services selected from an import preview; walks the same installation path as `POST /api/v1/apps/{id}/install` |

`POST /api/v1/compose/translate` remains available as translate-only: it validates a
Compose document and returns manifests without installing anything. It is superseded
by the two-step `/api/v1/apps/import/preview` + `/api/v1/apps/import/commit` flow,
which additionally resolves image tags to digests and enforces quotas at commit time.

`GET /api/v1/catalogue` returns the entries and the errors separately. A manifest file
that does not validate is skipped, not fatal:

```json
{
  "entries": [
    { "manifest": { "schemaVersion": 1, "id": "notes", "…": "…" }, "installed": false }
  ],
  "errors": [
    { "file": "broken.json", "reason": "invalid_json", "detail": "…" }
  ]
}
```

`GET /api/v1/runtimes` reports the boundary each runtime actually enforces:

```json
{
  "runtimes": [
    {
      "kind": "none",
      "isolation": {
        "boundary": "no-code",
        "description": "The application carries no executable code. …",
        "enforced": true
      }
    }
  ]
}
```

An application record is returned with these fields:

```json
{
  "app": {
    "id": "notes",
    "name": "Notes",
    "version": "1.0.0",
    "publisher": "rOS",
    "summary": "A small notes application.",
    "state": "installed",
    "owner": "admin",
    "runtime": "none",
    "installedAt": "2026-12-17T09:00:00.000Z",
    "updatedAt": "2026-12-17T09:00:00.000Z",
    "failureReason": null,
    "provenance": null,
    "rollbackAvailable": false,
    "previousVersion": null,
    "permissions": [
      {
        "key": "storage:user::read-only",
        "kind": "storage",
        "root": "user",
        "path": "",
        "access": "read-only",
        "port": null,
        "device": null,
        "outbound": false,
        "enforceable": true,
        "decision": "pending",
        "decidedAt": null
      }
    ]
  }
}
```

`provenance` is the image the runtime actually prepared and the digest it
resolved that image to. It is `null` for a runtime that runs no code.
`rollbackAvailable` says whether there is a replaced version to go back to, and
`previousVersion` names it.

`POST /api/v1/apps/{id}/permissions` takes the decisions:

```json
{ "decisions": [ { "key": "storage:user::read-only", "decision": "approved" } ] }
```

`decision` is `approved` or `denied`. Approving a request creates a real grant in the
grant store; denying one creates nothing. A request that has already been decided is
reported per-request as `already_decided` rather than being changed again.

Ownership rules:

- A non-administrator sees and manages only the applications they own.
- An administrator sees and manages all of them.
- Installing an application registers an application identity, so a grant can name it.
- Removing an application revokes every grant it held before it releases its identity.

Failure reasons:

| Reason | Status | Meaning |
| --- | --- | --- |
| `not_in_catalogue` | 404 | No catalogue entry with that id |
| `already_installed` | 409 | The application is already installed |
| `already_current` | 409 | The catalogue version is the installed version |
| `not_newer` | 409 | The catalogue version is older than the installed version |
| `no_rollback_available` | 409 | There is no replaced version to go back to |
| `permissions_pending` | 409 | A permission request has not been decided |
| `runtime_not_supported` | 400 | No runtime adapter with an enforced boundary serves that kind |
| `runtime_not_startable` | 400 | The runtime has nothing to start (the `none` runtime) |
| `permission_not_enforceable` | 400 | The runtime's boundary cannot hold the requested permission |
| `image_not_pinned` | 400 | The manifest names an image by tag rather than by digest |
| `unsupported_mount_path` | 400 | The granted path cannot be expressed as a safe mount argument |
| `missing_image` | 400 | The manifest names no image |
| `unknown_root` | 400 | The manifest names a root the service does not know |
| `system_root_not_grantable` | 403 | The manifest names a system root |
| `permission_root_not_owned` | 403 | The manifest names a root the owner does not own |
| `root_read_only` | 403 | The manifest asks for write access to a read-only root |
| `not_owner` | 403 | The caller does not own the application |
| `already_decided` | 409 (per request) | The request already has a decision |
| `unknown_request` | 404 (per request) | No request with that key |

#### 6.5.1 Import (Stage 9)

`POST /api/v1/apps/import/preview` takes `{"compose": "<string>", "appId": "<string>", "store": "<string>"}` and requires `apps.manage`. For `store` sources the compose file is fetched server-side from the registered store source; client-supplied manifests are never trusted for installation. It returns a short-lived preview:

```json
{
  "previewId": "<64 hex chars>",
  "appId": "import",
  "badge": "works | works with changes | blocked",
  "services": [
    { "name": "web", "status": "changed", "blocked": false,
      "manifest": { "schemaVersion": 1, … },
      "resolved": [ { "from": "nginx", "to": "docker.io/library/nginx@sha256:…" } ],
      "refusals": [ { "reason": "…" } ],
      "notes": [ { "kind": "image", … } ],
      "ignored": [ { "key": "…", "reason": "…" } ],
      "changes": [ { "key": "…", "reason": "…" } ] }
  ],
  "permissionsRequested": {
    "storage": [ { "root": "…", "path": "…", "access": "…" } ],
    "inboundPorts": [ 8080 ],
    "outbound": true
  },
  "quota": { "owned": 0, "limit": null, "remaining": null },
  "expiresAt": "2026-12-16T18:00:00.000Z"
}
```

- `previewId` is a 256-bit random token, stored in memory bound to the actor, valid 15 minutes, at most 20 live previews per user.
- `badge` is `blocked` if any service has a refusal, `works with changes` if any service has changes or ignored settings, otherwise `works`.
- Digest-pinned images pass through as-is; tagged images are resolved to digests through the registry resolver (audited, rate-limited at 20 resolutions per minute per user, cached for 5 minutes).
- A `blocked` preview cannot be committed.

`POST /api/v1/apps/import/commit` takes `{"previewId": "<64 hex chars>", "services": ["web", …]}` and requires `apps.manage`. Only the actor who created the preview may commit it, and only before it expires. For each selected service (default all) it re-runs manifest validation and then walks the same installation path as `POST /api/v1/apps/{id}/install`: quota check, journalled install, owner = actor, permission requests left pending for approval. It returns the installed apps:

```json
{ "apps": [ { "id": "web", "name": "web", "owner": "alice", "runtime": { "kind": "oci", "image": "…" }, "state": "installed", "source": "compose", "allocatedPorts": [ 8080 ], … } ]
```

Responses:
- `201` with the installed apps on success.
- `404` `not_found` / `unknown_preview` for an unknown, expired, or another actor's preview id.
- `409` `conflict` / `blocked` for a blocked preview; `already_installed` if the application is already installed.
- `403` `permission_denied` / `quota_exceeded` when the caller's app-count quota would be exceeded.

Audit events `apps.import.preview` and `apps.import.commit` are recorded with the actor; the install itself is audited as `app.install`.

A start with a pending permission request is refused with `permissions_pending`, and
so is a start of a runtime that has nothing to start. The `none` runtime is refused
with `runtime_not_startable`: an application that carries no code has nothing to
start, and the service says so rather than pretending.

### 6.6 Stage 6 platform features

Stage 6 added eight independent feature groups. Each one has its own permission, so a
role can hold the operation it needs without also holding the others.

#### 6.6.1 Users and roles

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/roles` | `users.manage` | 6 | The role vocabulary and what each role means |
| GET | `/api/v1/users` | `users.manage` | 6 | List the local users |
| GET | `/api/v1/users/{name}` | `users.manage` | 6 | One user's roles, state, and password age |
| POST | `/api/v1/users` | `users.manage` | 6 | Create a user with a password and a role list |
| PUT | `/api/v1/users/{name}/roles` | `users.manage` | 6 | Replace a user's role list |
| PUT | `/api/v1/users/{name}/disabled` | `users.manage` | 6 | Disable or re-enable a user |
| PUT | `/api/v1/users/{name}/password` | `users.manage` | 6 | Set a new password for a user |
| DELETE | `/api/v1/users/{name}` | `users.manage` | 6 | Remove a user |

#### 6.6.2 Backups and restore

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/backups` | `backups.manage` | 6 | List the recorded backups |
| POST | `/api/v1/backups` | `backups.manage` | 6 | Create a backup of the configured roots |
| GET | `/api/v1/backups/{id}` | `backups.manage` | 6 | One backup's manifest and contents |
| POST | `/api/v1/backups/{id}/verify` | `backups.manage` | 6 | Re-check a backup's digests |
| POST | `/api/v1/backups/{id}/restore` | `backups.manage` | 6 | Restore a backup into its roots |
| DELETE | `/api/v1/backups/{id}` | `backups.manage` | 6 | Delete a backup |

#### 6.6.3 Application repository

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/repository/sources` | `repository.manage` | 6 | List the configured repository sources |
| POST | `/api/v1/repository/sources` | `repository.manage` | 6 | Add a source |
| DELETE | `/api/v1/repository/sources/{id}` | `repository.manage` | 6 | Remove a source |
| POST | `/api/v1/repository/sources/{id}/refresh` | `repository.manage` | 6 | Fetch a source and record what it offered |
| GET | `/api/v1/repository/entries` | `apps.read` | 6 | The entries the sources offered |
| GET | `/api/v1/repository/history` | `repository.manage` | 6 | The refresh history |

#### 6.6.4 Tasks, notifications, and monitoring

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/tasks` | `tasks.manage` | 6 | List the scheduled tasks |
| POST | `/api/v1/tasks` | `tasks.manage` | 6 | Create a task |
| GET | `/api/v1/tasks/{id}` | `tasks.manage` | 6 | One task |
| PATCH | `/api/v1/tasks/{id}` | `tasks.manage` | 6 | Change a task's interval, action, or target |
| DELETE | `/api/v1/tasks/{id}` | `tasks.manage` | 6 | Delete a task |
| POST | `/api/v1/tasks/{id}/run` | `tasks.manage` | 6 | Run a task now |
| GET | `/api/v1/tasks/{id}/history` | `tasks.manage` | 6 | The run history of a task |
| GET | `/api/v1/notifications` | `host.info.read` | 6 | The caller's notifications |
| DELETE | `/api/v1/notifications/{id}` | `host.info.read` | 6 | Dismiss a notification |
| GET | `/api/v1/monitor` | `host.info.read` | 6 | The service monitoring report |

#### 6.6.5 Remote access and reverse proxy

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/remote` | `remote.manage` | 6 | The current remote-access configuration |
| POST | `/api/v1/remote/trusted-proxies` | `remote.manage` | 6 | Trust a proxy address or IPv4 CIDR |
| DELETE | `/api/v1/remote/trusted-proxies/{entry}` | `remote.manage` | 6 | Stop trusting a proxy |
| POST | `/api/v1/remote/origins` | `remote.manage` | 6 | Add an allowed public origin |
| DELETE | `/api/v1/remote/origins/{origin}` | `remote.manage` | 6 | Remove an allowed public origin |
| POST | `/api/v1/remote/public-host` | `remote.manage` | 6 | Set the public host name |
| POST | `/api/v1/remote/tls` | `remote.manage` | 6 | Record the TLS termination mode |
| GET | `/api/v1/remote/readiness` | `remote.manage` | 6 | The readiness checks for a proxied deployment |
| GET | `/api/v1/remote/proxy-config` | `remote.manage` | 6 | A proxy configuration as text; it is never written for you |

#### 6.6.6 Devices

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/devices` | `devices.manage` | 6 | The device inventory |
| POST | `/api/v1/devices` | `devices.manage` | 6 | Declare a device |
| GET | `/api/v1/devices/policies` | `devices.manage` | 6 | The device policies visible to the caller |
| POST | `/api/v1/devices/policies` | `devices.manage` | 6 | Create a device policy |
| POST | `/api/v1/devices/policies/{id}/decision` | `devices.manage` | 6 | Approve, deny, or pend a policy |
| DELETE | `/api/v1/devices/policies/{id}` | `devices.manage` | 6 | Revoke a policy |
| POST | `/api/v1/devices/access` | `devices.manage` | 6 | Ask whether a subject may use a device |
| GET | `/api/v1/devices/history` | `devices.manage` | 6 | The bounded device history |

#### 6.6.7 Updates and recovery

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/updates` | `updates.manage` | 6 | The update state of the managed applications |
| GET | `/api/v1/updates/journal` | `updates.manage` | 6 | The bounded update journal |
| POST | `/api/v1/updates/check` | `updates.manage` | 6 | Check for a new digest-pinned image |
| POST | `/api/v1/updates/apply` | `updates.manage` | 6 | Apply a checked update |
| POST | `/api/v1/updates/rollback` | `updates.manage` | 6 | Roll back to the previous digest |
| GET | `/api/v1/updates/recovery` | `updates.manage` | 6 | The available recovery points |
| POST | `/api/v1/updates/recovery/{id}/restore` | `updates.manage` | 6 | Restore a recovery point |

#### 6.6.8 Import and export

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/portability/export/application/{id}` | `apps.read` | 6 | Export one application definition |
| GET | `/api/v1/portability/export/applications` | `apps.read` | 6 | Export every application definition |
| GET | `/api/v1/portability/export/configuration` | `system.admin` | 6 | Export the portable platform configuration |
| POST | `/api/v1/portability/import` | `platform.manage` | 6 | Submit an import document for review |
| GET | `/api/v1/portability/imports` | `platform.manage` | 6 | List the pending imports |
| GET | `/api/v1/portability/imports/{id}` | `platform.manage` | 6 | One pending import |
| POST | `/api/v1/portability/imports/{id}/apply` | `platform.manage` | 6 | Apply an approved import |
| DELETE | `/api/v1/portability/imports/{id}` | `platform.manage` | 6 | Discard a pending import |

A task may never carry a command, a script, or an argument list. Such a field is
refused with `command_not_allowed`; a task names an action and a target id, and the
service resolves the target itself.

An import is a two-step operation: `POST /api/v1/portability/import` records the
document and returns an id, and the import only takes effect through
`POST /api/v1/portability/imports/{id}/apply`. A document that fails validation is
recorded as rejected and never applied.

Exporting one application follows the ownership rule that every other operation on
an application follows: only the owner, or a caller holding `system.admin`, may
export it. A caller who does not own it is refused with `not_found`, the same
answer as an id that names no application.

A repository source must name a public host. A source that names a private,
loopback, or link-local address is refused with `address_not_public`, and a source
that names a local-only host name is refused with `host_not_public`. A refresh is
refused the same way when the host resolves to a non-public address
(`address_not_public`) or does not resolve (`host_unresolved`).

### 6.7 Files (Stage 10)

The file endpoints are implemented in `host/files.js` with resumable uploads in
`host/files-upload.js`. Bulk operations live in `host/files-bulk.js` (capped at
`MAX_BULK_OPERATIONS` = 64 operations per batch, stopping at the first failure
and reporting per-item results). Starred items live in `host/files-starred.js`
and are persisted per user at `<stateDir>/user-state/<userId>/starred.json`,
never inside a storage root. Share links live in `host/files-share.js` and are
opt-in: the `shareLinks` config flag defaults to `false`, the share-link routes
are only registered when it is explicitly enabled, and links persist in
`<stateDir>/shares.json` (atomic temp-file-plus-rename) so they survive
restarts. The raw bearer token is returned exactly once at creation; only
SHA-256(token) is ever persisted. Every file route needs both its route
permission and an active grant covering the root, the path, and the action; the
share-creation route additionally requires root ownership (or `system.admin`);
the public `/s/{token}` routes require no session and never expose the root id
or the host path.

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/files/roots` | `storage.list` | 10 | Storage roots visible to the caller |
| GET | `/api/v1/files/entries` | `storage.list` | 10 | List a directory inside a granted root |
| GET | `/api/v1/files/file` | `storage.read` | 10 | Read a file inside a granted root as text; binary or over-large files answer `415 not_text`/`too_large` and point at `/api/v1/files/content` |
| GET | `/api/v1/files/content` | `storage.read` | 10 | Stream a file's raw bytes with `Range` (`206`/`416`), conditional `ETag`/`304`, and download-disposition headers |
| HEAD | `/api/v1/files/content` | `storage.read` | 10 | Headers for `/api/v1/files/content` without a body |
| PUT | `/api/v1/files/file` | `storage.write` | 10 | Write a file inside a granted writable path |
| DELETE | `/api/v1/files/file` | `storage.write` | 10 | Delete a file inside a granted writable path |
| POST | `/api/v1/files/mkdir` | `storage.write` | 10 | Create a directory |
| POST | `/api/v1/files/move` | `storage.write` | 10 | Move or rename an entry |
| POST | `/api/v1/files/copy` | `storage.write` | 10 | Copy a file |
| GET | `/api/v1/files/search` | `storage.list` | 10 | Search entries by name |
| GET | `/api/v1/files/trash` | `storage.list` | 10 | List the trashed items of a root |
| POST | `/api/v1/files/trash/{root}/{name}/restore` | `storage.write` | 10 | Restore a trashed item to its original location |
| DELETE | `/api/v1/files/trash/{root}/{name}` | `storage.write` | 10 | Permanently remove a trashed item |
| GET | `/api/v1/files/quota` | `storage.list` | 10 | Storage usage and free space for a root |
| POST | `/api/v1/files/bulk` | `storage.write` | 10 | Run a batch of file operations |
| GET | `/api/v1/files/starred` | `storage.list` | 10 | List the starred paths of a root |
| POST | `/api/v1/files/star` | `storage.read` | 10 | Star a path |
| DELETE | `/api/v1/files/star` | `storage.read` | 10 | Unstar a path |
| POST | `/api/v1/files/shares` | `storage.read` | 10 | Create a share link for a path; the bearer token is returned once |
| GET | `/api/v1/files/shares` | `storage.read` | 10 | List the caller's live share links |
| DELETE | `/api/v1/files/shares/{id}` | `storage.read` | 10 | Revoke a share link by id (owner or `system.admin`) |
| GET | `/s/{token}` | (public) | 10 | Share metadata: name, kind, size, passwordRequired, expiresAt (never root id or path) |
| POST | `/s/{token}/unlock` | (public) | 10 | scrypt password check → memory-only ticket (10 min TTL, bound to the token) |
| GET | `/s/{token}/content` | (public, ticket) | 10 | Stream the shared file's raw bytes; always served as a download |
| GET | `/s/{token}/list` | (public, ticket) | 10 | One-level listing of a shared folder (ticket required) |
| POST | `/api/v1/files/upload/init` | `storage.write` | 10 | Initialise a resumable chunked upload |
| POST | `/api/v1/files/upload/chunk` | `storage.write` | 10 | Append one chunk to a resumable upload |
| POST | `/api/v1/files/upload/complete` | `storage.write` | 10 | Complete and publish a resumable upload |
| GET | `/api/v1/files/upload/{id}` | `storage.write` | 10 | Get an upload session's offset (resume after reload) |
| DELETE | `/api/v1/files/upload/{id}` | `storage.write` | 10 | Cancel an upload session |

`POST /api/v1/files/upload/init` takes `{"root", "path", "totalSize", "sha256?", "createOnly?"}` and answers
`{"uploadId", "chunkSize", "expiresAt"}`. `totalSize` is required; `sha256`, when provided, is verified
against the spool at completion and a mismatch refuses publication with nothing written to the root.

`POST /api/v1/files/upload/chunk` takes `{"uploadId", "offset", "chunk"}` (chunk is base64) and answers
`{"received", "offset"}`. A chunk whose `offset` does not equal the number of bytes already received is
refused with `409` and reports the current `offset`; a retry of an already-received chunk is accepted
idempotently; a chunk larger than 4 MiB decoded is refused with `413`.

`POST /api/v1/files/upload/complete` takes `{"uploadId"}` and, once every byte has been received,
atomically publishes the spool file into the destination root through `storage.writeFromFile` (temp
file, fsync, rename, fsync directory), then answers `{"root", "path", "size"}`. The session is removed
on completion, so a second `complete` for the same id answers `404`.

`GET /api/v1/files/upload/{id}` answers `{"offset", "totalSize", "expiresAt"}` and never exposes the
spool contents, so a client can resume after a reload using constant memory. `DELETE /api/v1/files/upload/{id}`
cancels the session and removes its spool file.

Uploads are spooled to `<stateDir>/uploads/`, outside every storage root, one `<id>.part` spool file and
one `<id>.json` metadata file per session. Bytes are never converted to a string, so binary files are
preserved bit-for-bit. Limits: at most 4 MiB per decoded chunk, at most 2 GiB total, at most 3 open
sessions per user, and a session lifetime of 24 hours refreshed on activity. Expired sessions and
orphan spool files are removed by the `upload-cleanup` task action: a session whose `expiresAt` has
passed is deleted together with its spool file, and a `.part` file with no metadata whose `mtime` is
older than one hour is deleted. Cleanup runs once at service startup and can be scheduled hourly by
creating an `upload-cleanup` task (`intervalMinutes: 60`) through the task API.

`POST /api/v1/files/shares` takes `{"root", "path", "password?", "expiresInDays?"}` and answers
`{"share": {"id", "token", "passwordProtected", "expiresAt"}}`. The `token` is a 32-byte base64url
bearer value returned once; it cannot be recovered afterwards. `expiresInDays` is an integer from 1
to `shareLinkMaxDays` (default 30) and is refused above the cap, never clamped; omitted it defaults
to `shareLinkMaxDays`. A password, when provided, must be at least 8 characters and is stored as
scrypt with a 16-byte salt. At most 100 live links per user (`share_limit_reached`, 409).

`GET /s/{token}` answers `{"name", "kind", "size", "passwordRequired", "expiresAt"}` and 410
`share_expired` for an expired link (expired links are purged from storage on access). `POST
/s/{token}/unlock` takes `{"password"}` and answers `{"ticket", "expiresAt"}` with a memory-only
128-bit ticket bound to the token, valid for 10 minutes; wrong passwords answer 403
`share_password_mismatch`. `GET /s/{token}/content` and `GET /s/{token}/list` require a valid
`Bearer` ticket in the `Authorization` header and stream the file (always `Content-Disposition:
attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, `Range`/`ETag`
supported) or list one folder level. Abuse limits: 10 failed unlocks per token per minute and 30
failed unlocks per IP per minute answer 429 `share_unlock_rate_limited` with `Retry-After`. Public
actions are audited with the first 12 hex of the token hash; the token itself is never recorded.

## 7. Data conventions

- JSON property names are `camelCase`.
- Timestamps are ISO 8601 in UTC with a `Z` suffix (`2026-12-16T18:00:00.000Z`).
- Byte counts are integers. Durations are integer seconds.
- Host paths are absolute POSIX paths as strings, never as arrays of segments.
- Identifiers are opaque lowercase strings matching `^[a-z0-9][a-z0-9._-]{0,63}$`.

## 8. Limits

- Maximum request body: 1 MiB, except where a smaller documented limit applies.
- Maximum response size: 8 MiB; larger reads are rejected rather than truncated.
- `GET /api/v1/audit/events` returns at most 200 events per request and supports
  `limit` and `since` query parameters.
- At most 32 concurrent sessions per user; further session establishment returns `conflict`.
- Requests over 120 requests per minute per session are rejected with `rate_limited`.

## 9. Versioning and compatibility

- `/api/v1` is stable for the lifetime of the 1.x contract. Additive changes (new
  endpoints, new optional response fields) do not require a new version.
- A breaking change — removing a field, changing a type, changing the meaning of an
  endpoint — requires a new prefix (`/api/v2`) and must run alongside `/api/v1` for at
  least one release.
- A client that receives an unknown API version, or a response field it does not
  understand, must treat the affected data as unavailable rather than guessing.
- Deprecations are announced in `docs/STATUS.md` with a removal date.

## 10. Not implemented yet

The Stage 2 service skeleton, session handling, the read-only host information
endpoints, the audit event stream, the Stage 3 storage and grant endpoints, the
Stage 4 application management endpoints, the Stage 5 container runtime endpoints,
and the Stage 6 platform feature endpoints are implemented in `host/` and described
above.

The `none` runtime carries no executable code. A manifest that asks for the
`web` runtime is refused with `runtime_not_supported`. The `oci` runtime is
served by the container adapter, which is registered only when the
configuration switches it on; when it is off, an `oci` manifest is refused the
same way. The container runtime is described in `docs/CONTAINERS.md`.

The application *identity* registry remains separate from the application list. It
lives at `/api/v1/app-identities` and is what grants are attached to; `/api/v1/apps`
is the installed application list.

The following are also still planned and are not implemented anywhere in the repository:

- any endpoint that runs a host command, a script, or an application,
- network grants,
- quota and usage reporting per root.

Remote access is provided through a reverse proxy rather than by binding the service
to a public address: the service still binds to loopback only, and the proxy is the
component that terminates TLS. The endpoints that configure and check that setup are
in §6.6.5. The service generates proxy configuration *as text*; it never writes a
proxy's configuration file and never starts a proxy.

The device endpoints in §6.6.6 decide and record access. They do not open a device
file descriptor and hand it to an application runtime: that enforcement point is
later work.

The update endpoints in §6.6.7 apply an update to the container image of a managed
application. They do not update the host operating system, and they do not update the
host service itself.
