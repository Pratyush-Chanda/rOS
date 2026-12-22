======================================================================
PART A - HOW YOU MUST WORK (also save as the first section of docs/SPEC.md)
======================================================================

A1. FORBIDDEN BEHAVIOURS (each one is a failure)
1. Rewording, shortening or deleting a checklist item so it matches what you built. Item text is frozen. Add new items instead, or mark an item BLOCKED under A4.
2. Ticking an item that is not reachable. User-facing features need an API route AND a desktop control. Every item needs a test that you actually ran.
3. Writing "BLOCKED" for something you can fix yourself. "An environment variable is not set" is NEVER a blocker: you set environment variables yourself in the command you run (for example `ROS_LIVE_ACCEPTANCE=1 node --test ...`). "Podman is not installed" is only a blocker after you ran `podman --version` and `docker --version` and both failed. Earlier notes in docs/DECISIONS.md say a rootless Podman 6.1.4 live test passed on this machine, so an engine exists.
4. Writing "BLOCKED: none" or "all verified" when that is not literally true.
5. Claiming browser verification without running tests/run.html in headless Chromium, Firefox and WebKit. Find how it was run before (docs/STATUS.md, tests/) and reuse that method.
6. Weakening, deleting or skipping a test to make it pass.
7. Calling anything "out of scope", "a desktop concern" or "deliberately not built". The only out-of-scope list is: devices, VMs, SMB, subdomain routing.
8. Tagging a stage before A5 is satisfied.
9. Doing Phase Z (final report) early. Writing docs/FINAL_REPORT.md before the work is finished is forbidden; the previous run did it too early.
10. Inventing facts about registries, stores or formats. Look at real data and write down what you saw.
11. Unrelated changes, renames "for tidiness", reformatting files you are not working on.
12. Updating PROGRESS.md later than the code. PROGRESS.md, docs/STATUS.md and docs/API.md change in the SAME commit as the code they describe.

A2. THE TASK LOOP (for EVERY item)
1. Read the item in docs/SPEC.md and every file it names. Write a design note of at most 15 lines in docs/design/<item-id>.md (files to change, new function names, new routes, data shapes). Commit it.
2. Write the tests FIRST (they should fail). Include adversarial cases: other-user access, malformed input, oversized input, traversal, SSRF, symlinks where relevant.
3. Implement the smallest change that passes. Keep every source file you write or touch under 600 lines (vendor/ excluded); split into new modules when larger.
4. Run only the new test file: `node --test host/test/<name>.test.js`. Fix until green.
5. Run the whole suite: `node --test host/test/*.test.js` (the glob is required on this Node version; a bare directory argument fails and is not a test failure). It must be green before every commit.
6. If the item touches the desktop: run the browser harness (tests/run.html) in Chromium, Firefox and WebKit, with a real host AND in no-host demo mode.
7. Append to docs/EVIDENCE.md: item id, the exact command, and the last 15 lines of its REAL output.
8. Update docs/PROGRESS.md (tick with commit hash and test file), docs/STATUS.md, docs/API.md in the same commit.
9. Commit as `<item-id>: <summary>`, `git pull --rebase`, `git push origin main`.
10. Before ticking, write in docs/DECISIONS.md one line each: which API route or UI control makes it reachable; which test proves it; which command output proves the test ran.
If the same failure survives 3 genuinely different fix attempts: undo with `git revert` (or a local reset of unpushed commits), try another approach, log it. Never force-push or rewrite pushed history.

A3. OBJECTIVE SELF-CHECKS (run the matching commands at the end of each phase and put the output in EVIDENCE.md)
- `wc -l host/*.js lib/desktop/*.js initrd/init/modules/*.js | sort -n | tail -15`: no non-vendor file may exceed 600 lines when the phase ends.
- `grep -rn "compose/translate" lib initrd`: must print nothing once D1 is done.
- `grep -rn "toString(\"utf8\")" host/files*.js host/upload*.js`: must not appear in any upload, share or WebDAV code path.
- `git ls-remote --tags origin`: shows only tags that A5 allows.
- `git fetch && git status -sb`: local main equals origin/main.

A4. BLOCKED RULES
An item may be BLOCKED only after 3 documented, genuinely different attempts and a specific technical reason (exact error text or a missing tool you proved missing). BLOCKED items are listed in PROGRESS.md, in the tag message and in FINAL_REPORT.md. Large items are split into subtasks, never skipped.

