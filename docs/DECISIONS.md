# rOS design decisions

Records date, question, options considered, choice, and reason. One entry per decision. Stages 7-10 are new stages; nothing below is pre-decided except where PLAN.md or the autonomous-developer instructions already fix it.

## Decisions

### 2026-12-19 | Stage boundary placement | Stages 7-10 added as new stages after Stage 6
- Options: (a) extend existing stage files; (b) add new PLAN.md sections for Stages 7-10.
- Choice: (b) add new Stage 7-10 sections to PLAN.md.
- Reason: PLAN.md is the source of truth for implementation order; stages are sequential and each needs its own criteria, implementation record, and review record. No Docker/Podman/OCI work until Stage 0 gate passed (done) — container-adjacent Stage 9 translator work is code-only translation, not execution, so it is allowed.

### 2026-12-19 | Role set for Stage 7 | Three roles: owner, administrator, member
- Options: two roles (admin/member); three roles (owner/administrator/member); arbitrary role list.
- Choice: three roles: owner, administrator, member.
- Reason: The three-role capability matrix is explicit in the Stage 7 spec. "owner" is the bootstrap user (one per system, cannot be removed/demoted); "administrator" can manage users and system operations; "member" owns only their own apps/data.

### 2026-12-19 | Home root auto-creation | Auto-create a per-user storage root on user creation; migrate existing users/static roots
- Options: (a) auto-create only; (b) migrate only; (c) auto-create plus one-time migration of existing users/static roots.
- Choice: (c).
- Reason: Existing users created in Stage 6 lack home roots; a migration pass at startup/user-list time ensures they get one without data loss. Default-deny: a user with no root has no storage access until one exists.

### 2026-12-19 | Data handling on user removal | Preserve-by-default; removal refuses while data exists unless reassigned or explicitly deleted
- Options: (a) delete all data on removal; (b) preserve all data; (c) refuse unless admin chooses reassign/delete/preserve.
- Choice: (c).
- Reason: Default to deny destruction. User removal must not silently destroy data; the administrator explicitly picks reassign (to another owner), delete, or preserve, each recorded in audit.

### 2026-12-19 | Quota enforcement | Per-user quotas are limits, not guarantees; enforced at grant/install/write time
- Options: (a) hard reservation; (b) limit checked at operation time; (c) no enforcement (report only).
- Choice: (b).
- Reason: Hard reservations require a storage allocator that doesn't exist yet. Checking at operation time (write, install, container start) keeps default deny without over-allocating. Report current usage alongside the limit.

### 2026-12-19 | Shared spaces | Explicit grants over a shared root; membership is a grant, not implicit group membership
- Options: (a) implicit group/shared folder; (b) explicit grants over a shared storage root.
- Choice: (b).
- Reason: Grants are the established mechanism (Stage 3/6); reusing them keeps one audit stream and one permission vocabulary. A shared space is a storage root with grants to listed users.

### 2026-12-19 | User visibility boundary | A user sees own apps/grants/tasks/notifications/audit; administrators see all; no cross-user leakage
- Options: (a) filter in the frontend only; (b) filter at the host API per-caller; (c) both.
- Choice: (c).
- Reason: Frontend filtering is UX only; the host API must enforce per-caller visibility so a malicious frontend cannot read another user's records. Audit records name the caller.

### 2026-12-19 | Disabling a user | Stops the user's containers and revokes their sessions; data preserved
- Options: (a) stop containers only; (b) revoke sessions only; (c) stop containers + revoke sessions + disable sign-in, data preserved.
- Choice: (c).
- Reason: Disabling must be an immediate, complete lockdown of the user's runtime presence without destroying their data (consistent with removal preserving data by default).

### 2026-12-19 | Desktop login/user switching | New sign-in form in the Administration window; switching signs out the current session and starts a new one
- Options: (a) separate login page; (b) sign-in form in the existing Administration window.
- Choice: (b).
- Reason: The Administration window already hosts user management and signs in against /api/v1/session; extending it keeps one entry point and reuses the hostclient session lifecycle.

