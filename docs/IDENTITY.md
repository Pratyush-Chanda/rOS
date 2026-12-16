# rOS identity, sessions, and API authorisation

Status: proposed

This document describes the identity and access-control contract for the future
rOS host service. Nothing described here exists in the current repository: the
browser desktop has no host service, no authentication, and no server-side
permission enforcement. This document becomes stable only when the Stage 2
implementation exists and has been verified against it. Until then, treat every
name, header, and field described here as a proposal rather than a stable API.

## 1. Scope and platform assumptions

The future host service is `rosd`, to be implemented in Stage 2 as a Node.js
program with zero npm dependencies, in a new `host/` directory. It binds to
`127.0.0.1` only and runs as an unprivileged user. It exposes a versioned API
under the prefix `/api/v1`.

Three properties follow from that and constrain everything below:

- `rosd` is reachable only from the machine it runs on, but it is reachable by
  **any process in the browser**, including a page the user opened from an
  unrelated site. Loopback binding limits who can reach the service; it does
  not establish who the caller is.
- `rosd` runs unprivileged. It holds no root credentials and exposes no
  general-purpose command endpoint.
- The browser is a client of `rosd`, not a component of the trust boundary.
  Every decision that matters is made in `rosd`.

## 2. Identity model

rOS recognises three kinds of identity.

### 2.1 Local host users

A user is a named local account created by the owner of the host. A user
represents a person operating the desktop through the browser. User records
live in host-side configuration owned by the `rosd` service account; they are
not exposed to the frontend as a writable list.

A user record has the shape:

```json
{
  "userId": "u_owner",
  "username": "owner",
  "displayName": "Owner",
  "passwordHash": "scrypt$<saltHex>$<hashHex>",
  "disabled": false,
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```

`userId` is the stable internal identifier used in grants, audit records, and
session records. `username` is the human-facing login name and is not a
credential.

### 2.2 The `rosd` service account

`rosd` runs under its own unprivileged OS account. That account is not a login
identity for the desktop: it has no password, cannot be authenticated as a
user, and cannot hold a session. It is the subject under which `rosd` performs
its own privileged-on-the-host but unprivileged-to-the-user work.

`rosd` must never act as a substitute for a user. When an operation requires a
human's authority, the request's user session supplies it; `rosd` does not
self-authorise on the user's behalf.

### 2.3 Application identities

Each application has an application identity distinct from any user. An
application identity is scoped to one application and, where the application is
running on behalf of a user, to that user. It is never the same as the user's
session identity.

An application identity record has the shape:

```json
{
  "appId": "app_files",
  "appName": "files",
  "appVersion": "1.0.0",
  "ownerUserId": "u_owner",
  "grants": ["storage.read", "storage.write", "storage.list"]
}
```

The list above is an example, not a default. An application that has not been
granted a permission is denied it.

### 2.4 How a user is identified to the service

`rosd` derives identity from the request itself, never from a client-supplied
identity field:

- The `ros_session` cookie identifies the session.
- The session record names the `userId`.
- The requested application identity comes from the runtime that `rosd` started
  for the application, not from a browser header.

A request may therefore not assert "I am user X" or "I am app Y" by sending a
header, a query parameter, or a JSON body field. Requests that do carry a
declared application identity are compared against the identity `rosd` actually
holds for the running application, and a mismatch is denied.

## 3. Authentication

### 3.1 Credential mechanism for the first deployment

The first deployment is loopback-only. It authenticates with a username and a
password entered by the user at `POST /api/v1/session`, sent in the request
body over the loopback HTTP connection. The password is never accepted in a
query string, a header, or a URL path.

Passwords are stored on the host as scrypt hashes with a per-user random salt.
The stored field is `passwordHash`, formatted as `scrypt$<saltHex>$<hashHex>`.
`rosd` uses the Node.js built-in `crypto` module; the zero-npm-dependency
constraint is what makes this available without adding a library.

### 3.2 Establishing a session

On successful authentication, `rosd`:

1. Generates a session identifier with the system CSPRNG
   (`crypto.randomUUID()`), and stores it in the cookie as the value of
   `ros_session`.
2. Keeps the session record in the service's memory: the identifier, the
   authenticated user, the user's permissions, the CSRF token, the creation
   time, the last-seen time, and the expiry time. The session record is not
   written to disk; a service restart invalidates every session, which is the
   intended behaviour for the first deployment.
3. Issues a CSRF token for that session (section 5).
4. Sets the response cookie:

```text
Set-Cookie: ros_session=<opaque-id>; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600
```

