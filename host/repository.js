/**
 * Application repository (Stage 6).
 *
 * The Stage 4 catalogue is a local directory of manifest files. This module adds a
 * layer on top of it: a set of *named sources*. A source is a configured place where
 * application manifests come from. A `local` source is the operator's own catalogue
 * directory. An `http` source is a remote index that can be refreshed.
 *
 * A refresh fetches a JSON index over HTTPS, validates every embedded manifest, and
 * writes the manifests into the local catalogue directory. The manifests still name
 * their container images by digest: the repository layer does not weaken the manifest
 * rules, it only decides *where* a manifest comes from.
 *
 * Everything that arrives from a remote source is untrusted. A manifest is validated
 * with the same `parseManifest` the local catalogue uses, its id is checked against
 * the filename rules before it is used as a filename, and the request that fetches it
 * sends no credentials and no cookies and refuses to follow a redirect.
 *
 * The service records which manifests it wrote and which source each one came from,
 * in `<stateDir>/repository.json`. That record is what lets a refresh replace the
 * manifests it owns and leave the manifests the operator put in the catalogue by hand
 * alone.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { parseManifest } from "./manifest.js";
import { API_PREFIX, json } from "./routes.js";

/** The index schema this service understands. */
export const REPOSITORY_INDEX_SCHEMA_VERSION = 1;

/** The largest index this service will read. */
export const MAX_INDEX_BYTES = 5 * 1024 * 1024;

/** The number of history entries kept in the state file. */
export const REPOSITORY_HISTORY_LIMIT = 100;

/** A source id. Also the rule for a filename, because a manifest id becomes one. */
export const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const SOURCE_KINDS = Object.freeze(["local", "http"]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The reason a failure maps onto an HTTP status and an error code.
 */
const REASON_STATUS = {
  invalid_source_id: [400, "invalid_input"],
  invalid_kind: [400, "invalid_input"],
  invalid_url: [400, "invalid_input"],
  unsupported_scheme: [400, "invalid_input"],
  already_exists: [409, "conflict"],
  not_found: [404, "not_found"],
  invalid_index: [400, "invalid_input"],
  unsupported_index_version: [400, "invalid_input"],
  invalid_manifest: [400, "invalid_input"],
  duplicate_id: [400, "invalid_input"],
  unsupported_content_type: [415, "unsupported_media_type"],
  index_too_large: [413, "too_large"],
  redirect_refused: [400, "invalid_input"],
  fetch_failed: [400, "invalid_input"],
  catalogue_unavailable: [503, "unavailable"],
  write_failed: [500, "internal_error"],
};

/**
 * Validate a repository index document.
 *
 * The index is JSON of the form:
 *
 *   { "schemaVersion": 1, "entries": [ { "id": "...", "version": "...",
 *     "manifest": { ...a full manifest... } } ] }
 *
 * Every embedded manifest is validated with `parseManifest`, which is what enforces
 * digest pinning for OCI images. A manifest that names an image by tag is refused.
 *
 * Returns { ok: true, entries } or { ok: false, reason, detail }.
 */
export function validateIndex(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "invalid_index" };
  }
  if (raw.schemaVersion === undefined || raw.schemaVersion === null) {
    return { ok: false, reason: "invalid_index", detail: "missing_schema_version" };
  }
  if (raw.schemaVersion !== REPOSITORY_INDEX_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: "unsupported_index_version",
      detail: `expected ${REPOSITORY_INDEX_SCHEMA_VERSION}, received ${String(raw.schemaVersion)}`,
    };
  }
  if (!Array.isArray(raw.entries)) {
    return { ok: false, reason: "invalid_index", detail: "entries_not_an_array" };
  }

  const entries = [];
  const seen = new Set();
  for (const entry of raw.entries) {
    if (!isPlainObject(entry)) {
      return { ok: false, reason: "invalid_index", detail: "entry_not_an_object" };
    }
    // The id in the index entry is checked as well as the id in the manifest: it is
    // the second name the remote host gives the manifest, and it must not be usable
    // as something other than a plain name.
    if (typeof entry.id !== "string" || !SOURCE_ID_PATTERN.test(entry.id)) {
      return { ok: false, reason: "invalid_manifest", detail: "invalid_entry_id" };
    }
    if (entry.version !== undefined && typeof entry.version !== "string") {
      return { ok: false, reason: "invalid_manifest", detail: "invalid_entry_version" };
    }
    if (!isPlainObject(entry.manifest)) {
      return { ok: false, reason: "invalid_manifest", detail: "missing_manifest" };
    }

    // The manifest is validated by the same parser the local catalogue uses. The
    // manifest is serialised first because that parser takes text: the result is
    // that a remote manifest is held to exactly the rules a local one is.
    let parsed;
    try {
      parsed = parseManifest(JSON.stringify(entry.manifest));
    } catch (error) {
      return { ok: false, reason: "invalid_manifest", detail: "unserialisable_manifest" };
    }
    if (!parsed.ok) {
      return { ok: false, reason: "invalid_manifest", detail: parsed.reason };
    }
    const manifest = parsed.manifest;

    if (seen.has(manifest.id)) {
      return { ok: false, reason: "duplicate_id", detail: manifest.id };
    }
    seen.add(manifest.id);

    entries.push({
      id: manifest.id,
      version: manifest.version,
      label: manifest.name,
      image: manifest.runtime?.kind === "oci" ? manifest.runtime.image ?? null : null,
      manifest,
    });
  }

  return { ok: true, entries };
}