### 2026-12-19 | Role identifiers: code vs decision record | Code uses admin/operator/user; the Stage 7 decision record says owner/administrator/member
- Options: (a) rename code roles to owner/administrator/member; (b) keep admin/operator/user and record the mismatch.
- Choice: (b).
- Reason: PLAN.md's Stage 7 section documents the three implemented roles as administrator, operator, and user, and the Stage 6 code, tests, and permissions already use admin/operator/user. Renaming now would touch ROLES, permission unions, route handlers, and tests across the stage with no behavior change. The three-role matrix and default deny are preserved either way; authorization is by permission vocabulary, not role label. Treated as a known reconciliation gap for the maintainer.

### 2026-12-19 | Docs role labels match code | All role references in docs now say administrator/operator/user, matching the code

- Options: (a) leave PROGRESS.md 7.1 and similar status lines saying owner/administrator/member; (b) update them to administrator/operator/user to match the code.
- Choice: (b).
- Reason: PROGRESS.md 7.1 said "(owner/administrator/member)" while the code's role vocabulary is administrator/operator/user. Status lines describe the running system, so they are corrected to match the code. Code roles are not renamed. The earlier Stage 7 decision-record entries (owner/administrator/member) are left untouched as historical records; this entry corrects the status documentation without rewriting them.

### 2026-12-19 | Container halt on user disable | Implemented in the app manager: list running containers owned by the disabled user and stop them
- Options: (a) container engine tracks users natively; (b) rOS app manager maps app->owner->container and stops them.
- Choice: (b).
- Reason: The container engine has no rOS user concept; the app manager owns the app->user mapping and is the enforcement point.

### 2026-12-19 | Grant store visibility of runtime-registered roots | Give the grant store an explicit addRoot method, called from user creation when a home root is registered
- Options: (a) pass the grant store a live root getter so rootById stays in sync with storage automatically; (b) add an explicit addRoot method to the grant store and call it from users.create alongside storage.addRoot.
- Choice: (b).
- Reason: grants.create validates root existence against the grant store's own rootById snapshot, fixed at startup; home roots created after the service starts would otherwise be unknown_root and unusable. An explicit addRoot mirrors storage.addRoot's validation (absolute path, known kind, owner required for user/app roots), keeps the grant store's registry consistent, and avoids coupling the grant store to the storage broker's internals.

### 2026-12-19 | Stage 7 security self-review | cross-user access, path traversal, symlinks, auth/audit, quota checks

Review scope: everything a signed-in user can reach over HTTP in `host/` (users, storage, grants, apps, tasks, backups, audit).

- Cross-user access: `GET /backups` and `GET /backups/{id}` return only the calling actor's backups unless the caller is an administrator (`host/backup.js`: each manifest records `actor`; `list()`/`get()` filter non-admins by `manifest.actor`). Tasks are filtered by owner at the service level (`host/tasks.js`) and handlers pass `session.user`. Storage grants default to deny and return `wrong_owner` for user roots even for administrators (`host/grants.js`); users see only their own grants (`host/api.js`); each app owns its grants and an administrator is the only recognised override. Verified by `host/test/isolation.test.js` over real HTTP: alice cannot see or touch bob's files, tasks, backups, or grants; an administrator sees all tasks/backups/grants (user home roots are not storable-by-administrator by design); carol (plain user) gets 403 for backups and tasks but 200 with an empty list for her own grants.
- Path traversal and symlinks: the storage broker canonicalises before matching the grant scope and opening; traversal segments, absolute paths, backslashes, control characters, and over-long segments are refused; percent-encoded text is not decoded; symlinks are never followed — `O_NOFOLLOW` plus an open-descriptor root check, and a symlinked directory mid-path is refused as an escape; delete compares the inspected file with the entry about to be unlinked. Covered by the storage adversarial tests (traversal, symlink escape, TOCTOU race, unusual encodings).
- Authentication and authorisation: every endpoint except health probe and session establishment requires a session (`HttpOnly`, `SameSite=Strict` cookie); state-changing requests require the CSRF header; `Origin` is checked against an allowlist with exact-origin CORS; permission evaluation is default deny with an exact permission match — `system.admin` does not imply all permissions (`host/policy.js`); route handlers that receive no session degrade safely (backup routes treat an absent session as non-admin).
- Audit: audit events record the actor and are visible only to their actor unless the caller is an administrator; denials are recorded with a reason; file contents and secrets are never logged. Credentials are scrypt hashes with per-user salt in a mode-0600 file in a mode-0700 state directory.
- Quotas: per-user quotas are limits enforced at operation time on the user's home root; invalid quotas are refused; current usage is reported alongside the limit (`host/users.js`, quota tests in `host/test/service.test.js`).
- Not verified by this review: container runtime execution (off by default, deferred past Stage 7), reverse-proxy/remote deployment (operator-installed; the service stays on loopback), and browser-level end-to-end checks of the new backup routes (verified with `node:test` against the service directly, not through a browser).
- Decisions deserving human review: the code roles (administrator/operator/user) differ from the Stage 7 decision-record labels (owner/administrator/member) — recorded intentionally as a known reconciliation gap; no behaviour depends on role labels, only on the permission vocabulary. Administrator access to user home roots is refused by design (`wrong_owner`), so backups of user data must be taken over roots the administrator owns or has been granted.

