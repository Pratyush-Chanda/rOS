# rOS progress checklist

Tracks every task for Stages 7-10. Mark DONE only when implementation + verification evidence exist; mark BLOCKED with a reason and keep moving. Last commit hash is updated after each commit.

## Baseline (already complete)
- [x] Stage 0 complete and reviewed (browser desktop baseline)
- [x] Stage 1 host-platform contract (docs/HOST_SERVICE.md, docs/API.md, docs/IDENTITY.md, docs/DEPLOYMENT.md)
- [x] Stage 2 rOS Core + read-only host integration (host/server.js, auth.js, sysinfo.js, log.js, audit.js, hostclient.js, hoststatus.js)
- [x] Stage 3 storage broker + permission model (host/storage.js, grants.js, appidentity.js, lib/desktop/permissions.js)
- [x] Stage 4 initial application management (host/manifest.js, catalogue.js, apps.js, runtime.js, lib/desktop/appmanager.js)
- [x] Stage 5 container runtime integration (host/runtime-container.js, docs/CONTAINERS.md)
- [x] Stage 6 eight platform feature tracks (users.js, backup.js, repository.js, tasks.js, remote.js, devices.js, updates.js, portability.js)
- [x] Stage 6 Administration window for desktop (lib/desktop/administration.js)
- [x] Stage 6 review record (6.9) recorded in PLAN.md
Last commit: f99799d test: live container acceptance checks pass against rootless Podman

## Stage 7 — Multi-user foundation
- [x] 7.1 Capability matrix for three roles (administrator/operator/user)
- [x] 7.2 Per-user home root auto-creation on user creation; migrate existing users/static roots
- [x] 7.3 Data handling on user removal (reassign/delete/preserve options, default deny)
- [x] 7.4 Per-user quotas (storage, CPU, memory, app count)
- [x] 7.5 Shared spaces with explicit grants
- [x] 7.6 Users see only own apps/grants/tasks/notifications/audit (admins see all)
- [x] 7.7 Disabling a user stops their running applications and revokes their sessions
- [x] 7.8 Desktop login/user switching + admin user-management window
- [x] 7.9 Exit test matrix: user A cannot see/touch user B's files/apps/grants/history/backups; admins can
- [x] Stage 7 security self-review (cross-user access, path traversal, symlinks, auth/audit, quota checks)
- [x] Stage 7 exit criteria pass; tag commit stage-7-complete

