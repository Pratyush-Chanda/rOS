// hostclient.js — browser-side client for the rOS host service (rosd).
// Loaded as a userspace module. The service may be absent; every failure must
// degrade to an explicit "unavailable" state and never to invented data.

console.log("[hostclient] Module loaded");

const STATE = Object.freeze({
  LIVE: "live",
  STALE: "stale",
  UNAVAILABLE: "unavailable",
});

const DEFAULT_BASE_URL = "http://127.0.0.1:8787";
const DEFAULT_ORIGIN = "http://localhost:8000";

const ENDPOINTS = Object.freeze({
  identity: "/api/v1/host/identity",
  uptime: "/api/v1/host/uptime",
  cpu: "/api/v1/host/cpu",
  memory: "/api/v1/host/memory",
  disk: "/api/v1/host/disk",
  serviceHealth: "/api/v1/host/service-health",
  auditEvents: "/api/v1/audit/events",
});

/** Endpoints used by the permission review window. They are not polled by default. */
const PERMISSION_ENDPOINTS = Object.freeze({
  grants: "/api/v1/grants",
  storageRoots: "/api/v1/storage/roots",
});

/** Endpoints used by the application manager. They are not polled by default. */
const APP_ENDPOINTS = Object.freeze({
  catalogue: "/api/v1/catalogue",
  runtimes: "/api/v1/runtimes",
  apps: "/api/v1/apps",
});