### 2026-12-19 | Stage 8 security self-review | app management over HTTP for non-admin users

Review scope: the `/api/v1/apps` surface reachable over HTTP after Stage 8.1 — install, update, rollback, remove, start, stop, health, list, get, and permission decisions — plus the `user` role's new `apps.manage` permission (`host/users.js`), the `mayActOn` owner-or-admin guard in the application manager (`host/apps.js`), and the operation-time appCount quota (`host/api.js`).

- Default deny and ownership: every app route declares its permission (`apps.read`, `apps.manage`, `apps.launch`) and session/CSRF enforcement is handled by `host/server.js` for all non-public routes. `mayManageApp` admits only an administrator or the application's owner, and `apps.js` re-checks `mayActOn` inside each operation, so a new caller cannot reach another user's application. Verified over real HTTP in `host/test/apps-security.test.js`: cara and dan (plain users) get 403 on read/decide/start/stop/remove of each other's apps, and are refused foreign and system roots at install time.
- Install boundaries: `checkRequests` refuses system roots and user roots the caller does not own, so an application can never be installed over another user's home root or over host-managed configuration. Install is gated on the caller's appCount quota at operation time; `quota_exceeded` maps to 403 `permission_denied` (`APP_ERRORS`). Update/rollback/remove do not consume quota.
- Visibility: `GET /api/v1/apps` lists only the caller's applications unless the caller is an administrator; unknown apps return 404 and foreign apps return 403.
- Permission decisions: only the owner or an administrator may decide pending requests; decisions are recorded with `decidedBy`, grants are created only for storage requests, and removal revokes the application's grants before dropping its identity. All decisions are audited with actor, object, decision, and reason.
- Lifecycle: start requires every request to be decided; with the `none` runtime every start is refused as `runtime_not_startable` — a documented Stage 4 limitation, not a bypass. Stop reports `stopped`.
- Audit and session: app operations are recorded in the audit stream (allowed and denied); denials carry a reason; session cookies are `HttpOnly`/`SameSite=Strict`; state changes require `x-csrf-token`; `Origin` is allowlisted.

Not verified by this review: browser-level end-to-end checks (verified with `node:test` against the service directly, not through a browser); meaningful start/stop (the `none` runtime is the only runtime registered by default — the `oci` container adapter exists from Stage 5 but is off by default and has not been run against a live engine); shared-instance grants (Stage 8.2, not started).

Decisions deserving human review: none new — the administrator access boundary and the code-role vs decision-record label gap (administrator/operator/user vs owner/administrator/member) were recorded in Stage 7 and are unchanged by Stage 8.1. Authorisation is by permission vocabulary, not role label.

### 2026-12-20 | Stage 9 security self-review | Compose-to-manifest translation

Review scope: `host/compose.js` (the translator), the vendored parser at `host/vendor/js-yaml-4.1.1.cjs` loaded through the safe-schema wrapper `host/vendor/js-yaml.js`, and manifest validation in `host/manifest.js` applied to translated output.

