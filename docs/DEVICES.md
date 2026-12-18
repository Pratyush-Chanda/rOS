# Devices

Hardware device access with explicit policy (Stage 6).

A device is a piece of real host hardware: a serial port under `/dev`, a video
node, an entry under `/dev/snd`, a USB device. This document describes the
`host/devices.js` module: the inventory it keeps, the policy it enforces, the
API it exposes, and the limits of what it currently does.

## What the module does

The module keeps an **inventory** of the devices the host knows about, and
decides **who may use them**. Both halves are default deny: a device nobody
declared is not in the inventory, and a device in the inventory with no matching
approved policy cannot be used.

Nothing is granted implicitly. There is no "anybody may read `/dev/null`" rule
and no group-based shortcut. Access comes from a policy that names a device, a
subject, an access level, and the actions allowed, and that the owner of the
subject has approved.

## The inventory

The inventory has two sources.

**A scanner.** The scanner is injected into the service, so the module never
assumes anything about the host it runs on and the tests never touch the real
`/dev`. The scanner is either a function that returns the raw device entries or
an object with a `scan()` method. A raw entry looks like this:

```js
{ id: "tty-usb0", path: "/dev/ttyUSB0", kind: "serial", label: "USB serial port" }
```

An entry may also carry `symlink: true`, or `type: "symlink"`.

**Operator declarations.** An operator can declare a device by hand:

```js
service.declareDevice({ id: "printer0", path: "/dev/lp0", kind: "printer", actor: "admin" });
```

A declared device is validated at declaration time, so a device that could never
be granted cannot be put into the inventory in the first place.

The two sources are merged by id. A device that the scanner reports wins for its
path and kind; a declaration may add one the scanner did not find. The merged
inventory is sorted by id.

## Device paths

A device path is a host path, so it is validated the way a storage path is
(`host/storage.js`, `canonicalisePath`). The rules are:

- the path must be **absolute**;
- the path must sit **under an allowed device prefix** — `/dev` by default, and
  the prefix list is configurable per service;
- the path must contain **no `..` segment**;
- the path must contain **no control characters**;
- the path must contain **no backslash**.

A path that escapes the allowed prefix is refused, and so is a path that only
shares a prefix with it: `/devices/ttyUSB0` is not under `/dev`.

The path is treated as literal text. A percent-encoded sequence is not decoded,
because a decoded `..` would be a different string from the one that was
checked.

```js
canonicaliseDevicePath("/dev/ttyUSB0", ["/dev"]);  // { ok: true, path: "/dev/ttyUSB0" }
canonicaliseDevicePath("/dev/../etc/shadow", ["/dev"]); // { ok: false, reason: "path_traversal" }
canonicaliseDevicePath("/etc/passwd", ["/dev"]);     // { ok: false, reason: "path_not_allowed" }
```

### A request never names a host path

A request may only name a device **by its id**. The path comes from the
inventory, which is the operator's and the scanner's business, not the
caller's.

The access route refuses a body that carries a `path` field outright
(`path_not_allowed`) rather than quietly ignoring it, so a client that believes
it can name a path gets a clear refusal instead of a silent surprise.

### Symlinks are refused

A device entry that is a symlink is recorded as such (`symlink: true`) and is
never granted. A link could point anywhere, so it is not a device. The service
notices a symlink two ways: the scanner reports it, and the service checks the
path with `lstat` when the path exists.

A symlinked device cannot even have a policy raised against it: `createPolicy`
returns `symlink_not_allowed`.

## Policies

A policy names four things:

| Field | Meaning |
| --- | --- |
| `deviceId` | the device, by id. Matched against `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`. |
| `subject` | who the policy is about: `{ type: "user" \| "app", id }`. |
| `mode` | the access level: `read-only` or `read-write`. |
| `actions` | the actions allowed: `read`, `write`. |

A policy that asks for `write` must carry the `read-write` mode. A `read-only`
policy can only ever allow `read`.

A policy for a device that is not in the inventory is refused with
`unknown_device`. A policy for a device whose path is invalid or symlinked is
refused with that reason.

## Two layers of authorisation

Access is decided in two layers, and both must pass.

**Layer one — the policy list.** Does a policy name this device, this subject,
and this action, at a level that permits it? If no policy matches, the request
is refused with `no_policy`.

**Layer two — the per-subject decision.** The owner of the subject records a
decision against the device: `approved`, `denied`, or `pending`. This decision
is stored separately from the policy list, under the key
`<deviceId>::<subjectType>:<subjectId>`.

**A pending decision is not an approval.** A new policy starts pending, and a
request with no decision at all is also pending. Both are refused with
`decision_pending`. A denied decision is refused with `decision_denied`.

The two layers are separate on purpose. The policy list says what *could* be
allowed; the decision says whether it *is* allowed, and only the subject's
owner can say that.

## Ownership

The owner of a subject is:

- a **user** subject: the user themselves;
- an **app** subject: the owner of the application, taken from the application
  identity registry.

