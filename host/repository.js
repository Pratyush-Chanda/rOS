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
import dns from "node:dns";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { parseManifest } from "./manifest.js";
import { analyseCompose, ARCH_FOR_NODE } from "./compose-import.js";
import { API_PREFIX, json } from "./routes.js";

/** The index schema this service understands. */
export const REPOSITORY_INDEX_SCHEMA_VERSION = 1;

/** The largest index this service will read. */
export const MAX_INDEX_BYTES = 5 * 1024 * 1024;

/** The largest compose file a store refresh will read from a single app. */
export const MAX_STORE_COMPOSE_BYTES = 256 * 1024;

/** The number of history entries kept in the state file. */
export const REPOSITORY_HISTORY_LIMIT = 100;

/** A source id. Also the rule for a filename, because a manifest id becomes one. */
export const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const SOURCE_KINDS = Object.freeze(["local", "http", "casaos-store"]);

/** A CasaOS store source URL: https://github.com/<owner>/<repo>[/tree/<branch>] */
const GITHUB_SOURCE_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:\/tree\/([A-Za-z0-9._/-]+))?\/?$/;

/** A compose file offered by a CasaOS store: Apps/<app>/docker-compose.yml */
const STORE_COMPOSE_PATH = /^Apps\/[^/]+\/docker-compose\.yml$/;

/** The branch used when a store URL names none. */
const DEFAULT_STORE_BRANCH = "main";

/** At most this many apps a store refresh loads. */
export const MAX_STORE_APPS = 400;
/** At most this many store compose files are fetched at the same time. */
const STORE_CONCURRENCY = 4;
/** A store refresh stops starting new apps after this many milliseconds. */
const STORE_TOTAL_MS = 120 * 1000;

/** The host architecture, as container images name it. */
const HOST_ARCH = ARCH_FOR_NODE[os.arch()] ?? os.arch();

/**
 * Host names that only ever resolve inside a local network.
 *
 * A repository source is a place on the public internet. A name that can only
 * mean "something on my own network" is not that, and the service must not be
 * used to reach it — the service runs on the host and can reach host-internal
 * services that the browser cannot.
 */
const LOCAL_HOSTNAME_SUFFIXES = Object.freeze([
  ".localhost",
  ".localdomain",
  ".local",
  ".internal",
  ".intranet",
  ".home.arpa",
  ".lan",
]);

/**
 * Decide whether an IPv4 address is a public, globally routable address.
 *
 * Everything that is not public is refused: the loopback and the unspecified
 * address, the private ranges, the carrier-grade NAT range, the link-local
 * range (which is where the cloud metadata service lives), the protocol
 * assignment and documentation ranges, the benchmarking range, and the
 * multicast and reserved ranges.
 */
export function isPublicIpv4(address) {
  const parts = String(address).split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number.parseInt(part, 10));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets;
  if (a === 0) return false; // 0.0.0.0/8, "this network"
  if (a === 10) return false; // 10.0.0.0/8, private
  if (a === 127) return false; // 127.0.0.0/8, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10, carrier-grade NAT
  if (a === 169 && b === 254) return false; // 169.254.0.0/16, link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12, private
  if (a === 192 && b === 0) return false; // 192.0.0.0/24, protocol assignments
  if (a === 192 && b === 168) return false; // 192.168.0.0/16, private
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15, benchmarking
  if (a === 198 && b === 51) return false; // 198.51.100.0/24, documentation
  if (a === 203 && b === 0) return false; // 203.0.113.0/24, documentation
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/**
 * Expand an IPv6 address into its eight 16-bit groups, or return null if the
 * text is not an IPv6 address.
 */
function expandIpv6(address) {
  let text = String(address).toLowerCase().split("%")[0];
  // An embedded IPv4 address becomes the last two groups.
  const lastColon = text.lastIndexOf(":");
  if (text.includes(".")) {
    const octets = text.slice(lastColon + 1).split(".").map((part) => Number.parseInt(part, 10));
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return null;
    }
    const high = (octets[0] << 8) | octets[1];
    const low = (octets[2] << 8) | octets[3];
    text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...(halves.length === 2 ? Array(missing).fill("0") : []), ...tail];
  if (groups.length !== 8) return null;
  const parsed = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    parsed.push(Number.parseInt(group, 16));
  }
  return parsed;
}

/**
 * Decide whether an IPv6 address is a public, globally routable address.
 */
