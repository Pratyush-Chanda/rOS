# The rOS application manifest

**Status: implemented.** The schema described here is version 1 and is implemented in
`host/manifest.js`. The catalogue reader is `host/catalogue.js`. The application
manager is `host/apps.js`.

A manifest describes one application: what it is, which runtime it needs, which
permissions it asks for, and what resource limits it wants. The manifest is the only
thing the service reads about an application before the owner decides anything about
it.

Everything in a manifest is untrusted input. A manifest never causes code to run; it
describes an application and asks for access. The service validates it, shows the
requests to the owner, and grants nothing until the owner says so.

## File format

A manifest is a single JSON file.

```json
{
  "schemaVersion": 1,
  "id": "notes",
  "name": "Notes",
  "version": "1.0.0",
  "publisher": "rOS",
  "summary": "A small notes application.",
  "runtime": {
    "kind": "none"
  },
  "permissions": {
    "storage": [
      { "root": "user", "path": "", "access": "read-only" }
    ]
  }
}
```

JSON is deliberate. The service has no npm dependencies, so there is no YAML parser
in it on purpose. A manifest that needs YAML has to wait for a dependency whose
licence, maintenance, and runtime requirements have been checked.

## Versioning

`schemaVersion` is required. A manifest that omits it is refused
(`missing_schema_version`). A manifest that declares a version other than the one the
service understands is refused (`unsupported_schema_version`) rather than guessed at.

The schema version is separate from the application version:

| Field | Meaning | Changes when |
| --- | --- | --- |
| `schemaVersion` | The shape of this document | The document shape changes |
| `version` | The version of the application | The application is released |

## Fields

### `id` (required)

The application identifier. It matches `^[a-z0-9][a-z0-9._-]{0,63}$`.

The id is also the application's identity in the grant model: a grant that names the
application names this id. It must therefore be stable across versions, and it must
not be reused for a different application.

### `name` (required)

A human-readable name, 1 to 100 characters.

### `version` (required)

The application version, matching `^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$`.

The service compares versions numerically, segment by segment, and ignores a
pre-release or build suffix. `2.0.0` is newer than `1.9.9`, and `1.10.0` is newer
than `1.9.0` — the comparison is numeric, not lexical.

### `publisher` (optional)

A string naming the publisher. It is recorded and shown; it is not a trust signal. A
manifest is not signed in this release, so a publisher name proves nothing.

### `summary` (optional)

A short description, truncated to 500 characters.

### `runtime` (optional)

The runtime the application needs. When omitted, the runtime is `none`.

```json
{ "runtime": { "kind": "none" } }
```

| Kind | Meaning | Available in this release |
| --- | --- | --- |
| `none` | The application carries no executable code | Yes |
| `web` | The application is a web document | No — refused, `runtime_not_supported` |
| `oci` | The application is an OCI image | Yes, when the container runtime is enabled |

`web` is understood by the schema so that a manifest can be written for it, but
there is no adapter with an isolation boundary for it, so it is refused.

### The `oci` runtime

An `oci` manifest names an image that runs in a container. The full design is in
`docs/CONTAINERS.md`.

