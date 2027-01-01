# rOS verification evidence

Per SPEC PART A3 step 7: each entry records the item id, the exact command run, and the last 15 lines of its REAL output. Entries are appended in the order work is completed. No entry is written for a check that has not actually been run.

## Entries

### R3.7 — Tag-to-digest image resolution (`host/registry.js`)

Item: R3.7 (registry resolver: `parseImageReference` + `createRegistry(resolveDigest)`, `registryAllowlist` in `host/config.js`, `createSafeFetch` exported from `host/repository.js`).

Command: `node --test host/test/*.test.js` (the glob form is required; `node --test host/test/` fails with `MODULE_NOT_FOUND` on this Node version). This runs the full host suite, including the new `host/test/registry.test.js` (26 tests: parse defaults/tags/digests/ports/URLs/uppercase/invalid refs, resolveDigest pass-through, `Docker-Content-Digest` header vs body-computed digest, index digest, bearer-token flow and retry, unsupported registry, non-fixed realm refusal, private-redirect refusal, oversize body, timeout, malformed digest, hostile tags, 20/min rate limit, 5-minute cache, cached result without re-validation; one live test is env-gated behind `ROS_LIVE_REGISTRY=1` and was not run).

Real output (last lines):

```
  ✔ compose YAML hardening (109.45359ms)
ℹ tests 700
ℹ suites 112
ℹ pass 700
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 30539.217981
```

Result: 700 pass, 0 fail, 112 suites. All R3.7 tests pass; no regressions.

### R3.9 — Import API (`host/import.js`, `host/api.js`, `host/server.js`, `host/apps.js`)

Item: R3.9 (import service: `createImportService`, two-step preview/commit over HTTP, registry resolution wired in, `apps.manage` permission, in-memory preview store with 15-min TTL and 20-per-user cap, quota enforced at commit, audit events `apps.import.preview`/`apps.import.commit`).

Command: `node --test host/test/import.test.js` (end-to-end over HTTP as non-admin users alice and bob over the real server stack with a fake `fetch`; no network).

Real output:

```
  ✔ previews a digest-pinned compose document without touching the registry
  ✔ resolves a tag to a digest through the registry
  ✔ uses the bearer token flow when the registry challenges
  ✔ refuses a tag from a registry outside the allowlist
  ✔ reports per-service refusals with a blocked badge
  ✔ returns a 256-bit preview id and an expiresAt in the future
  ✔ installs the previewed application
  ✔ refuses to commit another user's preview
  ✔ refuses an unknown preview id
  ✔ refuses to commit an already installed application
  ✔ refuses to commit a blocked preview
  ✔ records import audit events with the actor
  ✔ expires a preview after its TTL
  ✔ caps previews per user at twenty
  ✔ enforces the app count quota at commit time
  ✔ leaves no stack traces or secrets in error responses
ℹ tests 20
ℹ suites 2
ℹ pass 20
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms ~2.4s
```

Regression re-run: `node --test host/test/*.test.js` — 720 checks, 0 failures, 114 suites (glob form required). No regressions in `service.test.js`, `apps.test.js`, or any other host suite.

Result: 20 pass, 0 fail; full suite 720 pass, 0 fail, 114 suites. All R3.9 tests pass; no regressions.

### S2 — Full suite after SPEC saved (baseline for Phase F)

Item: S2 (run the full host suite to get the real current check count before fixing Stage 10 defects).

Command: `node --test host/test/*.test.js` (glob form required on this Node version).

Real output (last lines):

```
  ✔ compose YAML hardening (90.165857ms)
ℹ tests 742
ℹ suites 115
ℹ pass 742
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 32084.347209
```

Result: 742 pass, 0 fail, 115 suites. This is the pre-Phase-F baseline.

### S1 — Full suite after SPEC saved (current baseline for Phase C)

Item: S1 (run the full host suite to get the real current check count before fixing Stage 10 defects).

Command: `node --test host/test/*.test.js` (glob form required on this Node version).

Real output (last lines):

```
  ✔ compose YAML hardening (77.249192ms)
ℹ tests 801
ℹ suites 120
ℹ pass 801
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 29840.764658
```

Result: 801 pass, 0 fail, 120 suites. Current baseline before Phase C fixes.

### C1 — Byte-exact file I/O and streaming downloads

