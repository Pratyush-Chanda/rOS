# rOS deployment

Status: proposed

This document describes the intended installation, configuration, logging, and
upgrade behaviour of the rOS host service. It becomes stable only when the
Stage 2 implementation exists and has been verified. Until then, every
interface, path, and key named here is a proposal, and none of it exists in
the current repository.

## 1. First deployment

### Service shape

The future host service is `rosd`. It is planned as a Node.js program with
zero npm dependencies, implemented in Stage 2 in a new `host/` directory
alongside the browser desktop. It binds to `127.0.0.1` and runs unprivileged
under a dedicated service account.

The repository currently has no package manifest at the root, no build step,
no install script, and no CI. Any manifest added later lives inside `host/`
only.

### Binding

The first deployment binds to `127.0.0.1` on a configurable high port. The
default port is chosen from the unprivileged range and is overridable in the
configuration file.

Loopback-only binding is the default because the service controls host
operations. A service reachable on any network interface is a service whose
authentication, authorisation, origin, and CSRF behaviour must already be
correct. Until that behaviour is implemented and tested, the only network
position that cannot be reached by another machine is the safest position.

Binding to `0.0.0.0` is not permitted in the first deployment.

### How the browser reaches the service

The browser desktop is served over HTTP from a local static server. The
service is a separate loopback endpoint. There are two supported shapes:

- **Same-origin via a reverse proxy.** A local reverse proxy serves the static
  desktop and proxies `/api/v1` to `rosd` on loopback. The browser sees one
  origin, so no cross-origin request is made and no CORS exchange occurs.
- **Separate loopback origin with a strict CORS allowlist.** The desktop and
  the service run on different loopback origins. The service answers only
  origins listed in the configured allowlist, and credentials are allowed so
  that the session cookie can be sent. The allowlist is exact-match; wildcards
  are not accepted, and no origin is allowed by default.

Both shapes require the same server-side authorisation for every API call. The
CORS allowlist limits which browser pages may talk to the service; it is not a
permission model and does not replace identity or authorisation checks.

The session cookie is `SameSite=Strict`, so the browser sends it only when the
desktop and the service share a site. A site is a host name, and `localhost`
and `127.0.0.1` are different sites. A desktop served from
`http://localhost:8080` therefore cannot use a service on `http://127.0.0.1:8787`:
the request reaches the service without the cookie and is answered `401`. Use the
same host name on both sides — `127.0.0.1` for both, or `localhost` for both — or
put the desktop and the API behind one reverse proxy, which is the first shape
above. The service prints a warning at startup for every allowed origin whose
host name differs from its own.

## 2. Remote access later

No remote access is implemented yet. The following options have been
considered for a later stage, and none is committed:

- **SSH tunnel.** The owner connects to the host over SSH and forwards a local
  port to the loopback service. The service stays bound to `127.0.0.1` and
  never listens on a network interface. Authentication for the API still
  applies inside the tunnel.
- **Reverse proxy with TLS plus authentication.** A proxy terminates TLS on
  the host or in the LAN, authenticates the connection, and forwards to the
  loopback service. Certificate handling, trusted proxy headers, rate
  limiting, and a recovery path for a configuration that locks out the owner
  all need to be defined before this is offered.
- **VPN.** The host is reachable only from inside a private network. The
  service is still loopback-bound and reached through a VPN gateway, so the
  API's own authentication and authorisation remain in force.

Remote access must reuse the same identity, session, and authorisation model
as local access. It must never be a bypass: a request arriving over a tunnel,
a proxy, or a VPN is authorised exactly as a loopback request is, and no
remote path grants broader permissions than a local one.

## 3. Installation

### Expected layout

```text
host/                     the service implementation (Stage 2)
  ...
/etc/rosd/config.json    configuration file
/var/lib/rosd/           state directory
/var/log/rosd/           log directory
```

The exact paths are proposals; the directory responsibilities are not. The
configuration file, the state directory, and the log directory are separate
because the state directory must be backed up and migrated independently of
logs, and the configuration file is protected more tightly than either.

### Service account

`rosd` runs unprivileged under a dedicated service account. It must not run
as root, and it must not be made root for convenience. The account owns the
state directory and the log directory, and reads the configuration file. Any
host capability the service later needs is documented explicitly rather than
obtained by widening the account's privileges.

### Supervision

systemd, or an equivalent supervisor, is the intended target: the service is
started at boot, restarted on failure, and restarted after a configuration
change. This is not implemented. No unit file, packaging, or install script
ships in the current repository.

## 4. Configuration

The service reads a single JSON file. The format below is the proposed
configuration format; every key is documented, and unknown keys are treated as
a configuration error rather than ignored.

