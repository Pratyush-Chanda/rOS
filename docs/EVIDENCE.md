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
