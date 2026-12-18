/**
 * Hardware device access with explicit policy (Stage 6).
 *
 * A device is a piece of real host hardware: a serial port under `/dev`, a video
 * node, an entry under `/dev/snd`, a USB device. This module keeps an *inventory*
 * of the devices the host knows about, and decides who may use them.
 *
 * The inventory has two sources. A scanner is injected, so the service can be
 * tested without ever touching the real `/dev`, and an operator can declare a
 * device by hand. Both sources go through the same validation.
 *
 * The rules that shape the module:
 *
 *   - Default deny. An access request for a device with no matching policy is
 *     refused, and the refusal says why.
 *   - A device path is validated the way a storage path is: it must be absolute,
 *     it must sit under an allowed device prefix, it must contain no `..`
 *     segment, no control characters, and no backslash. A path that escapes the
 *     prefix is refused.
 *   - A request never names a host path. A request names a device *by id*, and
 *     the path comes from the inventory. A body that carries a path is refused
 *     rather than interpreted.
 *   - A symlink is recorded as a symlink and is never granted. A link could
 *     point anywhere, so it is not a device.
 *   - Two layers of authorisation. Layer one is the policy list: does a policy
 *     name this device, this subject, and this action? Layer two is the
 *     decision the owner of the subject recorded: approved, denied, or pending.
 *     A pending decision is not an approval.
 *   - A user may review, approve, deny, and revoke their own device policies. An
 *     administrator may see all of them.
 *
 * The policies and the revocation history are persisted to
 * `<stateDir>/devices.json` with mode 0600, written with a temporary file and a
 * rename so a reader never sees a half-written file.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { API_PREFIX, json } from "./routes.js";

/** A device id is a name, not a path: no separators, no traversal, bounded length. */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A subject id is a user name or an application id. */
export const SUBJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The actions a device policy can allow. */
export const DEVICE_ACTIONS = Object.freeze(["read", "write"]);

/** The access levels a device policy can carry. */
export const DEVICE_MODES = Object.freeze(["read-only", "read-write"]);

/** The subject kinds a device policy can name. */
export const SUBJECT_TYPES = Object.freeze(["user", "app"]);

/** The decisions an owner can record against a policy. */
export const DEVICE_DECISIONS = Object.freeze(["pending", "approved", "denied"]);

/** The decisions an owner can record. "pending" is the initial state, not a choice. */
export const OWNER_DECISIONS = Object.freeze(["approved", "denied"]);

/** The prefixes a device path may sit under. */
export const DEFAULT_DEVICE_PREFIXES = Object.freeze(["/dev"]);

/** The number of revocation entries kept in the state file. */
export const DEVICE_HISTORY_LIMIT = 100;

/** The state file schema this service writes and understands. */
export const DEVICE_STATE_VERSION = 1;

/** Characters that are never allowed in a device path. */
const FORBIDDEN = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Canonicalise an absolute device path.
 *
 * The path must be absolute, must sit under one of the allowed prefixes, must
 * contain no `..` segment, no control characters, and no backslash. The path is
 * treated as literal text: a percent-encoded sequence is not decoded here,
 * because a decoded ".." would be a different string from the one that was
 * checked.
 *
 * Returns { ok: true, path } or { ok: false, reason }.
 */
export function canonicaliseDevicePath(input, prefixes = DEFAULT_DEVICE_PREFIXES) {
  if (typeof input !== "string" || !input) return { ok: false, reason: "invalid_path" };
  if (FORBIDDEN.test(input)) return { ok: false, reason: "invalid_path" };
  if (input.includes("\\")) return { ok: false, reason: "invalid_path" };
  if (!path.posix.isAbsolute(input)) return { ok: false, reason: "relative_path" };

  const segments = input.split("/");
  if (segments.length > 32) return { ok: false, reason: "path_too_deep" };
  for (const segment of segments) {
    if (segment === "..") return { ok: false, reason: "path_traversal" };
  }

  // Normalising here removes "." and empty segments and a trailing slash. It
  // cannot introduce a "..": the check above already refused them.
  const resolved = path.posix.normalize(input);

  const allowed = (Array.isArray(prefixes) ? prefixes : DEFAULT_DEVICE_PREFIXES)
    .filter((prefix) => typeof prefix === "string" && prefix)
    .map((prefix) => path.posix.normalize(prefix));
  for (const prefix of allowed) {
    if (resolved === prefix) return { ok: true, path: resolved };
    if (resolved.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)) {
      return { ok: true, path: resolved };
    }
  }
  return { ok: false, reason: "path_not_allowed" };
}

