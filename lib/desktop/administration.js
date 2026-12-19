// administration.js — "Administration" window for the rOS host service.
// Loaded as a userspace component. All values come from the host service and are
// untrusted input: every value is rendered as text, never as HTML.
//
// Surfaces the eight Stage 6 platform tracks in one window, each in its own tab:
//   Users and roles, Tasks / notifications / monitor, Devices,
//   Updates and recovery, Backups, Repository, Remote access,
//   Import and export (portability).
//
// Some tracks are gated by permissions the caller may or may not hold. A track that
// the caller cannot use shows "unavailable" instead of invented data.

console.log("[administration] Module loaded");

const STATE = Object.freeze({
  LIVE: "live",
  UNAVAILABLE: "unavailable",
});

function el(tag, text, styles = {}) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  Object.assign(node.style, styles);
  return node;
}

function formatTime(value) {
  if (typeof value !== "string" || !value) return "unknown";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
}

function describeRows(title, rows) {
  const section = el("div", null, {});
  const heading = el("div", title, { fontWeight: "600", marginTop: "8px", fontSize: "12px" });
  const list = el("div", "", { fontSize: "12px", opacity: "0.9" });
  section.append(heading, list);

  rows.forEach((row) => {
    const parts = row.map((cell) => String(cell ?? "")).join(" — ");
    list.append(el("div", parts));
  });
  return section;
}

// ---- tabs -----------------------------------------------------------------------

const TABS = [
  { key: "users", label: "Users & roles", permission: "users.manage" },
  { key: "tasks", label: "Tasks & notifications", permission: "tasks.manage" },
  { key: "devices", label: "Devices", permission: "devices.manage" },
  { key: "updates", label: "Updates & recovery", permission: "updates.manage" },
  { key: "backups", label: "Backups", permission: "backups.manage" },
  { key: "repository", label: "Repository", permission: "repository.manage" },
  { key: "remote", label: "Remote access", permission: "remote.manage" },
  { key: "portability", label: "Import & export", permission: "platform.manage" },
];