The cookie carries no `Secure` attribute in the loopback-only deployment
because the first deployment is plain HTTP on `127.0.0.1`. Any later
non-loopback deployment must add `Secure` and TLS before the service is
exposed beyond the host.

The browser never stores the session credential in local storage, and no host
secret ever reaches frontend code, static assets, or browser-visible
configuration. The credential exists only in the `HttpOnly` cookie, which
page scripts cannot read, and in the browser's own cookie store.

### 3.3 Credential storage and rotation on the host

- The credential store lives under a `rosd`-owned directory, for example
  `/var/lib/rosd`, with mode `0700` for the directory and `0600` for each
  file it contains. The `rosd` service account is the only account that can
  read them.
- Files are separate by concern: `credentials.json` (user records, with
  scrypt hashes and salts) and `audit.jsonl` (the audit stream). Session
  records and grant records are planned for later stages and are not written
  by the current implementation.
- The service creates `credentials.json` on first start with mode `0600` and
  one bootstrap user whose random password is reported once on standard
  error. The operator replaces it before the service is used by anyone else.
- Changing a password invalidates every session belonging to that user. In
  the first deployment the sessions live only in memory, so a password change
  is applied together with a service restart; persisted session records and
  per-user credential versioning are planned for a later stage.
- `rosd` writes these files atomically (write to a temporary file in the same
  directory, then rename) so that a crash mid-write does not leave a truncated
  credential store.

### 3.4 Why the credential must not be readable by page scripts

The session cookie is `HttpOnly` so that JavaScript in the desktop page, in an
application running in that page, or in any script injected by untrusted
content cannot read the session identifier. A readable session identifier is a
bearer credential: any script that obtains it can replay it from anywhere on
the host until it is revoked or expires.

`SameSite=Strict` additionally prevents the browser from attaching the cookie
to cross-site requests, which removes the classic "the browser helpfully adds
authentication to the hostile page's request" failure mode.

Neither attribute protects against a script running on the rOS origin itself.
That is why the frontend must not run untrusted code, and why the origin,
referer, and CSRF checks in section 5 are enforced server-side rather than
assumed from the cookie.

### 3.5 Wrong or revoked credential

| Condition | Response |
| --- | --- |
| No `ros_session` cookie | `401` with `{"error":"unauthenticated"}` |
| Unknown or expired session id | `401` with `{"error":"unauthenticated"}` |
| Session revoked by an administrator or by password change | `401` with `{"error":"session_revoked"}` |
| Session id known but the user record is disabled | `403` with `{"error":"account_disabled"}` |
| Wrong username or password | `401` with `{"error":"invalid_credentials"}` |

The failure responses do not distinguish "no such user" from "wrong password",
and the cookie is cleared on a revoked or expired session. The authentication
endpoints apply a per-source rate limit and a small fixed delay after a
failed attempt, so that guessing is not cheap. Repeated failures are recorded
in the audit stream.

## 4. Session model

| Property | Value |
| --- | --- |
| Session identifier | `ros_session` cookie value, 32 random bytes, base64url |
| Stored on host as | An in-memory session record; the identifier is never written to disk |
| Absolute lifetime | `session.lifetimeSeconds` (default 3600 seconds) from `createdAt` |
| Idle timeout | `session.idleTimeoutSeconds` (default 900 seconds) since `lastSeenAt` |
| Concurrent sessions per user | 5; the oldest is revoked when a 6th is created |
| Revocation | Explicit (`DELETE /api/v1/auth/session`), automatic on idle or absolute expiry, automatic on password change, and administrative revocation of all sessions for a user |
| Rotation | The session identifier is replaced after authentication and after any privilege-changing operation, such as granting `system.admin` |

`lastSeenAt` is updated on each authenticated request, so the idle timeout is
measured from real activity rather than from session creation.

A session is **not** an authorisation grant. Possessing a valid session proves
only that the caller authenticated as a particular user. It does not imply
that the user may perform a particular operation, and it does not carry any
permission set of its own. Each request is authorised separately against the
grant store, using the identity the session establishes. If the user's grants
change, the next request reflects the change immediately; the session does not
cache permissions.

## 5. CSRF protection

A hostile page in the same browser can reach `http://127.0.0.1` on the
host's loopback interface. Binding to `127.0.0.1` stops remote hosts, not
another tab. The CSRF controls below exist because of that.

### 5.1 Same-origin enforcement

`rosd` serves the desktop and the API from the same origin. It does not enable
cross-origin access to the API. A response to a request whose `Origin` header
is present and not in the configured allowlist is refused before the request
is routed. `Access-Control-Allow-Origin` is not used to open the API to other
origins.