A5. STAGE TAG RULE
Tags stage-8-complete, stage-9-complete, stage-10-complete are created ONLY when: every item of the stage is DONE or BLOCKED per A4; the full suite is green; the browser harness passes in Chromium, Firefox and WebKit for the stage's desktop windows (real host and no-host mode); the stage's security self-review is recorded in docs/DECISIONS.md (check: other-user access, traversal, symlinks and TOCTOU, injection, SSRF, token and password handling, missing authentication/CSRF/audit, quota bypass, unescaped output, DoS through size or count). Then in order: implementation record in PLAN.md; tick PROGRESS.md; commit; `git tag stage-N-complete`; `git push origin main`; `git push origin stage-N-complete`; `git fetch && git status -sb` shows main identical to origin/main (if a push is rejected: `git pull --rebase`, re-run the suite, push again).

A6. STANDING RULES
- Default deny, fail closed. Unknown config/manifest/Compose keys are errors unless a SPEC allowlist says otherwise.
- rosd is unprivileged, never root, no arbitrary-command endpoint.
- Every new endpoint: authenticated (except the explicitly public share routes), CSRF/origin checked, permission-checked, audited, documented in docs/API.md, with tests.
- No npm dependencies. Node built-ins only (vendored js-yaml 4.1.1 is the only third-party code).
- No innerHTML with untrusted values. User-supplied HTML/SVG/text is never rendered as markup from the host origin.
- Linux first. systemd stays out of the core.
- Desktop code lives in lib/desktop/ and initrd/init/modules/hostclient.js, committed separately from host code.
- Risky features stay behind config flags that default OFF: share links (`shareLinks`), WebDAV (`webdav`), LAN port publishing. Every flag is validated in host/config.js and documented in docs/HOST_SERVICE.md.
- The static GitHub Pages demo must keep working with no host: host-dependent windows show a clear "no host connected" state; the in-memory/.rdi workflow keeps working.
- On any ambiguity not covered here: choose the safer, more restrictive option, log it in docs/DECISIONS.md, continue. Never ask.
- Container/network safety for tests: rootless engine only; never privileged; never mount the engine socket or the real home directory (temp dirs only); images by pinned digest; clean up every container, network, volume and image you create; low parallelism; live tests are gated by an environment variable that YOU set in the command.
- Owner decisions already made: single service UID for containers; CasaOS-style sharing (per-user installs and admin-installed shared instances); apps that need network access may use it and the approval screen says plainly that network access is granted and NOT isolated; one loopback port per app instance with an admin-controlled, audited, off-by-default setting to publish on a LAN address; devices and VMs are out of scope.

======================================================================
PART B - THE SPEC (the whole of this part goes into docs/SPEC.md after PART A)
======================================================================

CURRENT STATE (facts checked on HEAD fdf9668; trust these)
- DONE and good: Stage 7; Stage 8 host side (8.1-8.5, commits 18f3b33, c139032, 6ccec51, de1407a, cad2c60); R1 (premature tags removed; origin has only stage-7-complete and an unrelated v0.0.42h_alpha.1 tag, leave both alone); R2 (vendored js-yaml 4.1.1); R3.0-R3.10 (analyser host/compose-import.js, host/registry.js, host/import.js, routes POST /api/v1/apps/import/preview and /commit, `casaos-store` repository source). Commits: f9a25c5, 1b18689, d77a36b, aca3462, 931386c, 1ce9b44.
- WRONG: R3.11 (live acceptance) was marked BLOCKED because "ROS_LIVE_ACCEPTANCE is not set". That is not a blocker. host/test/casaos-live.test.js and docs/ACCEPTANCE.md do not exist.
- NOT DONE: desktop work. initrd/init/modules/hostclient.js still calls /api/v1/compose/translate; no preview/commit UI, no store tab, no new approval text. lib/desktop has no broker-backed Files app. WebDAV, per-user backup routes, live symlink test, Stage 10 review are missing.
- Premature: docs/FINAL_REPORT.md was rewritten twice (commits 4b54977, fdf9668) before the work was finished. docs/PROGRESS.md was not updated for commits ab26167 and fdf9668. docs/FINAL_REPORT.md line ~162 says Podman "is not installed" while docs/DECISIONS.md says a live Podman 6.1.4 test passed: one of them is wrong.
- DEFECTS in the Stage 10 backend (ab26167, fdf9668) that you must fix:
  D-a UPLOADS CORRUPT BINARY FILES: host/files.js completeUpload does `content.toString("utf8")` then writeText, so any non-UTF-8 byte is destroyed. Uploads also keep the whole file in memory (Buffer.concat on every chunk), have no per-chunk cap, no per-user session cap, no quota check, no SHA-256, and are lost on restart.
  D-b BULK stops at the first failure (returns bulk_failed and breaks). The spec requires per-item results and continuing.
  D-c STARRED items are stored in `<root>/.starred.json` INSIDE the user's files. They must live in rosd's own state, outside every root.
  D-d SHARE LINKS: kept in an in-memory Map (lost on restart); the raw token is the map key (must be stored hashed); no `shareLinks` config flag exists; expiry length is taken from the client with no maximum; any user with storage.read can create one; the PUBLIC routes GET /api/v1/files/share/{token} and /verify return the internal root id and path (a leak); there is no route that actually serves the shared content; no rate limit; no audit of public use.
  D-e SIZE: host/files.js is 1037 lines and host/compose-import.js is 1005 lines (limit 600).