/**
 * Map a service failure reason onto an HTTP status and an error code.
 */
const ROUTE_ERRORS = {
  invalid_device_id: [400, "invalid_input"],
  invalid_subject: [400, "invalid_input"],
  invalid_action: [400, "invalid_input"],
  invalid_actions: [400, "invalid_input"],
  invalid_mode: [400, "invalid_input"],
  invalid_policy_id: [400, "invalid_input"],
  invalid_decision: [400, "invalid_input"],
  invalid_path: [400, "invalid_input"],
  relative_path: [400, "invalid_input"],
  path_traversal: [400, "invalid_input"],
  path_too_deep: [400, "invalid_input"],
  path_not_allowed: [403, "permission_denied"],
  symlink_not_allowed: [403, "permission_denied"],
  unknown_device: [404, "not_found"],
  unknown_app: [404, "not_found"],
  not_found: [404, "not_found"],
  not_owner: [403, "permission_denied"],
  already_exists: [409, "conflict"],
  already_revoked: [409, "conflict"],
  no_policy: [403, "permission_denied"],
  mode_not_allowed: [403, "permission_denied"],
  action_not_allowed: [403, "permission_denied"],
  decision_pending: [403, "permission_denied"],
  decision_denied: [403, "permission_denied"],
  too_many_policies: [409, "conflict"],
  write_failed: [500, "internal_error"],
};

/**
 * Create the device service.
 *
 * stateDir    where the device state file lives.
 * scanner     an optional device scanner. A function that returns the raw device
 *             entries, or an object with a `scan()` method. Injected so the tests
 *             never touch the real /dev.
 * prefixes    the prefixes a device path may sit under. Defaults to ["/dev"].
 * appIdentity the application identity registry, used to find the owner of an
 *             application subject. Optional.
 * lstat       the stat call used to notice a symlink. Optional.
 * now         the clock, used for the timestamps.
 */
