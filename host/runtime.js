/**
 * Runtime adapter interface (Stage 4).
 *
 * The application manager never talks to a runtime directly. It talks to an adapter
 * that implements this interface, and only adapters that declare a real isolation
 * boundary may be registered.
 *
 * An adapter must provide:
 *
 *   kind          the manifest runtime kind it serves, e.g. "oci"
 *   isolation     an object describing the boundary that keeps the application away
 *                 from the host and from the privileged desktop page:
 *                   { boundary: "no-code" | "process" | "container",
 *                     description: "…",
 *                     enforced: true }
 *   enforces(request)
 *                 say whether this boundary can actually hold the given
 *                 permission request. A request the adapter cannot enforce is
 *                 refused at install time rather than granted and quietly
 *                 ignored.
 *   create(app)   prepare the application; returns { ok: true } or { ok: false, reason }
 *   start(app)    start it; returns { ok: true } or { ok: false, reason }
 *   stop(app)     stop it; returns { ok: true } or { ok: false, reason }
 *   status(app)   report the observed state
 *   health(app)   report whether the application is healthy
 *   remove(app)   undo everything create() did
 *
 * `enforced: false` is not accepted. An adapter that cannot state how the application
 * is separated from the host is refused, because "the application runs somehow" is
 * exactly the claim this project must not make.
 *
 * In Stage 4 the only registered adapter is the `none` adapter, which runs no
 * application code at all. Stage 5 adds the container adapter, which lives in
 * `host/runtime-container.js`.
 */

/** The runtime kinds a manifest may name. */
export const RUNTIME_KINDS = Object.freeze(["none", "web", "oci"]);

/** The observed states an application may be in. */
export const APP_STATES = Object.freeze([
  "available",
  "installing",
  "installed",
  "updating",
  "starting",
  "running",
  "stopping",
  "stopped",
  "removing",
  "failed",
]);

const REQUIRED_METHODS = Object.freeze(["create", "start", "stop", "status", "health", "remove"]);

/**
 * Check that an adapter satisfies the interface and declares an isolation boundary.
 * Returns { ok: true } or { ok: false, reason }.
 */
export function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    return { ok: false, reason: "invalid_adapter" };
  }
  if (typeof adapter.kind !== "string" || !RUNTIME_KINDS.includes(adapter.kind)) {
    return { ok: false, reason: "unknown_runtime" };
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof adapter[method] !== "function") {
      return { ok: false, reason: "incomplete_adapter", detail: method };
    }
  }
  const isolation = adapter.isolation;
  if (!isolation || typeof isolation !== "object") {
    return { ok: false, reason: "missing_isolation_boundary" };
  }
  if (!["no-code", "process", "container"].includes(isolation.boundary)) {
    return { ok: false, reason: "invalid_isolation_boundary" };
  }
  if (typeof isolation.description !== "string" || !isolation.description.trim()) {
    return { ok: false, reason: "missing_isolation_boundary" };
  }
  if (isolation.enforced !== true) {
    return { ok: false, reason: "unenforced_isolation_boundary" };
  }
  // An adapter has to say what it can actually enforce. Without that, the
  // manager cannot tell a permission the boundary can hold from one it cannot,
  // and would have to guess.
  if (typeof adapter.enforces !== "function") {
    return { ok: false, reason: "missing_enforceability_contract" };
  }
  return { ok: true };
}

/**
 * The adapter for applications that carry no executable code.
 *
 * It is a real adapter, not a placeholder: an application with this runtime is a
 * catalogue entry, a registered identity, and a set of permission requests. There is
 * nothing to start, and the health report says so rather than pretending.
 */
export function createNoneAdapter() {
  return {
    kind: "none",
    isolation: {
      boundary: "no-code",
      description:
        "The application carries no executable code. Nothing runs, so there is nothing to isolate.",
      enforced: true,
    },
    /**
     * What this adapter can enforce. It carries metadata and permissions but
     * runs nothing, so it can hold a storage permission and nothing else.
     */
    enforces(request) {
      return request?.kind === "storage";
    },
    async create(app) {
      return { ok: true, state: "installed" };
    },
    async start() {
      return { ok: false, reason: "runtime_not_startable" };
    },
    async stop() {
      return { ok: true, state: "stopped" };
    },
    async status() {
      return { ok: true, state: "installed" };
    },
    async health() {
      return { ok: true, status: "not_applicable", detail: "This application runs no code." };
    },
    async remove() {
      return { ok: true };
    },
  };
}

/**
 * Create the runtime registry.
 *
 * adapters: the adapter objects to enable. An adapter that fails validation is
 * refused and logged rather than registered, so a broken adapter can never become
 * reachable through a manifest.
 */
export function createRuntimeRegistry({ adapters = [], logger = null } = {}) {
  const byKind = new Map();

  for (const adapter of adapters) {
    const check = validateAdapter(adapter);
    if (!check.ok) {
      logger?.error("Runtime adapter refused", { kind: adapter?.kind ?? null, reason: check.reason });
      continue;
    }
    byKind.set(adapter.kind, adapter);
  }

  return {
    /** The adapter for a runtime kind, or null. */
    adapter(kind) {
      return byKind.get(kind) ?? null;
    },

    /** Is this runtime kind usable? */
    supports(kind) {
      return byKind.has(kind);
    },

    /** The enabled runtime kinds. */
    kinds() {
      return [...byKind.keys()];
    },

    /** Describe the enabled adapters for the API. */
    describe() {
      return [...byKind.values()].map((adapter) => ({
        kind: adapter.kind,
        isolation: { ...adapter.isolation },
      }));
    },
  };
}
