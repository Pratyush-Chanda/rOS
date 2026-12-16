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

## 3. Intended host storage broker

A future rOS host service should expose configured storage roots rather than the entire host filesystem.

Example policy (illustrative only):

| Application | Resource | Permission |
| --- | --- | --- |
| Media application | `/srv/media/movies` | Read-only |
| Media application | `/srv/media/series` | Read-only |
| File manager | `/srv/shared` | Read/write |
| Any ordinary application | `/etc` | Denied |
| Any ordinary application | Another user's home | Denied |

The paths above are examples, not default grants.

A grant should identify:
- The user or application receiving access.
- A configured storage root or managed volume.
- Permitted operations (list, read, create, update, delete).
- Whether access is read-only or read/write.
- Optional limits and expiry.
- The owner who approved the grant and the relevant audit record.

## 4. Path safety

The host service must not authorise a path by checking a string prefix alone. It must safely resolve the requested path beneath an approved root and prevent traversal or symlink escape. The implementation should account for race conditions between checking and opening files.

Never let a browser request directly select an arbitrary host path. The browser should use stable storage IDs and relative paths scoped to those IDs.

## 5. Application data separation

The intended storage layout should distinguish at least:

- Host-managed system configuration.
- User-private files.
- Explicitly shared folders.
- Per-application persistent data.
- Temporary application data.
- Imported/exported backup and diskette archives.

An application should not get access to all user files just because it needs a persistent data directory.

## 6. Persistence and backup

The current browser prototype does not provide a reliable host backup system. A future host implementation should define backup scope, consistency, encryption, retention, restore validation, and recovery testing separately.

Browser-origin storage such as IndexedDB or OPFS may be useful for local UI cache or browser-side state, but it must not be presented as a replacement for host storage or a verified backup.
