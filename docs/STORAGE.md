# rOS storage model

## 1. Current storage model

The current repository contains two different concepts that must not be confused:

1. **Browser memory stores:** `ros.fs` and `ros.memfs` are JavaScript objects held in the current page. They do not access host paths and are not durable host filesystems.
2. **`.rdi` diskette archives:** `diskman.js` creates or imports an archive file. The archive contains user configuration and home-folder content. When loaded, its entries are exposed to the prototype's in-memory user/filesystem structures.

The existing `.rdi` workflow is useful as a portable user-data experiment, but it is not a block-device driver, filesystem mount, or host volume manager.

## 2. Encrypted `.rdi` wrapper

The current `crypto.js` implements the following encrypted wrapper:

| Field | Current value |
| --- | --- |
| Magic | `RDI1` |
| Salt | 16 cryptographically random bytes |
| IV | 12 cryptographically random bytes |
| Key derivation | PBKDF2 with SHA-256, 210,000 iterations |
| Encryption | AES-GCM, 256-bit key |

The encoded file is the magic, salt, IV, and AES-GCM ciphertext/tag. Wrong passwords or modified ciphertext cause decryption to fail.

The archive contents and extraction rules still require validation and resource limits. Encryption is not a substitute for safe archive handling.

### 2.1 Format versioning

`RDI1` identifies format version 1 of the encrypted wrapper. The bytes after the
magic are fixed: a 16-byte salt, a 12-byte IV, then AES-GCM ciphertext with its
authentication tag.

Rules for future versions:

- A new wrapper version gets a new four-byte magic (`RDI2`, `RDI3`, …). The
  magic is the only version selector; the version is never encoded elsewhere.
- The loader must dispatch on the magic and must reject an unknown magic
  instead of guessing a layout.
- A new version may read older files, but an older version must not silently
  read a newer file.
- Changing key derivation, cipher, salt/IV length, or the field order is a new
  version, not a silent change to `RDI1`.
- The plaintext payload is the packed archive, so archive format changes are
  independent of the wrapper version.

An unencrypted `.rdi` is a plain ZIP archive with no wrapper and no magic; the
loader distinguishes the two by checking for the `RDI1` magic.

## 2.2 In-memory path and file representation

The prototype uses one representation for archive and in-memory files:

- A path is a string with `/` separators, relative to the diskette root, with no
  leading slash, no `.` or `..` components, and no reserved object-property
  names such as `__proto__` or `constructor`.
- A file's content is a `Uint8Array`. An empty file is a zero-length
  `Uint8Array`, not a missing entry.
- Directories are not stored as entries. They exist only as the path prefixes of
  the files inside them.

The related stores and their relationship:

| Store | Shape | Lifetime | Exported to `.rdi` |
| --- | --- | --- | --- |
| `ros.fs.files` | Flat map of archive path to `Uint8Array` | Until the page is reloaded or a new diskette is mounted | Not currently — the prototype writes a diskette only when it is created |
| `ros.user.config` | The same flat map, kept as the mounted archive | Same as `ros.fs` | Not currently |
| `ros.user.home` | Nested tree of the same content, grouped by the known home folders | Same as `ros.fs` | Not currently |
| `ros.memfs` | Named maps of temporary files | Until unmounted or the page is reloaded | No, and never intended to |

Mounting a diskette replaces `ros.fs.files` wholesale so that no stale entry
from a previously mounted diskette survives. `ros.memfs` is deliberately
separate: it is scratch space and is never written into an exported diskette.
Browser-origin storage such as IndexedDB or OPFS is not used by the current
prototype and is not a backup of any of these stores.

Known gap: there is no "save" or "export" action for a mounted session. The
current `.rdi` workflow writes a diskette once, during creation, so changes
made after mounting exist only in page memory and are lost on reload. A
re-export path is required before the diskette workflow can be called complete.

### 2.3 Filesystem operation semantics

`ros.fs` (`initrd/init/modules/fs.js`) exposes a small, flat, in-memory API. Its
behaviour is fixed as follows:

| Operation | Behaviour |
| --- | --- |
| `write(path, content)` | Creates or replaces the entry at `path` and returns `content`. A second write to the same path overwrites the first; there is no duplicate-name error at this layer. The path must be a non-empty string, but the path itself is not validated here — path rules are enforced at the archive-import boundary. |
| `read(path)` | Returns the stored content, or `null` when the path is absent. A stored empty file returns a zero-length `Uint8Array`, which is distinct from `null`. |
| `exists(path)` | Own-property check against the file map; returns `false` for inherited names such as `toString`. |
| `delete(path)` | Removes the entry and returns `true` if it existed, `false` otherwise. Deleting a missing path is not an error. |
| `replaceAll(source)` | Replaces the whole map at once, keeping the same null prototype so that `__proto__` cannot be set. Used when a diskette is mounted so no stale entry survives. |
| `list()` | Returns the flat list of stored paths. Directories are implied by path prefixes; there is no directory object and no directory listing operation. |

Consequences worth knowing:

- Content is stored as given. Callers are expected to pass a `Uint8Array`; the
  filesystem layer does not coerce or validate binary content.