- Parser boundary: documents are parsed with js-yaml's safe schema only. Executable tags (!!js/function) and unknown custom tags (!!ros/exec) are refused as invalid_compose; more than one YAML document in a stream is refused; documents over 1 MiB are refused before parsing; deeply nested documents are refused instead of overflowing the parser stack; duplicate mapping keys are a parser error and are refused. Covered by `host/test/yaml-hardening.test.js` (7 checks) and `host/test/compose.test.js`.
- No execution: `translateCompose` parses and either refuses or translates; it never starts a container, invokes a runtime, or writes to the host. Compose is never run.
- Image pinning: tag-named images are refused (`image_not_pinned`) and tags are never resolved to digests; digest-pinned images are required. A Compose file naming `nginx:1.25` cannot be imported until re-pinned — a deliberate break from CasaOS behaviour, recorded for the maintainer.
- Refused privileged features: privileged mode, host networking, added capabilities, devices, custom networks, the Docker socket, the root user, bind mounts outside configured storage roots, traversal paths, anonymous/named/relative volumes, port ranges, UDP, non-loopback publication, bare container ports, and unrecognised keys are refused rather than silently dropped. Covered by `host/test/compose.test.js` (51 checks).
- Ports and volumes: publication targets loopback only; volumes become storage grants scoped inside configured roots, and the grant scope string is canonicalised once.
- Manifest output: translated output is validated by `validateManifest`; translated manifests carry `source: "compose"`, an optional informational field validated as a 1–64 character name that the desktop may render as a per-app CasaOS compatibility badge. Badge rendering is desktop work (R4) and is not part of Stage 9 code.
- Not verified by this review: the browser UI compatibility badge (desktop rendering is R4); end-to-end install of a translated manifest through the `oci` container adapter (container execution is off by default; output is validated by `validateManifest` instead); the acceptance run of 8 valid and 3 blocked applications was a throwaway script kept outside the repository.
- Decisions deserving human review: refusing tag-named images rather than resolving them means Compose files using tags cannot be imported unchanged; the `source` field is informational and is not an authorization boundary.

### 2026-12-20 | Live container verification against rootless Podman | F4 complete

- Options: (a) record only the rootless Docker live check; (b) record the rootless Podman live check with its scope and limits.
- Choice: (b).
- Reason: `host/test/container-live.test.js` (gated behind `ROS_LIVE_CONTAINER=1`) now passes against rootless Podman 6.1.4: 8 checks, 0 failures — install an OCI application as non-admin user cara, approve its storage grant, start and stop the container, update to busybox by pinned digest and restart, roll back to alpine by digest, remove the application and its container, and stop cara's container when administrator alice disables cara. What is not verified: cgroup memory/CPU/pids limits, which rootless Podman refuses without cgroup delegation and which the adapter therefore does not request for rootless engines; limits that are applied are still read back and checked. Image digest pinning and the isolation read-back (read-only rootfs, dropped capabilities, no-new-privileges, non-root user, no host namespaces, loopback-only ports) are verified against the live engine. The Docker path remains verified separately (6 checks).

### 2026-12-21 | Stage 9 security self-review (R3.10) | CasaOS store repository source

Review scope: `host/repository.js` casaos-store source kind, `host/import.js` store preview handling, `host/compose-import.js` `ARCH_FOR_NODE` export.

- SSRF protection: `GITHUB_SOURCE_URL` only matches `https://github.com/<owner>/<repo>[/tree/<branch>]` — non-GitHub URLs are refused at `addSource` with `unsupported_scheme`. All fetching goes through `createSafeFetch`, which uses `publicLookup` to check the address at connection time, refuses non-public addresses, sends no credentials, and does not follow redirects. `fetchBytes` additionally pre-checks the hostname before each request (`address_not_public` / `host_not_public`). Covered by tests: "refuses a casaos-store source that is not a GitHub URL" (5 URLs refused), "re-fetches the compose file for a store entry at import time" (verifies tree and raw endpoints called).
- Size caps: `MAX_STORE_COMPOSE_BYTES` (256 KB) enforced per compose file in `fetchBytes`; `MAX_STORE_APPS` (400) caps apps per refresh; `STORE_CONCURRENCY` (4) limits concurrent fetches; `STORE_TOTAL_MS` (120 s) stops starting new apps after the deadline. Covered by tests: "refuses a compose file over the size cap", "caps the number of apps loaded from one store".
- Per-app failure isolation: `limitedConcurrent` records every result; a failing app is recorded in `results.fail` but does not fail the refresh. Covered by test: "records a per-app failure without failing the refresh".
- Path validation: store paths are validated with `STORE_COMPOSE_PATH = /^Apps\/[^/]+\/docker-compose\.yml$/` before fetching. The path is used only in a URL, never on the host filesystem.
- No variable injection: compose files are fetched and analysed as-is; no variable substitution is performed by the store layer. Variable handling (`$AppID`, `$PUID`, `$PGID`, `$TZ`) is in `analyseCompose` and is already reviewed in the Stage 9 self-review.
- Import-time re-fetch: `getStoreCompose` re-fetches the compose from the store source at preview time, so the entry's sha256 is only a refresh-time record and the actual document is re-validated by `analyseCompose` at import. Covered by test: "re-fetches the compose file for a store entry at import time".
- Preview tokens: store previews use the same 256-bit `previewId`, 15-minute TTL, and 20-per-user limit as regular previews. Store source validation requires both `sourceId` and `app` strings.
- Output escaping: store entries are returned as JSON through the API; no HTML rendering. Desktop badge rendering is R4 work.
- Not verified by this review: live acceptance run against a real GitHub repository (gated by `ROS_LIVE_ACCEPTANCE=1`, not set); browser-level end-to-end checks of store entries in the listing.

