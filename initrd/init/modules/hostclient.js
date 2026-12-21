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

/**
 * Endpoints used by the administration window (the Stage 6 platform features).
 * They are not polled by default; the window asks for the one it needs.
 */
const ADMIN_ENDPOINTS = Object.freeze({
  roles: "/api/v1/roles",
  users: "/api/v1/users",
  tasks: "/api/v1/tasks",
  notifications: "/api/v1/notifications",
  monitor: "/api/v1/monitor",
  devices: "/api/v1/devices",
  devicePolicies: "/api/v1/devices/policies",
  deviceHistory: "/api/v1/devices/history",
  updates: "/api/v1/updates",
  updateJournal: "/api/v1/updates/journal",
  updateRecovery: "/api/v1/updates/recovery",
  backups: "/api/v1/backups",
  repositorySources: "/api/v1/repository/sources",
  repositoryEntries: "/api/v1/repository/entries",
  repositoryHistory: "/api/v1/repository/history",
  remote: "/api/v1/remote",
  remoteReadiness: "/api/v1/remote/readiness",
  portabilityImports: "/api/v1/portability/imports",
});


ros.hostclient = {
  STATE,
  endpoints: ENDPOINTS,
  permissionEndpoints: PERMISSION_ENDPOINTS,
  appEndpoints: APP_ENDPOINTS,
  adminEndpoints: ADMIN_ENDPOINTS,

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
    const path =
      ENDPOINTS[target] ??
      PERMISSION_ENDPOINTS[target] ??
      APP_ENDPOINTS[target] ??
      ADMIN_ENDPOINTS[target] ??
      target;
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

  /** List the installed applications.
   * options.mine: only the caller's own installations (default).
   * options.shared: installations shared with the caller.
   * Both: every installation the caller may use.
   */
  async listApps({ mine = true, shared = false } = {}) {
    const query = new URLSearchParams();
    if (mine) query.set("mine", "1");
    if (shared) query.set("shared", "1");
    const path = query.toString() ? `${APP_ENDPOINTS.apps}?${query.toString()}` : APP_ENDPOINTS.apps;
    return this.request(path);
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

  /** Share one installed application with additional users, or unshare them. */
  async setAppAccess(id, { add = [], remove = [] } = {}) {
    return this.request(
      `${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/access`,
      { method: "POST", body: { add: Array.isArray(add) ? add : [], remove: Array.isArray(remove) ? remove: [] } },
    );
  },

  /** Transfer ownership of one installed application to another user. */
  async transferAppOwner(id, owner) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/owner`, {
      method: "POST",
      body: { owner: typeof owner === "string" ? owner : "" },
    });
  },

  /** Roll one installed application back to the version that was replaced by the last update. */
  async rollbackApp(id) {
    return this.request(`${APP_ENDPOINTS.apps}/${encodeURIComponent(String(id ?? ""))}/rollback`, {
      method: "POST",
      body: {},
    });
  },

  // --- Stage 9: Compose import --------------------------------------------------

  /** Translate a CasaOS/Compose document into rOS application manifests. */
  async translateCompose(compose) {
    return this.request("/api/v1/compose/translate", { method: "POST", body: { compose } });
  },

  // --- Stage 6: the platform features --------------------------------------------

  // Users and roles.

  /** The roles the service knows. */
  async listRoles() {
    return this.request(ADMIN_ENDPOINTS.roles);
  },

  /** The user accounts. */
  async listUsers() {
    return this.request(ADMIN_ENDPOINTS.users);
  },

  /** Create one user account. */
  async createUser({ name, password, roles } = {}) {
    return this.request(ADMIN_ENDPOINTS.users, {
      method: "POST",
      body: {
        name: String(name ?? ""),
        password: String(password ?? ""),
        roles: Array.isArray(roles) ? roles.map((role) => String(role)) : [],
      },
    });
  },

  /** Replace the roles of one account. */
  async setUserRoles(name, roles) {
    return this.request(`${ADMIN_ENDPOINTS.users}/${encodeURIComponent(String(name ?? ""))}/roles`, {
      method: "PUT",
      body: { roles: Array.isArray(roles) ? roles.map((role) => String(role)) : [] },
    });
  },

  /** Enable or disable one account. */
  async setUserDisabled(name, disabled) {
    return this.request(`${ADMIN_ENDPOINTS.users}/${encodeURIComponent(String(name ?? ""))}/disabled`, {
      method: "PUT",
      body: { disabled: disabled === true },
    });
  },

  /** Change the password of one account. */
  async changeUserPassword(name, currentPassword, newPassword) {
    return this.request(`${ADMIN_ENDPOINTS.users}/${encodeURIComponent(String(name ?? ""))}/password`, {
      method: "PUT",
      body: { currentPassword: String(currentPassword ?? ""), newPassword: String(newPassword ?? "") },
    });
  },

  /** Remove one account. */
  async removeUser(name) {
    return this.request(`${ADMIN_ENDPOINTS.users}/${encodeURIComponent(String(name ?? ""))}`, {
      method: "DELETE",
    });
  },

  // Tasks, notifications and monitoring.

  /** The scheduled tasks the caller may see. */
  async listTasks() {
    return this.request(ADMIN_ENDPOINTS.tasks);
  },

  /** Create one scheduled task. */
  async createTask({ id, action, intervalMinutes, target, enabled } = {}) {
    const body = {
      id: String(id ?? ""),
      action: String(action ?? ""),
      intervalMinutes: Number(intervalMinutes),
    };
    if (target !== undefined && target !== null && String(target) !== "") body.target = String(target);
    if (enabled !== undefined) body.enabled = enabled === true;
    return this.request(ADMIN_ENDPOINTS.tasks, { method: "POST", body });
  },

  /** Enable or disable one task. */
  async setTaskEnabled(id, enabled) {
    return this.request(`${ADMIN_ENDPOINTS.tasks}/${encodeURIComponent(String(id ?? ""))}`, {
      method: "PATCH",
      body: { enabled: enabled === true },
    });
  },

  /** Run one task now. */
  async runTask(id) {
    return this.request(`${ADMIN_ENDPOINTS.tasks}/${encodeURIComponent(String(id ?? ""))}/run`, {
      method: "POST",
      body: {},
    });
  },

  /** The run history of one task. */
  async taskHistory(id) {
    return this.request(`${ADMIN_ENDPOINTS.tasks}/${encodeURIComponent(String(id ?? ""))}/history`);
  },

  /** Remove one task. */
  async removeTask(id) {
    return this.request(`${ADMIN_ENDPOINTS.tasks}/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
    });
  },

  /** The notifications of the signed-in user. */
  async listNotifications() {
    return this.request(ADMIN_ENDPOINTS.notifications);
  },

  /** Dismiss one notification. */
  async dismissNotification(id) {
    return this.request(`${ADMIN_ENDPOINTS.notifications}/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
    });
  },

  /** The service monitoring report. */
  async monitor() {
    return this.request(ADMIN_ENDPOINTS.monitor);
  },

  // Devices.

  /** The declared devices. */
  async listDevices() {
    return this.request(ADMIN_ENDPOINTS.devices);
  },

  /** The device access policies the caller may see. */
  async listDevicePolicies() {
    return this.request(ADMIN_ENDPOINTS.devicePolicies);
  },

  /** Request one device access policy. */
  async createDevicePolicy({ deviceId, subject, mode, actions } = {}) {
    const body = {
      deviceId: String(deviceId ?? ""),
      mode: String(mode ?? "read-only"),
      actions: Array.isArray(actions) ? actions.map((action) => String(action)) : ["read"],
    };
    if (subject && typeof subject === "object") {
      body.subject = { type: String(subject.type ?? "user"), id: String(subject.id ?? "") };
    }
    return this.request(ADMIN_ENDPOINTS.devicePolicies, { method: "POST", body });
  },

  /** Approve or deny one device access policy. */
  async decideDevicePolicy(id, decision, reason = null) {
    const body = { decision: String(decision ?? "") };
    if (reason) body.reason = String(reason);
    return this.request(
      `${ADMIN_ENDPOINTS.devicePolicies}/${encodeURIComponent(String(id ?? ""))}/decision`,
      { method: "POST", body },
    );
  },

  /** Revoke one device access policy. */
  async revokeDevicePolicy(id, reason = null) {
    const body = {};
    if (reason) body.reason = String(reason);
    return this.request(`${ADMIN_ENDPOINTS.devicePolicies}/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
      body,
    });
  },

  /** The device access history the caller may see. */
  async listDeviceHistory() {
    return this.request(ADMIN_ENDPOINTS.deviceHistory);
  },

  // Updates and recovery.

  /** The component update state. */
  async listUpdates() {
    return this.request(ADMIN_ENDPOINTS.updates);
  },

  /** The update journal, oldest first. */
  async updateJournal() {
    return this.request(ADMIN_ENDPOINTS.updateJournal);
  },

  /** Ask the service to look for updates. */
  async checkUpdates() {
    return this.request(`${ADMIN_ENDPOINTS.updates}/check`, { method: "POST", body: {} });
  },

  /** Apply the staged update. */
  async applyUpdate() {
    return this.request(`${ADMIN_ENDPOINTS.updates}/apply`, { method: "POST", body: {} });
  },

  /** Roll the last applied update back. */
  async rollbackUpdate() {
    return this.request(`${ADMIN_ENDPOINTS.updates}/rollback`, { method: "POST", body: {} });
  },

  /** The recovery points that can be restored. */
  async listRecoveryPoints() {
    return this.request(ADMIN_ENDPOINTS.updateRecovery);
  },

  /** Restore one recovery point. */
  async restoreRecoveryPoint(id) {
    return this.request(
      `${ADMIN_ENDPOINTS.updateRecovery}/${encodeURIComponent(String(id ?? ""))}/restore`,
      { method: "POST", body: {} },
    );
  },

  // Backups.

  /** The stored backups. */
  async listBackups() {
    return this.request(ADMIN_ENDPOINTS.backups);
  },

  /** Take a new backup of one storage root. */
  async createBackup(rootId) {
    return this.request(ADMIN_ENDPOINTS.backups, {
      method: "POST",
      body: { rootId: String(rootId ?? "") },
    });
  },

  /** Verify the contents of one backup. */
  async verifyBackup(id) {
    return this.request(`${ADMIN_ENDPOINTS.backups}/${encodeURIComponent(String(id ?? ""))}/verify`, {
      method: "POST",
      body: {},
    });
  },

  /** Restore one backup over its root. */
  async restoreBackup(id, overwrite = false) {
    return this.request(`${ADMIN_ENDPOINTS.backups}/${encodeURIComponent(String(id ?? ""))}/restore`, {
      method: "POST",
      body: { overwrite: overwrite === true },
    });
  },

  /** Remove one backup. */
  async removeBackup(id) {
    return this.request(`${ADMIN_ENDPOINTS.backups}/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
    });
  },

  // Repository.

  /** The configured repository sources. */
  async listRepositorySources() {
    return this.request(ADMIN_ENDPOINTS.repositorySources);
  },

  /** Add one repository source. */
  async addRepositorySource({ id, label, url, kind } = {}) {
    const body = { id: String(id ?? ""), kind: String(kind ?? "local") };
    if (label !== undefined && label !== null) body.label = String(label);
    if (kind === "http") body.url = String(url ?? "");
    return this.request(ADMIN_ENDPOINTS.repositorySources, { method: "POST", body });
  },

  /** Remove one repository source. */
  async removeRepositorySource(id) {
    return this.request(
      `${ADMIN_ENDPOINTS.repositorySources}/${encodeURIComponent(String(id ?? ""))}`,
      { method: "DELETE" },
    );
  },

  /** Refresh one repository source. */
  async refreshRepositorySource(id) {
    return this.request(
      `${ADMIN_ENDPOINTS.repositorySources}/${encodeURIComponent(String(id ?? ""))}/refresh`,
      { method: "POST", body: {} },
    );
  },

  /** The entries the repository offers. */
  async listRepositoryEntries() {
    return this.request(ADMIN_ENDPOINTS.repositoryEntries);
  },

  /** The repository refresh history. */
  async listRepositoryHistory() {
    return this.request(ADMIN_ENDPOINTS.repositoryHistory);
  },

  // Remote access.

  /** The remote access configuration. */
  async describeRemote() {
    return this.request(ADMIN_ENDPOINTS.remote);
  },

  /** Trust one proxy address. */
  async addTrustedProxy(entry) {
    return this.request(`${ADMIN_ENDPOINTS.remote}/trusted-proxies`, {
      method: "POST",
      body: { entry: String(entry ?? "") },
    });
  },

  /** Stop trusting one proxy address. */
  async removeTrustedProxy(entry) {
    return this.request(
      `${ADMIN_ENDPOINTS.remote}/trusted-proxies/${encodeURIComponent(String(entry ?? ""))}`,
      { method: "DELETE" },
    );
  },

  /** Allow one additional origin. */
  async addOrigin(origin) {
    return this.request(`${ADMIN_ENDPOINTS.remote}/origins`, {
      method: "POST",
      body: { origin: String(origin ?? "") },
    });
  },

  /** Stop allowing one origin. */
  async removeOrigin(origin) {
    return this.request(`${ADMIN_ENDPOINTS.remote}/origins/${encodeURIComponent(String(origin ?? ""))}`, {
      method: "DELETE",
    });
  },

  /** Record the public host name the service is reached under. */
  async setPublicHost(host) {
    return this.request(`${ADMIN_ENDPOINTS.remote}/public-host`, {
      method: "POST",
      body: { host: host === null || host === undefined ? null : String(host) },
    });
  },

  /** Record whether TLS is terminated in front of the service. */
  async setTlsTerminated(terminated) {
    return this.request(`${ADMIN_ENDPOINTS.remote}/tls`, {
      method: "POST",
      body: { terminated: terminated === true },
    });
  },

  /** The remote access readiness report. */
  async remoteReadiness() {
    return this.request(ADMIN_ENDPOINTS.remoteReadiness);
  },

  /** A reverse proxy configuration for the recorded public host. */
  async proxyConfig(kind = "nginx") {
    const query = new URLSearchParams({ kind: String(kind) });
    return this.request(`${ADMIN_ENDPOINTS.remote}/proxy-config?${query.toString()}`);
  },

  // Import and export.

  /** Export the application definitions the caller may see. */
  async exportApplications() {
    return this.request("/api/v1/portability/export/applications");
  },

  /** Export the platform configuration. */
  async exportConfiguration() {
    return this.request("/api/v1/portability/export/configuration");
  },

  /** Hold one imported document as a candidate. */
  async importDocument(document) {
    return this.request("/api/v1/portability/import", { method: "POST", body: document });
  },

  /** The held import candidates. */
  async listImportCandidates() {
    return this.request(ADMIN_ENDPOINTS.portabilityImports);
  },

  /** Apply one held import candidate. */
  async applyImportCandidate(id) {
    return this.request(
      `${ADMIN_ENDPOINTS.portabilityImports}/${encodeURIComponent(String(id ?? ""))}/apply`,
      { method: "POST", body: {} },
    );
  },

  /** Discard one held import candidate. */
  async discardImportCandidate(id) {
    return this.request(`${ADMIN_ENDPOINTS.portabilityImports}/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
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
