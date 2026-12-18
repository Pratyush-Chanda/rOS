# Backups, restore, and storage snapshots (Stage 6)

This document describes the second track of Stage 6: copying the contents of a
storage root into a backup directory, and putting them back.

## What a backup is

A backup is a **directory** under the service's state directory:

```
<stateDir>/backups/<backup-id>/
    manifest.json      the list of what was copied, with checksums
    data/              the copied files, in their original layout
```

The backup directory is mode `0700`; the manifest and every copied file are mode
`0600`. A backup holds the user's data, so it is readable only by the service
account.

The backup id is a plain id (`/^[A-Za-z0-9._-]{1,64}$/`), so it cannot be used to
name a file outside the backup directory.

## The manifest

The manifest is the record of what was copied:

```json
{
  "version": 1,
  "rootId": "user",
  "createdAt": "2026-12-18T15:46:57.107Z",
  "files": [
    { "path": "notes.txt", "size": 5, "sha256": "…" },
    { "path": "link.txt", "skipped": "symlink" }
  ]
}
```

Every copied file is recorded with its size and its SHA-256. A symlink is recorded
as **skipped** and is never followed, in either direction: the backup does not
read through it, and the restore does not recreate it.

## The manifest is untrusted input

A backup directory can be edited by anyone who can reach the state directory, so
the manifest is validated as a whole **before anything is written**:

- Every path is canonicalised with the same rules the storage broker uses. A path
  that is absolute, that contains `..`, that contains a control character, or that
  contains a backslash is refused.
- One bad path refuses the **whole** restore. Not one file of it is written.
- The copy is read back and checked against the recorded checksum. A file whose
  contents do not match is refused with `checksum_mismatch`.

A restore also refuses to replace an existing file unless the caller asks for it
with `overwrite: true`. A read-only root refuses a restore outright, with the
broker's own reason (`root_read_only`).

## The API

| Method | Path | Permission |
| --- | --- | --- |
| `GET` | `/api/v1/backups` | `backups.manage` |
| `POST` | `/api/v1/backups` | `backups.manage` |
| `GET` | `/api/v1/backups/{id}` | `backups.manage` |
| `POST` | `/api/v1/backups/{id}/restore` | `backups.manage` |
| `POST` | `/api/v1/backups/{id}/verify` | `backups.manage` |
| `DELETE` | `/api/v1/backups/{id}` | `backups.manage` |

`POST /api/v1/backups` takes `{ "rootId": "user" }`. `POST
/api/v1/backups/{id}/restore` takes an optional `{ "overwrite": true }`.

Every backup and every restore is written to the audit stream with the actor.

## Verification

`POST /api/v1/backups/{id}/verify` re-reads the backup's files and checks them
against the manifest. It reports whether the backup is valid, how many files were
checked, and what the problems are.

## Storage snapshots

The Stage 3 storage broker does not implement a snapshot mechanism: there is no
filesystem-level snapshot in this release. A backup is a **copy** made through the
broker, which is the same guarantee the rest of the storage layer gives — every
read and write goes through the broker, so the copy cannot escape its root.

## Security notes

- The copy is made through the broker, so a path that leaves the root cannot be
  written into the backup, and a symlink in the source is skipped rather than
  followed.
- The restore is validated in full before the first byte is written, so a refused
  restore leaves the root exactly as it was.
- The backup directory and its contents are owner-only.
- A backup id is a plain id and cannot escape the backup directory.

## What is not implemented

- Incremental backups. Every backup is a full copy.
- Compression or encryption of a backup. The directory's permissions are the
  protection.
- Scheduling a backup. The tasks track can run a `backup` action on an interval.
- Cross-machine transfer. The backups track does not move data anywhere.

## Verification

`host/test/backup.test.js` — 15 checks:

- a backup copies the contents of a root and records the file count, the byte
  count, and the manifest version;
- the backup directory is mode `0700` and the manifest and copied files are mode
  `0600`;
- a restore puts the file contents back, including in nested directories;
- a read-only root refuses a restore;
- an existing file is not replaced without `overwrite`, and is replaced with it;
- a tampered manifest that names `../escape.txt` refuses the whole restore and
  writes nothing;
- a tampered manifest that names an absolute path refuses the whole restore;
- a symlink in the source is skipped, recorded as `skipped: "symlink"`, and not
  restored;
- a modified backup file is detected by `verify`;
- the backup directory is removed by `DELETE`.

Run it with:

```
node --test host/test/backup.test.js
```