Decisions deserving human review: none new.

### 2026-12-19 | Stage 8 completion tag | stage-8-complete deleted; not re-created until 8.2-8.5 are done

- Options: (a) keep the stage-8-complete tag on the 8.1 scope; (b) delete it and only tag when every Stage 8 item is DONE or BLOCKED with a recorded reason.
- Choice: (b).
- Reason: PLAN.md still shows 8.2-8.5 unstarted and the "Stage 8 exit criteria pass" box unticked. A completion tag on incomplete work contradicts the stage completion rule, so the tag was removed locally and from origin and will be re-created only when Stage 8 is genuinely complete. The underlying 8.1 implementation and its security review remain committed on main.

### 2026-12-20 | Completion tags deleted | stage-8-complete, stage-9-complete, stage-10-complete

- Options: (a) keep completion tags on commits that carry implementation records; (b) delete them and re-create only when each stage is genuinely complete under completion rule 3.
- Choice: (b).
- Reason: stage-8-complete (cad2c60), stage-9-complete (f32259f), and stage-10-complete (2c58da7) existed locally and on origin while PROGRESS.md showed Stage 8.2–8.5, all of Stage 9, and all of Stage 10 unfinished, and browser end-to-end checks of the new routes were not done. The tags contradicted the stage completion rule, so they were deleted locally and from origin. The underlying commits remain on main. Tags will be re-created at R7 only when code is reachable (API route wired plus desktop control where user-facing), tests exist including adversarial cases, the suite is green, and PROGRESS.md is ticked with the commit hash.

### 2026-12-21 | R3.0 CasaOS Compose format survey | real store data shapes R3.x conservative rules

- Source: IceWhaleTech/CasaOS-AppStore, 183 apps, each `Apps/<AppName>/docker-compose.yml`, 0 parse failures with the vendored safe-schema parser. Store content was NOT committed to the repo; stats only recorded in docs/design/casaos-format.md.
- Contradiction vs SPEC: real apps heavily use keys the SPEC refuses. Conservatively, these are refused (not silently dropped): network_mode host (18 apps), privileged (8), devices (13), cap_add (9), docker.sock binds (8), udp ports (17), host-path bind mounts outside configured roots — e.g. /etc/localtime, /run/dbus, /proc, /sys (34 apps). Top-level `networks` (26 apps) and `volumes` (1 app) are refused unless every entry is null or an empty object (network_options_not_supported / top_level_volume_options_not_supported).
- Contradiction vs SPEC: images are overwhelmingly TAGS (251 tagged vs 8 digest-pinned of 259 images). R3.7 tag-to-digest resolution is therefore essential; a translator that refuses all tags would block nearly every real app. Tag resolution goes through the registry allowlist with SSRF protection; unresolved tags → refusal image_not_resolvable.
- Variables: only $AppID, $PUID, $PGID, $TZ are recognized (mapped to app id / "0" / "0" / "UTC"). Any other $NAME (e.g. $OPENAI_ACCESS_TOKEN, $MYJDOWNLOADER_PASSWORD seen in store data) is refused as unknown_variable — a deliberate conservative choice, never interpolating unexpected values into image/environment/volumes/ports/command.
- /DATA/AppData/$AppID (218 apps) maps to @app-data; /DATA/<other> (116 apps) maps to @home per R3.4; named volumes are unused in store data (0).
- These conservative refusals mean a significant share of store apps will be `blocked` in the analyser badge — that is expected and is precisely what R3.11's acceptance run (6-8 working + >= 2 blocked) is designed to demonstrate.

