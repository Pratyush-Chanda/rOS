# Users, roles, and administration

This document describes the multi-user administration and role management of the rOS
host service. The implementation is `host/users.js`; it is exercised by
`host/test/users.test.js`.

The rules here are the enforcement boundary. Anything not enforced by the code is
listed under "Not implemented / limitations" rather than described as if it worked.

## Where the user records live

The host service has exactly one credential file:

```
<stateDir>/credentials.json
```

Its shape is:

```json
{
  "users": [
    {
      "name": "admin",
      "salt": "<hex>",
      "passwordHash": "<hex>",
      "permissions": ["host.info.read", "..."],
      "roles": ["admin"],
      "createdAt": "2026-12-18T00:00:00.000Z",
      "disabled": false
    }
  ]
}
```

This is the same file, and the same records, that the authentication path in
`host/auth.js` already reads at login. `host/users.js` reuses `readCredentials`,
`findUser`, `hashPassword`, and `verifyPassword` from that module rather than
implementing a second credential format. A change made through the user store is a
change the service sees at the next login.

The file is written with mode `0600` and the state directory with mode `0700`.
Passwords are hashed with scrypt (N=16384, r=8, p=1) through `hashPassword`; the
clear-text password is never written, returned, or logged. The salt and the hash are
never exposed through the public user view.

## Roles

A role is a named bundle of permissions from the policy vocabulary in
`host/policy.js`. There are three roles.

| Role id | Label | Permissions |
| --- | --- | --- |
| `admin` | Administrator | Every permission in the policy vocabulary |
| `operator` | Operator | `host.info.read`, `host.logs.read`, `storage.read`, `storage.list`, `storage.write`, `grants.read`, `apps.read`, `apps.manage`, `apps.launch`, `backups.manage`, `tasks.manage` |
| `user` | User | `host.info.read`, `storage.read`, `storage.list`, `storage.write`, `grants.read`, `apps.read`, `apps.launch` |

Notes on the shape of the roles:

- A role identifier matches `/^[a-z][a-z0-9_-]{0,31}$/`.
- Every permission a role names is a member of `PERMISSIONS` in `host/policy.js`.
  There is no permission outside that vocabulary.
- Neither `operator` nor `user` holds `users.manage` or `system.admin`, so neither
  can administer users or act as an administrator.
- `admin` holds `users.manage`, so only an administrator can reach the user
  management endpoints.

`ROLES` is a frozen array of `{ id, label, permissions }` objects. `describeRoles()`
returns the same information in the form an API response uses.

## How permissions are derived from roles

The permission list stored on a user record is the **union** of the permissions of
that user's roles. It is not an independently editable list.

- A user with no role has no permission. The default is deny.
- `setRoles` replaces the roles of a user and rewrites the stored permission list
  from the union of the new roles.
- `create` stores the union of the permissions of the roles the new user is given.

A record written by an older credentials file may not carry a `roles` array. For
those the role is inferred from the permissions that were stored, so a bootstrap
administrator from a pre-existing file is still recognised as the administrator.
Such a record keeps its stored permissions until its roles are set explicitly.

## The last administrator rule

The service refuses to leave itself without an administrator. The last
administrator can never be:

- **removed** — `remove` returns `{ ok: false, reason: "last_administrator" }`;
- **demoted** — `setRoles` that takes `admin` away from the only administrator
  returns the same refusal;
- **disabled** — `setDisabled(name, true)` on the only administrator returns the
  same refusal.

"Last administrator" means there is no other enabled administrator left once the
change is applied. A disabled administrator does not count, because a disabled
account cannot administer. Once a second administrator exists, the first one may be
removed, demoted, or disabled normally.

## The atomic credential write

The credentials file is replaced atomically. The new content is written to a
temporary file in the same directory, the temporary file is given mode `0600`, and
it is then renamed over the old file with `fs.renameSync`. A rename within one
directory is atomic on POSIX, so a crash or a kill during the write cannot leave a
half-written credentials file behind: a reader sees either the old file or the new
one. The temporary file is removed by the rename, so no partial file is left in the
state directory.

This follows the same pattern as the container runtime's record file in
`host/runtime-container.js`.