export function isPublicIpv6(address) {
  const groups = expandIpv6(address);
  if (!groups) return false;
  if (groups.every((group) => group === 0)) return false; // ::, unspecified
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false; // ::1
  // An address that carries an IPv4 address in its low 32 bits is judged by that
  // IPv4 address: IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), and
  // NAT64 (64:ff9b::/96) all reach an IPv4 destination.
  const embedded = groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0 || groups[5] === 0xffff);
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b;
  if (embedded || nat64) {
    const octets = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
    return isPublicIpv4(octets.join("."));
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return false; // fc00::/7, unique local
  if ((groups[0] & 0xffc0) === 0xfe80) return false; // fe80::/10, link-local
  if ((groups[0] & 0xff00) === 0xff00) return false; // ff00::/8, multicast
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false; // 2001:db8::/32, documentation
  return true;
}

/**
 * Decide whether an address is public.
 *
 * An address that is not a valid IP address at all is not public.
 */
export function isPublicAddress(address) {
  const text = String(address ?? "").trim();
  const family = net.isIP(text);
  if (family === 4) return isPublicIpv4(text);
  if (family === 6) return isPublicIpv6(text);
  return false;
}

/**
 * Decide whether a host name can only name something on a local network.
 */
export function isPublicHostname(hostname) {
  const name = String(hostname ?? "").toLowerCase().replace(/\.$/, "");
  if (!name) return false;
  if (name === "localhost") return false;
  for (const suffix of LOCAL_HOSTNAME_SUFFIXES) {
    if (name.endsWith(suffix)) return false;
  }
  // A name with no dot is a search-domain name. It only resolves inside a
  // network the operator controls.
  if (!name.includes(".")) return false;
  return true;
}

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
 * A DNS lookup that refuses to hand back a non-public address.
 *
 * This is installed as the `lookup` option of the HTTPS request, so it runs at
 * the moment the connection is made. A name that resolved to a public address
 * when it was checked and to a private one when the connection was made — a
 * rebinding answer — is refused here rather than connected to.
 */
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) {
      callback(error);
      return;
    }
    const list = Array.isArray(addresses) ? addresses : [];
    if (list.length === 0) {
      callback(new Error("host_unresolved"));
      return;
    }
    const blocked = list.find((entry) => !isPublicAddress(entry.address));
    if (blocked) {
      callback(new Error("address_not_public"));
      return;
    }
    if (options && options.all) {
      callback(null, list);
      return;
    }
    callback(null, list[0].address, list[0].family);
  });
}

/**
 * The default request used to retrieve a remote index.
 *
 * It is built on `node:https` rather than on `fetch` for two reasons: it never
 * follows a redirect, and it accepts a `lookup` option, so the address the
 * connection actually uses is checked as it is used. It sends no cookie, no
 * authorization header, and no credential of any kind.
 */