- There is no create/update distinction: `write` is both.
- There is no directory entity. A path such as `Documents/notes.txt` implies a
  `Documents` prefix; nothing can be stored at the directory path itself.
- Edge cases behave predictably: missing files read as `null`, empty files
  remain present, binary content is preserved byte-for-byte, and duplicate
  names in an imported archive are rejected before they reach this layer
  (see the archive rules in `docs/SECURITY.md`).

### 2.4 Diskette import expectations

A mounted diskette is a ZIP (optionally wrapped in the `RDI1` encrypted
container) with these expectations:

| Entry | Expectation |
| --- | --- |
| `user.ini` | Required at the archive root. A missing entry is rejected ("Missing user.ini — invalid rDiskette"). It must contain a `username` value. |
| `Desktop/.home.ini` | Optional. Missing, malformed, or out-of-range values fall back to defaults (`iconSize` `medium`, trash/home/documents icons shown). |
| `System/wallpaper.*` | Optional. A wallpaper reference is only honoured when it matches the allowed filename pattern and the entry is actually present. |
| Any other path | Accepted and preserved. Unexpected paths are kept in `ros.fs` and `ros.user.config`; only paths under the known home folders appear in the desktop file browser, so an unexpected path is retained but not displayed. |

Rejected at import time: absolute paths, `..` traversal, reserved
object-property path components (`__proto__`, `prototype`, `constructor`),
duplicate entry paths, unsupported entry types, and archives that exceed the
size, entry-count, or path-depth limits.

The username is validated as 1–64 characters with no control characters.
Characters that look like markup are allowed but are stored as plain text and
rendered with `textContent`; they are never inserted into the page as HTML.

## 3. Host storage broker (Stage 3, implemented)

The host service (`host/`) exposes configured storage roots rather than the entire host
filesystem. The broker is implemented in `host/storage.js`, the grant model in
`host/grants.js`, and the application identity registry in `host/appidentity.js`.

### 3.1 Configured roots and ownership

Roots are declared in the service configuration and are the only places the broker will
look. Each root has a kind:

| Kind | Meaning | Who may use it |
| --- | --- | --- |
| `system` | Host-managed configuration | Read and list only, for any granted subject; never writable. Only an administrator may hand out a grant over it |
| `user` | User-private files | The user named in the root's `owner`, and the applications that user owns |
| `app` | Per-application persistent data | Only the application named in the root's `owner` |

A root without an explicit `kind` is treated as `system`, and a `system` root is always
read-only. `user` and `app` roots require an `owner`. This keeps application data,
user-private files, and system configuration apart by construction: a grant for one
kind never reaches another.

An application acts on behalf of the user that owns it, so an application owned by
`admin` may use a `user` root whose owner is `admin`. It never reaches another user's
root, and a user never reaches an application's private root directly.

Example configuration:

```json
{
  "storageRoots": [
    { "id": "system", "path": "/srv/ros/config", "kind": "system" },
    { "id": "documents", "path": "/srv/ros/users/admin", "kind": "user", "owner": "admin" },
    { "id": "notes-app", "path": "/srv/ros/apps/notes", "kind": "app", "owner": "notes" }
  ]
}
```

### 3.2 Grants

A grant says that a subject (a user or a registered application) may perform actions
(`read`, `write`, `list`) on a path inside a root. Nothing is granted by default: a
storage request needs both the route permission and an active grant.

- `object.path` empty means the whole root; otherwise it is a relative path prefix, and
  the grant covers that path and everything below it.
- `mode` is `read-only` or `read-write`. A `write` action requires `read-write`, and a
  read-write grant is refused for a read-only root.
- Revoked grants are kept with a `revokedAt` timestamp so the history stays reviewable.

The scope is matched against the **canonical** request path — the same string the
broker opens — so a request for `./notes.txt` is judged by `notes.txt` and not by the
text the client happened to send.

Who may issue a grant matters as much as what the grant says. An administrator may
grant over any root. Anyone else may grant only over a root they own, and only to
themselves or to an application they own. A grant over somebody else's root is
refused, and a `system` root is reserved for administrators. Without this rule the
`grants.write` permission would be enough to reach host-managed configuration by
self-granting.

Grants are stored in `<stateDir>/grants.json` with mode `0600`. Creating and revoking a
grant is written to the audit stream, and a denied storage operation is recorded with
its reason.

### 3.3 Application identity

An application acts on the host only when its identity is registered. The registry
(`<stateDir>/apps.json`) holds the application id and its owner, and is managed through
`GET` and `POST /api/v1/app-identities`. A request may declare
`x-ros-app-id`; the header is honoured only for an application that is registered and
owned by the signed-in user. A declared identity that is unknown or owned by somebody
else makes the request fail (`403`, reason `unknown_app` or `app_not_owned`) instead
of falling back to the user's own grants — a silent fallback would let an application
inherit the user's grants by misdeclaring itself.

The full application manager — manifests, catalogue, install state, lifecycle — is
implemented in Stage 4 and owns `/api/v1/apps`. The identity registry exists because
grants need something to point at, so it lives at `/api/v1/app-identities` and leaves
the catalogue path free.

