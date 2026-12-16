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
  enabled and no wildcard origin.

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

### 6.4 Storage and grants (Stage 3, planned)

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/storage/roots` | `storage.list` | 3 | Configured storage roots visible to the caller |
| GET | `/api/v1/storage/entries` | `storage.list` | 3 | List a directory inside a granted root |
| GET | `/api/v1/storage/file` | `storage.read` | 3 | Read a file inside a granted root |
| PUT | `/api/v1/storage/file` | `storage.write` | 3 | Write a file inside a granted writable path |
| DELETE | `/api/v1/storage/file` | `storage.write` | 3 | Delete a file inside a granted writable path |
| GET | `/api/v1/grants` | `grants.read` | 3 | List grants and their decision history |
| POST | `/api/v1/grants` | `grants.write` | 3 | Create or change a grant |
| DELETE | `/api/v1/grants` | `grants.write` | 3 | Revoke a grant |

### 6.5 Applications (Stage 4, planned)

| Method | Path | Permission | Stage | Description |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/apps` | `apps.read` | 4 | Catalogue metadata and install/update state |
| GET | `/api/v1/apps/{id}` | `apps.read` | 4 | Detail for one application |
| POST | `/api/v1/apps/{id}/install` | `apps.manage` | 4 | Install an application |
| POST | `/api/v1/apps/{id}/update` | `apps.manage` | 4 | Update an application |
| DELETE | `/api/v1/apps/{id}` | `apps.manage` | 4 | Remove an application |
| POST | `/api/v1/apps/{id}/start` | `apps.launch` | 4 | Start an application |
| POST | `/api/v1/apps/{id}/stop` | `apps.launch` | 4 | Stop an application |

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

Stage 1 is a contract only. No endpoint in this catalogue is served by the repository at
present; the Stage 2 implementation will provide the service skeleton, session handling,
the read-only host information endpoints, and the audit event stream. The storage,
grant, and application endpoints remain planned until their stages ship.