ros.hostclient = {
  STATE,
  endpoints: ENDPOINTS,
  permissionEndpoints: PERMISSION_ENDPOINTS,
  appEndpoints: APP_ENDPOINTS,

  _baseUrl: DEFAULT_BASE_URL,
  _origin: DEFAULT_ORIGIN,
  _appId: null,
  _csrfToken: null,
  _user: null,
  _permissions: [],
  _timer: null,
  _listeners: new Set(),
  _cache: new Map(),
  _lastError: null,

  configure({ baseUrl, origin, appId } = {}) {
    if (typeof baseUrl === "string" && baseUrl) this._baseUrl = baseUrl.replace(/\/+$/, "");
    if (typeof origin === "string" && origin) this._origin = origin;
    if (appId === null || appId === undefined) {
      if (appId === null) this._appId = null;
    } else if (typeof appId === "string" && appId) {
      this._appId = appId;
    }
    return { baseUrl: this._baseUrl, origin: this._origin, appId: this._appId };
  },

  /**
   * Declare the application identity that requests act as.
   * Passing null clears the declaration and makes requests act as the signed-in user.
   */
  setAppIdentity(id) {
    this._appId = typeof id === "string" && id ? id : null;
    return this._appId;
  },

  get appId() {
    return this._appId;
  },

  get baseUrl() {
    return this._baseUrl;
  },

  get authenticated() {
    return Boolean(this._csrfToken);
  },

  get user() {
    return this._user;
  },

  get permissions() {
    return [...this._permissions];
  },

  /** Subscribe to state changes. Returns an unsubscribe function. */
  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  },

  _notify(event) {
    for (const listener of [...this._listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.warn("[hostclient] Listener failed:", error);
      }
    }
  },

  _setResult(key, result) {
    this._cache.set(key, result);
    this._notify({ key, result });
    return result;
  },

  /**
   * Authenticate and store the CSRF token in module memory only.
   * Never written to local storage or session storage.
   */
  async login(username, password) {
    const headers = { "Content-Type": "application/json", Origin: this._origin };
    // The service protects session establishment against login CSRF, so a client
    // that already holds a session must present its current CSRF token.
    if (this._csrfToken) headers["X-CSRF-Token"] = this._csrfToken;
    const response = await fetch(`${this._baseUrl}/api/v1/session`, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({ username, password }),
    }).catch(() => null);

    if (!response || !response.ok) {
      this._csrfToken = null;
      this._user = null;
      this._permissions = [];
      const result = {
        state: STATE.UNAVAILABLE,
        reason: !response ? "service_unreachable" : `status_${response.status}`,
      };
      this._notify({ key: "session", result });
      return result;
    }

    const data = await response.json().catch(() => null);
    if (!data || typeof data.csrfToken !== "string") {
      const result = { state: STATE.UNAVAILABLE, reason: "invalid_session_response" };
      this._notify({ key: "session", result });
      return result;
    }
    this._csrfToken = data.csrfToken;
    this._user = typeof data.user === "string" ? data.user : null;
    this._permissions = Array.isArray(data.permissions) ? [...data.permissions] : [];
    const result = { state: STATE.LIVE, data };
    this._notify({ key: "session", result });
    return result;
  },

  async logout() {
    const token = this._csrfToken;
    this._csrfToken = null;
    this._user = null;
    this._permissions = [];
    this._cache.clear();
    if (!token) return { state: STATE.UNAVAILABLE, reason: "not_authenticated" };
    try {
      await fetch(`${this._baseUrl}/api/v1/session`, {
        method: "DELETE",
        credentials: "include",
        headers: { "X-CSRF-Token": token, Origin: this._origin },
      });
    } catch {
      /* the local session is dropped either way */
    }
    this._notify({ key: "session", result: { state: STATE.UNAVAILABLE, reason: "signed_out" } });
    return { state: STATE.LIVE, data: { revoked: true } };
  },

  /**
   * Fetch one documented endpoint.
   * Returns { state: "live" | "stale" | "unavailable", ... }.
   */
  async get(target) {
    // Callers may pass an endpoint name ("identity") or a full path.
    const path = ENDPOINTS[target] ?? target;
    const key = Object.prototype.hasOwnProperty.call(ENDPOINTS, target) ? target : path;
    let response;
    try {
      response = await fetch(`${this._baseUrl}${path}`, {
        method: "GET",
        credentials: "include",
        headers: { Origin: this._origin },
      });
    } catch {
      this._lastError = "service_unreachable";
      const previous = this._cache.get(key);
      if (previous && previous.state === STATE.LIVE) {
        return this._setResult(key, {
          state: STATE.STALE,
          data: previous.data,
          staleSince: previous.updatedAt,
          reason: "service_unreachable",
        });
      }
      return this._setResult(key, { state: STATE.UNAVAILABLE, reason: "service_unreachable" });
    }

    if (response.status === 401 || response.status === 403) {
      const reason = response.status === 401 ? "unauthenticated" : "permission_denied";
      return this._setResult(key, { state: STATE.UNAVAILABLE, reason });
    }
    if (!response.ok) {
      const previous = this._cache.get(key);
      if (previous && previous.state === STATE.LIVE) {
        return this._setResult(key, {
          state: STATE.STALE,
          data: previous.data,
          staleSince: previous.updatedAt,
          reason: `status_${response.status}`,
        });
      }
      return this._setResult(key, { state: STATE.UNAVAILABLE, reason: `status_${response.status}` });
    }

    const data = await response.json().catch(() => null);
    if (data === null) {
      return this._setResult(key, { state: STATE.UNAVAILABLE, reason: "invalid_response" });
    }
    return this._setResult(key, { state: STATE.LIVE, data, updatedAt: new Date().toISOString() });
  },

  /** The last result for a key, without performing a request. */
  last(target) {
    const key = Object.prototype.hasOwnProperty.call(ENDPOINTS, target) ? target : target;
    return this._cache.get(key) ?? { state: STATE.UNAVAILABLE, reason: "not_requested" };
  },

  /**
   * Perform one request against the service.
   *
   * The CSRF token is attached to state-changing requests and stays in memory only.
   * Returns { ok, status, reason, data } where reason carries the error code from the
   * service when the request failed.
   */
  async request(target, { method = "GET", body = null, appId = undefined } = {}) {
    const path = ENDPOINTS[target] ?? PERMISSION_ENDPOINTS[target] ?? APP_ENDPOINTS[target] ?? target;
    const headers = { Origin: this._origin };
    if (body !== null) headers["Content-Type"] = "application/json";
    if (method !== "GET" && method !== "HEAD" && this._csrfToken) {
      headers["X-CSRF-Token"] = this._csrfToken;
    }
    // An application declares its identity explicitly. The service refuses a request
    // that declares an identity it does not own, rather than acting as the user.
    const declaredApp = appId === undefined ? this._appId : appId;
    if (typeof declaredApp === "string" && declaredApp) {
      headers["X-Ros-App-Id"] = declaredApp;
    }

    let response;
    try {
      response = await fetch(`${this._baseUrl}${path}`, {
        method,
        credentials: "include",
        headers,
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch {
      return { ok: false, status: 0, reason: "service_unreachable", data: null };
    }

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const reason = data?.error?.code ?? `status_${response.status}`;
      return { ok: false, status: response.status, reason, data };
    }
    return { ok: true, status: response.status, reason: null, data };
  },

  /** List the grants the signed-in user may review. */
  async listGrants({ includeRevoked = true } = {}) {
    const query = includeRevoked ? "?includeRevoked=true" : "?includeRevoked=false";
    return this.request(`${PERMISSION_ENDPOINTS.grants}${query}`);
  },

  /** List the storage roots the signed-in user may see. */
  async listStorageRoots() {
    return this.request(PERMISSION_ENDPOINTS.storageRoots);
  },

  /** Revoke one grant by id. */
  async revokeGrant(id, reason = null) {
    const query = new URLSearchParams({ id: String(id ?? "") });
    if (reason) query.set("reason", String(reason));
    return this.request(`${PERMISSION_ENDPOINTS.grants}?${query.toString()}`, { method: "DELETE" });
  },

  // --- Stage 4: catalogue and application management ----------------------------

  /** List the catalogue entries the service offers. */
  async listCatalogue() {
    return this.request(APP_ENDPOINTS.catalogue);
  },

  /** List the runtime kinds the service can run, with their isolation boundaries. */
  async listRuntimes() {
    return this.request(APP_ENDPOINTS.runtimes);
  },

  /** List the installed applications. */
  async listApps() {
    return this.request(APP_ENDPOINTS.apps);
  },

  /** One installed application. */
  async getApp(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}`);
  },

  /** The permission requests of one installed application. */
  async listAppPermissions(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/permissions`);
  },

  /** The health report of one installed application. */
  async appHealth(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/health`);
  },

  /** Install one catalogue application. */
  async installApp(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/install`, {
      method: "POST",
      body: {},
    });
  },

  /** Update one installed application. */
  async updateApp(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/update`, {
      method: "POST",
      body: {},
    });
  },

  /** Remove one installed application. */
  async removeApp(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
    });
  },

  /** Start one installed application. */
  async startApp(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/start`, {
      method: "POST",
      body: {},
    });
  },

  /** Stop one installed application. */
  async stopApp(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/stop`, {
      method: "POST",
      body: {},
    });
  },

  /**
   * Decide the pending permission requests of one application.
   * decisions: [{ key, decision }] where decision is "approved" or "denied".
   */
  async decideAppPermissions(id, decisions) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/permissions`, {
      method: "POST",
      body: { decisions: Array.isArray(decisions) ? decisions : [] },
    });
  },

  /** Refresh every documented read-only endpoint once. */
  async refreshAll() {
    const keys = Object.keys(ENDPOINTS);
    const results = await Promise.all(keys.map((key) => this.get(key)));
    const summary = {};
    keys.forEach((key, index) => {
      summary[key] = results[index];
    });
    return summary;
  },

  startAutoRefresh(intervalMs = 10000) {
    this.stopAutoRefresh();
    const delay = Number.isFinite(intervalMs) && intervalMs >= 1000 ? intervalMs : 10000;
    this._timer = setInterval(() => {
      this.refreshAll().catch(() => {});
    }, delay);
    return this._timer;
  },

  stopAutoRefresh() {
    if (this._timer !== null) {
      clearInterval(this._timer);
      this._timer = null;
    }
  },

  /** Release every resource held by this module. */
  destroy() {
    this.stopAutoRefresh();
    this._listeners.clear();
    this._cache.clear();
    this._csrfToken = null;
    this._user = null;
    this._permissions = [];
  },
};