### 5.2 CSRF token

- Each session has a CSRF token, issued at session creation and rotated
  whenever the session identifier rotates.
- The token is delivered to the page in the response body of
  `POST /api/v1/session` and `GET /api/v1/session`, under the key
  `csrfToken`. It is not a host secret and grants no access on its own.
- The frontend holds it in memory for the lifetime of the page and sends it on
  every state-changing request in the header `X-CSRF-Token`.
- `rosd` validates the token for `POST`, `PUT`, `PATCH`, and `DELETE`
  requests. A missing, malformed, or mismatched token results in `403` with
  `{"error":"csrf_failed"}`.
- Read-only methods (`GET`, `HEAD`, `OPTIONS`) do not require the token.

Because the token is not readable by a cross-origin page and is not derivable
from the session cookie alone, a hostile origin cannot forge a state-changing
request that the browser would attach the session cookie to.

### 5.3 Origin and Referer checks

- For state-changing methods, the `Origin` header must be present and must
  match an entry in the configured allowlist. If `Origin` is absent, the
  `Referer` header must be present and must match the allowlist; if neither is
  present, the request is refused.
- The allowlist is configuration, not a constant: it is the `originAllowlist`
  array in `config.json`, containing the exact origins that may serve the
  desktop, for example `["http://127.0.0.1:8080", "http://localhost:8080"]`.
- An origin that is not on the allowlist is refused with `403` and
  `{"error":"origin_denied"}`, and the refusal is recorded in the audit
  stream.

### 5.4 Credentials never in query strings

Session identifiers, CSRF tokens, and passwords are never accepted or emitted
in a URL, query string, or fragment. Credential-bearing endpoints accept
credentials only in request bodies, and responses carry the session identifier
only in the `Set-Cookie` header. Query strings end up in browser history,
proxy logs, and server access logs, so a credential placed there is treated as
disclosed.

## 6. API authorisation

### 6.1 Permission vocabulary

Authorisation decisions use a fixed set of permission names:

| Permission | Meaning |
| --- | --- |
| `host.info.read` | Read host identity, uptime, capacity, and service health |
| `host.logs.read` | Read structured service logs |
| `storage.read` | Read file contents in a granted storage root |
| `storage.write` | Create, modify, and delete entries in a granted storage root |
| `storage.list` | List directory contents in a granted storage root |
| `grants.read` | Read the grant store |
| `grants.write` | Create, modify, and revoke grants |
| `apps.read` | Read application catalogue and lifecycle metadata |
| `apps.manage` | Install, update, and remove applications |
| `apps.launch` | Start and stop application instances |
| `users.manage` | Create, disable, and administer user accounts |
| `system.admin` | Perform host-level administrative operations |

No other permission name is accepted. An unrecognised permission in a grant or
a request is rejected rather than treated as a match.

### 6.2 Default deny

Every permission is denied unless an explicit grant allows it. Absence of a
grant is a denial, not an absence of a decision. A permission that no component
knows about is denied. A grant that names an unknown subject, an unknown
storage root, or an unsupported operation is refused at grant time, so an
invalid grant never becomes a silently permissive one.

A user prompt in the UI is a request for approval, not enforcement. Only
`rosd` decides, and only `rosd` enforces.

### 6.3 Grant scoping

A grant identifies:

- **Subject:** the `userId` or `appId` that receives access. A grant to an
  application identity is additionally bound to the user under whom that
  application runs, so an application's access to one user's data does not
  imply access to another user's data.
- **Object:** the resource. For storage permissions this is a configured
  storage root, identified by a stable storage ID rather than a raw host path.
  For other permissions it is the named capability itself.
- **Action:** the permission name from the vocabulary above.
- **Scope:** the portion of the object the grant covers. For storage, this is
  a path prefix beneath the root.
- **Mode:** `read-only` or `read-write`. A `read-only` grant allows
  `storage.read` and `storage.list` and denies `storage.write` regardless of
  what the permission list says.
- **Expiry and revocation:** an optional expiry timestamp, and the ability to
  revoke the grant. A revoked or expired grant is a denial.

A grant record has the shape:

```json
{
  "grantId": "g_0001",
  "subjectType": "app",
  "subjectId": "app_files",
  "boundUserId": "u_owner",
  "permission": "storage.read",
  "objectType": "storageRoot",
  "objectId": "root_media",
  "scope": "/movies",
  "mode": "read-only",
  "approvedBy": "u_owner",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "expiresAt": null
}
```

