# Import and export (Stage 6)

This document describes the import/export of application definitions and platform
configuration. It is the eighth track of Stage 6.

## What an export is

An export is a **description**, not a copy. It says what an application is and how
the platform is set up. It does not carry the platform's data.

An exported application document carries:

| Field | What it holds |
| --- | --- |
| `version` | The document version (currently `1`) |
| `kind` | `"application"` |
| `id` | The application id |
| `manifest` | The manifest the application was installed from |
| `permissions` | The permission requests and their decisions |
| `provenance` | The image and digest the application was resolved to |

An exported configuration document carries:

| Field | What it holds |
| --- | --- |
| `version` | The document version |
| `kind` | `"configuration"` |
| `configuration` | The portable subset: the values that may be applied again |
| `description` | The wider description: what the platform looks like, not applicable |

## What does not travel

The export list is an **allow list**. A key that is not named does not travel, so a
configuration key added later is not exported by accident.

Excluded by construction:

- The credential file and every password hash.
- The session store.
- The audit stream.
- The service's own state directory and log file.
- Every host path. A storage root travels as its id, kind, owner, and read-only
  flag; its path does not travel, because the path says where the files live on
  *this* machine.
- The catalogue directory path.

The keys that may be exported are:

```
host, port, allowedOrigins, logLevel, storageRoots, runtimes
```

The keys that may be **applied** by an import are narrower:

```
allowedOrigins, logLevel, runtimes
```

`host`, `port`, `storageRoots`, and `catalogueDir` are not importable. Changing
where the service listens or where its files come from is done in the operator's
configuration file, not through an import.

## What an import is

An import is **untrusted input**. Every document is validated as if a stranger had
written it:

- The version must be the one this service understands.
- The kind must be one of `application` or `configuration`.
- An application manifest goes through `validateManifest` — the same validator the
  catalogue uses. A manifest whose image is named by a tag is refused, because a
  tag is not an identity.
- The document id must match the manifest id, and both must be a plain name.
- A configuration key that may not be applied is **refused rather than ignored**:
  silently dropping it would let an operator believe an import did something it did
  not.

An import produces a **candidate**. The candidate is held. Nothing about the running
platform changes until the operator applies it, which is a separate, explicit step.

## Applying a candidate

Applying an **application** candidate writes its manifest into the catalogue
directory (a temporary file and a rename, mode `0600`). The application is *not*
installed: installing pulls an image, starts a runtime, and asks for permissions,
and none of that happens because a document was imported. The operator installs it
through the ordinary path afterwards.

Applying a **configuration** candidate reports the **difference** between the
running configuration and the imported one. The running configuration is not
changed: the service reads its configuration at startup, and changing it under a
running service would leave the running service disagreeing with the file it says
it is running from. The differences are a list for the operator to apply by hand.

## The API

| Method | Path | Permission |
| --- | --- | --- |
| `GET` | `/api/v1/portability/export/application/{id}` | `apps.read` |
| `GET` | `/api/v1/portability/export/applications` | `apps.read` |
| `GET` | `/api/v1/portability/export/configuration` | `system.admin` |
| `POST` | `/api/v1/portability/import` | `platform.manage` |
| `GET` | `/api/v1/portability/imports` | `platform.manage` |
| `GET` | `/api/v1/portability/imports/{id}` | `platform.manage` |
| `POST` | `/api/v1/portability/imports/{id}/apply` | `platform.manage` |
| `DELETE` | `/api/v1/portability/imports/{id}` | `platform.manage` |

`GET /api/v1/portability/export/applications` exports only the caller's own
applications, unless the caller holds `system.admin`.

`GET /api/v1/portability/export/application/{id}` exports one application and
applies the same rule: only the application's owner, or a caller holding
`system.admin`, may export it. A caller who does not own it is refused with
`not_found`, which is the same answer as an id that names no application, so the
refusal does not confirm that the id is a real one.

Every export and every import is written to the audit stream.

## Security notes

- An export is a download. The configuration export is `system.admin` only, because
  it describes the shape of the platform.
- An application export follows the ownership rule that every other operation on
  an application follows. Holding `apps.read` is not the same as owning the
  application.
- An import never changes the running configuration. It produces a candidate and a
  difference report.
- A manifest that arrives through an import is held to exactly the rules a manifest
  placed in the catalogue by hand is held to.
- The catalogue directory the applied manifest is written to is the one the
  operator configured; it is never named by the imported document.

## What is not implemented

- Signed exports. There is no signature on a document, so a document's origin is
  not established. The import path is untrusted by design.
- Exporting application *data*. Only definitions travel.
- Merging a configuration automatically. The differences are reported; a human
  applies them.

## Verification

`host/test/portability.test.js` — 32 checks:

- the export carries only the named keys, and carries no credential, session,
  audit, state, log, or host path;
- a storage root travels without its path;
- a document of the wrong version or the wrong kind is refused;
- a configuration key that may not be applied is refused;
- the keys that decide where files come from are not importable;
- an invalid origin and an unknown log level are refused;
- an application whose manifest does not validate is not exported;
- an imported manifest whose image is named by a tag is refused;
- a document whose id does not match its manifest is refused;
- an import holds a candidate and leaves the catalogue untouched;
- applying an application candidate writes the manifest into the catalogue;
- applying the same candidate twice is refused;
- applying a configuration candidate reports the difference and does not change the
  running configuration;
- a candidate can be discarded.

Run it with:

```
node --test host/test/portability.test.js
```