```json
{
  "runtime": {
    "kind": "oci",
    "image": "docker.io/library/alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
    "entrypoint": ["sleep", "300"],
    "env": { "APP_MODE": "server" }
  }
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `image` | Yes | The image reference, **pinned by digest** |
| `entrypoint` | No | A string, or an array of arguments, to run instead of the image's own |
| `command` | No | An array of arguments (at most 64, each at most 500 characters) passed to the image after the image reference, exactly as given — never through a shell |
| `env` | No | Environment variables; the key must match `^[A-Za-z_][A-Za-z0-9_]{0,63}$` |
| `services` | No | Up to eight services for a multi-service application |

**The image must be named by digest.** A reference of the form
`name@sha256:<64 hex digits>` is required; a tag is refused with
`image_not_pinned`. A tag can be pointed at different content later, so a tag is
not an identity that can be pinned. A manifest with no image at all is refused
with `missing_image`.

Each entry in `services` names a `name` matching `^[a-z0-9][a-z0-9-]{0,31}$`, an
`image` that is pinned the same way, and optionally its own `entrypoint`. A
multi-service application needs a Podman pod, so it is refused on Docker with
`multi_service_unsupported`.

### `permissions` (optional)

The permissions the application asks for. Every request is a *request*: it creates a
pending entry that the owner must decide on. Nothing is granted by the manifest.

```json
{
  "permissions": {
    "storage": [
      { "root": "user", "path": "", "access": "read-only" },
      { "root": "user", "path": "documents", "access": "read-write" }
    ],
    "network": { "outbound": false, "inboundPorts": [] },
    "devices": []
  }
}
```

#### `permissions.storage`

Each entry names a configured storage root, a path prefix inside it, and an access
level.

| Field | Required | Meaning |
| --- | --- | --- |
| `root` | Yes | The id of a configured storage root |
| `path` | No | A path prefix inside the root, canonicalised at parse time |
| `access` | No | `read-only` (the default) or `read-write` |

The path is canonicalised when the manifest is parsed: `.` segments and doubled
separators are removed, and a traversal segment is refused outright
(`path_traversal`). The canonical form is what the grant scope is built from, so a
grant cannot be made to cover a path the broker would not open.

A request that names a root the service does not know is refused at install time
(`unknown_root`). Two symbolic root names are exceptions: `@app-data` resolves at
install to the instance's private data root (`app-data:<id>`, created under the state
directory), and `@home` resolves to the installing owner's home root (the configured
user root owned by the owner). If either cannot be resolved the install is refused.
Grants are then created against the resolved root, so the manifest stored with the
installation names a real root.

A request that names a **system** root is refused
(`system_root_not_grantable`) — system configuration is host-managed and is never
handed to an application. A request that names a **user** root owned by somebody else
is refused (`permission_root_not_owned`). A `read-write` request against a read-only
root is refused (`root_read_only`).

#### `permissions.network`

`outbound` is a boolean, `inboundPorts` is an array of ports between 1 and 65535.

#### `permissions.devices`

An array of device names.

#### What cannot be enforced is refused

A runtime that executes no code cannot enforce a network or device restriction,
because there is no boundary that could apply it. A manifest that asks for network or
device access with the `none` runtime is refused with
`permission_not_enforceable` rather than quietly accepted and ignored.

The same rule applies to `resources`: a manifest that asks for resource limits the
`none` runtime cannot apply is refused with `resource_limits_not_enforceable`.

The container runtime holds a narrower set than it might appear to. It can hold
storage access and a loopback-bound inbound port. It **cannot** hold an outbound
network connection or a device, because a container boundary can deny egress or
allow it, but it cannot allow egress to a set of destinations, and a device node
cannot be scoped further. A manifest that asks for either is refused with
`permission_not_enforceable` at install time. The full list is in
`docs/CONTAINERS.md` §8.

### `resources` (optional)

Resource limits, currently `memory` (a string such as `"128M"`) and `cpu` (a
positive number). Only enforceable by a runtime that has a boundary to enforce them
in, so they are refused for the `none` runtime.

## The catalogue

The catalogue is a **directory of manifest files**. The operator puts a manifest in
the directory and the catalogue knows about the application. The directory is set with
the `catalogueDir` configuration value.

The catalogue is deliberately local. A network catalogue, a repository, and signing
are later work.

The catalogue is read on every call rather than cached, so a manifest that the
operator adds or fixes is picked up without restarting the service.

A manifest that does not validate does not take the catalogue down. It is skipped and
recorded, and the owner can see the file and the reason:

| Reason | Meaning |
| --- | --- |
| `invalid_json` | The file is not JSON |
| `unsupported_schema_version` | The manifest declares a version the service does not know |
| `duplicate_id` | Another file already provides this id |

The first file to provide an id wins, and the others are recorded as errors.

## Install, update, and removal

Install, update, and removal are **journalled and recoverable**. Every operation
writes its intent to the application file before it acts, and every step is
idempotent, so an operation interrupted by a crash, a restart, or a lost connection is
replayed at startup and ends in the same place as an operation that was never
interrupted. See `host/apps.js` and the "Recoverable operations" section of
`docs/STATUS.md`.

The states an application may be in:

| State | Meaning |
| --- | --- |
| `installing` | The install is in progress |
| `installed` | The install finished; permissions may still be pending |
| `updating` | The update is in progress |
| `running` | The application is running |
| `stopped` | The application was stopped |
| `removing` | The removal is in progress |
| `failed` | The last operation failed; see `failureReason` |

### Permission requests

Installing an application creates one request per storage permission. Every request
starts as **pending**. Nothing is granted until the owner approves it, and an
application with a pending request cannot start.

Each request has a stable key of the form `storage:<root>:<path>:<access>`. The
access level is part of the key on purpose: a manifest that asks for more access than
before produces a **new pending request** rather than inheriting the old decision,
and the grant behind the old request is revoked.

Approving a request creates a real grant in the grant store:

| Access | Actions | Mode |
| --- | --- | --- |
| `read-only` | `read`, `list` | `read-only` |
| `read-write` | `read`, `list`, `write` | `read-write` |

Removing an application revokes every grant it held before it releases its identity.

## Health reporting

Health is reported by the runtime adapter, not by the manager. For the `none` runtime
the report is `not_applicable`, because an application that runs no code has no
health to report. The manager does not invent a "healthy" answer for an application
it cannot observe.

## What this manifest does not do

- It does not prove where a manifest came from. Signing is later work.
- It does not grant anything on its own. Every request is a request.
- It does not describe how an application is isolated. That is the runtime adapter's
  job, and the adapter must state a boundary that is actually enforced.