### 3.4 Application grants (Stage 4)

The application manager creates the grants behind an approved permission request
through the same grant store, so an application has no privileged path into storage.
A request in a manifest names a root, a path prefix, and an access level. The access
level decides the actions:

| Access | Actions | Mode |
| --- | --- | --- |
| `read-only` | `read`, `list` | `read-only` |
| `read-write` | `read`, `list`, `write` | `read-write` |

The request key is `storage:<root>:<path>:<access>`. The access level is part of the
key on purpose: a manifest that asks for more access than before produces a *new*
pending request rather than inheriting the old decision, and the grant behind the
replaced request is revoked.

A request that names a `system` root, a root the owner does not own, an unknown root,
or asks for write access to a read-only root is refused at install time. See
`docs/MANIFEST.md` for the full list of reasons.

### 3.5 Grants as container mounts (Stage 5)

When the container runtime is enabled, an application's storage grants are
translated into bind mounts. The translation happens in the container adapter,
which reads the grant store directly and never asks the manifest for a path.

| Grant | Mount |
| --- | --- |
| `read-only` | `--mount "type=bind","source=<root>/<path>","target=/mnt/ros/<root>/<path>","ro"` |
| `read-write` | the same mount with the access field omitted, which is the engine's read-write default |

- The host path is resolved through the storage broker, so the grant's own
  canonicalisation rules apply. A path that cannot be resolved safely is
  refused rather than mounted.
- A `system` root is refused (`system_root_not_mountable`): the platform does
  not hand system files to an application.
- The mount set is re-read on every start. If a grant was revoked since the
  container was created, the container is removed and recreated with the new
  mount set, so a revoked grant takes effect before the application runs
  again.
- **Each field of each mount argument is quoted.** The engine's mount grammar
  is comma-separated `key=value` fields with the last value of a repeated key
  winning, so an unquoted comma inside a path would be read as a separator and
  could carry a second `source` field. This was reproduced against a live
  engine: a host path containing `,source=/etc` mounted the host's `/etc`
  instead of the granted directory. A path that cannot be represented
  unambiguously — one containing a double quote, a comma, or a control
  character — is refused with `unsupported_mount_path`. Storage canonicalisation
  permits such characters in a path segment, so the refusal is a runtime
  decision.
- The adapter reads the engine's inspect output back and checks that every
  requested mount is present with the requested access mode **and the requested
  host source**, and that the container has no mount that was not requested — an
  image that declares a `VOLUME` produces one of these. A mount that is
  missing, that is read-write when it should be read-only, that is bound to a
  different host path, or that was never asked for, fails the isolation check
  and the container is removed.
- Nothing else is mounted: the container root filesystem is read-only, and the
  only writable location is a small `noexec` tmpfs for scratch space.

## 4. Path safety

The host service must not authorise a path by checking a string prefix alone. It must safely resolve the requested path beneath an approved root and prevent traversal or symlink escape. The implementation should account for race conditions between checking and opening files.

Never let a browser request directly select an arbitrary host path. The browser should use stable storage IDs and relative paths scoped to those IDs.

The Stage 3 broker implements this as follows:

- **Canonicalisation.** A request path is split into segments. A `..` segment, an
  absolute path, a backslash, a control character, or a segment longer than 255 bytes
  is refused. Percent-encoded text is *not* decoded: `%2e%2e` is a literal directory
  name, not a traversal.
- **Containment.** The parent directory is resolved with `realpath` and must still be
  inside the real path of the root.
- **No symlink following.** A final component that is a symlink is refused outright, so
  a link cannot redirect a read, a write, or a delete. A symlinked directory in the
  middle of a path is refused as an escape.
- **Race resistance.** Files and directories are opened with `O_NOFOLLOW`, and the open
  descriptor is checked against the root afterwards, so a path swapped between the check
  and the operation is rejected rather than followed. Listings are taken through the
  open descriptor. Deletion unlinks by name, so the entry is compared by device and
  inode with the inspected file immediately before the unlink and the request is
  refused if it changed.
- **Bounded work.** Paths are limited to 32 segments, and reads are limited to 1 MiB.

On a platform without `/proc/self/fd`, a directory listing falls back to the validated
path and then re-checks that the path is still a directory, is not a symlink, and still
resolves inside the root.

## 5. Application data separation

The intended storage layout should distinguish at least:

- Host-managed system configuration.
- User-private files.
- Explicitly shared folders.
- Per-application persistent data.
- Temporary application data.
- Imported/exported backup and diskette archives.

An application should not get access to all user files just because it needs a persistent data directory.

The Stage 3 root kinds (`system`, `user`, `app`) implement the first, second, and
fourth of these. Shared folders and temporary application data are not implemented yet;
a shared folder would be a root of its own kind rather than a mode on a user root.

## 6. Persistence and backup

The current browser prototype does not provide a reliable host backup system. A future host implementation should define backup scope, consistency, encryption, retention, restore validation, and recovery testing separately.

Browser-origin storage such as IndexedDB or OPFS may be useful for local UI cache or browser-side state, but it must not be presented as a replacement for host storage or a verified backup.