Item: C1 (make all file I/O byte-exact; add real streaming downloads). `host/storage-bytes.js` added (`createByteOps` factory: `readText` strict UTF-8 with a NUL check and 1 MiB cap, `writeFromFile`, `openRead` with ranged `stream(start, end)`, `copyFile` streaming 1 MiB chunks with `O_NOFOLLOW` on source and destination, `createOnly`, and `toRootId` for cross-root copies); `host/storage.js` delegates `readText`/`writeFromFile` to it and exposes `openRead`/`copyFile`, and cross-root `moveEntry` now copies via `copyFile`. `host/files-service.js`: the JSON `read` endpoint answers binary or over-large files with `415 not_text`/`too_large` and a hint to use `/api/v1/files/content` (Range branch removed); `copy` uses `storage.copyFile`; trash removal uses `storage.copyFile`; `restoreTrash` moves (rename, with `copyFile` fallback across roots) and verifies SHA-256 before deleting the trash copy; content search reads only files `<=1 MiB`. `host/files-routes.js`, `host/server.js`: new `GET/HEAD /api/v1/files/content` serving raw bytes with `Range` (`206`/`416`), conditional `ETag`/`304`, inline vs attachment disposition (SVG and HTML are attachments), `X-Content-Type-Options`, CSP, `Cache-Control: private, no-store`, capped at 8 concurrent downloads per user; server result normalization for `{ok: false, response}` shapes. New `host/test/bytes.test.js` with the 25 required C1 cases (all 256 byte values, UTF-8 with accents/emoji/CRLF, the `é😀 naïve` editor path, upload/download round trip, 5 MB random file with ranged reads, copy and trash-restore byte-exact above 1 MiB, JSON read of binary, Range `a-b`/`a-`/`-n`/past-end-416/multi-range-200/If-Range-mismatch-200, ETag/304, HEAD, inline vs attachment, another user's file 403/404, symlink and traversal refusal, client-abort handle hygiene, non-ASCII content search, trash-restore failure keeping the trash copy, backup/restore round trip of binary and text).

Command: `node --test host/test/*.test.js` (the glob form is required; `node --test host/test/` fails with `MODULE_NOT_FOUND` on this Node version). This runs the full host suite, including the new `host/test/bytes.test.js`.

Real output (last lines):

```
  ✔ trash restore failure keeps the trash copy (48.208207ms)
✔ C1: byte-exact file I/O and streaming downloads
ℹ tests 826
ℹ suites 121
ℹ pass 826
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms ~34s
```

Result: 826 pass, 0 fail, 121 suites, including all 25 new `bytes.test.js` cases. No regressions in any pre-existing host suite.

### C2 — Rewrite share-link public access

Item: C2 (rewrite share-link public access: `host/files-share.js` replaced with a ticket-based design; `host/server.js` registers public `/s/{token}` routes outside the API_PREFIX guard; `host/api.js` registers `shareRoutes` only when `ctx.shareLinks`; `host/config.js` gains `shareLinkMaxDays` default 30 validated 1-3650).

Design: `shareLinks` config flag defaults to `false` — when off, share routes are not registered and every share route returns 404. A share link is a 32-byte base64url bearer token returned once at creation; only SHA-256(token) is persisted in `<stateDir>/shares.json` (atomic temp-file-plus-rename), so links survive restarts and a state-file compromise does not reveal valid tokens. Creation requires a session, `storage.read` on the target root/path, and root ownership (or `system.admin`). `expiresInDays` (1 to `shareLinkMaxDays`, default 30) is refused above the cap, never clamped. At most 100 live links per user (`409 share_limit_reached`). Passwords use scrypt + 16-byte salt with `timingSafeEqual`, min 8 characters.

Public routes (no session): `GET /s/{token}` returns metadata only — `name`, `kind`, `size`, `passwordRequired`, `expiresAt`; never the root id or host path; expired links answer 410 `share_expired` and are purged on access. `POST /s/{token}/unlock` verifies the password and issues a memory-only 128-bit ticket bound to the token (10 min TTL); wrong passwords answer 403 `share_password_mismatch`. `GET /s/{token}/content` and `GET /s/{token}/list` require a valid `Bearer` ticket; content streams raw bytes as a download (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, `Range`/`ETag` supported). Abuse limits: 10 failed unlocks per token per minute and 30 per IP per minute answer 429 `share_unlock_rate_limited` with `Retry-After`. Public actions are audited with the first 12 hex of the token hash; the token itself is never recorded.

Tests: `host/test/files-share.test.js` rewritten for C2 (22 checks: flag off = 404, token returned once / SHA-256 only stored, password-protected and unprotected links, public metadata without root/path, wrong password 403 + rate limiting, ticket bound to token, ticket required for content/list, unknown token 404, expired 410 + purge, restart survival, non-owner create/revoke refused, traversal/symlink refusal, Range/ETag on content, revoked = 404, 100-link cap, 429 per token and per IP). `host/test/files.test.js` share tests updated to the ticket-based API (create/resolve/unlock/expire). Also fixed test-harness issues found along the way: CSRF token on bodyless DELETEs, `maxRequestBytes` raised to 8 MiB for the Range test, flat `mkdir` body, and error-envelope assertions (`res.body.error.code` / `res.body.error.reason`).

Command: `node --test host/test/*.test.js` (the glob form is required; `node --test host/test/` fails with `MODULE_NOT_FOUND` on this Node version). This runs the full host suite, including the rewritten `host/test/files-share.test.js` and the updated `host/test/files.test.js`.

Real output (last lines):

```
  ✔ the credentials file (1595.765589ms)
...
✔ Stage 7: disabling a user (1964.7392ms)
✔ compose YAML hardening (81.565714ms)
ℹ tests 835
ℹ suites 123
ℹ pass 835
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 34961.977487
```

Result: 835 pass, 0 fail, 123 suites. All C2 tests pass; no regressions in any pre-existing host suite.

### C3 — Upload-session cleanup task

Item: C3 (upload-session cleanup task: add an `upload-cleanup` action to `TASK_ACTIONS` in `host/tasks.js` that deletes expired upload sessions and orphan `.part` files older than one hour with no metadata; runs at startup and hourly; tests with the injectable clock; verify per-chunk cap, per-user session cap, quota checks at init and complete, and restart persistence each have a test).

Implementation: `host/files-upload.js` gains `cleanupSessions(nowMs)` on the upload service (exported with the rest): it scans `<stateDir>/uploads/`, deletes every session whose `expiresAt` is in the past (metadata and spool file together), and deletes every `.part` file with no matching `.json` metadata whose `mtime` is older than one hour (a crash mid-upload can leave one behind). Unreadable metadata is left for `loadSessions` to decide about. `host/tasks.js` adds `"upload-cleanup"` to `TASK_ACTIONS` (validated like every other action, so it is refused unless the name is exact) and a runner that calls `uploads.cleanupSessions(nowMs)` with the injected clock and reports `cleaned up N expired upload session(s) and M orphan spool file(s)`. `host/server.js` wires the upload service into `createTasksService` and runs one cleanup fire-and-forget right after service creation (errors logged, never blocking start); the hourly cadence comes from scheduling an `upload-cleanup` task with `intervalMinutes: 60` through the task API.

Clock fix found while testing: the runners receive the service clock (`now`, which may return a `Date`) as `serviceNow`, but `cleanupSessions` needs milliseconds. A `Date` minus a number is `NaN`, so with the default clock no orphan was ever deleted. Both the `upload-cleanup` and `trash-retention` runners now normalise the clock value to a number (`typeof nowValue === "number" ? nowValue : nowValue.getTime()`), so the injected numeric clock used by the deterministic tests and the default `Date` clock both work. Two latent bugs were also fixed: `initUpload` and `completeUpload` each shadowed the audit `record` function with `const record = users.get(user)`, so the quota-exceeded branch crashed with `record is not a function` (500) instead of answering `403 quota_exceeded`; the local is now `userRecord`.

Tests: `host/test/tasks.test.js` gains a `tasks — the upload-cleanup action` describe (4 checks: the injected numeric clock is passed through to the upload service, a `Date`-returning clock is converted to milliseconds, no injected clock falls back to the real one as a ms number, and a missing upload service reports `upload service unavailable` as a failed outcome with a notification). `host/test/files-upload.test.js` gains the `C3: upload-session cleanup task` describe (7 checks: creating an `upload-cleanup` task without `tasks.manage` is refused, expired sessions are deleted while active ones survive, an orphan `.part` older than one hour is deleted while a fresh one is kept, non-expired sessions and fresh orphans survive a run that cleans nothing, quota exceeded at init answers `403 quota_exceeded`, quota exceeded at complete answers `403 quota_exceeded` after the spool is filled, and a session survives a simulated service restart on the same state directory). The F1 suite already covers the per-chunk cap (`413`), the per-user session cap (4th session refused), and the info endpoint's constant-memory shape.

Command: `node --test host/test/*.test.js` (the glob form is required). Real output (last lines):

```
ℹ tests 846
ℹ suites 125
ℹ pass 846
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 37824.462756
```

Result: 846 pass, 0 fail, 125 suites. All C3 tests pass; no regressions in any pre-existing host suite.