A user may review, approve, deny, and revoke **their own** device policies. An
administrator may **see** all of them, may deny one, and may revoke one —
revoking only ever takes access away. An administrator does **not** approve a
policy on somebody else's behalf: an approval is the owner's own decision, and
an administrator raising a request for a user leaves that request pending until
the user approves it.

A policy request for a subject the requester does not own is refused with
`not_owner`, unless the requester is an administrator.

## Visibility

| View | A user sees | An administrator sees |
| --- | --- | --- |
| `listPolicies` | the policies of their own subjects, including the applications they own | every policy |
| `getPolicy` | their own policies only | every policy |
| `history` | the revocations of their own subjects | every revocation |

## Revocation and the bounded history

Revoking a policy withdraws the decision it carried: the decision goes back to
pending, so a new request has to be approved again. A revoked policy is never
granted, so an access request after a revocation is refused with `no_policy`.

Every revocation is written to a bounded history in the state file, newest
last. The history keeps the last 100 entries by default (`historyLimit`), and
the oldest entries are dropped when the limit is passed. Each entry records the
policy id, the device id, the subject, the mode, the actions, the decision the
policy carried when it was revoked, the time, who revoked it, and the reason.

## Refusal reasons

| Reason | Meaning |
| --- | --- |
| `invalid_device_id` | the device id is not a plain name. |
| `invalid_subject` | the subject is not a well-formed user or application subject. |
| `invalid_action` | the action is not `read` or `write`. |
| `invalid_actions` | the policy names an action that does not exist. |
| `invalid_mode` | the mode is not one of the two levels, or `write` was asked for in read-only mode. |
| `invalid_policy_id` | the policy id is missing or not a string. |
| `invalid_decision` | the decision is not `approved` or `denied`. |
| `invalid_path` | the path has control characters or a backslash, or is empty. |
| `relative_path` | the path is not absolute. |
| `path_traversal` | the path contains a `..` segment. |
| `path_too_deep` | the path has too many segments. |
| `path_not_allowed` | the path escapes the allowed prefix, or a request carried a path. |
| `symlink_not_allowed` | the device is a symlink. |
| `unknown_device` | the device is not in the inventory. |
| `unknown_app` | the application subject is not registered. |
| `not_found` | there is no policy with that id. |
| `not_owner` | the requester does not own the subject. |
| `already_revoked` | the policy was revoked already. |
| `no_policy` | no policy matches this device, subject, and action. |
| `mode_not_allowed` | the action needs the `read-write` level and the policy is read-only. |
| `action_not_allowed` | the policy does not list the action. |
| `decision_pending` | the owner has not decided, or the decision is pending. |
| `decision_denied` | the owner denied the request. |
| `too_many_policies` | the policy list is at its limit. |

## The API

Every route needs the `devices.manage` permission. A handler returns
`{ status, body }` through the shared `json` helper.

The only host paths a response carries are the device paths of the inventory,
and each of them is under the allowed device prefix (`/dev` by default). A
caller cannot put an arbitrary path into a response: the access route takes a
device id, and the path it reports comes from the inventory.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/devices` | the inventory |
| `POST` | `/api/v1/devices` | declare a device |
| `GET` | `/api/v1/devices/policies` | the policies the caller may see |
| `POST` | `/api/v1/devices/policies` | raise a policy request |
| `POST` | `/api/v1/devices/policies/{id}/decision` | record `approved` or `denied` |
| `DELETE` | `/api/v1/devices/policies/{id}` | revoke a policy |
| `POST` | `/api/v1/devices/access` | ask whether an access is allowed |
| `GET` | `/api/v1/devices/history` | the bounded revocation history |

The access route takes `deviceId`, `action`, and optionally a `subject`. The
subject defaults to the signed-in user. A user may only ask about their own
subjects; an administrator may ask about any.

## Persistence

The policies, the decisions, the declared devices, and the revocation history
live in `<stateDir>/devices.json`.

The file is written to a temporary file in the same directory and renamed over
the state file, so a reader never sees a half-written file. It is created with
mode `0600`, and the directory with mode `0700`. The `now` clock is injected,
so the timestamps in the tests are fixed.

## Security notes and limits

- **Default deny.** No policy, no access. A pending decision, no access.
- **The path is never taken from a request.** It comes from the inventory, and
  it is validated again at the point of use.
- **A symlink is never granted.**
- **An administrator cannot approve on a user's behalf.** Approval stays with
  the owner of the subject.
- **The module does not open devices.** It decides whether an access should be
  allowed and records the decision; it does not itself open `/dev/ttyUSB0` or
  pass a file descriptor to an application runtime. The enforcement point that
  turns a decision into an open call is a later piece of work.
- **The module does not scan the host by itself.** Without an injected scanner
  it has an empty inventory, and with no devices there is nothing to grant.
- **A device id is not a path.** The id pattern keeps an id from naming
  anything outside the inventory.

## Tests

`host/test/devices.test.js` runs with the built-in test runner and needs no
npm dependencies:

```
node --test host/test/devices.test.js
```

The scanner is injected in every test, so the suite never touches the real
`/dev`.
