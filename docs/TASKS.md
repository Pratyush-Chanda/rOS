# Notifications, scheduled tasks, and service monitoring (Stage 6)

This document describes the fourth track of Stage 6: the things the platform does on
its own, on a schedule, and the messages it produces when something changes.

## The three pieces

| Piece | What it is |
| --- | --- |
| A **task** | Something the platform does on an interval: a health check, a backup, a repository refresh, an application health check |
| A **notification** | A short message for one user, saying what happened |
| The **monitor** | A poll of the applications' health that raises a notification when an application's state changes |

All three live in one state file, `<stateDir>/tasks.json`, written atomically
(temporary file and rename) with mode `0600`.

## A task names an action, never a command

This is the central rule of the track. A task does not carry a command, a shell
string, a path, or a URL. It carries the **name of an action** from a table that
this module defines:

```
health-check
backup
repository-refresh
app-health
```

A task that carries a `command`, `cmd`, `script`, `shell`, `args`, `argv`, or
`exec` field is refused outright. There is no code path that would read those
fields, so a stored task cannot become a shell command even if the state file is
edited.

The action decides what the task is allowed to reach:

| Action | What it reaches | What it may name |
| --- | --- | --- |
| `health-check` | nothing; it records that the platform answered | — |
| `backup` | the backup service | a storage root **id** that the platform knows about |
| `repository-refresh` | the repository service | a repository source id |
| `app-health` | the application manager | an application id |

A target is always an **id**. The service resolves the id against what it already
knows, so a task cannot name a host path.

## A task

| Field | Rule |
| --- | --- |
| `id` | `/^[a-z0-9][a-z0-9._-]{0,63}$/` |
| `owner` | The user the task belongs to |
| `action` | One of the four names above |
| `intervalMinutes` | A whole number, 1 to 10080 (one week) |
| `target` | An id, or nothing |

A task records its last run time, its last outcome (`ok` or `failed`), the last
error, the number of runs, and a **bounded run history** of 50 entries.

## Ownership

A task belongs to the user who created it. A user sees and runs their own tasks. An
administrator (`system.admin`) sees and runs every task. A user who tries to run,
change, or remove another user's task is refused with `not_owner`.

The routes declare `permission: "tasks.manage"`, and the service checks ownership
as well. The route permission alone is not the enforcement.

## Notifications

A notification is addressed to one user and carries a kind, a short message, an
optional object reference, a timestamp, and a read flag.

- The message is trimmed and capped at 500 characters. A notification is a line, not
  a channel for a file's contents.
- The list per user is capped at 100 entries; the oldest go first.
- A user reads **only their own** notifications. There is no route that returns
  another user's notifications.
- A notification id must be a plain id (`/^[A-Za-z0-9._-]{1,64}$/`), so it cannot be
  used to escape anything.

## Monitoring

The monitor polls the health of the registered applications and remembers the last
state it saw for each of them. A notification is raised when a state **changes**,
not on every poll: an application that is stopped stays stopped without producing a
message every minute.

An application that cannot be reached is reported as `unavailable`, which is itself
a change from a healthy state and so is reported.

## The loop

The runner is driven by an injected clock and an injected timer, so the tests are
deterministic and the module can be constructed without starting anything.
`start()` begins the loop and `stop()` ends it; **nothing runs until the operator
asks for it**. A failing task does not stop the next tick: the errors are caught at
the tick and logged.

## The API

| Method | Path | Permission |
| --- | --- | --- |
| `GET` | `/api/v1/tasks` | `tasks.manage` |
| `POST` | `/api/v1/tasks` | `tasks.manage` |
| `GET` | `/api/v1/tasks/{id}` | `tasks.manage` |
| `GET` | `/api/v1/tasks/{id}/history` | `tasks.manage` |
| `PATCH` | `/api/v1/tasks/{id}` | `tasks.manage` |
| `DELETE` | `/api/v1/tasks/{id}` | `tasks.manage` |
| `POST` | `/api/v1/tasks/{id}/run` | `tasks.manage` |
| `GET` | `/api/v1/notifications` | `host.info.read` |
| `DELETE` | `/api/v1/notifications/{id}` | `host.info.read` |
| `GET` | `/api/v1/monitor` | `host.info.read` |

The task routes are for the user's own tasks, filtered by ownership. The
notification routes are namespaced under the caller's own account.

## Security notes

- There is no endpoint that runs a command. The action table is the whole
  vocabulary of what a task can do.
- A task's target is always an id the platform resolves itself, never a path the
  caller supplies.
- A task cannot act on another user's resources: the actions run as the task's
  owner, and the ownership check happens before the action is looked up.
- A notification never carries a credential. The message is capped and the object
  reference is a plain string.

## What is not implemented

- A cron-syntax schedule. The interval is a whole number of minutes; a cron parser
  would be a second language to validate.
- Notifications over the network (email, webhooks). The notification list is read
  through the API.
- A per-task retry policy. A failed task keeps its failure in the history and
  raises a notification.

## Verification

`host/test/tasks.test.js` — 41 checks:

- an allow-listed action is accepted; an unknown action is refused;
- a task carrying a `command` or a `shell` field is refused;
- a bad task id, a non-integer interval, a zero interval, and an interval over the
  limit are refused;
- the same task id twice is refused;
- a backup task naming an unknown root is refused, and one naming a known root is
  accepted;
- a task runs and records its outcome, its run count, and its last run time;
- a task the caller does not own cannot be run, removed, or seen, and an
  administrator can;
- a disabled task does not run, and is not run by the due-task sweep;
- a failing task raises a notification for its owner;
- the run history is bounded at 50 entries;
- the due-task sweep runs a task once and not again before its interval;
- notifications are raised, are per user, and are not readable by another user;
- a notification with no message is refused, a long message is truncated, the list
  is bounded at 100;
- a notification can be dismissed, and a bad notification id is refused;
- the monitor raises a notification on a state change, not on an unchanged state,
  and reports an unreachable application as unavailable;
- the tasks and notifications survive a restart, and the state file is mode `0600`.

Run it with:

```
node --test host/test/tasks.test.js
```