### 2026-12-22 | Podman/Docker availability | both engines are installed

- Question: docs/FINAL_REPORT.md (line ~162) said "the Podman package itself is not installed on the host"; docs/DECISIONS.md (2026-12-20) said a rootless Podman 6.1.4 live test passed. One is wrong.
- Check: `podman --version` -> podman version 6.1.4; `docker --version` -> Docker version 29.10.2. Both are installed.
- `ROS_LIVE_CONTAINER=1 node --test host/test/container-live.test.js` -> 11 checks, 0 failures, 3 suites: shared instance access (cara starts shared container, dan refused, alice disables cara stops it), live container lifecycle (install, approve, start, stop, update to busybox by digest, roll back to alpine, remove), disabling user stops container.
- Truth: rootless Podman 6.1.4 IS installed and the live container acceptance test passes against it. Docker 29.10.2 is also installed. The FINAL_REPORT.md claim that Podman is not installed was erroneous and is superseded by this entry. The live container test (gated by `ROS_LIVE_CONTAINER=1`) is real and green.

### 2026-12-22 | Phase F security self-review (F1-F7) | uploads, bulk, starred, shares, module split, atomic writes, trash retention

Review scope: the complete Files API surface (`host/files.js`, `host/files-service.js`, `host/files-routes.js`, `host/files-bulk.js`, `host/files-share.js`, `host/files-starred.js`, `host/files-upload.js`, `host/storage.js` writeFromFile, `host/tasks.js` trash-retention, `host/config.js` new keys) and their test files (`host/test/files*.test.js`, `host/test/atomic-write.test.js`, `host/test/tasks.test.js`).

- Default deny and authentication: every Files route (except the explicitly public `/s/{token}` share routes) requires a valid session (`HttpOnly`, `SameSite=Strict` cookie) and CSRF header for state changes; `Origin` is checked against the allowlist. Permissions are checked at the route handler: `storage.read` for list/read/download/search/star/share, `storage.write` for write/move/copy/delete/trash/bulk/upload. The share-link creation route (`POST /api/v1/files/shares`) requires `storage.read` AND root ownership (or admin). Verified by `host/test/files.test.js`, `host/test/files-bulk.test.js`, `host/test/files-share.test.js`, `host/test/files-starred.test.js`: users without `storage.read` get 403; users without `storage.write` cannot write/move/copy/delete/bulk/upload; bob cannot create a share link on alice's root.

- Path traversal and symlink protection: the storage broker canonicalises every path before matching the grant scope and opening; traversal segments (`..`), absolute paths, backslashes, control characters, and over-long segments are refused; percent-encoded text is not decoded; symlinks are never followed — `O_NOFOLLOW` plus open-descriptor root check, and a symlinked directory mid-path is refused as an escape; delete compares the inspected file with the entry about to be unlinked. The new `writeFromFile` primitive reuses the same `resolve` + `openInside` + temp-file + fsync + rename + directory fsync pattern. Covered by `host/test/storage.test.js` (traversal, symlink escape, TOCTOU race, unusual encodings) and `host/test/atomic-write.test.js` (11 checks: temp file same directory, fsync file, rename, fsync directory, symlink protection, unique temp names, no in-place truncate, writeFromFile spool publishing, createOnly via link).

- Upload safety (F1): disk-spooled resumable uploads with per-chunk 4 MiB base64 decode cap, total 2 GiB cap (configurable), max 3 sessions per user, 24h TTL refreshed on activity. Base64 decode rejects invalid characters; offset verification (409 on mismatch) prevents gaps; duplicate chunk with same offset+bytes is idempotent; SHA-256 streaming verified at complete; quota checked at init (totalSize) and complete (final size); spool file is OUTSIDE storage roots; publication via `writeFromFile` preserves binary bit-for-bit (never `toString("utf8")`). Cleanup task removes expired sessions/spool files. Tests: `host/test/files-upload.test.js` (14 checks: 3-chunk non-UTF-8 round-trip, 40MB in 4MiB chunks, wrong offset 409, duplicate idempotent, oversize 413, 4th session refused, cross-user 404, expired 410, resume after restart, SHA-256 mismatch rejected, quota exceeded, symlink/traversal refused, crash between temp and rename leaves old file).