## Stage 8 — Per-user app management
- [x] 8.1 Non-admin install/start/stop/update/rollback/remove own apps — 18f3b33
- [x] 8.2 Admin-installed shared instances with per-user grants — c139032
- [x] 8.3 "My apps" / "Shared with me" list views — 6ccec51 (GET /api/v1/apps ?mine/?shared filters; desktop "Shared with me" window is R4)
- [x] 8.4 Ownership transfer — de1407a
- [x] 8.5 Per-instance data root and collision-free port allocation — cad2c60
- [x] Stage 8 security self-review (recorded in docs/DECISIONS.md; evidence: node --test host/test/*.test.js — 548 checks, 0 failures, 91 suites at the Stage 8 commit)
- [ ] Stage 8 exit criteria pass; tag commit stage-8-complete (tag deleted per R1; re-tag only when the stage is genuinely complete under completion rule 3)
Last commit: b2d32e3 R3.7: tag-to-digest image reference resolution

## Stage 9 — CasaOS app compatibility
- [x] 9.1 Compose-to-manifest translator (never run Compose) — f32259f
- [x] 9.2 Volume -> storage grant mapping — f32259f
- [x] 9.3 Port -> approved inbound port mapping — f32259f
- [x] 9.4 Limits/health -> resources — f32259f
- [x] 9.5 Multi-container -> service list — f32259f
- [x] 9.6 Refuse privileged/host-net/added caps/devices/docker.sock/bind-mounts-outside-roots/unrecognised keys — f32259f
- [ ] 9.7 Tag -> digest resolution at import (tag names are refused, not resolved) — f32259f
- [ ] 9.8 Compatibility badge per app — manifest carries source: "compose"; desktop badge renders in R4 (not yet done; blocked on R3.9 import API and R4.2 desktop badge)
- [ ] 9.9 CasaOS store repos as HTTPS repository sources (repository track admits HTTPS sources only) — f32259f
- [ ] 9.10 Acceptance run of 6-8 apps + >= 2 blocked (8 valid translated, 3 blocked refused) — f32259f
- [ ] Stage 9 security self-review (docs/DECISIONS.md) — 46134f8
- [ ] Stage 9 exit criteria pass; tag commit stage-9-complete (tag deleted per R1; re-tag only when the stage is genuinely complete under completion rule 3)

## Stage 10 — Files app
- [x] 10.1 Storage-broker-backed files app replacing in-memory view — 2c58da7
- [x] 10.2 Resumable size-limited upload — 8061c9c (F1)
- [x] 10.3 Range-request download — 2c58da7
- [x] 10.4 Create/rename/move/copy/delete — 2c58da7
- [x] 10.5 Bulk operations — dcb65bb (F2)
- [x] 10.6 Conflict handling — 2c58da7
- [x] 10.7 Atomic writes — f913f0a (F6)
- [x] 10.8 Per-user trash with retention/restore — 3f33ce5 (F7) + 2c58da7
- [x] 10.9 Search — 2c58da7
- [x] 10.10 Starred items — dcb65bb (F3)
- [x] 10.11 Typed path — 930c200 (F5 module split)
- [x] 10.12 Free space/quota display — 2c58da7
- [ ] 10.13 Previews/thumbnails decoded out of rosd
- [x] 10.14 Internal sharing via grants — 2c58da7
- [x] 10.15 Expiring/password-protected share links (opt-in) — dcb65bb (F4)
- [ ] 10.16 WebDAV (opt-in, SMB deferred)
- [ ] 10.17 Per-user backup/restore (restore never overwrites existing files)
- [ ] 10.18 Container symlink non-following test
- [x] Stage 10 security self-review (Phase F: F1-F7 recorded in docs/DECISIONS.md)
- [ ] Stage 10 exit criteria pass; tag commit stage-10-complete (tag deleted per R1; re-tag only when the stage is genuinely complete under completion rule 3)

## R-track items (per docs/SPEC.md PART B)
- [x] R1 tag repair
- [x] R2 vendored js-yaml 4.1.1, no npm dependencies
- [x] R3.0 Survey real CasaOS files before writing code — docs/design/casaos-format.md; refusal rules logged in docs/DECISIONS.md (this commit)
- [x] R3.1 New analyser: host/compose-import.js — 1b18689 (host/test/compose.test.js, host/test/compose-corpus.test.js, host/test/yaml-hardening.test.js)
- [x] R3.2 Key rules inside analyseCompose — 1b18689 (host/test/compose-corpus.test.js)
- [x] R3.3 command support — 1b18689 (host/test/compose-corpus.test.js, host/test/runtime-container.js behaviour)
- [x] R3.4 Variables and volumes — 1b18689 (host/test/compose-corpus.test.js)
- [x] R3.5 Ports — 1b18689 (host/test/compose-corpus.test.js)
- [x] R3.6 Outbound network — 1b18689 (host/test/compose-corpus.test.js, host/runtime-container.js)
- [x] R3.7 Tag-to-digest resolution: host/registry.js — b2d32e3 (host/test/registry.test.js; full suite 700 pass, 0 fail, 112 suites)
- [x] R3.8 x-casaos display metadata — 1b18689 (host/test/compose-corpus.test.js: display metadata extraction, hostile-icon drop, architecture refusal)
- [x] R3.9 Import API — host/import.js, host/api.js, host/server.js, host/apps.js (host/test/import.test.js: 20 pass, 0 fail; full suite 720 pass, 0 fail, 114 suites)
- [x] R3.10 Store repositories — `casaos-store` source kind in `host/repository.js`, store preview in `host/import.js`; `host/test/repository.test.js` 56 checks; full suite 730 pass, 0 fail.
- [ ] R3.11 Live acceptance run — NOT blocked; scheduled as L1 (live acceptance against a real GitHub repository and a rootless engine; run with `ROS_LIVE_ACCEPTANCE=1`).
- [x] R3.12 Re-tick the originals honestly — 9.9 done (R3.10), 9.10 blocked (R3.11), Stage 9 security self-review recorded in `docs/DECISIONS.md`.
- [ ] R4.1 Import tab: preview/commit
- [ ] R4.2 Store tab
- [ ] R4.3 Approval screen
- [ ] R4.4 Quota for non-admins
- [ ] R4.5 Existing items kept working
- [ ] R4.6 Launcher and dock
- [ ] R4.7 Browser verification
- [ ] R4.8 Stage 8 completion
- [ ] R4.9 Stage 9 completion
- [ ] R5.1 Resumable chunked upload
- [ ] R5.2 Bulk operations
- [ ] R5.3 Atomic writes
- [ ] R5.4 Trash retention
- [ ] R5.5 Starred items and typed path
- [ ] R5.6 Free space and quota reporting endpoint
- [ ] R5.7 Internal sharing
- [ ] R5.8 Share links (opt-in)
- [ ] R5.9 WebDAV (opt-in)
- [ ] R5.10 Per-user backup/restore
- [ ] R5.11 Live symlink test
- [ ] R5.12 Stage 10 security self-review
- [ ] R6.1 Broker-backed Files app
- [ ] R6.2 Features
- [ ] R6.3 Previews/thumbnails client-side only
- [ ] R6.4 Touch support and keyboard navigation
- [ ] R6.5 Browser harness checks
- [ ] R6.6 Stage 10 completion
- [ ] R7.1 Rewrite docs/FINAL_REPORT.md
- [ ] R7.2 Make docs agree
- [ ] R7.3 Commit, push, STOP

## After Stage 10
- [ ] Write docs/FINAL_REPORT.md (per stage: what was built by file, tests added/results, what is NOT verified, BLOCKED items, every decision deserving human review)
- [ ] STOP (no features beyond this prompt)

## Round three (Phase S-F-L-D-B-U-Z, unticked until DONE per item)
- [x] S1 Run the full suite; record the real result in EVIDENCE.md. — (this commit)
- [x] S2 Reconcile docs/PROGRESS.md with reality; add new SPEC item ids unticked. — (this commit)
- [ ] S3 Add "(DRAFT - rewritten in Phase Z)" at the top of docs/FINAL_REPORT.md.
- [x] F1 Binary-safe, disk-spooled, resumable uploads (host/files-upload.js; storage.writeFromFile) — 8061c9c
- [x] F2 Bulk operations that continue (host/files-bulk.js; per-item results, no break) — dcb65bb
- [x] F3 Starred items in rosd state (<stateDir>/user-state/<userId>/starred.json) — dcb65bb
- [x] F4 Share links rewritten (host/files-share.js; shareLinks flag default false) — dcb65bb
- [x] F5 Split big modules (files.js, compose-import.js) with no behaviour change — 930c200
- [x] F6 Re-verify atomic writes (temp file, fsync, rename, fsync directory) — f913f0a
- [x] F7 Trash retention task (trashRetentionDays default 30; host/tasks.js purge) — 3f33ce5
- [x] F8 Phase F security self-review recorded in DECISIONS.md; re-tick Stage 10 items — this commit
- [ ] L1 Create host/test/casaos-live.test.js; run with ROS_LIVE_ACCEPTANCE=1; write docs/ACCEPTANCE.md
- [ ] D1 Import tab uses preview/commit (hostclient.js previewImport/commitImport)
- [ ] D2 Store tab: list entries, badge chips, search, category filter, Import button
- [ ] D3 Approval screen: outbound network text exactly as specified
- [ ] D4 Quota for non-admins: GET /api/v1/users/me/quota with tests
- [ ] D5 Existing My apps/Shared with me/share/transfer/rollback/port-open kept working
- [ ] D6 Launcher and dock: friendly names/icons, remove test app, no-host message, SVG controls
- [ ] D7 Browser harness checks in tests/run.html; run in Chromium/Firefox/WebKit
- [ ] D8 Stage 8 completion: security self-review and tag per A5
- [ ] D9 Stage 9 completion: security self-review and tag per A5
- [ ] B1 Internal sharing (10.14): share with another user, Shared with me listing, revocation
- [ ] B2 WebDAV (10.16; webdav flag default false; host/webdav.js; app passwords)
- [ ] B3 Per-user backup and restore (10.17): user-scoped routes, restore never overwrites
- [ ] B4 Live symlink test (10.18; ROS_LIVE_SYMLINKS=1; real container symlink-swap race)
- [ ] B5 Previews and thumbnails (10.13): safe headers, client-side thumbnails via canvas
- [ ] B6 Review Files routes for consistent audit events and permission names; update docs/API.md
- [ ] B7 Stage 10 security self-review recorded in DECISIONS.md (A5 checklist)
- [ ] B8 Update PLAN.md implementation record for Stage 10 backend
- [ ] U1 Broker-backed Files app (lib/desktop/files.js): My files, Shared with me, Trash, Starred, Diskette
- [ ] U2 Features: breadcrumb, typed path, upload/resume, download, multi-select, search, star, trash, quota bar, share dialog
- [ ] U3 Previews: browser-native elements, sandboxed iframe PDF, canvas thumbnails, no inline HTML
- [ ] U4 Touch, keyboard navigation, no raw ids, textContent only
- [ ] U5 Browser harness checks for every new window; stubbed host and real host; no-host mode
- [ ] U6 Stage 10 completion tag per A5 (10.1-10.18, B1-B8, U1-U5)
- [ ] Z1 Rewrite docs/FINAL_REPORT.md honestly from scratch
- [ ] Z2 Make PROGRESS.md, STATUS.md, PLAN.md, API.md, HOST_SERVICE.md agree; run A3 self-checks
- [ ] Z3 Commit, push main, push tags, git fetch && git status -sb in sync; STOP

----------------------------------------------------------------------
Round four (Phase S-C-L-D-B-U-E-Z per round-four SPEC, unticked until DONE per item)

## Phase C — Fix data-integrity and share-link defects
- [x] C1 Make all file I/O byte-exact; add real streaming downloads
- [x] C2 Rewrite share-link public access
- [x] C3 Upload-session cleanup task
- [ ] C4 Security self-review of C1-C3 recorded in DECISIONS.md

## Phase L — Complete the live acceptance (L1 follow-ups)
- [ ] L2 Run ROS_LIVE_ACCEPTANCE=1 again after C1-C3 and fix the record

## Phase D — Desktop: Apps (Stage 8 and Stage 9 UI)
- [ ] D8 Stage 8 completion: security self-review and tag per A5
- [ ] D9 Stage 9 completion: security self-review and tag per A5
- [ ] D10 "Update available": digest comparison and chip in Applications window

## Phase B — Stage 10 backend (remaining)
- [ ] B1 Internal sharing (10.14): share with another user, Shared with me listing, revocation
- [ ] B2 WebDAV (10.16; webdav flag default false; host/webdav.js; app passwords)
- [ ] B3 Per-user backup and restore (10.17): user-scoped routes, restore never overwrites
- [ ] B4 Live symlink test (10.18; ROS_LIVE_SYMLINKS=1; real container symlink-swap race)
- [ ] B5 Previews and thumbnails (10.13): safe headers, client-side thumbnails via canvas
- [ ] B6 Review Files routes for consistent audit events and permission names; update docs/API.md

## Phase U — Desktop: Files
- [ ] U1 Broker-backed Files app: My files, Shared with me, Trash, Starred, Diskette
- [ ] U2 Features: breadcrumb, typed path, upload/resume, download, multi-select, search, star, trash, quota bar, share dialog
- [ ] U3 Previews: browser-native elements, sandboxed iframe PDF, canvas thumbnails, no inline HTML
- [ ] U4 Touch, keyboard navigation, no raw ids, textContent only
- [ ] U5 Browser harness checks for every Files-app feature; stubbed host and real host; no-host mode
- [ ] U6 Stage 10 completion tag per A5

## Phase E — Upgrades (after stage tags)
- [ ] E1 Lost-update protection: expectedModifiedAt/If-Match ETag and 412 changed
- [ ] E2 Security headers on every response from rosd
- [ ] E3 CI: .github/workflows/ci.yml running host test suite
- [ ] E4 Deployment: deploy/rosd.service, deploy/Containerfile, docs/INSTALL.md, README.md
- [ ] E5 Folder download as ZIP streamed with Node built-ins only
- [ ] E6 Audit viewer polish: filters and pagination in Administration window

## Phase Z — Finish (only now)
- [ ] Z1 Rewrite docs/FINAL_REPORT.md honestly from scratch
- [ ] Z2 Make PROGRESS.md, STATUS.md, PLAN.md, API.md, HOST_SERVICE.md and README.md agree; run A3 self-checks
- [ ] Z3 Commit, push main, push tags, git fetch && git status -sb in sync; STOP
