# rosd — rOS host service

`rosd` is the proposed host-side service for rOS. It gives the browser desktop a narrow,
authenticated, permission-checked view of the host. It is **not** a shell and does not
accept host commands.

**Status: implemented for the Stage 2, Stage 3, Stage 4, Stage 5, and Stage 6 scope,
verified by `node --test`.** The
endpoint contract is specified in [../docs/API.md](../docs/API.md); the threat model and
identity rules are in [../docs/HOST_SERVICE.md](../docs/HOST_SERVICE.md) and
[../docs/IDENTITY.md](../docs/IDENTITY.md); the storage model is in
[../docs/STORAGE.md](../docs/STORAGE.md).

## Requirements

Node.js 20 or newer. No npm dependencies, no install step, no build step.

## Running

```sh
node host/server.js                       # defaults: 127.0.0.1:8787
node host/server.js --config rosd.json    # with a configuration file
```

On first start the service creates `<stateDir>/credentials.json` with mode `0600` and one
bootstrap user named `admin`, and reports the generated password once on standard error.
Change that password before anyone else uses the service.

## Configuration

Every key has a default, so an empty configuration object is valid. See
[../docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md) for the full reference.

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "allowedOrigins": ["http://localhost:8000"],
  "logLevel": "info",
  "logFile": null,
  "stateDir": "state",
  "storageRoots": [],
  "catalogueDir": null
}
```

Only loopback bind addresses are accepted. Remote access is provided by a reverse proxy
in front of the service: the proxy terminates TLS and forwards to `127.0.0.1`, and the
service is told which proxy addresses to trust and which public origins to allow. See
[../docs/REMOTE.md](../docs/REMOTE.md). The service generates proxy configuration as
text; it never writes a proxy's configuration file and never starts a proxy.

The session cookie is `SameSite=Strict`, so the desktop must be served from the same
host name as the service. `localhost` and `127.0.0.1` are different sites: use
`127.0.0.1` for both, or `localhost` for both. The service prints a warning at startup
for every allowed origin whose host name differs from its own.

### Storage roots

`storageRoots` lists the directories the storage broker may reach. Each root needs an
`id`, a host `path`, and a `kind` of `system`, `user`, or `app`; a `user` or `app` root
also needs an `owner`. A `system` root is always read-only.

```json
{
  "storageRoots": [
    { "id": "user",   "path": "/srv/ros/users/admin", "kind": "user",   "owner": "admin", "readOnly": false },
    { "id": "system", "path": "/srv/ros/system",       "kind": "system", "readOnly": true }
  ]
}
```

Access needs both the route permission and an active grant that covers the path. Grants
are created with `POST /api/v1/grants` and revoked with `DELETE /api/v1/grants?id=<id>`.
The grant and application-identity files live in the state directory with mode `0600`.

An administrator may grant over any root. Anyone else may grant only over a root they
own, and only to themselves or to an application they own. A `system` root is reserved
for administrators. An application acts for the user that owns it, so an application
owned by `admin` may use a `user` root owned by `admin`; it never reaches another
user's root, and a user never reaches an application's private root directly.

### Application catalogue

`catalogueDir` is the directory that holds the application manifests. It is optional;
without it the catalogue is empty.

```json
{
  "catalogueDir": "/srv/ros/catalogue"
}
```

Each file in the directory is a JSON manifest. The catalogue is read on every call, so
a manifest the operator adds or fixes is picked up without restarting the service. A
manifest that does not validate is skipped and reported by `GET /api/v1/catalogue`
rather than taking the catalogue down. See [../docs/MANIFEST.md](../docs/MANIFEST.md)
for the schema.

The only runtime the service can install is `none`, which carries no executable code.
A manifest that asks for the `web` runtime is refused with `runtime_not_supported`.
The `oci` runtime is available when the container runtime is enabled; see
[../docs/CONTAINERS.md](../docs/CONTAINERS.md).

### Container runtime

The container adapter is off by default and is registered only when the
configuration enables it:

```json
{
  "runtimes": {
    "oci": {
      "enabled": true,
      "binary": "podman",
      "endpoint": null,
      "limits": { "memory": "256M", "cpu": 1, "pids": 128, "scratchSize": "64m" }
    }
  }
}
```

The engine must be rootless. The adapter refuses to run when the service is
running as root, when the engine reports itself as rootful, or when the Docker
socket is the default root-owned one — a `docker` engine therefore needs an
explicit `endpoint` pointing at a rootless socket.

### Stage 6 feature sections

Each Stage 6 track has its own configuration section. Every section is optional and
defaults to an empty object; the track's own service validates its own keys.

```json
{
  "backups": {},
  "repository": {},
  "tasks": {},
  "remote": {},
  "devices": {},
  "updates": {},
  "platform": {}
}
```

The sections are documented per track in [../docs/USERS.md](../docs/USERS.md),
[../docs/BACKUP.md](../docs/BACKUP.md), [../docs/REPOSITORY.md](../docs/REPOSITORY.md),
[../docs/TASKS.md](../docs/TASKS.md), [../docs/REMOTE.md](../docs/REMOTE.md),
[../docs/DEVICES.md](../docs/DEVICES.md), [../docs/UPDATES.md](../docs/UPDATES.md), and
[../docs/PORTABILITY.md](../docs/PORTABILITY.md).

## Tests

```sh
cd host && node --test test/*.test.js
```

Use the glob form. `node --test test/` asks Node to load the directory as a module and
fails with `MODULE_NOT_FOUND` on Node 22; that is an argument quirk, not a test
failure.

The suite covers configuration validation, password hashing, cookie and CSRF handling,
default-deny permission evaluation, routing, and the live service: authentication,
origin checks, CSRF enforcement, permission denial, body size limits, malformed input,
and the audit stream.

`test/storage.test.js` adds the Stage 3 checks: path canonicalisation, traversal and
symlink refusal, read-only roots, the grant store, revocation and history, the
user/app/system separation, and the storage and grant API.

`test/apps.test.js` adds the Stage 4 checks: manifest validation, the catalogue, the
runtime adapter contract, the permission request and approval flow, and the
journalled install, update, and removal.

`test/apps-security.test.js` adds the Stage 4 adversarial checks. They run two users
against one service: one user cannot read, decide, start, stop, update, or remove
another user's application, cannot install an application that asks for another user's
root or for a system root, and cannot take over an installed application; an
administrator can; an approval grants exactly the actions the manifest asked for; a
manifest that asks for more access produces a new pending request; and untrusted
manifest content cannot escape its root or reach the prototype chain.

`test/container.test.js` adds the Stage 5 checks. A fake engine records the
exact argument vector and answers `inspect` from what it was told, so the
read-back verification is exercised honestly rather than mocked away. It also
parses mount arguments the way the real engine does — comma-separated fields,
the last value of a repeated key wins, a bare field other than `ro` rejected —
so the argument grammar is exercised rather than assumed. The checks cover the
safe defaults, the isolation read-back, image digest pinning, grant-to-mount
translation, the mount read-back (a path the engine would read differently, a
mount that was not asked for, and a mount whose source is not the granted path
are each refused), network and port translation including the published-port
read-back, the engine and root checks, the manifest rules for the `oci`
runtime, the configuration rules, and the rollback operation.

`test/container-live.test.js` is an opt-in integration test against a real
rootless engine. It is skipped unless the environment names the engine and a
pinned image:

```sh
cd host && ROS_CONTAINER_ENGINE=docker \
  ROS_CONTAINER_IMAGE=alpine@sha256:<digest> \
  DOCKER_HOST=unix:///run/user/1000/docker-rootless.sock \
  node --test test/container-live.test.js
```

The eight Stage 6 test files add the feature checks: `test/users.test.js` (46),
`test/devices.test.js` (45), `test/tasks.test.js` (41), `test/remote.test.js` (39),
`test/repository.test.js` (36), `test/portability.test.js` (28),
`test/updates.test.js` (23), and `test/backup.test.js` (15). Together with the
earlier files the suite is 467 checks.

## Layout

| File | Purpose |
| --- | --- |
| `server.js` | HTTP server: CORS, origin checks, sessions, CSRF, rate limiting, dispatch |
| `api.js` | Route table and request handlers |
| `auth.js` | Password hashing, credential store, sessions, cookies, CSRF, origins |
| `config.js` | Configuration loading and validation |
| `policy.js` | Permission vocabulary, default-deny evaluation, rate limiter |
| `sysinfo.js` | Read-only host information |
| `log.js` | Structured JSON logs |
| `audit.js` | Append-only audit stream |
| `storage.js` | Storage broker: roots, path canonicalisation, safe file operations |
| `grants.js` | Grant store: subjects, scopes, modes, evaluation, revocation, history |
| `appidentity.js` | Application identity registry |
| `manifest.js` | Versioned application manifest schema and validation |
| `catalogue.js` | Application catalogue: a local directory of manifest files |
| `runtime.js` | Runtime adapter contract and the isolation-boundary check |
| `runtime-container.js` | Container adapter: rootless OCI engine, safe defaults, isolation read-back, digest pinning |
| `apps.js` | Application manager: install state, permission requests, lifecycle |
| `routes.js` | The API prefix and the response helpers shared by the feature modules |
| `users.js` | User store: local accounts, roles, disabling, password change, removal |
| `backup.js` | Backup service: copy the roots, digest manifest, verify, restore |
| `repository.js` | Repository service: HTTPS sources, validated entries, refresh history |
| `tasks.js` | Task service: scheduled tasks, notifications, service monitoring |
| `remote.js` | Remote-access service: trusted proxies, public origins, readiness |
| `devices.js` | Device service: inventory, policy layer, decision layer, history |
| `updates.js` | Update service: check, apply, rollback, recovery points, journal |
| `portability.js` | Portability service: export and two-step import |