Unknown fields are preserved. When the file is rewritten:

- unknown fields on an existing user record survive;
- unknown top-level fields of the credentials file survive;
- fields this module owns — `name`, `salt`, `passwordHash`, `permissions`, `roles`,
  `createdAt`, `disabled` — are written from the managed values.

## The API this module supports

`host/users.js` is the state and rule layer. The routes that expose it are
registered on the host service under the `users.manage` permission. The operations
the module provides are:

| Operation | Result |
| --- | --- |
| `list()` | Array of `{ name, permissions, roles, createdAt, disabled }` |
| `get(name)` | One such record, or `null` |
| `create({ name, password, roles, actor })` | `{ ok: true, user }` or `{ ok: false, reason }` |
| `remove(name, { actor })` | `{ ok: true, removed: true, name }` or `{ ok: false, reason }` |
| `setRoles(name, roles, { actor })` | `{ ok: true, user }` or `{ ok: false, reason }` |
| `setDisabled(name, disabled, { actor })` | `{ ok: true, user }` or `{ ok: false, reason }` |
| `verify(name, password)` | Boolean |
| `changePassword(name, { currentPassword, newPassword, actor })` | `{ ok: true, user }` or `{ ok: false, reason }` |

The public user view never contains the salt, the hash, or the password. The
`actor` is recorded in the structured log for each administrative action; it is
never a password and never grants anything by itself.

### Refusal reasons

| Reason | Meaning |
| --- | --- |
| `invalid_name` | The name is empty or does not match `/^[a-z0-9][a-z0-9._-]{0,31}$/` |
| `invalid_password` | The password is shorter than 12 or longer than 256 characters |
| `unknown_role` | The role list is not a list of known role identifiers |
| `already_exists` | A user with that name is already present |
| `not_found` | There is no such user |
| `last_administrator` | The change would leave no enabled administrator |
| `wrong_password` | The current password given for a password change is not correct |

### Validation rules

- A user name must match `/^[a-z0-9][a-z0-9._-]{0,31}$/`: it starts with a letter
  or a digit, may then carry letters, digits, dots, dashes, and underscores, and is
  at most 32 characters long.
- A password must be between 12 and 256 characters long. The length is counted in
  characters, not bytes.
- A role list must be an array of known role identifiers. There is no implicit role
  and no wildcard.

## Not implemented / limitations

The following are **not** implemented in this track. They are listed so that nothing
in this document is read as a promise the code does not keep.

- **No password reset by email.** There is no mail path in the service. A password
  is changed only by somebody who knows the current password.
- **No multi-factor authentication.** Authentication is a single scrypt-hashed
  password per account. There is no second factor, no TOTP, and no hardware key.
- **No session revocation on disable in this track.** Disabling a user stops new
  logins immediately, because `verify` refuses a disabled account. It does not
  terminate the sessions the account already holds. A session keeps the permissions
  it was created with until it expires; there is no "sign out everywhere" action
  here.
- **No per-permission editing.** Permissions are the union of the roles. There is no
  way to add or drop a single permission without changing the roles.
- **No user groups, nesting, or inheritance.** A user holds a flat list of role
  identifiers. There is no role hierarchy and no group concept.
- **No audit stream entries for these operations.** The administrative actions are
  written to the structured log with the actor and the target. They are not written
  to the append-only audit stream that the request handlers use; that wiring is not
  part of this module.
- **No HTTP routes are added by this module.** `host/users.js` is the state and rule
  layer. The routes that expose it live in the host service and are gated by the
  `users.manage` permission; this module performs no authorisation of its own and
  must not be treated as the enforcement boundary for who may call it.
- **No locking of the credentials file.** The atomic write protects against a
  partial file, not against two writers racing. The host service is a single
  process; an external editor of the credentials file at the same moment as an
  administrative change can still lose one of the two writes.
- **No password history and no password expiry.** The previous hash is replaced.
- **The roles are fixed.** `ROLES` is a constant in the source. There is no
  configuration key and no endpoint that adds a role at runtime.
- **The administrator count is not audited beyond the refusal.** The rule is
  enforced at the moment of the change; the service does not keep a history of
  administrator changes.