- Bulk operations (F2): `POST /api/v1/files/bulk` accepts up to 200 items, per-item auth and result; one failure never stops others; response is `{results:[{index,ok,reason?}]}` not `{completed,requested}`. Tests: `host/test/files-bulk.test.js` (mixed success/failure, 201 items refused, cross-root item refused while rest succeed).

- Starred items (F3): stored in `<stateDir>/user-state/<userId>/starred.json` (outside every root), atomic write, 1000 entry cap per user, stale entries dropped at list time (checked through broker for existence + readability). Old `.starred.json` inside roots deleted. Tests: `host/test/files-starred.test.js` (8 checks: outside roots, per-user invisible, cap, stale dropped, no inside-root file).

- Share links (F4): `shareLinks` config flag default false; when false all share routes return 404. Token: 32 random bytes base64url; ONLY sha256(token) persisted in `<stateDir>/shares.json`; raw token returned once at creation. Password: scrypt + 16-byte salt, timingSafeEqual, min 8 chars. Public `/s/{token}` routes never expose root id or host path; unlock returns memory-only 128-bit ticket (10 min TTL bound to token); content served via broker with `O_NOFOLLOW`, Range support, safe headers (`Content-Disposition: attachment`, `nosniff`, restrictive CSP). Abuse limits: 10 failed unlock/token/min, 30 failed unlock/IP/min -> 429. Cleanup task removes expired links. Tests: `host/test/files-share.test.js` (13 checks: flag off=404, token never raw, list no token, public info no root/path, wrong password 403+rate limit, ticket bound to token, expiry honoured, non-owner cannot create/revoke, traversal refused, symlink not followed, Range works, revoked=404, restart survival).

- Module split (F5): `host/files.js` (12 lines, re-export) -> `files-service.js` (506 lines) + `files-routes.js` (104 lines); `host/compose-import.js` -> `compose-parse.js` + `compose-analyse.js` + thin orchestrator. NO behaviour change — all 800 tests pass after each split commit.

- Atomic writes (F6): verified pattern — temp file in same directory, `fsync(file)`, `rename` (or `link` for createOnly), `fsync(directory)`, `O_NOFOLLOW` symlink protection, unique temp names (`pid` + 8 random bytes), no in-place truncate. 11 tests in `host/test/atomic-write.test.js`.

- Trash retention (F7): config `trashRetentionDays` default 30 (validated 1-3650); task `trash-retention` in `host/tasks.js` purges files older than retention days; uses injected `now()` for deterministic tests; restore uses `createOnly`; permanent delete route exists. Tests: injectable clock with time progression (T, T+10d, T+35d), default 30d, directories ignored, multiple roots, storage unavailable error, retention validation.

- Not verified by this review: browser end-to-end checks of new Files routes (verified with `node:test` against service directly); the `shareLinks` and `webdav` flags are off by default and not exercised in browser; live container symlink race test (B4, gated by `ROS_LIVE_SYMLINKS=1`).

- Decisions deserving human review: the `shareLinks` opt-in flag default false means the share feature is invisible unless explicitly enabled — this is by design for security; the `webdav` flag is similarly opt-in; `trashRetentionDays` is a global config (not per-root) — per-root retention would require a schema change.

### 2027-01-01 | Phase C security self-review (C1-C3) | byte-exact downloads, ticket share links, upload cleanup task, quota enforcement

Review scope: the C1-C3 changes on top of the Phase F self-review — `host/storage-bytes.js` (byte-exact primitives), `host/files-service.js` (streaming content endpoint), `host/files-share.js` (ticket-based share links, C2 rewrite), `host/files-upload.js` (`cleanupSessions`, quota checks at init and complete), `host/tasks.js` (`upload-cleanup` action, clock normalisation), `host/server.js` (startup cleanup wiring), and their tests (`host/test/files-upload.test.js`, `host/test/tasks.test.js`, `host/test/files-share.test.js`, `host/test/bytes.test.js`).

- Default deny and authentication: unchanged from Phase F — every Files route except the public `/s/{token}` share routes requires a session, CSRF header on state changes, and an `Origin` allowlist check. The new `upload-cleanup` task action is inside the fixed `TASK_ACTIONS` vocabulary, so a task can never name anything but an allow-listed action; creating or running one requires `tasks.manage`, and ownership is re-checked in the service. Verified by the new `refuses an upload-cleanup task created without tasks.manage` check (a plain user is refused) and by the pre-existing tasks tests (command fields refused with `command_not_allowed`).