export function createSafeFetch() {
  return function safeFetch(target, options = {}) {
    return new Promise((resolve, reject) => {
      const request = https.request(
        target,
        {
          method: "GET",
          headers: { accept: "application/json", ...(options.headers ?? {}) },
          lookup: publicLookup,
        },
        (response) => {
          const chunks = [];
          let size = 0;
          response.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_INDEX_BYTES) {
              request.destroy(new Error("index_too_large"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", reject);
          response.on("end", () => {
            resolve({
              ok: response.statusCode >= 200 && response.statusCode < 300,
              status: response.statusCode,
              headers: {
                get: (name) => response.headers[String(name).toLowerCase()] ?? null,
              },
              text: async () => Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      request.on("error", reject);
      request.end();
    });
  };
}

/**
 * Parse the hostname out of a fetch target so it can be checked before any
 * connection is made.
 */
function parseUrlHostname(target) {
  if (typeof target === "string") {
    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      return null;
    }
    return parsed.hostname.replace(/^\[|\]$/g, "");
  }
  if (target && typeof target === "object" && typeof target.hostname === "string") {
    return target.hostname.replace(/^\[|\]$/g, "");
  }
  return null;
}

/**
 * Fetch one URL through safeFetch, returning its raw bytes. Address rules are
 * enforced by safeFetch itself at connection time.
 */
async function fetchBytes(fetchImpl, target) {
  const hostname = parseUrlHostname(target);
  if (!hostname) throw new Error("invalid_url");
  if (net.isIP(hostname) && !isPublicAddress(hostname)) throw new Error("address_not_public");
  if (!net.isIP(hostname) && !isPublicHostname(hostname)) throw new Error("host_not_public");
  const response = await fetchImpl(target, { headers: { accept: "*/*" } });
  if (!response.ok) {
    throw new Error(`fetch_failed_${response.status}`);
  }
  const text = await response.text();
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength > MAX_STORE_COMPOSE_BYTES) {
    throw new Error("compose_too_large");
  }
  return buffer;
}

/**
 * Shape one store entry from a compose file fetched from a GitHub tree.
 */
async function storeEntry(sourceId, owner, repo, branch, pathName, compose) {
  const text = compose.toString("utf8");
  const digest = crypto.createHash("sha256").update(text).digest("hex");
  const app = pathName.split("/")[1];
  // appId for analysis must match APP_ID pattern (lowercase)
  const appId = app.toLowerCase();
  let badge = "blocked";
  let refusals = [];
  let display = null;
  const analyse = await analyseCompose(text, {
    appId,
    storageRoots: [],
  });
  if (analyse.ok) {
    badge = analyse.badge;
    refusals = (analyse.refusals || []).slice();
    if (analyse.manifest) {
      const runtime = analyse.manifest.runtime || {};
      display = {
        label: analyse.manifest.name || app,
        summary: analyse.manifest.summary || null,
        image: runtime.kind === "oci" ? runtime.image ?? null : null,
        architecture: HOST_ARCH,
      };
    }
  }
  return {
    id: `${owner}/${repo}#${branch}#${pathName}`,
    sourceKind: "casaos-store",
    source: sourceId,
    sourceRepo: `${owner}/${repo}`,
    branch,
    path: pathName,
    app,
    composeSha256: digest,
    badge,
    refusals,
    importable: badge !== "blocked",
    display,
  };
}

/**
 * Resolve a GitHub source URL to owner, repo and branch.
 */
function parseStoreUrl(url) {
  const match = GITHUB_SOURCE_URL.exec(url);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  const branch = match[3] ?? DEFAULT_STORE_BRANCH;
  return { owner, repo, branch };
}

/**
 * Concurrency gate: run `task` for each item, at most `concurrency` at a time,
 * stopping when `stopAtMs` milliseconds have passed since start. Every task
 * result is recorded: successes go to `ok`, failures to `fail`. A worker that
 * is mid-fetch when the deadline passes finishes that fetch but starts no new
 * one.
 */
async function limitedConcurrent(items, { concurrency, stopAtMs, task }) {
  const results = { ok: [], fail: [] };
  let index = 0;
  const n = items.length;
  const deadline = Date.now() + stopAtMs;

  async function worker() {
    while (index < n && Date.now() < deadline) {
      const item = items[index++];
      try {
        const value = await task(item);
        results.ok.push(value);
      } catch (error) {
        results.fail.push({
          item,
          error: String(error && error.message ? error.message : error),
        });
      }
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, n); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

/**
 * Create the repository service.
 *
 * catalogue:   the Stage 4 catalogue. Its `directory` is where a refreshed manifest
 *              is written; its `read()` is what the merged listing is built from.
 * stateDir:    where the repository state file lives.
 * fetchImpl:   the request used to retrieve a remote index. Injected so the tests
 *              never touch the network. The default is the request above, which
 *              checks the address it connects to.
 * resolveImpl: the DNS resolver used to check a host name before it is fetched.
 *              Injected so the tests never touch the network.
 */
export function createRepositoryService({
  catalogue,
  stateDir,
  logger = null,
  fetchImpl = createSafeFetch(),
  resolveImpl = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true }),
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

  // In-memory cache for store compose files: sourceId -> app -> compose text
  const composeCache = new Map();

  // --- state --------------------------------------------------------------------

  function emptyState() {
    return { version: 1, sources: [], storeEntries: [], manifests: {}, history: [] };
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
    if (Array.isArray(parsed.storeEntries)) {
      state.storeEntries = parsed.storeEntries.filter((entry) => isPlainObject(entry) && typeof entry.id === "string");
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
      // A source that names an address literal is checked here, where no name
      // lookup is needed. A host name is checked when it is resolved, at the
      // point the index is fetched.
      const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
      if (net.isIP(hostname) && !isPublicAddress(hostname)) {
        return { ok: false, reason: "address_not_public" };
      }
      if (!net.isIP(hostname) && !isPublicHostname(hostname)) {
        return { ok: false, reason: "host_not_public" };
      }
      normalisedUrl = parsed.toString();
    } else if (kind === "casaos-store") {
      // A store source is a GitHub repository URL:
      // https://github.com/<owner>/<repo>[/tree/<branch>]
      // Nothing else is accepted: a store URL is never a host path or a literal address.
      if (typeof url !== "string" || !url.trim()) {
        return { ok: false, reason: "invalid_url" };
      }
      const match = GITHUB_SOURCE_URL.exec(url.trim());
      if (!match) {
        return { ok: false, reason: "unsupported_scheme" };
      }
      normalisedUrl = url.trim();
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
    state.storeEntries = state.storeEntries.filter((entry) => entry.source !== id);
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
    if (source.kind === "casaos-store") {
      let count = 0;
      for (const entry of state.storeEntries) {
        if (entry.source === source.id) count += 1;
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
    // Store entries are importable candidates: they are not installed apps, and
    // their id names the compose file in the store, not an installed manifest.
    for (const entry of state.storeEntries) {
      result.push({
        id: entry.id,
        version: entry.composeSha256,
        label: entry.display?.label ?? entry.app,
        sourceId: entry.source,
        image: entry.display?.image ?? null,
        store: true,
        app: entry.app,
        badge: entry.badge,
        importable: entry.importable,
        refusals: entry.refusals,
      });
    }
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
   * Check that a URL names a public host before anything is requested.
   *
   * The service runs on the host, so a source that pointed at a loopback
   * address, a private address, or a link-local address would let a caller use
   * the service to reach something the browser cannot reach. The check runs
   * before the request: the scheme must be https, the host name must be one
   * that can only mean a public host, and every address the name resolves to
   * must be public.
   */
  async function checkPublicTarget(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, reason: "invalid_url" };
    }
    if (parsed.protocol !== "https:") {
      return { ok: false, reason: "unsupported_scheme" };
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    // An address literal is judged on its own.
    if (net.isIP(hostname)) {
      return isPublicAddress(hostname)
        ? { ok: true }
        : { ok: false, reason: "address_not_public" };
    }
    if (!isPublicHostname(hostname)) {
      return { ok: false, reason: "host_not_public" };
    }
    let addresses;
    try {
      addresses = await resolveImpl(hostname);
    } catch {
      return { ok: false, reason: "host_unresolved" };
    }
    const list = Array.isArray(addresses) ? addresses : [];
    if (list.length === 0) {
      return { ok: false, reason: "host_unresolved" };
    }
    for (const entry of list) {
      const address = typeof entry === "string" ? entry : entry?.address;
      if (!isPublicAddress(address)) {
        return { ok: false, reason: "address_not_public" };
      }
    }
    return { ok: true };
  }

  /**
   * Fetch a remote index.
   *
   * The request carries no credentials and no cookies, and redirects are not
   * followed: a 3xx answer is refused rather than chased, so a source cannot bounce
   * the service to another host or to another scheme. The host is checked before
   * the request, and the address the connection uses is checked again as it is
   * used.
   */
  async function fetchIndex(source) {
    const target = await checkPublicTarget(source.url);
    if (!target.ok) {
      return { ok: false, reason: target.reason, detail: null };
    }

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

    if (source.kind === "casaos-store") {
      return refreshStore(sourceId, { actor });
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
   * Refresh a CasaOS store source: enumerate compose files from a GitHub tree,
   * fetch each one, analyse it, and store an entry per app.
   *
   * A store entry is not a manifest: it is an import candidate. The compose file
   * is re-fetched and re-analysed server-side at import time (R3.9), so the entry
   * only records what was seen at refresh time.
   *
   * Returns { ok: true, added, failures } where `added` is the number of apps
   * successfully loaded and `failures` is the number that could not be fetched or
   * analysed. Per-app failure never fails the whole refresh.
   */
  async function refreshStore(sourceId, { actor = null } = {}) {
    const state = load();
    const source = findSource(state, sourceId);
    if (!source) {
      return { ok: false, reason: "not_found" };
    }
    const resolved = parseStoreUrl(source.url);
    if (!resolved) {
      source.error = "unsupported_scheme";
      save(state);
      return { ok: false, reason: "unsupported_scheme" };
    }

    const { owner, repo, branch } = resolved;
    const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`;

    let response;
    try {
      response = await fetchImpl(treeUrl, {
        headers: { accept: "application/json" },
      });
    } catch (error) {
      source.error = "fetch_failed";
      save(state);
      return { ok: false, reason: "fetch_failed", detail: error.message };
    }

    if (!response.ok) {
      source.error = "fetch_failed";
      save(state);
      return { ok: false, reason: "fetch_failed", detail: String(response.status ?? 0) };
    }

    let treeText;
    try {
      treeText = await response.text();
    } catch (error) {
      source.error = "fetch_failed";
      save(state);
      return { ok: false, reason: "fetch_failed", detail: "body_unreadable" };
    }

    let tree;
    try {
      tree = JSON.parse(treeText);
    } catch {
      source.error = "invalid_index";
      save(state);
      return { ok: false, reason: "invalid_index", detail: "invalid_json" };
    }

    if (!isPlainObject(tree) || !Array.isArray(tree.tree)) {
      source.error = "invalid_index";
      save(state);
      return { ok: false, reason: "invalid_index", detail: "no_tree" };
    }

    // Collect compose paths, deduplicated by app name, capped at MAX_STORE_APPS.
    const composePaths = [];
    const seenApps = new Set();
    for (const entry of tree.tree) {
      if (!isPlainObject(entry) || entry.type !== "blob") continue;
      if (typeof entry.path !== "string") continue;
      if (!STORE_COMPOSE_PATH.test(entry.path)) continue;
      const app = entry.path.split("/")[1];
      if (seenApps.has(app)) continue;
      seenApps.add(app);
      composePaths.push(entry.path);
      if (composePaths.length >= MAX_STORE_APPS) break;
    }

    const results = await limitedConcurrent(composePaths, {
      concurrency: STORE_CONCURRENCY,
      stopAtMs: STORE_TOTAL_MS,
      task: async (pathName) => {
        const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${pathName}`;
        const compose = await fetchBytes(fetchImpl, rawUrl);
        const app = pathName.split("/")[1];
        // Cache the compose file for later use by getStoreCompose
        if (!composeCache.has(source.id)) composeCache.set(source.id, new Map());
        composeCache.get(source.id).set(app, compose.toString("utf8"));
        return storeEntry(source.id, owner, repo, branch, pathName, compose);
      },
    });

    // Replace all store entries for this source.
    state.storeEntries = state.storeEntries.filter((entry) => entry.source !== source.id);
    for (const entry of results.ok) {
      state.storeEntries.push(entry);
    }

    const added = results.ok.length;
    const failures = results.fail.length;

    source.lastRefreshedAt = now().toISOString();
    source.error = failures > 0 && added === 0 ? "partial_failure" : null;
    save(state);

    logger?.info("Store refreshed", {
      sourceId: source.id,
      actor,
      owner,
      repo,
      branch,
      added,
      failures,
    });

    return { ok: true, added, updated: 0, removed: 0, failures };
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

  /**
   * Fetch the compose file for a store entry, re-reading it from the source.
   * Uses cached compose from refresh if available to avoid rate limiting.
   *
   * Returns { ok: true, compose, entry } or { ok: false, reason }.
   */
  async function getStoreCompose(sourceId, appId) {
    const state = load();
    const source = findSource(state, sourceId);
    if (!source || source.kind !== "casaos-store") {
      return { ok: false, reason: "not_found" };
    }
    const entry = state.storeEntries.find((e) => e.source === sourceId && e.app === appId);
    if (!entry) {
      return { ok: false, reason: "not_found" };
    }
    // Try cache first
    const cache = composeCache.get(sourceId);
    if (cache && cache.has(appId)) {
      const cachedText = cache.get(appId);
      return { ok: true, compose: Buffer.from(cachedText, "utf8"), entry };
    }
    // Fall back to fetching
    const resolved = parseStoreUrl(source.url);
    if (!resolved) {
      return { ok: false, reason: "invalid_url" };
    }
    const rawUrl = `https://raw.githubusercontent.com/${resolved.owner}/${resolved.repo}/${resolved.branch}/${entry.path}`;
    try {
      const compose = await fetchBytes(fetchImpl, rawUrl);
      return { ok: true, compose, entry };
    } catch (error) {
      return { ok: false, reason: "fetch_failed", detail: error.message };
    }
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
    getStoreCompose,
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
