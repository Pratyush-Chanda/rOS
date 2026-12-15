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