```json
{
  "version": 1,
  "host": "127.0.0.1",
  "port": 41777,
  "allowedOrigins": ["http://127.0.0.1:8080", "http://localhost:8080"],
  "logLevel": "info",
  "logFile": "/var/log/rosd/rosd.log",
  "stateDir": "/var/lib/rosd",
  "storageRoots": [
    {
      "id": "documents",
      "label": "Documents",
      "path": "/srv/rosd/documents",
      "readOnly": false
    }
  ],
  "catalogueDir": "/srv/rosd/catalogue",
  "runtimes": {
    "oci": {
      "enabled": false,
      "binary": "podman",
      "endpoint": null,
      "limits": {
        "memory": "256M",
        "cpu": 1,
        "pids": 128,
        "scratchSize": "64m"
      }
    }
  },
  "session": {
    "lifetimeSeconds": 3600,
    "idleTimeoutSeconds": 900,
    "maxPerUser": 32
  },
  "limits": {
    "maxRequestBytes": 1048576,
    "maxResponseBytes": 8388608,
    "ratePerMinute": 120
  }
}
```

### Key reference

| Key | Meaning |
| --- | --- |
| `host` | The address the service listens on. Only loopback addresses are permitted; a non-loopback value is rejected at startup. |
| `port` | The TCP port the service listens on. A high, non-privileged port; `0` requests an ephemeral port and is used by the tests. |
| `allowedOrigins` | The exact browser origins permitted to make cross-origin requests to the service. Entries are scheme, host, and port; no wildcards. |
| `logLevel` | Minimum level for the ordinary log stream: `debug`, `info`, `warn`, or `error`. |
| `logFile` | Path of the ordinary structured log file, or `null` to log to standard error only. |
| `stateDir` | Directory holding service state that must survive a restart: the credentials file and the audit stream. |
| `storageRoots` | The list of storage roots the service may serve. Each entry has an `id`, an absolute `path`, an optional `label`, and a `readOnly` flag. Paths outside this list are not accessible. |
| `catalogueDir` | The directory that holds the application manifests, or `null` for an empty catalogue. Each file in it is a JSON manifest; see [MANIFEST.md](MANIFEST.md). The catalogue is read on every call, so the directory must be readable but need not be writable by the service. |
| `session.lifetimeSeconds` | The maximum lifetime of an authenticated session, in seconds. Expired sessions are rejected server-side. |
| `session.idleTimeoutSeconds` | The maximum idle period before a session is discarded, in seconds. |
| `session.maxPerUser` | The maximum number of concurrent sessions for one user. Further logins are refused with `conflict`. |
| `limits.maxRequestBytes` | Maximum accepted request body size in bytes. |
| `limits.maxResponseBytes` | Maximum response size in bytes; a larger response is refused rather than truncated. |
| `limits.ratePerMinute` | Requests permitted per session per minute before the service answers `rate_limited`. |
| `runtimes.oci.enabled` | Whether the container adapter is registered. It is `false` by default; the container runtime is entirely opt-in. |
| `runtimes.oci.binary` | The engine binary to invoke: `podman` (preferred) or `docker`. |
| `runtimes.oci.endpoint` | The engine endpoint (e.g. a socket path). Required when the binary is `docker` — the default Docker socket belongs to root, and the adapter refuses a rootful engine. |
| `runtimes.oci.limits` | The resource defaults applied to every container: `memory` (e.g. `256M`), `cpu`, `pids`, and `scratchSize` for the noexec tmpfs. |

### Container runtime (Stage 5)

The container runtime is off by default. To enable it:

1. Install rootless Podman (preferred) or configure a rootless Docker daemon on
   a user-owned socket.
2. Set `runtimes.oci.enabled` to `true` in the configuration file.
3. Restart the service. It logs `Container runtime enabled` and refuses to
   start with a configured container runtime if the engine is rootful or the
   service itself runs as root.

The service does not manage the engine. It is the operator's responsibility
to run a rootless engine as an unprivileged user; see
[CONTAINERS.md](CONTAINERS.md) for the evaluation and the setup that was
verified, and [SECURITY.md](SECURITY.md) for the remaining gaps.

### Secrets

`<stateDir>/credentials.json` holds the user records: a scrypt password hash and
salt per user, and the permissions granted to that user. The file is created
by the service on first start with mode `0600` and must stay that way. It is
owned by the service account, or by root with no read access for other
accounts. The credentials file is never served by the API and never written to
the log.

On first start the service generates one bootstrap user with a random
password and reports that password once on standard error. The operator
changes it before the service is exposed to anyone else.

Session identifiers are random values held in memory only. They are not
signed, are not written to disk, and carry no secret of their own, so there
is no session signing key to protect.

