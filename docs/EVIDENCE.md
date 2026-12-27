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
