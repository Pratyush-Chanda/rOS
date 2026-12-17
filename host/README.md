# rosd — rOS host service

`rosd` is the proposed host-side service for rOS. It gives the browser desktop a narrow,
authenticated, permission-checked view of the host. It is **not** a shell and does not
accept host commands.

**Status: implemented for the Stage 2 and Stage 3 scope, verified by `node --test`.** The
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
  "storageRoots": []
}
```

Only loopback bind addresses are accepted. Remote access is not implemented yet.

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

## Tests

```sh
cd host && node --test test/*.test.js
```

The suite covers configuration validation, password hashing, cookie and CSRF handling,
default-deny permission evaluation, routing, and the live service: authentication,
origin checks, CSRF enforcement, permission denial, body size limits, malformed input,
and the audit stream.

`test/storage.test.js` adds the Stage 3 checks: path canonicalisation, traversal and
symlink refusal, read-only roots, the grant store, revocation and history, the
user/app/system separation, and the storage and grant API.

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