- Tests: the suite was reported green at 730 checks at R3.10; run it first to get the real current number and record it.

----------------------------------------------------------------------
PHASE S - RECORD KEEPING (do first, one commit)
----------------------------------------------------------------------
S1. Save PART A and PART B to docs/SPEC.md. Commit. Push.
S2. Run the full suite and record the real result in EVIDENCE.md.
S3. In PROGRESS.md: untick R3.11 and write beside it "NOT blocked; scheduled as L1". Remove the "BLOCKED" wording for 9.10. Add a section "Round three" containing every item id below (F1..F8, L1, D1..D9, B1..B8, U1..U6, Z1..Z3) as unticked checkboxes with the exact titles used in this SPEC. For commits ab26167 and fdf9668 tick nothing yet; they are re-verified by F1-F4 and B-items.
S4. In docs/FINAL_REPORT.md add one line at the very top: "DRAFT - not final; rewritten in Phase Z." Do not edit anything else in it now. Resolve the Podman contradiction: run `podman --version`, `docker --version`, `ROS_LIVE_CONTAINER=1 node --test host/test/container-live.test.js` and write the truth in DECISIONS.md.

----------------------------------------------------------------------
PHASE F - FIX THE STAGE 10 BACKEND DEFECTS
----------------------------------------------------------------------
F1. Binary-safe, disk-spooled, resumable uploads (new module host/files-upload.js; remove the upload code from host/files.js)
 Design:
 - Spool directory: `<stateDir>/uploads/`, OUTSIDE every storage root. One file `<id>.part` and one metadata file `<id>.json` per session ({id, user, root, path, totalSize, sha256|null, received, createdAt, expiresAt}). Sessions survive restart (load metadata at startup; delete expired).
 - Routes (keep the existing three, add one): POST /api/v1/files/upload/init {root, path, totalSize, sha256?, createOnly?} -> {uploadId, chunkSize, expiresAt}; POST /api/v1/files/upload/chunk {uploadId, offset, chunk(base64)} -> {received, offset}; POST /api/v1/files/upload/complete {uploadId} -> {root, path, size}; GET /api/v1/files/upload/{id} -> {offset, totalSize, expiresAt} (so a client can resume after a reload). DELETE /api/v1/files/upload/{id} cancels.
 - Limits (config keys with validation and defaults): chunk at most 4 MiB decoded; total at most `uploadMaxBytes` default 2 GiB; at most 3 open sessions per user; session lifetime 24 h refreshed on activity; a cleanup task in host/tasks.js removes expired sessions and spool files.
 - Chunk handling: decode base64 strictly (reject invalid characters), require `offset === received` (retry of an already-received chunk with the same offset and same bytes returns success without writing twice; a wrong offset returns 409 with the current offset), append to the .part file with fs.appendFile / a file handle, update an incremental SHA-256 (persist the running state by re-hashing the spool at complete if needed). Memory use must stay constant per request.
 - Quota: at init check `totalSize` against the user's free quota (reuse the existing quota functions); check again at complete using the final size.
 - Complete: verify received === totalSize and the SHA-256 when given; then publish with a NEW broker primitive `storage.writeFromFile(rootId, relativePath, sourcePath, {createOnly})`: reuse the safe, no-symlink-following path walk used by the existing atomic write in host/storage.js, create a temp file in the destination directory, stream-copy the spool into it, fsync the file, rename over the destination, fsync the directory. Never convert content to a string. Delete the spool afterwards. Add this primitive to host/storage.js with its own tests.
 Tests (host/test/files-upload.test.js): a 3-chunk upload of all 256 byte values repeated (non-UTF-8) reads back byte-identical (compare SHA-256); a 40 MB upload in 4 MiB chunks hashes correctly and the session object has no `content` property; wrong offset -> 409; duplicate chunk is idempotent; oversize chunk -> 413; 4th session for one user refused; other user cannot touch the session (404); expired session -> 410; resume after simulated restart (re-create the service over the same state dir); SHA-256 mismatch rejected and nothing is published; quota exceeded at init; the destination being a symlink or the root path traversing outside is refused; crash between temp write and rename leaves the old file intact.
