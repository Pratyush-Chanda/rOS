# Updates and recovery

This document describes the update management and recovery tools of the rOS host
service. The implementation is `host/updates.js`; it is exercised by
`host/test/updates.test.js`.

The rules here are the enforcement boundary. Anything not enforced by the code is
listed under "Not implemented / limitations" rather than described as if it worked.

## What this module is for

The module answers two questions for the operator:

1. Is there a newer version of a component, and can it be installed safely?
2. If something went wrong, what recovery points exist, and can one of them be
   restored?

It is a control plane only. It never restarts the host, never runs a package
manager, and never executes a shell command. Applying an update means asking an
injected adapter — the application manager or the container runtime — to move the
component to a new pinned digest.

## The five rules

### 1. Applying an update is explicit, never automatic

There are two separate operations, and one does not imply the other.

- `check` asks the update source what is available, validates it, and **stages**
  the update. It does not apply anything.
- `apply` performs the staged update.

Nothing in this module calls `apply` on its own. A scheduled task or a background
timer may call `check`; the operator still has to call `apply`.

`apply` with nothing staged is refused with `nothing_staged`. An update that was
already applied is refused with `already_applied`, so a repeated request cannot
apply the same move twice.

### 2. A container image is named by a digest, never by a tag

An update descriptor looks like this:

```json
{
  "component": "notes",
  "kind": "oci",
  "currentVersion": "1.0.0",
  "targetVersion": "1.1.0",
  "image": "alpine@sha256:<64 hex characters>",
  "currentImage": "alpine@sha256:<64 hex characters>"
}
```

The image pattern is the one from `host/manifest.js`:

```
/^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[a-zA-Z0-9._-]+)?@sha256:[a-f0-9]{64}$/
```

A tag is a name that can be pointed at different content later, so a tag is not
an identity that can be pinned. An update that names an image by a tag is
**refused**, with the reason `image_not_pinned`. The image is never resolved and
never stored.

The refusal is whole-check. If one descriptor in the check result is refused, the
whole check is refused and nothing is staged: a source that produced one
descriptor the module could not validate is not trusted with the next one.

Other descriptor rules:

- `component` must match `/^[a-z0-9][a-z0-9._-]{0,63}$/`.
- `currentVersion` and `targetVersion` must match
  `/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/`.
- `kind` is `platform` (the default) or `oci`. An `oci` update must carry an
  `image`.
- `currentImage` is optional, but when present it must be pinned by digest too.

### 3. A staged update remembers where it came from

The staged update records the current version *and* the current image alongside
the target version and the target image:

```json
{
  "component": "notes",
  "kind": "oci",
  "currentVersion": "1.0.0",
  "currentImage": "alpine@sha256:<old>",
  "targetVersion": "1.1.0",
  "targetImage": "alpine@sha256:<new>",
  "stagedAt": "2026-12-18T00:00:00.000Z",
  "appliedAt": null,
  "status": "staged"
}
```

`status` moves through `staged` → `applied` → `rolled_back`.

### 4. Rollback returns to the same digest, not just the same version

`rollback` moves the component back to the staged record's `currentVersion` and
`currentImage`, so it returns to the exact pinned digest that was running, not
merely to a version number that could resolve to different content later.

- A rollback with nothing staged, or with an update that was staged but never
  applied, is refused with `nothing_to_rollback`.
- A rollback of a container update whose previous image was not recorded is
  refused with `no_previous_image`.
- The rollback goes through the same injected adapter, with `rollback: true`, so
  the runtime treats it as the same kind of move.

The rollback is journalled like any other state change.

### 5. A recovery point id is a name, not a path

Recovery points are the backups the backup service made. They are **injected**
into this module — `recovery.list()` and `recovery.restore(id, { actor })` — so
that there is no dependency cycle between the backup service and this one.

Every recovery point id is matched against the same pattern the backup service
uses for a backup id:

```
/^[A-Za-z0-9._-]{1,64}$/
```

An id that does not match is refused with `invalid_recovery_point_id` before it
is used anywhere. An id that matches but names no recovery point is refused with
`recovery_point_not_found`. A recovery point whose own id is not a plain id is
not reported by `recoveryPoints()` at all, so it is never offered as something
that can be restored.

## The injected seams

The module has three injection points. None of them has a hard dependency on a
real service, and none of them touches the network in the tests.

| Injection point | Contract | Why |
| --- | --- | --- |
| `checkImpl({ actor })` | Returns an array of update descriptors, or `{ updates: [...] }` | The update source is remote input; the tests must never touch the network |
| `adapter.apply({ component, version, image, actor, rollback })` | Returns `{ ok: true, image?, digest? }` or `{ ok: false, reason }` | Applying a move is the application manager's or the runtime's job, not this module's |
| `recovery.list()` / `recovery.restore(id, { actor })` | A list of `{ id, createdAt?, rootId?, fileCount?, byteCount? }` and a restore result | The recovery points are the backup service's; injecting them avoids a cycle |

`now` is injected as well, so the journal timestamps are deterministic in the
tests. Every journal entry records the actor (`"system"` when no actor was
supplied) and the timestamp.

## The state file

The staged update, the known component versions, and the journal live in:

```
<stateDir>/updates.json
```

Its shape is:

```json
{
  "version": 1,
  "components": {
    "notes": { "version": "1.1.0", "image": "alpine@sha256:<new>" }
  },
  "staged": { "...": "as above" },
  "lastCheckedAt": "2026-12-18T00:00:00.000Z",
  "journal": [
    {
      "at": "2026-12-18T00:00:00.000Z",
      "actor": "alice",
      "action": "update.apply",
      "component": "notes",
      "from": "1.0.0",
      "to": "1.1.0",
      "reason": "applied"
    }
  ]
}
```

The file is written atomically: the new content goes to a temporary file in the
same directory with mode `0600`, and is then renamed over the old file. A rename
within one directory is atomic on POSIX, so a crash during the write cannot leave
a half-written state file behind. The file itself is mode `0600` and the state
directory is mode `0700`.

A state file that is not valid JSON is treated as an empty state, and the
condition is reported to the logger.

The journal is bounded at 200 entries; the oldest entry is dropped when the
limit is reached.

## The API this module supports

Every route requires the `updates.manage` permission. The permission already
exists in the vocabulary in `host/policy.js`. There is no route without a
declared permission, so the default is deny.

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/updates` | The known component versions, the staged update, and the time of the last check |
| `GET` | `/api/v1/updates/journal` | The journal, oldest first |
| `POST` | `/api/v1/updates/check` | Ask the source what is available and stage it |
| `POST` | `/api/v1/updates/apply` | Apply the staged update through the adapter |
| `POST` | `/api/v1/updates/rollback` | Roll the staged update back to the previous version and digest |
| `GET` | `/api/v1/updates/recovery` | The recovery points that exist |
| `POST` | `/api/v1/updates/recovery/{id}/restore` | Restore from a chosen recovery point |

The service methods behind them are:

| Operation | Result |
| --- | --- |
| `check({ actor })` | `{ ok: true, available, staged }` or `{ ok: false, reason, detail }` |
| `apply({ actor })` | `{ ok: true, applied }` or `{ ok: false, reason }` |
| `rollback({ actor })` | `{ ok: true, rolledBack }` or `{ ok: false, reason }` |
| `recoveryPoints()` | An array of `{ id, createdAt, rootId, fileCount, byteCount }` |
| `restoreRecoveryPoint(id, { actor })` | `{ ok: true, restored }` or `{ ok: false, reason }` |
| `status()` | `{ components, staged, lastCheckedAt }` |
| `journal()` | The journal entries |

No response carries an absolute host path.

### Refusal reasons

| Reason | HTTP status | Meaning |
| --- | --- | --- |
| `invalid_update` | 400 | The descriptor is not an object, or its kind is unknown |
| `invalid_component` | 400 | The component id does not match the component pattern |
| `invalid_version` | 400 | A version does not match the version pattern |
| `image_not_pinned` | 400 | An image is named by a tag, or is missing from an `oci` update |
| `check_unavailable` | 503 | No update source is configured |
| `check_failed` | 503 | The update source failed or answered with something unusable |
| `nothing_staged` | 409 | There is no staged update to apply |
| `already_applied` | 409 | The staged update has already been applied |
| `nothing_to_rollback` | 409 | There is nothing staged, or the staged update was never applied |
| `no_previous_image` | 409 | The previous image of a container update was not recorded |
| `apply_unavailable` | 503 | No apply adapter is configured |
| `apply_failed` | 500 | The adapter refused or failed the move |
| `invalid_recovery_point_id` | 400 | The recovery point id is not a plain id |
| `recovery_point_not_found` | 404 | No recovery point has that id |
| `recovery_unavailable` | 503 | No recovery source is configured |
| `recovery_failed` | 500 | The recovery source refused or failed the restore |
| `write_failed` | 500 | The state file could not be written |

## Not implemented / limitations

The following are **not** implemented in this track. They are listed so that
nothing in this document is read as a promise the code does not keep.

- **No host restart.** The module has no restart capability and no process
  management of any kind. A component that needs a restart to pick up a new
  version is the runtime's business, not this module's.
- **No package manager.** No `apt`, no `dnf`, no `npm`, no shell command is run,
  anywhere. An update is a move of a component to a pinned digest through the
  injected adapter.
- **No signature checking of the update source.** The source is trusted to the
  extent that the operator configured it, and the digest pinning is the only
  content-identity guarantee. There is no signature, no signed manifest, and no
  key management here.
- **No update scheduling.** There is no timer, no cron entry, and no automatic
  apply. A caller may call `check` on a schedule; the operator still calls
  `apply`.
- **No delta or partial update.** A move is a move of the whole component to a
  new pinned digest. There is no patch application and no in-place file editing.
- **No rollback of the platform itself.** `rollback` moves a *component* back to
  the version it was on before the staged update. Restoring the whole platform
  from a recovery point is what the recovery restore does, and it goes through
  the injected recovery source, not through the adapter.
- **One staged update at a time.** A check stages the first update in the
  source's list that is newer than the running version. Updates for several
  components are applied one after another, not as a batch, and there is no
  transactional multi-component update.
- **No update window, maintenance mode, or rollout.** A component is moved when
  `apply` is called. There is no canary, no percentage rollout, and no
  automatic fallback if the moved component fails afterwards.
- **The journal is not the audit stream.** The journal is this module's own
  record inside `updates.json`. The host service's append-only audit stream is a
  separate file, and the routes record their decisions there only when the
  service is wired with an audit stream.
- **The state file is not locked against concurrent writers.** The atomic write
  protects against a partial file, not against two writers racing. The host
  service is a single process.
- **No verification that the target digest is pullable.** The module asks the
  adapter to move to a digest; whether the digest can actually be fetched is the
  runtime's problem, and a failure comes back as the adapter's reason.