ros.administration = {
  /** Open the Administration window. */
  open() {
    const client = ros.hostclient;
    if (!client) {
      console.warn("[administration] Host client module is not available");
      return null;
    }

    const content = document.createElement("div");
    Object.assign(content.style, {
      padding: "10px",
      fontFamily: "Segoe UI, sans-serif",
      fontSize: "13px",
      display: "flex",
      flexDirection: "column",
      gap: "8px",
      height: "100%",
      boxSizing: "border-box",
    });

    const toolbar = el("div", null, { display: "flex", gap: "8px", alignItems: "center" });
    const refreshButton = el("button", "Refresh");
    refreshButton.type = "button";
    const status = el("span", "Loading…", { fontSize: "11px", opacity: "0.8" });
    const signedIn = el("span", "", { fontSize: "11px", opacity: "0.8", fontStyle: "italic" });
    const signOutButton = el("button", "Sign out");
    signOutButton.type = "button";
    signOutButton.style.display = "none";
    signOutButton.addEventListener("click", async () => {
      const result = await client.logout();
      if (result.state === client.STATE.LIVE || result.state === client.STATE.UNAVAILABLE) {
        userInput.value = "";
        passwordInput.value = "";
        signedIn.textContent = "";
        signOutButton.style.display = "none";
        message.textContent = "Signed out.";
        setStatus("unavailable — not signed in");
        panels.forEach((panel) => (panel.textContent = ""));
        showTab(TABS[0].key);
      }
    });
    toolbar.append(refreshButton, status, signedIn, signOutButton);

    // Sign-in form. The password is used for this request only and is never stored.
    const signIn = el("form", null, { display: "flex", gap: "6px", alignItems: "center" });
    const userInput = el("input");
    userInput.type = "text";
    userInput.placeholder = "User name";
    userInput.autocomplete = "username";
    userInput.name = "username";
    const passwordInput = el("input");
    passwordInput.type = "password";
    passwordInput.placeholder = "Password";
    passwordInput.autocomplete = "current-password";
    passwordInput.name = "password";
    const signInButton = el("button", "Sign in");
    signInButton.type = "submit";
    signIn.append(userInput, passwordInput, signInButton);

    const tabBar = el("div", null, {
      display: "flex",
      gap: "6px",
      borderBottom: "1px solid rgba(128,128,128,0.25)",
      marginTop: "6px",
    });

    const panels = new Map();
    TABS.forEach((tab) => {
      const panel = el("div", null, {
        display: "none",
        flexDirection: "column",
        gap: "6px",
        height: "100%",
        overflowY: "auto",
        paddingTop: "6px",
        boxSizing: "border-box",
      });
      panels.set(tab.key, panel);
      content.append(panel);
    });

    const message = el("div", "", { fontSize: "11px", opacity: "0.85" });

    content.append(toolbar, signIn, tabBar, message);

    const win = ros.windows.open({ title: "Administration", content, width: 860, height: 600 });

    const setStatus = (text) => {
      status.textContent = text;
    };

    let currentTab = null;

    const showTab = (key) => {
      panels.forEach((panel, tabKey) => {
        panel.style.display = tabKey === key ? "flex" : "none";
      });
      const buttons = tabBar.querySelectorAll("button");
      buttons.forEach((button) => {
        if (button.dataset.tab === key) {
          button.style.fontWeight = "600";
        } else {
          button.style.fontWeight = "400";
        }
      });
      currentTab = key;
    };

    TABS.forEach((tab) => {
      const button = el("button", tab.label);
      button.type = "button";
      button.dataset.tab = tab.key;
      button.addEventListener("click", () => showTab(tab.key));
      tabBar.append(button);
    });

    showTab(TABS[0].key);

    // ---- track renderers --------------------------------------------------------

    const renderUsers = async () => {
      const panel = panels.get("users");
      panel.textContent = "";
      const result = await client.listUsers();
      if (!result.ok) {
        panel.append(el("div", `Users could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const users = Array.isArray(result.data?.users) ? result.data.users : [];
      panel.append(
        describeRows("Users", users.map((user) => [
          user?.name ?? "?",
          `roles: ${Array.isArray(user?.roles) ? user.roles.join(", ") : "none"}`,
          `permissions: ${Array.isArray(user?.permissions) ? user.permissions.join(", ") : "none"}`,
          user?.disabled === true ? "disabled" : "enabled",
          `created ${formatTime(user?.createdAt)}`,
        ]))
      );
    };

    const renderRoles = async () => {
      const panel = panels.get("users");
      const result = await client.listRoles();
      if (!result.ok) {
        panel.append(el("div", `Roles could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const roles = Array.isArray(result.data?.roles) ? result.data.roles : [];
      panel.append(
        describeRows("Roles", roles.map((role) => [
          role?.id ?? "?",
          `label: ${role?.label ?? ""}`,
          `permissions: ${Array.isArray(role?.permissions) ? role.permissions.join(", ") : "none"}`,
        ]))
      );
    };

    const renderTasks = async () => {
      const panel = panels.get("tasks");
      panel.textContent = "";
      const result = await client.listTasks();
      if (!result.ok) {
        panel.append(el("div", `Tasks could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const tasks = Array.isArray(result.data?.tasks) ? result.data.tasks : [];
      panel.append(
        describeRows("Tasks", tasks.map((task) => [
          task?.id ?? "?",
          `owner: ${task?.owner ?? "?"}`,
          `action: ${task?.action ?? "?"}`,
          `interval: ${task?.intervalMinutes ?? "?"} min`,
          `enabled: ${task?.enabled !== false}`,
          `last: ${formatTime(task?.lastRunAt)}`,
          `outcome: ${task?.lastOutcome ?? "none"}`,
        ]))
      );
    };

    const renderNotifications = async () => {
      const panel = panels.get("tasks");
      const result = await client.listNotifications();
      if (!result.ok) {
        panel.append(el("div", `Notifications could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const notifications = Array.isArray(result.data?.notifications) ? result.data.notifications : [];
      panel.append(
        describeRows("Notifications", notifications.map((n) => [
          n?.kind ?? "?",
          n?.message ?? "",
          n?.object ?? "",
          `created ${formatTime(n?.createdAt)}`,
          n?.read === true ? "read" : "unread",
        ]))
      );
    };

    const renderDevices = async () => {
      const panel = panels.get("devices");
      panel.textContent = "";
      const result = await client.listDevices();
      if (!result.ok) {
        panel.append(el("div", `Devices could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const devices = Array.isArray(result.data?.devices) ? result.data.devices : [];
      panel.append(
        describeRows("Devices", devices.map((device) => [
          device?.id ?? "?",
          `path: ${device?.path ?? "?"}`,
          `kind: ${device?.kind ?? "none"}`,
          `label: ${device?.label ?? "none"}`,
          device?.valid === true ? "valid" : `invalid: ${device?.invalidReason ?? "?"}`,
          device?.source ?? "?",
        ]))
      );
    };

    const renderDevicePolicies = async () => {
      const panel = panels.get("devices");
      const result = await client.listDevicePolicies();
      if (!result.ok) {
        panel.append(el("div", `Policies could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const policies = Array.isArray(result.data?.policies) ? result.data.policies : [];
      panel.append(
        describeRows("Device policies", policies.map((policy) => [
          policy?.id ?? "?",
          `device: ${policy?.deviceId ?? "?"}`,
          `subject: ${policy?.subject?.type ?? "?"}:${policy?.subject?.id ?? "?"}`,
          `mode: ${policy?.mode ?? "?"}`,
          `actions: ${Array.isArray(policy?.actions) ? policy.actions.join(", ") : "none"}`,
          `decision: ${policy?.decision ?? "pending"}`,
        ]))
      );
    };

    const renderUpdates = async () => {
      const panel = panels.get("updates");
      panel.textContent = "";
      const result = await client.listUpdates();
      if (!result.ok) {
        panel.append(el("div", `Updates could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const updates = Array.isArray(result.data?.updates?.components) ? result.data.updates.components : [];
      panel.append(
        describeRows("Update components", updates.map((component) => [
          component?.component ?? component?.id ?? "?",
          `current: ${component?.currentVersion ?? "?"}`,
          `target: ${component?.targetVersion ?? "?"}`,
          `status: ${component?.status ?? "?"}`,
        ]))
      );
    };

    const renderUpdateJournal = async () => {
      const panel = panels.get("updates");
      const result = await client.updateJournal();
      if (!result.ok) {
        panel.append(el("div", `Journal could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const journal = Array.isArray(result.data?.journal) ? result.data.journal : [];
      panel.append(
        describeRows("Update journal", journal.map((entry) => [
          formatTime(entry?.at),
          entry?.actor ?? "system",
          `${entry?.action ?? "?"}: ${entry?.component ?? ""}`,
          entry?.from ?? "" + (entry?.to ? ` → ${entry.to}` : ""),
          entry?.reason ?? "",
        ]))
      );
    };

    const renderBackups = async () => {
      const panel = panels.get("backups");
      panel.textContent = "";
      const result = await client.listBackups();
      if (!result.ok) {
        panel.append(el("div", `Backups could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const backups = Array.isArray(result.data?.backups) ? result.data.backups : [];
      panel.append(
        describeRows("Backups", backups.map((backup) => [
          backup?.id ?? "?",
          `root: ${backup?.rootId ?? "?"}`,
          `files: ${backup?.fileCount ?? "?"}`,
          `bytes: ${backup?.byteCount ?? "?"}`,
          `created ${formatTime(backup?.createdAt)}`,
        ]))
      );
    };

    const renderRepositorySources = async () => {
      const panel = panels.get("repository");
      panel.textContent = "";
      const result = await client.listRepositorySources();
      if (!result.ok) {
        panel.append(el("div", `Sources could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const sources = Array.isArray(result.data?.sources) ? result.data.sources : [];
      panel.append(
        describeRows("Repository sources", sources.map((source) => [
          source?.id ?? "?",
          `label: ${source?.label ?? "?"}`,
          `kind: ${source?.kind ?? "?"}`,
          `url: ${source?.url ?? "none"}`,
          `entries: ${source?.entryCount ?? "?"}`,
          source?.error ? `error: ${source.error}` : "ok",
        ]))
      );
    };

    const renderRepositoryEntries = async () => {
      const panel = panels.get("repository");
      const result = await client.listRepositoryEntries();
      if (!result.ok) {
        panel.append(el("div", `Entries could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const entries = Array.isArray(result.data?.entries) ? result.data.entries : [];
      panel.append(
        describeRows("Repository entries", entries.map((entry) => [
          entry?.id ?? "?",
          `version: ${entry?.version ?? "?"}`,
          `label: ${entry?.label ?? "?"}`,
          `source: ${entry?.sourceId ?? "none"}`,
          entry?.image ? `image: ${entry.image}` : "",
        ]))
      );
    };

    const renderRemote = async () => {
      const panel = panels.get("remote");
      panel.textContent = "";
      const result = await client.describeRemote();
      if (!result.ok) {
        panel.append(el("div", `Remote settings could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const remote = result.data?.remote ?? {};
      panel.append(
        describeRows("Remote access", [
          `public host: ${remote?.publicHost ?? "none"}`,
          `tls terminated: ${remote?.tlsTerminated === true ? "yes" : "no"}`,
          `service host: ${remote?.serviceHost ?? "?"}`,
          `service port: ${remote?.servicePort ?? "?"}`,
          `trusted proxies: ${Array.isArray(remote?.trustedProxies) ? remote.trustedProxies.join(", ") : "none"}`,
          `additional origins: ${Array.isArray(remote?.additionalOrigins) ? remote.additionalOrigins.join(", ") : "none"}`,
        ])
      );
    };

    const renderRemoteReadiness = async () => {
      const panel = panels.get("remote");
      const result = await client.remoteReadiness();
      if (!result.ok) {
        panel.append(el("div", `Readiness could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      panel.append(
        describeRows("Readiness report", [
          JSON.stringify(result.data ?? {}),
        ])
      );
    };

    const renderPortability = async () => {
      const panel = panels.get("portability");
      panel.textContent = "";
      const result = await client.listImportCandidates();
      if (!result.ok) {
        panel.append(el("div", `Candidates could not be read: ${result.reason ?? "unknown error"}.`));
        return;
      }
      const candidates = Array.isArray(result.data?.candidates) ? result.data.candidates : [];
      panel.append(
        describeRows("Import candidates", candidates.map((candidate) => [
          candidate?.id ?? "?",
          `kind: ${candidate?.kind ?? "?"}`,
          `imported ${formatTime(candidate?.importedAt)}`,
        ]))
      );
    };

    const renderers = {
      users: () => Promise.all([renderUsers(), renderRoles()]),
      tasks: () => Promise.all([renderTasks(), renderNotifications()]),
      devices: () => Promise.all([renderDevices(), renderDevicePolicies()]),
      updates: () => Promise.all([renderUpdates(), renderUpdateJournal()]),
      backups: renderBackups,
      repository: () => Promise.all([renderRepositorySources(), renderRepositoryEntries()]),
      remote: () => Promise.all([renderRemote(), renderRemoteReadiness()]),
      portability: renderPortability,
    };

    const refresh = async () => {
      updateSignedInDisplay();
      setStatus("Loading…");
      if (!client.authenticated) {
        setStatus("unavailable — not signed in");
        message.textContent = "Sign in above to use administration.";
        panels.forEach((panel) => (panel.textContent = ""));
        return;
      }
      try {
        if (currentTab && renderers[currentTab]) {
          await renderers[currentTab]();
        }
        setStatus(`updated ${new Date().toISOString()}`);
      } catch (error) {
        setStatus("refresh failed");
        message.textContent = `Refresh failed: ${error?.message ?? "unknown error"}.`;
      }
    };

    refreshButton.addEventListener("click", () => {
      refresh().catch((error) => console.warn("[administration] Refresh failed:", error));
    });

    const updateSignedInDisplay = () => {
      if (client.authenticated && client.user) {
        signedIn.textContent = `Signed in as ${client.user}`;
        signOutButton.style.display = "";
      } else {
        signedIn.textContent = "";
        signOutButton.style.display = "none";
      }
    };

    signIn.addEventListener("submit", async (event) => {
      event.preventDefault();
      const username = userInput.value.trim();
      const password = passwordInput.value;
      passwordInput.value = "";
      setStatus("Signing in…");
      const result = await client.login(username, password);
      if (result.state === client.STATE.LIVE) {
        message.textContent = `Signed in as ${client.user ?? username}.`;
        updateSignedInDisplay();
        await refresh();
      } else {
        message.textContent = `Sign-in failed: ${result.reason ?? "unknown error"}.`;
        setStatus("unavailable — not signed in");
      }
    });

    refresh().catch((error) => console.warn("[administration] Refresh failed:", error));
    updateSignedInDisplay();

    // Stop polling when the window closes.
    const timer = setInterval(() => {
      refresh().catch(() => {});
    }, 15000);
    const unsubscribe = ros.events?.on?.("ros:window:closed", (event) => {
      if (event?.id === win?.dataset?.winId) {
        clearInterval(timer);
        unsubscribe?.();
      }
    });

    return win;
  },
};

// Register as a built-in app so it appears in the application launcher.
try {
  ros.apps?.register("administration", () => ros.administration.open());
} catch (error) {
  console.warn("[administration] Application registration failed:", error);
}