/**
 * Parse and validate an index document in one step.
 * Returns { ok: true, entries } or { ok: false, reason, detail }.
 */
export function parseIndex(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: "invalid_index", detail: "invalid_json" };
  }
  return validateIndex(parsed);
}

/**
 * Create the repository service.
 *
 * catalogue:  the Stage 4 catalogue. Its `directory` is where a refreshed manifest
 *             is written; its `read()` is what the merged listing is built from.
 * stateDir:   where the repository state file lives.
 * fetchImpl:  the fetch used to retrieve a remote index. Injected so the tests never
 *             touch the network.
 */
export function createRepositoryService({
  catalogue,
  stateDir,
  logger = null,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
} = {}) {
  if (!catalogue || typeof catalogue.read !== "function") {
    throw new Error("createRepositoryService needs a catalogue");
  }
  if (typeof stateDir !== "string" || !stateDir) {
    throw new Error("createRepositoryService needs a stateDir");
  }

  const stateFile = path.join(stateDir, "repository.json");
  const catalogueDir = catalogue.directory ?? null;

  // --- state --------------------------------------------------------------------

  function emptyState() {
    return { version: 1, sources: [], manifests: {}, history: [] };
  }

  function load() {
    let text;
    try {
      text = fs.readFileSync(stateFile, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return emptyState();
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      logger?.error("Repository state is not valid JSON; starting from an empty state", {
        file: path.basename(stateFile),
      });
      return emptyState();
    }
    if (!isPlainObject(parsed)) return emptyState();
    const state = emptyState();
    if (Array.isArray(parsed.sources)) {
      state.sources = parsed.sources.filter(
        (source) => isPlainObject(source) && typeof source.id === "string",
      );
    }
    if (isPlainObject(parsed.manifests)) {
      state.manifests = parsed.manifests;
    }
    if (Array.isArray(parsed.history)) {
      state.history = parsed.history.filter((entry) => isPlainObject(entry));
    }
    return state;
  }

  function save(state) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${stateFile}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, stateFile);
    try {
      fs.chmodSync(stateFile, 0o600);
    } catch {
      // Best effort: the file was created with mode 0600 above.
    }
  }

  // --- helpers ------------------------------------------------------------------

  function findSource(state, id) {
    return state.sources.find((source) => source.id === id) ?? null;
  }

  function digestOf(manifest) {
    return crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  }

  /** Write a file atomically, with mode 0600. */
  function writeAtomic(file, text) {
    const temporary = `${file}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(temporary, text, { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (error) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // Nothing to clean up.
      }
      throw error;
    }
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort.
    }
  }

  function removeFile(file) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  // --- sources ------------------------------------------------------------------

  /**
   * Add a source.
   * Returns { ok: true, source } or { ok: false, reason }.
   */
  function addSource({ id, label = null, url = null, kind } = {}) {
    if (typeof id !== "string" || !SOURCE_ID_PATTERN.test(id)) {
      return { ok: false, reason: "invalid_source_id" };
    }
    if (typeof kind !== "string" || !SOURCE_KINDS.includes(kind)) {
      return { ok: false, reason: "invalid_kind" };
    }

    let normalisedUrl = null;
    if (kind === "http") {
      if (typeof url !== "string" || !url.trim()) {
        return { ok: false, reason: "invalid_url" };
      }
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return { ok: false, reason: "invalid_url" };
      }
      // Only https is accepted. A plain http source would carry the index in the
      // clear and could be redirected anywhere; a file: or data: source would not
      // be a remote host at all.
      if (parsed.protocol !== "https:") {
        return { ok: false, reason: "unsupported_scheme" };
      }
      normalisedUrl = parsed.toString();
    } else {
      // A local source is the operator's own catalogue directory. It has no URL,
      // and one is refused rather than stored, because a stored path would be a
      // host path that could later be shown to a browser.
      if (url !== null && url !== undefined && url !== "") {
        if (typeof url !== "string") return { ok: false, reason: "invalid_url" };
        let parsed = null;
        try {
          parsed = new URL(url);
        } catch {
          parsed = null;
        }
        return parsed
          ? { ok: false, reason: "unsupported_scheme" }
          : { ok: false, reason: "invalid_url" };
      }
    }

    if (label !== null && label !== undefined && typeof label !== "string") {
      return { ok: false, reason: "invalid_source_id" };
    }

    const state = load();
    if (findSource(state, id)) {
      return { ok: false, reason: "already_exists" };
    }

    const source = {
      id,
      label: typeof label === "string" && label.trim() ? label.trim().slice(0, 100) : id,
      kind,
      url: normalisedUrl,
      lastRefreshedAt: null,
      entryCount: 0,
      error: null,
    };
    state.sources.push(source);
    save(state);
    logger?.info("Repository source added", { id, kind });
    return { ok: true, source };
  }

  /**
   * Remove a source and the manifests it wrote.
   * Returns { ok: true } or { ok: false, reason: "not_found" }.
   */
  function removeSource(id) {
    const state = load();
    const source = findSource(state, id);
    if (!source) return { ok: false, reason: "not_found" };

    // The manifests this source wrote are removed with it. They are the service's
    // own files; the manifests the operator placed by hand are untouched.
    const removed = [];
    for (const [manifestId, record] of Object.entries(state.manifests)) {
      if (!isPlainObject(record) || record.sourceId !== id) continue;
      if (typeof record.file !== "string") continue;
      if (catalogueDir) {
        const file = path.join(catalogueDir, path.basename(record.file));
        try {
          removeFile(file);
          removed.push({ id: manifestId, version: record.version ?? null });
        } catch (error) {
          logger?.warn("Repository manifest could not be removed", { id: manifestId });
        }
      }
      delete state.manifests[manifestId];
    }

    state.sources = state.sources.filter((entry) => entry.id !== id);
    for (const entry of removed) {
      pushHistory(state, {
        sourceId: id,
        action: "removed",
        id: entry.id,
        version: entry.version,
      });
    }
    save(state);
    logger?.info("Repository source removed", { id });
    return { ok: true };
  }

  function pushHistory(state, entry) {
    const history = Array.isArray(state.history) ? state.history : [];
    history.push({
      at: now().toISOString(),
      sourceId: entry.sourceId,
      action: entry.action,
      id: entry.id,
      version: entry.version ?? null,
    });
    while (history.length > REPOSITORY_HISTORY_LIMIT) history.shift();
    state.history = history;
  }

  /**
   * The configured sources.
   */
  function sources() {
    const state = load();
    return state.sources.map((source) => ({
      id: source.id,
      label: source.label ?? source.id,
      kind: source.kind,
      url: source.url ?? null,
      lastRefreshedAt: source.lastRefreshedAt ?? null,
      entryCount: entryCountFor(state, source),
      error: source.error ?? null,
    }));
  }

  function entryCountFor(state, source) {
    if (source.kind === "local") {
      // The local source is the operator's own directory: everything in the
      // catalogue that no remote source claims.
      const claimed = new Set(
        Object.entries(state.manifests)
          .filter(([, record]) => isPlainObject(record) && record.sourceId !== source.id)
          .map(([manifestId]) => manifestId),
      );
      let count = 0;
      for (const entry of catalogue.read().entries) {
        if (!claimed.has(entry.manifest.id)) count += 1;
      }
      return count;
    }
    let count = 0;
    for (const record of Object.values(state.manifests)) {
      if (isPlainObject(record) && record.sourceId === source.id) count += 1;
    }
    return count;
  }

  // --- entries ------------------------------------------------------------------

  /**
   * The merged catalogue listing: every manifest the configured sources make
   * visible, with the source it came from.
   */
  function entries() {
    const state = load();
    const result = catalogue.read().entries.map((entry) => {
      const manifest = entry.manifest;
      const record = state.manifests[manifest.id];
      return {
        id: manifest.id,
        version: manifest.version,
        label: manifest.name,
        sourceId: isPlainObject(record) ? record.sourceId ?? null : null,
        image: manifest.runtime?.kind === "oci" ? manifest.runtime.image ?? null : null,
      };
    });
    result.sort((a, b) => a.id.localeCompare(b.id));
    return result;
  }

  /**
   * The bounded refresh history.
   */
  function history() {
    const state = load();
    return state.history.map((entry) => ({
      at: entry.at ?? null,
      sourceId: entry.sourceId ?? null,
      action: entry.action ?? null,
      id: entry.id ?? null,
      version: entry.version ?? null,
    }));
  }

  // --- remote index -------------------------------------------------------------

  /**
   * Fetch a remote index.
   *
   * The request carries no credentials and no cookies, and redirects are not
   * followed: a 3xx answer is refused rather than chased, so a source cannot bounce
   * the service to another host or to another scheme.
   */
  async function fetchIndex(source) {
    let response;
    try {
      response = await fetchImpl(source.url, {
        redirect: "manual",
        credentials: "omit",
        headers: { accept: "application/json" },
      });
    } catch (error) {
      return { ok: false, reason: "fetch_failed", detail: error.message };
    }
    if (!response || typeof response !== "object") {
      return { ok: false, reason: "fetch_failed", detail: "no_response" };
    }

    const status = Number(response.status ?? 0);
    if (status >= 300 && status < 400) {
      return { ok: false, reason: "redirect_refused", detail: String(status) };
    }
    if (response.ok === false || (Number.isFinite(status) && status >= 400)) {
      return { ok: false, reason: "fetch_failed", detail: String(status) };
    }

    const headers = response.headers;
    const contentType = headers && typeof headers.get === "function" ? headers.get("content-type") : null;
    if (contentType) {
      const mediaType = String(contentType).split(";")[0].trim().toLowerCase();
      if (mediaType !== "application/json") {
        return { ok: false, reason: "unsupported_content_type", detail: mediaType };
      }
    }

    const contentLength =
      headers && typeof headers.get === "function" ? headers.get("content-length") : null;
    if (contentLength !== null && contentLength !== undefined && contentLength !== "") {
      const declared = Number.parseInt(contentLength, 10);
      if (Number.isFinite(declared) && declared > MAX_INDEX_BYTES) {
        return { ok: false, reason: "index_too_large", detail: String(declared) };
      }
    }

    let text;
    try {
      text = await response.text();
    } catch (error) {
      return { ok: false, reason: "fetch_failed", detail: "body_unreadable" };
    }
    if (typeof text !== "string") {
      return { ok: false, reason: "fetch_failed", detail: "body_not_text" };
    }
    if (Buffer.byteLength(text, "utf8") > MAX_INDEX_BYTES) {
      return { ok: false, reason: "index_too_large", detail: null };
    }

    return { ok: true, text };
  }

  /**
   * Refresh a source.
   * Returns { ok: true, added, updated, removed } or { ok: false, reason }.
   */
  async function refresh(sourceId, { actor = null } = {}) {
    const state = load();
    const source = findSource(state, sourceId);
    if (!source) return { ok: false, reason: "not_found" };

    if (source.kind === "local") {
      // The local source has nothing to fetch: the catalogue is read live.
      source.error = null;
      save(state);
      return { ok: true, added: 0, updated: 0, removed: 0 };
    }

    if (source.kind !== "http") {
      return { ok: false, reason: "invalid_kind" };
    }
    if (typeof source.url !== "string" || !source.url) {
      return { ok: false, reason: "invalid_url" };
    }
    // The scheme is checked again here, not only when the source was added, because
    // this is the point where a URL is actually used.
    let parsedUrl;
    try {
      parsedUrl = new URL(source.url);
    } catch {
      return { ok: false, reason: "invalid_url" };
    }
    if (parsedUrl.protocol !== "https:") {
      return { ok: false, reason: "unsupported_scheme" };
    }

    if (!catalogueDir) {
      return { ok: false, reason: "catalogue_unavailable" };
    }

    const fetched = await fetchIndex(source);
    if (!fetched.ok) {
      source.error = fetched.reason;
      save(state);
      logger?.warn("Repository refresh refused", { sourceId, reason: fetched.reason });
      return { ok: false, reason: fetched.reason };
    }

    const parsedIndex = parseIndex(fetched.text);
    if (!parsedIndex.ok) {
      source.error = parsedIndex.reason;
      save(state);
      logger?.warn("Repository index refused", { sourceId, reason: parsedIndex.reason });
      return { ok: false, reason: parsedIndex.reason };
    }

    fs.mkdirSync(catalogueDir, { recursive: true, mode: 0o700 });

    const incoming = new Map();
    for (const entry of parsedIndex.entries) incoming.set(entry.id, entry);

    const result = applyIndex(state, source, incoming);
    if (!result.ok) {
      source.error = result.reason;
      save(state);
      return { ok: false, reason: result.reason };
    }

    source.lastRefreshedAt = now().toISOString();
    source.error = null;
    save(state);

    logger?.info("Repository refreshed", {
      sourceId,
      actor,
      added: result.added,
      updated: result.updated,
      removed: result.removed,
    });

    return { ok: true, added: result.added, updated: result.updated, removed: result.removed };
  }

  /**
   * Write the manifests of a validated index into the catalogue directory.
   *
   * Only the manifests this service wrote are replaced or removed. A manifest the
   * operator placed in the catalogue by hand is left exactly as it is.
   */
  function applyIndex(state, source, incoming) {
    let added = 0;
    let updated = 0;
    let removed = 0;

    // What the catalogue already holds, so that a hand-placed manifest is not
    // shadowed by a file the service is about to write.
    const existing = new Map();
    for (const entry of catalogue.read().entries) {
      existing.set(entry.manifest.id, entry);
    }

    for (const [manifestId, entry] of incoming) {
      const record = state.manifests[manifestId];
      const owned =
        isPlainObject(record) &&
        record.sourceId === source.id &&
        typeof record.file === "string" &&
        SOURCE_ID_PATTERN.test(manifestId);
      const ownedElsewhere =
        isPlainObject(record) && record.sourceId !== source.id;

      if (!owned) {
        // The id belongs to another source, or to the operator's own catalogue.
        // Neither is replaced: the remote index does not get to overrule a
        // manifest that is already in place.
        if (ownedElsewhere) continue;
        if (existing.has(manifestId)) continue;
        const file = `${manifestId}.json`;
        const target = path.join(catalogueDir, file);
        try {
          writeAtomic(target, `${JSON.stringify(entry.manifest, null, 2)}\n`);
        } catch (error) {
          logger?.error("Repository manifest could not be written", { id: manifestId });
          return { ok: false, reason: "write_failed" };
        }
        state.manifests[manifestId] = {
          sourceId: source.id,
          file,
          version: entry.version,
          digest: digestOf(entry.manifest),
        };
        pushHistory(state, {
          sourceId: source.id,
          action: "added",
          id: manifestId,
          version: entry.version,
        });
        added += 1;
        continue;
      }

      // The service owns this manifest. It is rewritten only when the content
      // actually changed, so an unchanged index does not churn the directory.
      const target = path.join(catalogueDir, path.basename(record.file));
      const digest = digestOf(entry.manifest);
      if (record.digest === digest && fs.existsSync(target)) {
        state.manifests[manifestId] = { ...record, version: entry.version };
        continue;
      }
      try {
        writeAtomic(target, `${JSON.stringify(entry.manifest, null, 2)}\n`);
      } catch (error) {
        logger?.error("Repository manifest could not be written", { id: manifestId });
        return { ok: false, reason: "write_failed" };
      }
      state.manifests[manifestId] = {
        sourceId: source.id,
        file: path.basename(record.file),
        version: entry.version,
        digest,
      };
      pushHistory(state, {
        sourceId: source.id,
        action: "updated",
        id: manifestId,
        version: entry.version,
      });
      updated += 1;
    }

    // Manifests this source used to provide and no longer does are removed, but
    // only the ones this service wrote and only while they are unchanged.
    for (const [manifestId, record] of Object.entries(state.manifests)) {
      if (!isPlainObject(record) || record.sourceId !== source.id) continue;
      if (incoming.has(manifestId)) continue;
      if (typeof record.file !== "string") continue;
      const file = path.join(catalogueDir, path.basename(record.file));
      let current = null;
      try {
        current = fs.readFileSync(file, "utf8");
      } catch {
        current = null;
      }
      if (current === null) {
        // The file is already gone: drop the record without a history entry.
        delete state.manifests[manifestId];
        continue;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(current);
      } catch {
        parsed = null;
      }
      if (!isPlainObject(parsed) || digestOf(parsed) !== record.digest) {
        // The operator has edited the file. It is no longer the manifest the
        // service wrote, so it is left alone and the claim on it is dropped.
        delete state.manifests[manifestId];
        continue;
      }
      try {
        removeFile(file);
      } catch (error) {
        logger?.error("Repository manifest could not be removed", { id: manifestId });
        return { ok: false, reason: "write_failed" };
      }
      delete state.manifests[manifestId];
      pushHistory(state, {
        sourceId: source.id,
        action: "removed",
        id: manifestId,
        version: record.version ?? null,
      });
      removed += 1;
    }

    return { ok: true, added, updated, removed };
  }

  return {
    sources,
    addSource,
    removeSource,
    refresh,
    entries,
    history,
    validateIndex,
    parseIndex,
    stateFile,
  };
}

/**
 * Build the repository routes.
 *
 * ctx: { repository, audit, logger }
 */
export function repositoryRoutes(ctx) {
  const { repository, audit = null, logger = null } = ctx ?? {};
  if (!repository) {
    throw new Error("repositoryRoutes needs a repository service");
  }

  function refuseResult(result) {
    const [status, code] = REASON_STATUS[result.reason] ?? [400, "invalid_input"];
    const body = { error: code, reason: result.reason };
    if (result.detail !== undefined && result.detail !== null) body.detail = result.detail;
    return json(body, status);
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/repository/sources`,
      permission: "repository.manage",
      handler: () => json({ sources: repository.sources() }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/repository/sources`,
      permission: "repository.manage",
      handler: ({ session, body }) => {
        const result = repository.addSource({
          id: body?.id,
          label: body?.label ?? null,
          url: body?.url ?? null,
          kind: body?.kind,
        });
        if (!result.ok) return refuseResult(result);
        audit?.record({
          actor: session?.user ?? null,
          action: "repository.source.add",
          object: `repository:${result.source.id}`,
          decision: "allowed",
          reason: result.source.kind,
        });
        return json({ source: result.source }, 201);
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/repository/sources/{id}`,
      permission: "repository.manage",
      handler: ({ session, params }) => {
        const result = repository.removeSource(params.id);
        if (!result.ok) return refuseResult(result);
        audit?.record({
          actor: session?.user ?? null,
          action: "repository.source.remove",
          object: `repository:${params.id}`,
          decision: "allowed",
          reason: "source_removed",
        });
        return json({ removed: true, id: params.id });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/repository/sources/{id}/refresh`,
      permission: "repository.manage",
      handler: async ({ session, params }) => {
        const result = await repository.refresh(params.id, { actor: session?.user ?? null });
        if (!result.ok) {
          audit?.record({
            actor: session?.user ?? null,
            action: "repository.source.refresh",
            object: `repository:${params.id}`,
            decision: "denied",
            reason: result.reason,
          });
          return refuseResult(result);
        }
        audit?.record({
          actor: session?.user ?? null,
          action: "repository.source.refresh",
          object: `repository:${params.id}`,
          decision: "allowed",
          reason: `added=${result.added} updated=${result.updated} removed=${result.removed}`,
        });
        return json({
          sourceId: params.id,
          added: result.added,
          updated: result.updated,
          removed: result.removed,
        });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/repository/entries`,
      permission: "apps.read",
      handler: () => json({ entries: repository.entries() }),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/repository/history`,
      permission: "repository.manage",
      handler: () => json({ history: repository.history() }),
    },
  ];
}