F2. Bulk operations that continue (host/files-bulk.js): POST /api/v1/files/bulk {op: "move"|"copy"|"delete"|"restore", items:[...up to 200]} -> {results:[{index, ok, reason?}]}. Every item is authorised on its own. One failure never stops the others. Remove the `break` behaviour. Tests: mixed success/failure, 201 items refused, one item in another user's root refused while the rest succeed.
F3. Starred items in rosd state: `<stateDir>/user-state/<userId>/starred.json`, written atomically, at most 1000 entries per user, each entry {root, path}. Listing drops entries that no longer exist or that the user can no longer read (checked through the broker). Delete all `.starred.json` code. Tests: stored outside roots, a user's starred list invisible to others, entry cap, stale entry dropped, `.starred.json` is never created inside a root.
F4. Share links rewritten (new module host/files-share.js; flag `shareLinks`, default false in config.js; when false, every share route returns 404 and the desktop hides the feature).
 Design:
 - Creation: POST /api/v1/files/shares {root, path, expiresInDays?, password?} (default 7 days; maximum `shareLinkMaxDays` default 30; larger values are an error, not clamped). Only the owner of the root, or an administrator, may create links; a link may point to one file or one folder subtree; the target must exist. Token: 32 random bytes, base64url. Persist ONLY sha256(token); the raw token is returned once at creation. Store {id (first 12 hex chars of the hash), tokenHash, root, path, kind, createdBy, createdAt, expiresAt, passwordHash|null} in `<stateDir>/shares.json`, written atomically, at most 100 live links per user. Passwords: crypto.scrypt with a random 16-byte salt, verified with crypto.timingSafeEqual, minimum length 8.
 - Management: GET /api/v1/files/shares (the caller's own links: id, path, kind, expiresAt, passwordProtected, no token), DELETE /api/v1/files/shares/{id} (owner or admin). Remove the old routes /files/share, /files/share/{token}, /files/share/{token}/verify.
 - Public routes (no session, outside /api/v1): GET /s/{token} -> JSON {name, kind, size, passwordRequired, expiresAt} and NEVER the root id or any host path; POST /s/{token}/unlock {password} -> {ticket} (random 128-bit, memory only, valid 10 minutes, bound to the token); GET /s/{token}/content[?path=<relative path inside a folder share>][&ticket=...] -> file bytes with Range support through the broker; GET /s/{token}/list[?path=...][&ticket=...] for folder shares. All content responses send Content-Disposition: attachment, X-Content-Type-Options: nosniff, Content-Security-Policy: default-src 'none', Cache-Control: no-store. Paths inside a folder share are canonicalised and must stay inside the shared subtree; symlinks are never followed.
 - Abuse limits: at most 10 failed unlock attempts per token per minute and 30 per IP per minute (in-memory sliding window), then 429. Every public action is audited using the first 12 hex chars of the token hash, never the token.
 - A cleanup task removes expired links.
 Tests (host/test/files-share.test.js): flag off -> 404 everywhere; token never stored raw (read shares.json); the list response never contains the token; public info never contains root/path; wrong password -> 403 and rate-limited; ticket bound to its token; expiry honoured and above-maximum refused; a user who is not the owner cannot create or revoke; traversal (`../`, encoded, backslash) refused; symlink inside a shared folder not followed; Range request works; revoked link -> 404; links survive a service restart.
F5. Split big modules with NO behaviour change, one commit each, suite green after each: host/files.js into files.js (route table and wiring), files-core.js (list/read/write/move/copy/trash/search/quota), files-upload.js, files-bulk.js, files-share.js, files-star.js; host/compose-import.js into compose-import.js (orchestration and badge), compose-keys.js (allowlists and key handling), compose-volumes.js (volume/port/variable mapping), compose-display.js (x-casaos metadata). Re-run `wc -l` check (A3).
F6. Re-verify atomic writes (previous item 10.7 / R5.3): read host/storage.js; confirm the write goes to a temp file in the same directory, fsync(file), rename, fsync(directory), and that there is no in-place truncate on any write path. Fix and test whatever is missing (injected failures at each step).
F7. Trash retention task (R5.4): config `trashRetentionDays` default 30; a task in host/tasks.js purges older trash entries; restore uses createOnly; permanent delete route exists. Tests with an injectable clock.
F8. Phase F security self-review of F1-F7 recorded in DECISIONS.md. Re-tick the earlier Stage 10 items they cover (10.2, 10.5, 10.7, 10.8, 10.10, 10.11, 10.15) ONLY now, with the new commit hashes.

----------------------------------------------------------------------
PHASE L - LIVE ACCEPTANCE (item 9.10; R3.11)
----------------------------------------------------------------------
L1. Create host/test/casaos-live.test.js, run with `ROS_LIVE_ACCEPTANCE=1`.
 - Start rosd against a temp state dir with container execution enabled and the rootless engine. Create an administrator and a non-admin user.
 - Register the official store (https://github.com/IceWhaleTech/CasaOS-AppStore, source kind `casaos-store`) as the administrator and refresh. Record how many apps came in and the badge counts.
 - Pick 6 to 8 real apps that should work and have SMALL images (prefer under 300 MB): for example Vaultwarden, Filebrowser, Uptime Kuma, Memos, IT-Tools, a PDF tool, a lightweight sync tool. Pick at least 2 that MUST be blocked (for example Home Assistant or AdGuard Home for host networking, privileged mode or port 53; Portainer or Watchtower for docker.sock). If any are absent, choose equivalents. Write down which apps you chose and why in docs/ACCEPTANCE.md BEFORE running.
 - For every working app, as the NON-ADMIN user through the HTTP API only: preview (assert the expected badge) -> commit -> approve the pending permissions -> start -> poll 127.0.0.1:<assigned port> until an HTTP response with status below 500 (timeout 120 s) -> stop -> remove. For ONE app also test update and rollback using a second compose that pins a different tag of the same image. For every blocked app: assert the preview is blocked with the expected refusal reasons and that commit is refused.
 - Clean up every container, network, volume and image afterwards.
 - Write docs/ACCEPTANCE.md with REAL results: a table (app, badge, import, install, start, HTTP status, stop, remove, notes) and a list of failures with causes. Failures are findings, not something to hide.
 - If fewer than 6 chosen apps work end to end because the analyser is too strict about harmless things, improve host/compose-*.js (add tests, log each change in DECISIONS.md, never loosen a security refusal) and re-run. If still fewer than 6 after 3 documented attempts, report honestly and mark only the missing count BLOCKED with the real causes.
 - Tick L1, 9.7, 9.8 (after D1/D2 show the badge), 9.9, 9.10 only when their evidence exists.

----------------------------------------------------------------------
PHASE D - DESKTOP: APPS (Stage 8 and Stage 9 UI)
----------------------------------------------------------------------
Read lib/desktop/appmanager.js and initrd/init/modules/hostclient.js first. Untrusted values are rendered with textContent only.
D1. Import tab uses preview/commit. In hostclient.js add previewImport({compose, store, appId}) -> POST /api/v1/apps/import/preview and commitImport({previewId, services}) -> POST /api/v1/apps/import/commit; stop calling /api/v1/compose/translate from the browser. The tab shows: badge chip (works / works with changes / blocked), display metadata as plain text (title, tagline, description, category, author), each service with its changes, ignored keys ("ignored: <key> - <reason>"), notes, refusals, resolved digests (tag -> digest), and requested permissions (storage folders, ports, outbound network). Blocked previews show reasons and no Install button. The remote icon URL is never loaded; show a letter icon.
D2. Store tab: list entries of registered store sources with badge chips, name search, category filter, an Import button that opens the preview with {store:{source, app}}. Administrators additionally get add/remove/refresh controls for store sources. Add the matching hostclient methods and routes if any are missing (read host/repository.js and docs/REPOSITORY.md).
D3. Approval screen lists every permission; outbound network shows exactly: "This application can connect to the internet and other networks. This access is granted, not isolated."
D4. Quota for non-admins: locate the self-quota route added in ab26167 (host/users.js, grep for "quota"); if it is not exactly GET /api/v1/users/me/quota returning only the caller's limits and usage (storage, apps, CPU, memory), make it so, with tests that another user's data never appears. Show it in the Applications window and Files app.
D5. Keep the existing My apps, Shared with me, share dialog, transfer dialog, rollback and port-open links working, covered by the browser harness.
D6. Launcher and dock: friendly names and icons (no raw ids); remove the leftover `test` app from host-independent startup; hide or disable host-dependent windows in no-host mode with a clear "no host connected" message; window minimise/maximise/close drawn with CSS or inline SVG instead of rare emoji glyphs; single tap opens desktop icons on touch devices.
D7. Browser harness: add checks to tests/run.html for the Import tab (stubbed host), the Store tab, the approval text, no-host mode, keyboard navigation. Run in Chromium, Firefox and WebKit. Real output into EVIDENCE.md.
D8. Stage 8: when 8.1-8.5 and D1-D7 are done, record the Stage 8 review and tag per A5.
D9. Stage 9: when R3.x, L1 and D1-D7 are done, record the Stage 9 review (resolver SSRF, store fetcher, YAML limits, variable substitution, path mapping escapes, preview-token handling, quota bypass, output escaping) and tag per A5.

----------------------------------------------------------------------
PHASE B - STAGE 10 BACKEND (remaining)
----------------------------------------------------------------------
B1. Internal sharing (10.14): confirm sharing a folder/file with another user as read-only or read-write, the "Shared with me" listing and revocation each exist as routes with tests; fill gaps. Only the root owner or an administrator may share; audited.
B2. WebDAV (10.16; flag `webdav`, default false; new module host/webdav.js; when false every /dav route returns 404).
 - Prefix /dav/ (outside /api/v1). Authentication: HTTP Basic with PER-USER APP PASSWORDS only (never the account password). Manage with POST/GET/DELETE /api/v1/users/me/app-passwords: create {label, scope: "read-only"|"read-write"} returns the password ONCE (24 random bytes, base64url); store only a scrypt hash with a random salt in `<stateDir>/app-passwords.json` (atomic writes, at most 10 per user); list shows id, label, scope, createdAt, lastUsedAt, never the password; revoke deletes. Failed Basic auth: at most 10 per minute per IP, then 429.
 - Methods: OPTIONS, PROPFIND (Depth 0 or 1; Depth infinity -> 403; request body at most 64 KB and otherwise ignored, treated as allprop; response 207 multistatus XML built by hand with every value XML-escaped), GET and HEAD (Range supported), PUT (stream to a spool file then publish with the same writeFromFile primitive; total size cap = uploadMaxBytes; quota checked), MKCOL, DELETE (moves to trash like the Files service), MOVE and COPY (Destination header: must parse as a URL on the same host, path under /dav/, percent-decoded once, canonicalised, never outside the caller's authorised roots; `Overwrite: F` returns 412 if the target exists; `Overwrite: T` moves the old target to trash first), LOCK (return a fake exclusive lock with an opaque token, 5 minute timeout, for client compatibility; document that locks are advisory and not enforced) and UNLOCK (204).
 - Every operation calls the Files service functions (so grants, quotas, trash, audit and symlink protection are identical), never storage directly. A read-only app password makes every mutating method return 403.
 - Virtual layout: /dav/ lists the user's accessible roots as top-level collections (name = root display name made unique).
 - Loopback only unless the LAN-publish setting is on.
 Tests (host/test/webdav.test.js) over raw HTTP: flag off -> 404; no auth -> 401 with WWW-Authenticate; wrong password; read-only password cannot PUT; PROPFIND depth 1 listing escapes XML metacharacters in file names; traversal in the URL and in Destination refused; other user's root never visible; MOVE/COPY across roots obeys grants; Overwrite semantics; large PUT through the spool; rate limit.
B3. Per-user backup and restore (10.17): read host/backup.js and docs/BACKUP.md. Add user-scoped routes POST /api/v1/files/backups (back up the caller's own roots only), GET /api/v1/files/backups (own backups only), POST /api/v1/files/backups/{id}/restore {root} (restores into a NEW folder named "Restored <timestamp>" inside the caller's home root; never overwrites an existing file; quota-checked; spool and trash internals excluded). Tests: user A cannot list, create or restore user B's backups; restore never overwrites; quota exceeded refused.
B4. Live symlink test (10.18; `ROS_LIVE_SYMLINKS=1` set by you): a real rootless container with a bind mount creates symlinks pointing outside the mount, hardlinks, and runs a symlink-swap race. Assert that list, read, write, search, trash, backup, share-link serving and WebDAV never follow or leak outside the granted root. Record real results in docs/ACCEPTANCE.md.
B5. Previews and thumbnails (10.13): the host only serves bytes with the safe headers from F4 (attachment for share links; for the Files app content route use `Content-Disposition: inline` ONLY for image/*, audio/*, video/* and text/plain, everything else attachment) plus nosniff and a restrictive CSP; no decoding happens in rosd. Thumbnails are made in the browser (canvas).
B6. Review the remaining Files routes for consistent audit events and permission names; update docs/API.md for every route.
B7. Stage 10 security self-review recorded in DECISIONS.md (A5 checklist).
B8. Update PLAN.md implementation record for Stage 10 backend.

----------------------------------------------------------------------
PHASE U - DESKTOP: FILES
----------------------------------------------------------------------
Read the current Files code in lib/desktop/desktop.js and apps.js and the .rdi diskette code first.
U1. Broker-backed Files app (new file lib/desktop/files.js). The .rdi diskette workflow stays as a separate "Diskette" location; in demo (no host) mode the existing in-memory view keeps working. Locations: My files, Shared with me, Trash, Starred, Diskette.
U2. Features: breadcrumb and typed path (typed path is canonicalised by the host, errors shown); upload with progress and resume (uses GET /files/upload/{id} to find the offset after a reload; 4 MiB chunks; cancel); download; create/rename/move/copy/delete; multi-select with the bulk route and per-item error display; search; star; trash restore/purge; free-space and quota bar (uses D4); share dialog with user grants and, only when the host reports `shareLinks` enabled, share links (expiry choice up to the maximum, optional password, copy-link button, list and revoke own links); WebDAV app-password dialog when `webdav` is enabled (shows the password once); backup and restore controls.
U3. Previews: images, audio, video and text through browser-native elements pointing at the inline content route; PDF in a sandboxed iframe (sandbox attribute, no scripts) or as a download; thumbnails via canvas. User content is never rendered as markup from the host origin.
U4. Touch (single tap opens), keyboard navigation (arrows, Enter, Delete, F2 rename), no raw ids in the UI, all strings rendered with textContent.
U5. Browser harness checks in tests/run.html for every new window against a stubbed host and a real host, in Chromium, Firefox and WebKit, plus no-host mode. Real output into EVIDENCE.md.
U6. Stage 10: when 10.1-10.18, B1-B8, U1-U5 are done, tag per A5.

----------------------------------------------------------------------
PHASE Z - FINISH (only now)
----------------------------------------------------------------------
Z1. Rewrite docs/FINAL_REPORT.md from scratch and honestly: per stage, what was built by file, tests and results (real numbers from a fresh full-suite run), what is live-verified versus not, BLOCKED items with real causes, and every decision that needs human review (especially: registry resolver, store fetcher, import preview tokens, share links, WebDAV, uploads, app passwords).
Z2. Make PROGRESS.md, STATUS.md, PLAN.md, API.md, HOST_SERVICE.md and the final report agree with each other and with the code; run the A3 self-checks and put the output in EVIDENCE.md.
Z3. Commit, push main, push any remaining tags, `git fetch && git status -sb` shows main in sync, then STOP. Add no features beyond this spec.

ORDER OF WORK: S1-S4, F1, F2, F3, F4, F5, F6, F7, F8, L1, D1-D9, B1-B8, U1-U6, Z1-Z3. Never skip ahead.