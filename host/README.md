# rosd — rOS host service

`rosd` is the proposed host-side service for rOS. It gives the browser desktop a narrow,
authenticated, permission-checked view of the host. It is **not** a shell and does not
accept host commands.

**Status: implemented for the Stage 2 scope, verified by `node --test`.** The endpoint
contract is specified in [../docs/API.md](../docs/API.md); the threat model and identity
rules are in [../docs/HOST_SERVICE.md](../docs/HOST_SERVICE.md) and
[../docs/IDENTITY.md](../docs/IDENTITY.md).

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

## Tests

```sh
cd host && node --test test/*.test.js
```

The suite covers configuration validation, password hashing, cookie and CSRF handling,
default-deny permission evaluation, routing, and the live service: authentication,
origin checks, CSRF enforcement, permission denial, body size limits, malformed input,
and the audit stream.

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
