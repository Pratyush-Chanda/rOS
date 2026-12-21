======================================================================
PART B - THE SPEC (save verbatim to docs/SPEC.md)
======================================================================

STEP 0 - RECORD KEEPING (do first, commit, push)
a) Restore the ORIGINAL wording in docs/PROGRESS.md and UNTICK these items:
   9.7 Tag -> digest resolution at import
   9.8 Compatibility badge per app
   9.9 CasaOS store repos as HTTPS repository sources
   9.10 Acceptance run of 6-8 apps + >= 2 blocked
   Also untick "Stage 9 security self-review", and leave the stage exit lines unticked.
b) Add every item below (R3.0 ... R7.x) to PROGRESS.md as unticked checkboxes with these exact ids. Tick R1 and R2.
c) Create docs/EVIDENCE.md and docs/design/ if missing.

----------------------------------------------------------------------
R3 - STAGE 9: MAKE CASAOS COMPATIBILITY REAL
----------------------------------------------------------------------

R3.0 Survey real CasaOS files BEFORE writing code.
- Fetch the official CasaOS app store repository (try https://github.com/IceWhaleTech/CasaOS-AppStore; layout is believed to be Apps/<AppName>/docker-compose.yml). Use `git clone --depth 1` or the GitHub API. Do not commit its content to this repo.
- Parse every Apps/*/docker-compose.yml with the vendored parser and write docs/design/casaos-format.md containing: how many apps; the frequency of every top-level key and every service-level key (including x-casaos subkeys); how many use image tags vs digests; how many use network_mode host, privileged, devices, cap_add, docker.sock; how many use /DATA/AppData/$AppID, /DATA/<other>, and named volumes; which $VARIABLES appear; how port mappings are written (short vs long form, with or without interface); how many are multi-service.
- Every rule in R3.1-R3.6 below is a starting point. If the real data contradicts a rule or reveals a very common key not covered, log it in DECISIONS.md and handle it conservatively (ignored-and-listed if provably harmless, otherwise refused with a clear reason).
- Test: host/test/compose-corpus.test.js runs the analyser (R3.1) over small hand-written fixtures that copy the REAL patterns you observed (do not copy store files; write your own fixtures).

R3.1 New analyser: host/compose-import.js (keep host/compose.js and its existing exports and tests working).
- Export `analyseCompose(input, { storageRoots, appId, homeRootId, hostArch })` returning, WITHOUT throwing and WITHOUT refusing the whole document at the first problem:
  { ok:true, appId, badge, display, services:[ { name, status:"ok"|"changed"|"blocked", manifest|null, changes:[{kind,detail}], ignored:[{key,reason}], notes:[{kind,detail}], refusals:[{reason,detail}] } ], documentIgnored:[...], documentRefusals:[...] }
  or { ok:false, reason, detail } only when the document itself is unreadable (too large, bad YAML, not an object, no services).
- Badge: "blocked" if any service or the document has any refusal; else "works with changes" if any service has any `changes` or `ignored` entry; else "works". `notes` never downgrade the badge (e.g. "tag resolved to digest").
- A service with refusals has manifest:null. The whole app is blocked and not installable, but the report lists EVERY refusal found (collect them all, do not stop at the first).
- Reuse the existing refusal reason names where they exist; add new ones as snake_case strings.

R3.2 Key rules (inside analyseCompose).
- Document level allowed: `name`, `version`, `services`, `x-casaos` (R3.8), top-level `volumes` and `networks` ONLY when every entry is null or an empty object (otherwise refuse `top_level_volume_options_not_supported` / `network_options_not_supported`; `external: true` is always refused). Anything else: refuse `unrecognised_key`.
- Service level IGNORED-AND-LISTED (harmless to security; each appears under `ignored` with a one-line reason): restart ("rOS manages restarts"), container_name, hostname, domainname, labels, healthcheck, depends_on, stdin_open, tty, pull_policy, logging, init, platform, expose, x-casaos (service-level), mem_reservation, cpu_shares.
- Service level SUPPORTED: image, entrypoint, command (R3.3), environment, ports, volumes, mem_limit, cpus, deploy.resources.limits.memory and deploy.resources.limits.cpus (map to the same resources; any other `deploy` key is refused; `deploy.replicas` > 1 refused), networks (allowed only as plain names or a list with no options; ignore with note "rOS gives each application its own private network").
- Service level STILL REFUSED (with a reason): privileged, cap_add, devices, network_mode, pid, ipc, security_opt, sysctls, tmpfs, user, build, extra_hosts, dns, ulimits, and anything unrecognised. `cap_drop` stays as it is today.
- Environment accepted as a map or as a list of KEY=VALUE strings; validate keys and values as the existing code does.

R3.3 `command` support.
- Read host/manifest.js (runtime validation, ~lines 140-215) and host/runtime-container.js.
- Add an additive, validated runtime field `command` (array of strings, each at most 500 chars, at most 64 parts) to manifest schema v1 and to each services[] entry, and make the container adapter pass it after the image. Update docs/MANIFEST.md and docs/CONTAINERS.md.
- Compose `command` accepted as an array, or as a string that contains no quotes, backslashes, `$`, `;`, `|`, `&`, `>`, `<`, backticks or newlines (split on spaces). Anything else: refuse `command_not_supported`.
- Tests with the fake engine: the argument vector contains the command parts as separate arguments (never joined into a shell string); too-long/too-many parts refused.

R3.4 Variables and volumes.
- Variables, substituted in image, environment values, volumes, ports and command: `$AppID`/`${AppID}` -> the application id; `$PUID`/`${PUID}` and `$PGID`/`${PGID}` -> "0" (log this choice; revisit if the live run shows it breaks apps); `$TZ`/`${TZ}` -> "UTC". Any other `$NAME` or `${NAME}` (except `$$` which is a literal `$`): refuse `unknown_variable`.
- Read how apps.js creates the per-instance data root `app-data:<id>` (Stage 8.5, around lines 220-250 and 380-420) and how manifest permissions.storage names roots. Then add two symbolic root names to the manifest storage schema (additive, validated, documented): `@app-data` (resolved at install to `app-data:<id>`) and `@home` (resolved at install to the installing owner's home root). Resolution happens server-side at install; unresolvable -> install refused. Tests for both.
- Mapping rules, evaluated in this order:
  1. `/DATA/AppData/$AppID[/sub]` -> {root:"@app-data", path:"sub", access}. Change note: "mapped to the application's own data folder".
  2. `/DATA/<Folder>[/sub]` (any other folder under /DATA) -> {root:"@home", path:"<Folder>/<sub>", access}. Change: "mapped /DATA/<Folder> to your home folder <Folder>; requires a storage grant you approve".
  3. A named volume (no leading slash) -> {root:"@app-data", path:"volumes/<name>", access}. The name must be declared in top-level `volumes` or used by one service; mode ro/rw as written. Change: "named volume stored in the application's data folder".
  4. An absolute path inside a configured storage root -> as today.
  5. Anything else: refuse `bind_mount_outside_root`.
  Normalise paths with the existing helpers; reject `..`, backslashes, control characters, NUL.

R3.5 Ports.
- Keep loopback-only publication. Accept short forms "8080:80", "127.0.0.1:8080:80", and long form ({target, published, protocol}); tcp only; udp -> refuse `protocol_not_supported`. For the "8080:80" form add change: "published on 127.0.0.1 only (Compose would publish on all interfaces)". A publish address other than loopback: refuse as today. A bare container port: refuse as today.
- Read apps.js port allocation (Stage 8.5). If the allocator assigns the real host port at install, make the preview show "requested <n>, assigned at install".

R3.6 Outbound network (owner decision: apps that need network may use it).
- Read docs/CONTAINERS.md and host/runtime-container.js: today approved inbound ports use an internal network (no outbound).
- Imported applications ask for `network.outbound: true`. When outbound is approved, the adapter must use a per-instance NON-internal network, still publishing ports on 127.0.0.1 only, and the read-back verification must be updated to match (do not weaken it for the other cases). When outbound is not approved, behaviour is unchanged.
- The approval text shown on the desktop must say plainly: "This application can connect to the internet and other networks. This access is granted, not isolated." Tests with the fake engine for both cases; docs updated.

R3.7 Tag-to-digest resolution: host/registry.js.
- `parseImageReference(ref)` -> {registry, repository, tag|digest}. Rules: no registry -> docker.io; a single-component repository on docker.io gets the `library/` prefix; no tag -> `latest` (add note); repository must match lowercase `[a-z0-9]+([._-][a-z0-9]+)*(/...)*`; maximum length 255; reject whitespace, `..`, uppercase repositories, URLs and schemes.
- `resolveDigest(ref, { fetch, allowlist, timeoutMs: 8000 })`: only registries on the allowlist (config key `registryAllowlist`, default docker.io, ghcr.io, lscr.io, quay.io; add it to host/config.js with validation; unknown config keys stay errors; document in docs/HOST_SERVICE.md). Algorithm: GET https://<registry-host>/v2/<repository>/manifests/<tag> (docker.io uses registry-1.docker.io) with Accept for OCI image index, Docker manifest list, OCI manifest and Docker manifest v2. On HTTP 401 read the `WWW-Authenticate: Bearer realm=...,service=...,scope=...` challenge, fetch a token from the realm (the realm must be https and its hostname must be on a fixed per-registry realm list: auth.docker.io for docker.io; ghcr.io; quay.io; lscr.io follows ghcr.io), then retry once. Digest = the `Docker-Content-Digest` header, otherwise sha256 of the response body. Pin the INDEX/list digest when one is returned. Maximum body 4 MB, at most 3 redirects with every hop re-validated, maximum 20 s total.
- Reuse the SSRF protection already in host/repository.js (`createSafeFetch`, `isPublicAddress`, `isPublicHostname`). Export what you need from there instead of copying it.
- Return {digest:"sha256:<64 hex>", pinned:"<registry>/<repository>@sha256:<hex>"}; validate the digest with a strict regex.
- Per-user rate limit (20 resolutions per minute) and a 5-minute in-memory cache. Audit each resolution.
- Tests with a fake `fetch`: bearer-token flow; digest from header vs computed; index digest; unsupported registry; realm on a non-allowed host; redirect to a private IP blocked; oversize body; timeout; malformed digest; hostile tag strings; rate limit; cache hit. Plus ONE env-gated live test (ROS_LIVE_REGISTRY=1) resolving a small real image from Docker Hub.
- analyseCompose takes a `resolveImage(ref)` callback. Tagged images that resolve become notes ("<tag> resolved to <digest>"); unresolvable -> refusal `image_not_resolvable`. Already-pinned images pass through.

R3.8 x-casaos display metadata (display only; it NEVER affects permissions).
- Believed layout (verify in R3.0): top-level `x-casaos` with `title`, `tagline`, `description` (each a map keyed by language like en_US, or a string), `category`, `author`, `developer`, `icon` (URL), `architectures` (list), `main` (service name), `port_map` (string), `index` (path), `scheme`.
- Extract: title (<= 80 chars), tagline (<= 160), description (<= 2000), category (<= 40), author/developer (<= 80), icon URL (must be https; kept as TEXT only; neither the host nor the desktop ever fetches it; the desktop shows a letter icon), web UI hint {port (digits only), index (starts with /, <= 100 chars), scheme (http|https)}. Prefer en_US/en_us, else the first string value. Strip control characters.
- `architectures`: if present and the host architecture (map process.arch: x64 -> amd64, arm64 -> arm64) is not listed, add refusal `architecture_not_supported`.
- Tests: missing/garbage/oversized/non-string values; HTML in strings stays literal text; a hostile icon URL (javascript:, data:, http:) is dropped.

R3.9 Import API (wire into host/api.js and host/server.js; document in docs/API.md).
- Find the permission and code path used by the existing app-install route (read host/api.js and host/policy.js) and require the same permission for import, so non-admin users can import into their own scope.
- `POST /api/v1/apps/import/preview` body {compose?: string, store?: {source, app}, appId?: string}. Server-side only: for `store`, fetch the compose file from the registered store source (never trust client-supplied manifests). Returns {previewId, appId, badge, display, services:[...as in R3.1 plus resolved:[{from,to}]], permissionsRequested:{storage:[...], inboundPorts:[...], outbound:true|false}, quota:{...the caller's remaining quota...}}.
- previewId: 256-bit random token, stored in memory bound to the actor, valid 15 minutes, holding the translated manifests. At most 20 live previews per user.
- `POST /api/v1/apps/import/commit` body {previewId, services?: [names]} -> for each selected service (default all): re-run validateManifest and then the SAME install path as `POST /api/v1/apps` (quota, role ceilings, owner = actor, journalled install, permission requests pending approval). A blocked preview -> 409 `blocked`; an unknown/expired previewId -> 404; someone else's previewId -> 404. Response lists the installed apps.
- Keep `POST /api/v1/compose/translate` for now but mark it translate-only/deprecated in docs.
- Audit events: apps.import.preview, apps.import.commit. Tests: end to end over HTTP as a NON-admin; cross-user previewId use refused; quota exceeded at commit; blocked app cannot commit; expiry; response never contains secrets or raw error stacks.

R3.10 Store repositories (item 9.9).
- Read host/repository.js (addSource, validation, refresh/entries) and docs for the repository track. Add a source kind `casaos-store` whose url is a GitHub repository URL (https://github.com/<owner>/<repo>[/tree/<branch>]). Use the GitHub trees API (https://api.github.com/repos/<owner>/<repo>/git/trees/<branch>?recursive=1) to list paths matching ^Apps/[^/]+/docker-compose\.yml$, and https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<path> to fetch each file. If R3.0 shows a different layout, adapt and log it.
- Limits: at most 400 apps per refresh; each compose file at most 256 KB; concurrency 4; 120 s total; a failure on one app is recorded for that app and does not fail the refresh. All fetching goes through the existing safe fetch.
- Each store entry stores: app name, compose file path, compose sha256, badge, display metadata, refusal reasons, `importable` (badge != blocked). Import from a store entry re-fetches and re-analyses server-side (R3.9).
- Admin-only to add/remove/refresh sources (as the existing repository track). All users can list entries and import.
- Tests with a fake fetch: tree listing, per-app failure, size cap, app cap, SSRF-hostile URLs, non-GitHub URL refused, badge per entry.

R3.11 Live acceptance run (item 9.10), gated by ROS_LIVE_ACCEPTANCE=1: host/test/casaos-live.test.js.
- Prerequisites: rootless engine, internet. Start rosd against a temp state dir with container execution enabled. Create an administrator and a non-admin user.
- Add the official store as a `casaos-store` source and refresh. Choose 6-8 real apps from it that should work and have SMALL images (prefer < 300 MB), such as a password manager (Vaultwarden), a file browser (Filebrowser), a status monitor (Uptime Kuma), a notes app (Memos), a developer-tools app (IT-Tools) or a PDF tool, a lightweight media server or sync tool if small enough. Choose at least 2 that MUST be blocked (e.g. Home Assistant or AdGuard Home for host networking/privileged/port 53; Portainer or Watchtower for docker.sock). If these are absent, choose equivalents. Record exactly which apps you chose and why.
- For each working app, as the NON-ADMIN user through the HTTP API only: preview -> assert the expected badge -> commit -> approve the pending permissions -> start -> poll 127.0.0.1:<assigned port> until an HTTP response with status < 500 (timeout 120 s) -> stop -> remove. For ONE app also test update and rollback (a second compose pinning a different older tag/digest of the same image). For each blocked app: assert the preview is blocked with the expected refusal reasons and commit is refused.
- Clean up every container, network, volume and image afterwards. Write docs/ACCEPTANCE.md: a table (app, badge, import, install, start, HTTP status, stop, remove, notes) with REAL results. If an app fails, record why (for example "needs root init", "needs a device") and what you changed or why it is a known limitation. Do not hide failures; failures are findings.
- Tick R3.11 only when the run really happened and docs/ACCEPTANCE.md has real results.

R3.12 Re-tick the originals honestly. 9.7 (R3.7), 9.8 (R3.1, R3.9, and the desktop badge in R4.2), 9.9 (R3.10), 9.10 (R3.11): tick each ONLY when its R-items are DONE. Then complete the Stage 9 security self-review (A5): SSRF in the registry resolver and store fetcher, YAML parser limits, variable substitution injection, path mapping escapes, preview-token handling, quota bypass, output escaping.

----------------------------------------------------------------------
R4 - DESKTOP: APPS (Stage 8 and Stage 9 UI)
----------------------------------------------------------------------
Read lib/desktop/appmanager.js and initrd/init/modules/hostclient.js first. All untrusted values via textContent only.
R4.1 Import tab: replace the translate-only flow with preview/commit: paste Compose or pick from a store; show badge chip (works / works with changes / blocked), display metadata (title, tagline, description as plain text), each service with its `changes`, `ignored` ("these Compose settings were ignored: key - reason"), `notes`, `refusals`, resolved digests (from -> to), requested permissions (storage folders, ports, outbound network). Blocked previews show reasons and no Install button.
R4.2 Store tab: list entries of registered store sources with badge chips, search by name, category filter, and an Import button that opens the preview. Administrators get add/remove/refresh controls.
R4.3 Approval screen: lists each permission; outbound network shows exactly: "This application can connect to the internet and other networks. This access is granted, not isolated."
R4.4 Quota for non-admins: add `GET /api/v1/users/me/quota` (any signed-in user; returns only that user's limits and usage: storage, apps, CPU, memory) with tests, and show it in the Applications window and Files app.
R4.5 Existing items: My apps / Shared with me / Share dialog / Transfer dialog / Rollback / open-link-per-port are done; keep them working and covered by the browser harness.
R4.6 Launcher and dock: friendly app names and icons (no raw ids); remove the leftover `test` app; hide or disable host-dependent windows in no-host mode with a clear "no host connected" message; window minimise/maximise/close controls drawn with CSS or inline SVG, not rare emoji glyphs; single tap opens desktop icons on touch devices.
R4.7 Browser verification: add checks to tests/run.html for the Import tab (using a stubbed host), the Store tab, the approval text, no-host mode, and keyboard navigation. Run in Chromium, Firefox and WebKit. Record real output in EVIDENCE.md.
R4.8 Stage 8 completion: when 8.1-8.5 and R4.1-R4.7 are done, do the Stage 8 security self-review and tag per A5.
R4.9 Stage 9 completion: when R3.x and R4 are done, tag per A5.

----------------------------------------------------------------------
R5 - STAGE 10 BACKEND (finish every item)
----------------------------------------------------------------------
Existing: host/files.js (14 endpoints) over the storage broker, with trash, search, quota. Extend it.
R5.1 (10.2) Resumable chunked upload: POST /api/v1/files/uploads (create session: root, path, total size, sha256 optional) -> PUT /api/v1/files/uploads/{id} with Content-Range chunks -> POST .../complete. Per-chunk cap 8 MB, total cap configurable (default 2 GB), quota reservation at creation, SHA-256 check on completion when given, session expiry 24 h with a cleanup task, at most 3 concurrent sessions per user; temp data in a hidden per-root area that is excluded from listings and from backups; completion uses the atomic write of R5.3.
R5.2 (10.5) Bulk operations: POST /api/v1/files/bulk with {op: move|copy|delete|restore, items:[...] up to 200}; per-item result {ok, reason}; one failure never aborts the others; every item individually authorised.
R5.3 (10.7) Atomic writes: write to a temp file in the same directory, fsync, rename, fsync the directory. No in-place O_TRUNC. Tests with injected failures (crash between steps leaves the old content intact).
R5.4 (10.8) Trash retention: configurable retention days enforced by a scheduled task in host/tasks.js; restore (createOnly) and permanent delete.
R5.5 (10.10, 10.11) Starred items and typed path: starred stored in per-user state (not inside shared roots); typed paths canonicalised through the broker; routes GET/POST/DELETE /api/v1/files/starred.
R5.6 (10.12) Free space and quota reporting endpoint (per root and for the user).
R5.7 (10.14) Internal sharing: share a folder or file with another user (read-only or read-write grant), "Shared with me" listing, revocation; only the root owner or an administrator with the right permission may share; audited.
R5.8 (10.15) Share links (flag `shareLinks`, default OFF): 256-bit random token stored hashed; required expiry with a configurable maximum (default 7 days, max 30); optional password hashed with crypto.scrypt; read-only; single file or folder subtree; revocable; rate-limited per IP and per token; audited; served from a separate route /s/{token} scoped strictly through the broker; never reveals paths above the shared item; content served with Content-Disposition: attachment, X-Content-Type-Options: nosniff and a restrictive CSP.
R5.9 (10.16) WebDAV (flag `webdav`, default OFF): class 1 plus minimal LOCK/UNLOCK for client compatibility; methods OPTIONS, PROPFIND (Depth 0 and 1 only), GET, HEAD, PUT, MKCOL, DELETE, MOVE, COPY; all through the Files service and grants; authentication by per-user revocable app passwords (hashed, read-only or read-write, rate-limited, shown once at creation); loopback only unless LAN publishing is enabled.
R5.10 (10.17) Per-user backup and restore of the user's own roots via host/backup.js: a user can trigger and list their own backups; restore never overwrites existing files; quota-aware; hidden upload/trash internals handled.
R5.11 (10.18) Live symlink test (ROS_LIVE_SYMLINKS=1): a real container writes symlinks, hardlinks and runs a symlink-swap race inside its bind mount pointing outside it; list, read, write, search, trash, backup, share links and WebDAV must never follow or leak outside the granted root. Real results in docs/ACCEPTANCE.md.
R5.12 Stage 10 security self-review (traversal, symlinks, TOCTOU, token handling, password handling, header injection, DoS through uploads/search/bulk, quota bypass through trash or uploads).

----------------------------------------------------------------------
R6 - DESKTOP: FILES
----------------------------------------------------------------------
Read the existing Files code in lib/desktop/desktop.js and the .rdi diskette code first.
R6.1 Broker-backed Files app for host data. The .rdi workflow stays as a separate "Diskette" location; with no host (demo mode) the existing in-memory view keeps working. Locations: My files, Shared with me, Trash, Starred, Diskette.
R6.2 Features: breadcrumb and typed path; upload with progress and resume; download; create/rename/move/copy/delete; multi-select bulk actions; search; star; trash restore/purge; free-space and quota bar (uses R4.4); share dialog (user grants, and share links only when the flag is on); backup/restore controls.
R6.3 Previews/thumbnails client-side only: browser-native image/audio/video/text; PDF in a sandboxed iframe or download; thumbnails via canvas. User content is never rendered as inline HTML/SVG from the host origin.
R6.4 Touch support (single tap opens), keyboard navigation, no raw ids in the UI.
R6.5 Browser harness checks for every new window in Chromium, Firefox and WebKit, host and no-host mode.
R6.6 Stage 10 completion and tag per A5.

----------------------------------------------------------------------
R7 - FINISH
----------------------------------------------------------------------
R7.1 Rewrite docs/FINAL_REPORT.md honestly: per stage, what was built by file, tests added/results, what is live-verified vs not, BLOCKED items with reasons, and every decision that needs human review (especially: registry resolver, store fetcher, import preview tokens, share links, WebDAV, uploads).
R7.2 Make sure docs/PROGRESS.md, docs/STATUS.md, PLAN.md, docs/API.md and the final report agree with each other and with the code.
R7.3 Commit, push main, `git fetch && git status -sb` shows in sync. Then STOP. Add no features beyond this spec.

ORDER OF WORK: STEP 0, R3.0, R3.1, R3.2, R3.3, R3.4, R3.5, R3.6, R3.7, R3.8, R3.9, R3.10, R3.11, R3.12, R4.1-R4.9, R5.1-R5.12, R6.1-R6.6, R7.