export function createDeviceService({
  stateDir,
  scanner = null,
  prefixes = DEFAULT_DEVICE_PREFIXES,
  appIdentity = null,
  lstat = fsp.lstat,
  logger = null,
  audit = null,
  now = () => new Date(),
  historyLimit = DEVICE_HISTORY_LIMIT,
  maxPolicies = 500,
} = {}) {
  if (typeof stateDir !== "string" || !stateDir) {
    throw new Error("createDeviceService needs a stateDir");
  }

  const stateFile = path.join(path.resolve(stateDir), "devices.json");
  const allowedPrefixes = Array.isArray(prefixes) && prefixes.length > 0 ? prefixes : DEFAULT_DEVICE_PREFIXES;
  let counter = 0;

  // --- state --------------------------------------------------------------------

  function emptyState() {
    return { version: DEVICE_STATE_VERSION, devices: [], policies: [], decisions: [], history: [] };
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
      logger?.error("Device state is not valid JSON; starting from an empty state", {
        file: path.basename(stateFile),
      });
      return emptyState();
    }
    if (!isPlainObject(parsed)) return emptyState();
    const state = emptyState();
    if (Array.isArray(parsed.devices)) {
      state.devices = parsed.devices.filter((entry) => isPlainObject(entry) && typeof entry.id === "string");
    }
    if (Array.isArray(parsed.policies)) {
      state.policies = parsed.policies.filter((entry) => isPlainObject(entry) && typeof entry.id === "string");
    }
    if (Array.isArray(parsed.decisions)) {
      state.decisions = parsed.decisions.filter(
        (entry) => isPlainObject(entry) && typeof entry.key === "string",
      );
    }
    if (Array.isArray(parsed.history)) {
      state.history = parsed.history.filter((entry) => isPlainObject(entry));
    }
    return state;
  }

  function save(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    // The temporary file is written next to the state file and renamed over it,
    // so a reader never sees a half-written file. It is removed if the rename
    // fails.
    const temporary = `${stateFile}.tmp-${process.pid}-${counter}`;
    counter += 1;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, stateFile);
    } catch (error) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // Nothing to clean up.
      }
      throw error;
    }
    try {
      fs.chmodSync(stateFile, 0o600);
    } catch {
      // Best effort: the file was created with mode 0600 above.
    }
  }

  // --- helpers ------------------------------------------------------------------

  function timestamp() {
    return new Date(now()).toISOString();
  }

  function validId(id) {
    return typeof id === "string" && DEVICE_ID_PATTERN.test(id);
  }

  function validSubjectId(id) {
    return typeof id === "string" && SUBJECT_ID_PATTERN.test(id);
  }

  /** Normalise one raw inventory entry into a device record. */
  function normaliseDevice(entry, source) {
    const rawId = typeof entry?.id === "string" ? entry.id.trim() : "";
    const idOk = DEVICE_ID_PATTERN.test(rawId);
    const rawPath = typeof entry?.path === "string" ? entry.path : "";
    const canonical = idOk ? canonicaliseDevicePath(rawPath, allowedPrefixes) : { ok: false, reason: "invalid_path" };
    return {
      id: idOk ? rawId : "",
      path: canonical.ok ? canonical.path : rawPath,
      kind: typeof entry?.kind === "string" && entry.kind ? entry.kind : null,
      label: typeof entry?.label === "string" && entry.label ? entry.label : null,
      // A symlink is recorded as a symlink, whatever the source said.
      symlink: entry?.symlink === true || entry?.type === "symlink",
      source,
      valid: idOk && canonical.ok,
      invalidReason: !idOk ? "invalid_device_id" : canonical.ok ? null : canonical.reason,
    };
  }

  /** The raw device entries the scanner reports. Never throws. */
  async function scan() {
    if (!scanner) return [];
    try {
      const raw = typeof scanner === "function" ? await scanner() : await scanner.scan();
      return Array.isArray(raw) ? raw : [];
    } catch (error) {
      logger?.error("Device scan failed", { reason: error?.message ?? "unknown" });
      return [];
    }
  }

  /** Is this path a symlink on the host? Unknown paths are not symlinks. */
  async function isSymlink(candidate) {
    if (typeof lstat !== "function") return false;
    try {
      const stats = await lstat(candidate);
      return Boolean(stats?.isSymbolicLink?.());
    } catch {
      return false;
    }
  }

  /**
   * The whole inventory: the scanned devices and the declared ones, merged by id.
   */
  async function inventory() {
    const state = load();
    const byId = new Map();

    for (const entry of await scan()) {
      const device = normaliseDevice(entry, "scanner");
      if (!device.id) continue;
      byId.set(device.id, device);
    }

    for (const declared of state.devices) {
      const device = normaliseDevice(declared, "operator");
      if (!device.id) continue;
      const existing = byId.get(device.id);
      byId.set(
        device.id,
        existing
          ? { ...existing, ...device, symlink: existing.symlink || device.symlink }
          : device,
      );
    }

    const devices = [...byId.values()];
    for (const device of devices) {
      if (device.symlink || !device.valid) continue;
      if (await isSymlink(device.path)) device.symlink = true;
    }
    devices.sort((left, right) => left.id.localeCompare(right.id));
    return devices;
  }

  /** The owner of a subject, or null when the subject has no known owner. */
  function ownerOf(subject) {
    if (!isPlainObject(subject)) return null;
    if (subject.type === "user") return typeof subject.id === "string" ? subject.id : null;
    if (subject.type === "app") {
      const app = appIdentity?.get(subject.id);
      return app?.owner ?? null;
    }
    return null;
  }

  /** Does this subject belong to this requester? */
  function ownedBy(subject, requester) {
    if (typeof requester !== "string" || !requester) return false;
    const owner = ownerOf(subject);
    return owner !== null && owner === requester;
  }

  // --- inventory ----------------------------------------------------------------

  /**
   * Declare a device by hand.
   *
   * The path is validated here, so a device that could never be granted cannot
   * be put into the inventory in the first place.
   */
  function declareDevice({ id, path: devicePath, kind = null, label = null, actor = null } = {}) {
    if (!validId(id)) return { ok: false, reason: "invalid_device_id" };
    const canonical = canonicaliseDevicePath(devicePath, allowedPrefixes);
    if (!canonical.ok) return { ok: false, reason: canonical.reason };

    const state = load();
    if (state.devices.some((entry) => entry.id === id)) {
      return { ok: false, reason: "already_exists" };
    }
    const device = {
      id,
      path: canonical.path,
      kind: typeof kind === "string" && kind ? kind : null,
      label: typeof label === "string" && label ? label : null,
      symlink: false,
      declaredAt: timestamp(),
      declaredBy: actor ?? null,
    };
    state.devices.push(device);
    save(state);
    audit?.record({
      actor: actor ?? null,
      action: "device.declare",
      object: `device:${id}`,
      decision: "allowed",
      reason: "operator_declaration",
    });
    return { ok: true, device };
  }

  /** The devices the host knows about. */
  async function listDevices() {
    return inventory();
  }

  /** One device, or null. */
  async function getDevice(id) {
    if (!validId(id)) return null;
    const devices = await inventory();
    return devices.find((device) => device.id === id) ?? null;
  }

  // --- policies -----------------------------------------------------------------

  /** The key a per-subject decision is stored under. */
  function subjectKey(subject) {
    return `${subject.type}:${subject.id}`;
  }

  /** The key a decision for one device and one subject is stored under. */
  function decisionKey(deviceId, subject) {
    return `${deviceId}::${subjectKey(subject)}`;
  }

  /**
   * The decision recorded for one device and one subject.
   *
   * A subject with no decision at all is pending: the absence of a decision is
   * not an approval.
   */
  function decisionOf(state, deviceId, subject) {
    const key = decisionKey(deviceId, subject);
    return state.decisions.find((entry) => entry.key === key) ?? null;
  }

  /** The decision a policy carries, for the views. */
  function decisionFor(state, policy) {
    const entry = decisionOf(state, policy.deviceId, policy.subject);
    return entry?.decision ?? "pending";
  }

  /** The view of a policy: the stored policy plus the decision of its subject. */
  function policyView(state, policy) {
    return { ...policy, decision: decisionFor(state, policy) };
  }

  /**
   * Create a policy request.
   *
   * A new policy starts as pending. It grants nothing until the owner of the
   * subject records a decision.
   */
  async function createPolicy({
    deviceId,
    subject,
    mode = "read-only",
    actions = ["read"],
    actor = null,
    isAdmin = false,
  } = {}) {
    if (!validId(deviceId)) return { ok: false, reason: "invalid_device_id" };

    // The device must be in the inventory. A policy for a device the host does
    // not know about would grant nothing and hide the mistake.
    const device = (await inventory()).find((entry) => entry.id === deviceId);
    if (!device) return { ok: false, reason: "unknown_device" };
    if (!device.valid) return { ok: false, reason: device.invalidReason ?? "invalid_path" };
    if (device.symlink) return { ok: false, reason: "symlink_not_allowed" };

    if (!isPlainObject(subject) || !SUBJECT_TYPES.includes(subject.type)) {
      return { ok: false, reason: "invalid_subject" };
    }
    if (!validSubjectId(subject.id)) return { ok: false, reason: "invalid_subject" };
    if (subject.type === "app" && appIdentity && !appIdentity.get(subject.id)) {
      return { ok: false, reason: "unknown_app" };
    }

    if (!Array.isArray(actions) || actions.length === 0) return { ok: false, reason: "invalid_actions" };
    const unique = [...new Set(actions)];
    for (const action of unique) {
      if (!DEVICE_ACTIONS.includes(action)) return { ok: false, reason: "invalid_actions" };
    }
    if (!DEVICE_MODES.includes(mode)) return { ok: false, reason: "invalid_mode" };
    if (unique.includes("write") && mode !== "read-write") {
      return { ok: false, reason: "invalid_mode" };
    }

    // The requester must own the subject, unless the requester is an
    // administrator. An administrator may raise a request, but only the owner
    // of the subject can approve it.
    if (!isAdmin && !ownedBy(subject, actor)) return { ok: false, reason: "not_owner" };

    const state = load();
    const active = state.policies.filter((policy) => !policy.revokedAt);
    if (active.length >= maxPolicies) return { ok: false, reason: "too_many_policies" };

    const policy = {
      id: randomUUID(),
      deviceId,
      subject: { type: subject.type, id: subject.id },
      mode,
      actions: unique,
      createdAt: timestamp(),
      createdBy: actor ?? null,
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
    };
    state.policies.push(policy);

    // A fresh request for this device and subject starts pending, whatever a
    // previous request for the same pair was decided as.
    const key = decisionKey(deviceId, policy.subject);
    state.decisions = state.decisions.filter((entry) => entry.key !== key);
    state.decisions.push({
      key,
      deviceId,
      subject: { ...policy.subject },
      decision: "pending",
      decidedAt: null,
      decidedBy: null,
    });

    save(state);
    audit?.record({
      actor: actor ?? null,
      action: "device.policy.create",
      object: `device-policy:${policy.id}`,
      decision: "allowed",
      reason: `device=${deviceId} subject=${subject.type}:${subject.id} mode=${mode}`,
    });
    return { ok: true, policy: policyView(state, policy) };
  }

  /** The policies a requester may see. */
  function listPolicies({ requester = null, isAdmin = false, includeRevoked = true } = {}) {
    const state = load();
    return state.policies
      .filter((policy) => {
        if (!includeRevoked && policy.revokedAt) return false;
        if (isAdmin) return true;
        return ownedBy(policy.subject, requester);
      })
      .map((policy) => policyView(state, policy));
  }

  /** One policy, when the requester may see it. */
  function getPolicy({ id, requester = null, isAdmin = false } = {}) {
    if (typeof id !== "string" || !id) return null;
    const state = load();
    const policy = state.policies.find((entry) => entry.id === id);
    if (!policy) return null;
    if (!isAdmin && !ownedBy(policy.subject, requester)) return null;
    return policyView(state, policy);
  }

  /**
   * Record the owner's decision against a policy.
   *
   * Only the owner of the subject may approve. An administrator may see every
   * policy and may deny or revoke one, but an approval is the owner's own
   * decision: an administrator does not approve on somebody else's behalf.
   */
  function decidePolicy({ id, decision, actor = null, isAdmin = false, reason = null } = {}) {
    if (typeof id !== "string" || !id) return { ok: false, reason: "invalid_policy_id" };
    if (!OWNER_DECISIONS.includes(decision) || !DEVICE_DECISIONS.includes(decision)) {
      return { ok: false, reason: "invalid_decision" };
    }

    const state = load();
    const policy = state.policies.find((entry) => entry.id === id);
    if (!policy) return { ok: false, reason: "not_found" };
    if (policy.revokedAt) return { ok: false, reason: "already_revoked" };
    if (!ownedBy(policy.subject, actor)) {
      // An administrator may refuse a request, but only the owner may approve.
      if (!(isAdmin && decision === "denied")) return { ok: false, reason: "not_owner" };
    }

    const key = decisionKey(policy.deviceId, policy.subject);
    const entry = decisionOf(state, policy.deviceId, policy.subject);
    if (entry) {
      entry.decision = decision;
      entry.decidedAt = timestamp();
      entry.decidedBy = actor ?? null;
    } else {
      state.decisions.push({
        key,
        deviceId: policy.deviceId,
        subject: { ...policy.subject },
        decision,
        decidedAt: timestamp(),
        decidedBy: actor ?? null,
      });
    }
    save(state);
    audit?.record({
      actor: actor ?? null,
      action: "device.policy.decide",
      object: `device-policy:${policy.id}`,
      decision: decision === "approved" ? "allowed" : "denied",
      reason: reason ?? decision,
    });
    return { ok: true, policy: policyView(state, policy) };
  }

  /**
   * Revoke a policy.
   *
   * The revocation is recorded in a bounded history so that the owner can see
   * what was withdrawn and when. The decision of the subject goes back to
   * pending, so a new request has to be approved again.
   */
  function revokePolicy({ id, actor = null, isAdmin = false, reason = null } = {}) {
    if (typeof id !== "string" || !id) return { ok: false, reason: "invalid_policy_id" };

    const state = load();
    const policy = state.policies.find((entry) => entry.id === id);
    if (!policy) return { ok: false, reason: "not_found" };
    if (policy.revokedAt) return { ok: false, reason: "already_revoked" };
    // The owner may revoke their own policy. An administrator may also revoke
    // one: revoking only ever takes access away.
    if (!ownedBy(policy.subject, actor) && !isAdmin) {
      return { ok: false, reason: "not_owner" };
    }

    const revokedAt = timestamp();
    policy.revokedAt = revokedAt;
    policy.revokedBy = actor ?? null;
    policy.revokeReason = typeof reason === "string" && reason ? reason : null;

    // A revoked policy no longer grants anything, so the decision it carried is
    // withdrawn with it.
    const entry = decisionOf(state, policy.deviceId, policy.subject);
    const decision = entry?.decision ?? "pending";
    if (entry) {
      entry.decision = "pending";
      entry.decidedAt = null;
      entry.decidedBy = null;
    }

    state.history.push({
      id: randomUUID(),
      policyId: policy.id,
      deviceId: policy.deviceId,
      subject: { ...policy.subject },
      mode: policy.mode,
      actions: [...policy.actions],
      decision,
      revokedAt,
      revokedBy: actor ?? null,
      reason: policy.revokeReason,
    });
    if (state.history.length > historyLimit) {
      state.history = state.history.slice(state.history.length - historyLimit);
    }

    save(state);
    audit?.record({
      actor: actor ?? null,
      action: "device.policy.revoke",
      object: `device-policy:${policy.id}`,
      decision: "allowed",
      reason: policy.revokeReason ?? "revoked",
    });
    return { ok: true, policy: policyView(state, policy) };
  }

  /** The revocation history, bounded and filtered by what the requester may see. */
  function history({ requester = null, isAdmin = false, limit = historyLimit } = {}) {
    const state = load();
    const bounded = Math.max(1, Math.min(Number(limit) || historyLimit, historyLimit));
    const entries = state.history.filter((entry) => {
      if (isAdmin) return true;
      return ownedBy(entry.subject, requester);
    });
    return entries.slice(Math.max(0, entries.length - bounded));
  }

  // --- access -------------------------------------------------------------------

  /**
   * Evaluate an access request.
   *
   * This is the whole decision, and it is default deny at every step.
   *
   * Returns { allowed, reason, policy? }.
   */
  async function evaluate({ deviceId, subject, action = "read" } = {}) {
    if (!validId(deviceId)) return { allowed: false, reason: "invalid_device_id", policy: null };
    if (!isPlainObject(subject) || !SUBJECT_TYPES.includes(subject.type)) {
      return { allowed: false, reason: "invalid_subject", policy: null };
    }
    if (!validSubjectId(subject.id)) return { allowed: false, reason: "invalid_subject", policy: null };
    if (!DEVICE_ACTIONS.includes(action)) {
      return { allowed: false, reason: "invalid_action", policy: null };
    }
    if (subject.type === "app" && appIdentity && !appIdentity.get(subject.id)) {
      return { allowed: false, reason: "unknown_app", policy: null };
    }

    // The device must be in the inventory. The path comes from the inventory,
    // never from the request.
    const device = (await inventory()).find((entry) => entry.id === deviceId);
    if (!device) return { allowed: false, reason: "unknown_device", policy: null };

    // The path is checked again here, at the point of use. The inventory may
    // have been scanned from a source that was wrong, and a device that is not
    // a usable path is never granted.
    if (!device.valid) {
      return { allowed: false, reason: device.invalidReason ?? "invalid_path", policy: null };
    }
    const canonical = canonicaliseDevicePath(device.path, allowedPrefixes);
    if (!canonical.ok) return { allowed: false, reason: canonical.reason, policy: null };
    if (device.symlink) return { allowed: false, reason: "symlink_not_allowed", policy: null };

    // Layer one: does a policy name this device, this subject, and this action?
    const state = load();
    const candidates = state.policies.filter((policy) => {
      if (policy.revokedAt) return false;
      if (policy.deviceId !== deviceId) return false;
      if (policy.subject?.type !== subject.type || policy.subject?.id !== subject.id) return false;
      return true;
    });
    if (candidates.length === 0) return { allowed: false, reason: "no_policy", policy: null };

    const actionMatches = candidates.filter((policy) =>
      Array.isArray(policy.actions) && policy.actions.includes(action),
    );
    if (actionMatches.length === 0) return { allowed: false, reason: "action_not_allowed", policy: null };

    const levelMatches = actionMatches.filter(
      (policy) => action !== "write" || policy.mode === "read-write",
    );
    if (levelMatches.length === 0) return { allowed: false, reason: "mode_not_allowed", policy: null };

    // Layer two: the decision the owner recorded for this device and subject.
    // A pending decision is not an approval, and a missing decision is not an
    // approval either.
    const decision = decisionOf(state, deviceId, subject);
    if (!decision || decision.decision === "pending") {
      return { allowed: false, reason: "decision_pending", policy: null };
    }
    if (decision.decision !== "approved") {
      return { allowed: false, reason: "decision_denied", policy: null };
    }
    return { allowed: true, reason: "granted", policy: policyView(state, levelMatches[0]) };
  }

  return {
    /** Where the state file lives, for documentation and tests. */
    file: stateFile,
    /** Does this requester own this subject? */
    ownsSubject: (subject, requester) => ownedBy(subject, requester),
    /** The prefixes a device path may sit under. */
    prefixes: () => [...allowedPrefixes],
    inventory,
    listDevices,
    getDevice,
    declareDevice,
    createPolicy,
    listPolicies,
    getPolicy,
    decidePolicy,
    revokePolicy,
    history,
    evaluate,
  };
}