Storage paths are canonicalised and checked for containment beneath the
granted root before the permission is granted; a path that escapes the root is
denied and recorded. The storage broker's own rules are described in
`docs/STORAGE.md`.

### 6.4 Decision records

Every authorisation decision produces a record with a fixed shape:

```json
{
  "subject": "app:app_files@u_owner",
  "object": "storageRoot:root_media/movies",
  "action": "storage.read",
  "decision": "allow",
  "reason": "grant g_0001"
}
```

- `subject` identifies the acting user or application identity, including the
  bound user for an application identity.
- `object` identifies the resource acted on.
- `action` is the permission name that was evaluated.
- `decision` is `allow` or `deny`.
- `reason` states why, naming the grant that allowed it or the reason it was
  denied, such as `no matching grant` or `grant expired`.

These records are appended to the audit stream, together with the request
identifier, the timestamp, the method, and the route. Denials are recorded as
well as grants, so that a misconfiguration is visible rather than silent. The
audit stream does not contain file contents, passwords, session identifiers, or
CSRF tokens.

## 7. Identity-specific threats

| Threat | Control | Residual risk |
| --- | --- | --- |
| Credential theft: an attacker reads the session identifier from disk, from a log, or from a browser | The host keeps the identifier in memory only; session identifiers never appear in URLs, logs, or audit records; the cookie is `HttpOnly` and `SameSite=Strict` | An attacker with root on the host, or with read access to the `rosd` service account's memory, can still steal a live session identifier. Loopback binding does not protect against local malware |
| Credential theft via the page: a script in the desktop page or in untrusted content reads the credential | The cookie is `HttpOnly`, so page scripts cannot read it; the credential is never written to local storage or to any browser-visible configuration | A script running on the rOS origin can still make authenticated requests on the user's behalf while the page is open. This is why the frontend must not execute untrusted code and why grants are enforced per request |
| Session fixation: an attacker plants a known session identifier or CSRF token before the user authenticates | The session identifier is generated by the server with the system CSPRNG at authentication time and is never accepted from the client; the CSRF token is issued per session and rotated with the session identifier | None known within this design. The session identifier is never client-supplied, so it cannot be fixed in advance |
| CSRF from a hostile origin: a page on another origin makes the browser issue state-changing requests to `127.0.0.1` | Same-origin enforcement, strict `Origin` checking against `originAllowlist`, a per-session `X-CSRF-Token` on `POST`/`PUT`/`PATCH`/`DELETE`, `SameSite=Strict`, and credentials never in query strings | A malicious extension with access to the rOS origin, or an XSS bug in the desktop page, is inside the origin boundary and is not stopped by these controls. The origin allowlist must be kept accurate; an entry added for convenience widens the boundary |
| Confused deputy: an application uses the user's session to act with the user's authority beyond what it was granted | Application identities are distinct from user identities; grants bind an `appId` to a user, an object, a scope, and a mode; the acting identity is taken from the runtime `rosd` started, not from a browser header; the permission check is performed against the application identity | An application granted `system.admin` is a deputy with that power by definition. Grants must be reviewed, scoped narrowly, and revocable. Until Stage 3 provides per-application grants, applications are limited to the desktop's own capabilities |
| Privilege escalation via an app claiming a different identity: a client asserts an `appId` or `userId` in a header or body | `rosd` derives the subject from the session and the runtime it controls, and denies a declared identity that does not match | An identity-mapping bug in `rosd` would be exploitable. Identity derivation must have explicit tests |
| Revoked session used before expiry: an attacker continues using a session that was revoked | Revocation removes the record from the store immediately, and the host checks the store on every request rather than trusting a cached decision | A short window exists between revocation and the next request in flight. There is no way to un-send a request already in progress |
| Session hijack by replay: a stolen session identifier is replayed from another process on the host | Session identifiers are opaque, are stored hashed, and expire on an absolute and an idle timeout with a concurrent-session limit | Loopback-only binding means any local process that can open a TCP connection to `127.0.0.1` can attempt to use a stolen identifier. Local-process isolation is out of scope for `rosd` as an unprivileged single-account service |

## 8. Relationship to the rest of the plan

This document covers Stage 1 item "Define user identity, sessions,
authentication, CSRF protections, and API authorisation". The controls it
describes become implementable obligations in Stage 2, when `rosd` is written,
and the storage-grant mechanics in section 6.3 depend on the storage broker
planned for Stage 3.

Until that implementation exists and has been verified, no statement in this
document should be read as a claim that rOS currently authenticates users or
enforces permissions. It records the intended contract, the reasons for it,
and the risks that remain after it is built.
