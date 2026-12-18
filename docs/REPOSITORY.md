# The application repository (Stage 6)

This document describes the third track of Stage 6: where application manifests come
from.

## The catalogue and the repository

The Stage 4 catalogue is a **local directory** of manifest files. The operator puts
a manifest in the directory and the catalogue knows about the application. This
track adds a layer on top of it: a set of **named sources**.

| Source kind | What it is |
| --- | --- |
| `local` | The operator's own catalogue directory. It has no URL. |
| `http` | A remote index that can be refreshed over HTTPS |

The repository layer does not weaken the manifest rules. It decides *where* a
manifest comes from; the manifest is still held to the rules of
`host/manifest.js`, including digest pinning for container images.

## The index format

```json
{
  "schemaVersion": 1,
  "entries": [
    { "id": "notes", "version": "1.0.0", "manifest": { …a full manifest… } }
  ]
}
```

Every embedded manifest is validated with the same `parseManifest` the local
catalogue uses, so a remote manifest is held to exactly the rules a local one is. A
manifest that names an image by a tag is refused: a tag is a name that can be
pointed at different content later, so a tag is not an identity.

The entry's own `id` is validated as well as the manifest's, because it is the
second name the remote host gives the manifest and it must not be usable as
anything other than a plain name. Two entries with the same manifest id are
refused (`duplicate_id`).

## Fetching an index

The request that fetches a remote index:

- uses **HTTPS only**. A plain-http source would carry the index in the clear; a
  `file:` or `data:` source is not a remote host at all. Both are refused.
- sends **no credentials and no cookies**.
- **does not follow a redirect**. A 3xx answer is refused (`redirect_refused`)
  rather than chased, so a source cannot bounce the service to another host or to
  another scheme.
- refuses an answer whose content type is not `application/json`.
- refuses an index larger than 5 MiB, whether the size is declared in the
  `Content-Length` header or measured from the body.

The scheme is checked again at the point the URL is used, not only when the source
was added.

### The source must name a public host

The service runs on the host. A source that pointed at a loopback address, a
private address, or a link-local address would let a caller use the service to
reach something on the host that the browser cannot reach. The cloud metadata
address `169.254.169.254` is a link-local address and is refused with it.

A source is checked against this rule in two places:

- **When the source is added.** The scheme must be HTTPS, and the host must be
  either an address literal that is public or a name that can only mean a public
  host. A source that names a private address is refused with
  `address_not_public`; a source that names a local-only name — `localhost`,
  `*.localdomain`, `*.local`, `*.internal`, `*.intranet`, `*.home.arpa`, `*.lan`,
  or a name with no dot at all — is refused with `host_not_public`.
- **Before every fetch.** The host name is resolved and every address it
  resolves to must be public. A name that resolves to a private address is
  refused with `address_not_public`, and a name that does not resolve is refused
  with `host_unresolved`.

The request itself is made with `node:https` and a `lookup` that checks the
address **as it is used**. This closes the gap between checking a name and
connecting to it: a name that resolved to a public address when it was checked
and to a private one when the connection was made — a rebinding answer — is
refused at the connection rather than connected to.

The rules are exported as `isPublicAddress`, `isPublicIpv4`, `isPublicIpv6`, and
`isPublicHostname` so they can be checked directly.

## What a refresh may touch

A refresh writes the manifests of a validated index into the catalogue directory.
The rule that governs this is narrow on purpose:

> A refresh may add a manifest that is not there, and may replace or remove a
> manifest **that this service wrote**. It may not touch a manifest the operator
> placed in the catalogue by hand.

The service records which manifests it wrote and which source each one came from
in `<stateDir>/repository.json`. That record is what makes the distinction
possible.

- A manifest the operator placed by hand is left exactly as it is, even when the
  remote index carries the same id at a different version.
- A manifest this service wrote is rewritten only when its content actually
  changed, so an unchanged index does not churn the directory.
- A manifest this service wrote that the index no longer carries is removed — but
  only while it is **unchanged**. If the operator has edited the file, it is left
  alone and the claim on it is dropped.
- Removing a source removes the manifests that source wrote, and nothing else.

## The API

| Method | Path | Permission |
| --- | --- | --- |
| `GET` | `/api/v1/repository/sources` | `repository.manage` |
| `POST` | `/api/v1/repository/sources` | `repository.manage` |
| `DELETE` | `/api/v1/repository/sources/{id}` | `repository.manage` |
| `POST` | `/api/v1/repository/sources/{id}/refresh` | `repository.manage` |
| `GET` | `/api/v1/repository/entries` | `repository.manage` |
| `GET` | `/api/v1/repository/history` | `repository.manage` |

`POST /api/v1/repository/sources` takes `{ "id": "remote", "kind": "http",
"url": "https://example.test/index.json" }`.

The listing shows every catalogue entry with the source it came from. The history
is a bounded record (100 entries) of what each refresh added, updated, and removed.

## Security notes

- Everything that arrives from a remote source is untrusted and validated as such.
- A manifest id becomes a filename. It is validated against a plain-name rule
  before it is used as one.
- The fetch sends no credentials and does not follow redirects.
- A remote index cannot overrule a manifest that is already in place.
- The repository never installs anything. It writes manifests into the catalogue
  directory; installing is a separate, explicit step through the app manager.

## What is not implemented

- Signed indexes. There is no signature on an index, so its origin is not
  established. A manifest from a remote source is validated, not trusted.
- Version selection. A refresh installs the newest manifest the index offers for
  each id; there is no "install an older version from the repository".
- A mirror or a fallback source. A source that fails does not fall back to
  another.
- Private indexes. An index that needs authentication is not supported.

## Verification

`host/test/repository.test.js` — 46 checks:

- a well-formed index is accepted; a wrong schema version, entries that are not an
  array, a manifest whose image is named by a tag, an entry id that is not a plain
  name, and two entries with the same id are refused; text that is not JSON is
  refused;
- a local source is accepted; a source id that is not a plain name, an unknown
  kind, an http source that is not https, a `file:` source, a local source that
  carries a url, and the same source id twice are refused;
- a source can be removed, and removing one that is not there is refused;
- a valid index is written into the catalogue; the fetch sends no credentials and
  does not follow redirects; a redirect, an index that is not JSON, a manifest
  named by a tag, an answer that is not JSON, and an index that is too large are
  refused; refreshing a source that is not there is refused; the reason a refresh
  failed is recorded on the source;
- a manifest the operator placed by hand is left alone; a manifest the service
  wrote is replaced on a later refresh; a manifest the service wrote is removed
  when the index no longer carries it; a manifest the operator has edited is left
  alone and the claim on it is dropped; removing a source removes the manifests it
  wrote; an unchanged manifest is not rewritten;
- the listing shows the source each entry came from; the history records what a
  refresh did; a source's entry count is right; a local source refreshes without
  touching the network.

Run it with:

```
node --test host/test/repository.test.js
```