- Upload spool and cleanup safety (C3): sessions live in `<stateDir>/uploads/`, outside every storage root, one `<id>.part` plus one `<id>.json` per session. `cleanupSessions(nowMs)` derives ids from `fs.readdir` of the spool directory itself — a directory entry cannot contain a path separator, so `metaPath`/`partPath` built from those ids cannot escape the spool directory, and the cleanup deletes only files it discovered there. A session whose `expiresAt` is in the past is deleted with its spool file; a `.part` file with no matching metadata is deleted only when its `mtime` is older than one hour, so an in-flight chunk append is never raced; unreadable metadata is left for `loadSessions` to decide about. Cleanup runs once at startup fire-and-forget (errors logged, never blocking start) and hourly only when an operator schedules an `upload-cleanup` task through the task API — the platform never self-schedules a destructive action.

- Quota enforcement (C3): `initUpload` checks `usage.bytes + totalSize > limit` for home-root uploads before creating a session, and `completeUpload` re-checks with the final size before publishing; exceeding either answers `403 quota_exceeded` and deletes the session. Two latent bugs were fixed here: both quota branches shadowed the audit `record` function with `const record = users.get(user)`, so the refused path crashed with `record is not a function` and surfaced as a 500 instead of a 403 (the denial was correct but the error was wrong and untested); the local is now `userRecord`. Quota is enforced at init and complete, not per chunk — that is safe because `received` can never exceed `totalSize` (oversize chunks are refused and truncated), so the spool is bounded by the size that passed the init check, and the complete check re-evaluates current usage before publication.

- Clock normalisation (C3): task runners now normalise the injected clock value to a number before arithmetic. With the default clock (`now = () => new Date()`) the previous code computed `Date - number` = `NaN` in the `trash-retention` cutoff and the `upload-cleanup` orphan age check, so neither ever purged anything in production while the deterministic tests (which inject a number-returning clock) passed. Fixed in both runners; the injectable-clock tests cover a numeric clock passed through unchanged, a `Date`-returning clock converted to milliseconds, and the real-clock fallback.

- Byte-exact downloads and storage (C1): `storage-bytes.js` never converts file bytes to a string — `readText` is strict UTF-8 with a NUL check and 1 MiB cap and refuses binary, so a binary file can only leave the host through the streaming endpoint. The content endpoint serves raw bytes with `O_NOFOLLOW` opens, `Range` (`206`/`416`), conditional `ETag`/`304`, `Content-Disposition: attachment` with a control-character-stripped filename, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, no-store`, and a per-user cap of 8 concurrent downloads (`429 too_many_downloads`). `writeFromFile` publishes through temp-file + `fsync` + rename + directory `fsync`, so a crash cannot leave a half-written destination file. Covered by `host/test/bytes.test.js` (25 checks) and the F1 upload round trip.

- Share links (C2): unchanged security posture from the C2 rewrite — the `shareLinks` flag defaults to false and the routes are not registered when it is off; only SHA-256(token) is persisted, the raw token is returned once; passwords are scrypt with a 16-byte salt and `timingSafeEqual`; the public metadata route never exposes the root id or host path; unlock issues a memory-only 128-bit ticket bound to the token with a 10-minute TTL; unlock abuse is rate-limited per token and per IP with `Retry-After`; public actions are audited with the first 12 hex of the token hash only.

- Not verified by this review: browser end-to-end exercise of the upload/cleanup flows (verified with `node --test` against a real service instance); the live symlink race test (B4, gated by `ROS_LIVE_SYMLINKS=1`); behaviour under a spool directory that an operator has made unreadable (cleanup treats that as "nothing to do", which is the safe direction).

- Decisions deserving human review: the one-hour orphan grace period is a trade-off between spool hygiene and not deleting a chunk that arrived between metadata write and chunk append — a shorter window is safe only if the metadata write is always ordered before the first chunk; `trashRetentionDays` remains a global config rather than per-root; quota limits are opt-in per user (`storageBytes: null` means unlimited), so a deployment that never sets quotas has no storage bound other than the disk.