/**
 * Build the device routes.
 *
 * ctx: { devices, audit?, logger? }
 *
 * Every route needs the `devices.manage` permission. A request may name a
 * device by its id only: a body that carries a device path is refused rather
 * than interpreted.
 */
export function deviceRoutes(ctx) {
  const service = ctx?.devices ?? ctx?.deviceService ?? ctx?.service;
  if (!service) throw new Error("The device routes need a device service");
  const audit = ctx?.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  function failure(reason) {
    const [status, code] = ROUTE_ERRORS[reason] ?? [400, "invalid_input"];
    return json({ error: code, reason }, status);
  }

  function isAdmin(session) {
    return Array.isArray(session?.permissions) && session.permissions.includes("system.admin");
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/devices`,
      permission: "devices.manage",
      handler: async () => json({ devices: await service.listDevices() }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/devices`,
      permission: "devices.manage",
      handler: ({ session, body }) => {
        const result = service.declareDevice({
          id: body?.id,
          path: body?.path,
          kind: body?.kind ?? null,
          label: body?.label ?? null,
          actor: session?.user ?? null,
        });
        if (!result.ok) return failure(result.reason);
        record(session?.user ?? null, "device.declare", `device:${result.device.id}`, "allowed", "operator_declaration");
        return json({ device: result.device }, 201);
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/devices/policies`,
      permission: "devices.manage",
      handler: ({ session }) =>
        json({
          policies: service.listPolicies({
            requester: session?.user ?? null,
            isAdmin: isAdmin(session),
          }),
        }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/devices/policies`,
      permission: "devices.manage",
      handler: async ({ session, body }) => {
        const subject = isPlainObject(body?.subject)
          ? { type: body.subject.type, id: body.subject.id }
          : { type: "user", id: session?.user ?? "" };
        const result = await service.createPolicy({
          deviceId: body?.deviceId,
          subject,
          mode: body?.mode ?? "read-only",
          actions: Array.isArray(body?.actions) ? body.actions : ["read"],
          actor: session?.user ?? null,
          isAdmin: isAdmin(session),
        });
        if (!result.ok) return failure(result.reason);
        record(session?.user ?? null, "device.policy.create", `device-policy:${result.policy.id}`, "allowed", "policy_requested");
        return json({ policy: result.policy }, 201);
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/devices/policies/{id}/decision`,
      permission: "devices.manage",
      handler: ({ session, params, body }) => {
        const result = service.decidePolicy({
          id: params.id,
          decision: body?.decision,
          actor: session?.user ?? null,
          isAdmin: isAdmin(session),
          reason: body?.reason ?? null,
        });
        if (!result.ok) return failure(result.reason);
        record(session?.user ?? null, "device.policy.decide", `device-policy:${params.id}`, "allowed", String(body?.decision));
        return json({ policy: result.policy });
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/devices/policies/{id}`,
      permission: "devices.manage",
      handler: ({ session, params, body }) => {
        const result = service.revokePolicy({
          id: params.id,
          actor: session?.user ?? null,
          isAdmin: isAdmin(session),
          reason: body?.reason ?? null,
        });
        if (!result.ok) return failure(result.reason);
        record(session?.user ?? null, "device.policy.revoke", `device-policy:${params.id}`, "allowed", "client_request");
        return json({ revoked: true, id: params.id });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/devices/access`,
      permission: "devices.manage",
      handler: async ({ session, body }) => {
        // A request names a device by its id. A body that carries a host path
        // is refused outright rather than quietly ignored.
        if (body && Object.prototype.hasOwnProperty.call(body, "path")) {
          return failure("path_not_allowed");
        }
        const subject = isPlainObject(body?.subject)
          ? { type: body.subject.type, id: body.subject.id }
          : { type: "user", id: session?.user ?? "" };
        if (!isAdmin(session) && !service.ownsSubject(subject, session?.user ?? null)) {
          return failure("not_owner");
        }
        const result = await service.evaluate({
          deviceId: body?.deviceId,
          subject,
          action: body?.action ?? "read",
        });
        if (!result.allowed) {
          record(session?.user ?? null, "device.access", `device:${body?.deviceId}`, "denied", result.reason);
          return failure(result.reason);
        }
        record(session?.user ?? null, "device.access", `device:${body?.deviceId}`, "allowed", "policy_approved");
        return json({
          allowed: true,
          deviceId: body?.deviceId,
          action: body?.action ?? "read",
          policyId: result.policy?.id ?? null,
        });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/devices/history`,
      permission: "devices.manage",
      handler: ({ session }) =>
        json({
          history: service.history({
            requester: session?.user ?? null,
            isAdmin: isAdmin(session),
          }),
        }),
    },
  ];
}