A secret must not be stored in the configuration file itself, in frontend
code, in static assets, in browser storage, or in browser-visible
configuration.

An environment variable is not sufficient protection on its own: environment
values are readable by other processes of the same user, appear in process
inspections, and are easily captured in service definitions, shell history,
and crash reports. Secrets therefore live in files with restrictive
permissions. The service may read an environment variable only as a
pointer to the secret file, never as the secret itself.

## 5. Logging

### Ordinary logs

The ordinary log stream is written as one JSON object per line. Each line
carries these fields:

| Field | Meaning |
| --- | --- |
| `timestamp` | Time the event occurred, in ISO 8601 with an explicit UTC offset. |
| `level` | Severity: `debug`, `info`, `warn`, or `error`. |
| `service` | The emitting component, always `rosd` for host-level records. |
| `requestId` | Identifier correlating every line produced while handling one request. |
| `actor` | The authenticated user or application identity, or `anonymous` before authentication. |
| `action` | The operation attempted, in a stable identifier form. |
| `outcome` | The result: `allowed`, `denied`, `success`, `failure`, or `error`. |

File contents, secrets, and session tokens are never written to the log.
Paths and identifiers are recorded only where they are needed to understand a
decision.

### Audit stream

The audit stream is a separate file from the ordinary log, and is not
filtered by `logLevel`. It lives at `<stateDir>/audit.jsonl`, is appended
only, and is created with mode `0600`. It records authorisation-relevant
events: session creation and revocation, permission denials, and refused
origins. Audit records use the same JSON line structure, so they can be
filtered and stored separately from operational noise.

An audit record carries: `timestamp`, `requestId`, `actor`, `action`,
`object`, `decision` (`allowed` or `denied`), and `reason`. The
subject/object/action/decision/reason fields are the decision record
described in [IDENTITY.md](IDENTITY.md).

The separation matters for retention and access: operational logs are
rotated and read by the operator, while audit records answer "who was allowed
to do what, and when".

### Rotation

Logs are expected to rotate by size and age, with the ordinary log and the
audit log rotated independently because they have different retention
requirements. Rotation is delegated to the platform's logrotate
configuration, or to an equivalent mechanism where one is not available.

## 6. Upgrade expectations

### Versioned configuration and state

The configuration file carries a `version` field. A service that does not
understand the configured version refuses to start rather than guessing.
Configuration upgrades are explicit: a new version of the service either
supports the previous schema unchanged, or provides a documented migration.

Service state in the state directory is versioned separately. State written by
one service version carries the schema version that wrote it, so a downgrade
can be detected.

### Migration

An upgrade follows the order: stop the service, take a copy of the
configuration file and the state directory, install the new version, run the
migration for the state and configuration, start the service, and verify that
the desktop still connects and that the audit stream is still being written.
The migration step must be explicit and repeatable. A service must not
migrate state silently as a side effect of starting, because that makes an
automatic restart part of an upgrade.

### API compatibility

The desktop talks to the service over the `/api/v1` prefix. The `v1` prefix
is a compatibility promise: within version 1, existing endpoints keep their
meaning, and existing clients continue to work. A breaking change is
introduced under a new prefix, with the previous version served for as long
as it is supported. Additive changes within `/api/v1` are allowed when they
do not alter the meaning of an existing field or endpoint.

### Rollback

A rollback requires the previous service version, the previous configuration
file, and an unmodified copy of the state directory as it existed before the
migration. The copy taken before the migration is what makes the rollback
possible; a migration that cannot be reversed without it is not acceptable.
State migrations must therefore either be reversible or be paired with a
pre-migration snapshot.

## 7. Not implemented yet

The `rosd` service exists under `host/` and serves `/api/v1` over loopback only,
unprivileged, with zero npm dependencies. What remains unimplemented:

- Container execution against a live engine. The Stage 5 container adapter exists
  but is disabled by default (`runtimes.oci.enabled`), and its path has never been
  run against a live Podman or Docker daemon.
- Signed application distribution or publisher verification. Catalogue manifests
  and repository sources are not signed, and a digest pins content rather than
  proving provenance.
- Remote access beyond an operator-installed reverse proxy. The Stage 6 remote
  track produces proxy configuration as text; there is no SSH tunnel, no VPN
  integration, and the service still binds to loopback only.
- Host operating system updates and host service self-updates. The Stage 6 update
  track updates application images only.
- Systemd units, packaging, install scripts, or supervisor configuration.
- Log rotation. Logs and the append-only audit stream live under the state
  directory; rotation is the operator's responsibility.

Until the remaining stages are implemented and verified, this document describes
intent and behaviour as implemented, and it is not a security certification.
