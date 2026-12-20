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
- [x] 8.1 Non-admin install/start/stop/update/rollback/remove own apps
- [ ] 8.2 Admin-installed shared instances with per-user grants
- [ ] 8.3 "My apps" / "Shared with me" views
- [ ] 8.4 Ownership transfer
- [ ] 8.5 Per-instance data root and collision-free port allocation
- [x] Stage 8 security self-review (recorded in docs/DECISIONS.md; evidence: node --test host/test/*.test.js — 513 checks, 0 failures, 82 suites)
- [ ] Stage 8 exit criteria pass; tag commit stage-8-complete (8.2-8.5 unfinished; tag deleted per F1; re-tag only when Stage 8 is genuinely complete)
Last commit: f99799d test: live container acceptance checks pass against rootless Podman

## Stage 9 — CasaOS app compatibility
- [ ] 9.1 Compose-to-manifest translator (never run Compose)
- [ ] 9.2 Volume -> storage grant mapping
- [ ] 9.3 Port -> approved inbound port mapping
- [ ] 9.4 Limits/health -> resources
- [ ] 9.5 Multi-container -> service list
- [ ] 9.6 Refuse privileged/host-net/added caps/devices/docker.sock/bind-mounts-outside-roots/unrecognised keys
- [ ] 9.7 Tag -> digest resolution at import
- [ ] 9.8 Compatibility badge per app
- [ ] 9.9 CasaOS store repos as HTTPS repository sources
- [ ] 9.10 Acceptance run of 6-8 apps + >= 2 blocked
- [ ] Stage 9 security self-review
- [ ] Stage 9 exit criteria pass; tag commit stage-9-complete

## Stage 10 — Files app
- [ ] 10.1 Storage-broker-backed files app replacing in-memory view
- [ ] 10.2 Resumable size-limited upload
- [ ] 10.3 Range-request download
- [ ] 10.4 Create/rename/move/copy/delete
- [ ] 10.5 Bulk operations
- [ ] 10.6 Conflict handling
- [ ] 10.7 Atomic writes
- [ ] 10.8 Per-user trash with retention/restore
- [ ] 10.9 Search
- [ ] 10.10 Starred items
- [ ] 10.11 Typed path
- [ ] 10.12 Free space/quota display
- [ ] 10.13 Previews/thumbnails decoded out of rosd
- [ ] 10.14 Internal sharing via grants
- [ ] 10.15 Expiring/password-protected share links (opt-in)
- [ ] 10.16 WebDAV (opt-in, SMB deferred)
- [ ] 10.17 Per-user backup/restore (restore never overwrites existing files)
- [ ] 10.18 Container symlink non-following test
- [ ] Stage 10 security self-review
- [ ] Stage 10 exit criteria pass; tag commit stage-10-complete

## After Stage 10
- [ ] Write docs/FINAL_REPORT.md (per stage: what was built by file, tests added/results, what is NOT verified, BLOCKED items, every decision deserving human review)
- [ ] STOP (no features beyond this prompt)
