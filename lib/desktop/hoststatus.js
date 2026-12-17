// hoststatus.js — "System Status" window for the rOS host service.
// Loaded as a userspace component. Every value shown here comes from the host
// service and is treated as untrusted input: it is rendered as text, never as HTML.

console.log("[hoststatus] Module loaded");

const ROWS = [
  { key: "identity", label: "Identity" },
  { key: "uptime", label: "Uptime" },
  { key: "cpu", label: "CPU" },
  { key: "memory", label: "Memory" },
  { key: "disk", label: "Disk" },
  { key: "serviceHealth", label: "Service" },
];

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function summarise(key, data) {
  if (!data || typeof data !== "object") return "No data";
  switch (key) {
    case "identity":
      return `${data.hostname ?? "unknown"} — ${data.osType ?? "?"} ${data.osRelease ?? ""} (${data.architecture ?? "?"})`.trim();
    case "uptime":
      return `${data.uptimeSeconds ?? "?"} s uptime, booted ${data.bootTime ?? "unknown"}`;
    case "cpu":
      return `${data.model ?? "unknown"} — ${data.cores ?? "?"} cores, load ${Array.isArray(data.loadAverage) ? data.loadAverage.join(", ") : "?"}`;
    case "memory":
      return `${formatBytes(data.usedBytes)} used of ${formatBytes(data.totalBytes)}`;
    case "disk": {
      const roots = Array.isArray(data.roots) ? data.roots : [];
      if (roots.length === 0) return "No storage roots configured";
      return roots
        .map((root) => `${root.label ?? root.id}: ${formatBytes(root.usedBytes)} of ${formatBytes(root.totalBytes)}${root.error ? ` (error: ${root.error})` : ""}`)
        .join("; ");
    }
    case "serviceHealth":
      return `${data.status ?? "unknown"} — version ${data.version ?? "?"}, up ${data.uptimeSeconds ?? "?"} s`;
    default:
      return JSON.stringify(data);
  }
}

ros.hoststatus = {
  /** Open the System Status window. */
  open() {
    const client = ros.hostclient;
    if (!client) {
      console.warn("[hoststatus] Host client module is not available");
      return null;
    }

    const content = document.createElement("div");
    Object.assign(content.style, { padding: "10px", fontFamily: "Segoe UI, sans-serif", fontSize: "13px" });

    const rows = new Map();
    for (const row of ROWS) {
      const wrapper = document.createElement("div");
      wrapper.style.marginBottom = "8px";

      const label = document.createElement("div");
      label.textContent = row.label;

      const value = document.createElement("div");
      value.textContent = "Waiting for data…";

      const indicator = document.createElement("div");
      indicator.style.fontSize = "11px";
      indicator.style.opacity = "0.75";
      indicator.textContent = "unavailable";

      wrapper.append(label, value, indicator);
      content.appendChild(wrapper);
      rows.set(row.key, { value, indicator });
    }

    const win = ros.windows.open({ title: "System Status", content, width: 460, height: 380 });

    const render = (event) => {
      const key = event?.key;
      if (!key) return;
      // A successful sign-in means the service is reachable: start polling.
      if (key === "session" && event?.result?.state === client.STATE.LIVE) {
        refresh();
        client.startAutoRefresh(10000);
        return;
      }
      if (!rows.has(key)) return;
      const result = event.result ?? client.last(key);
      const { value, indicator } = rows.get(key);
      if (!result) {
        value.textContent = "No data";
        indicator.textContent = "unavailable";
        return;
      }
      if (result.state === client.STATE.LIVE) {
        value.textContent = summarise(key, result.data);
        indicator.textContent = `live — updated ${result.updatedAt ?? new Date().toISOString()}`;
      } else if (result.state === client.STATE.STALE) {
        value.textContent = summarise(key, result.data);
        indicator.textContent = `stale — last successful update ${result.staleSince ?? "unknown"} (${result.reason ?? "unknown"})`;
      } else {
        value.textContent = "The host service could not be reached.";
        indicator.textContent = `unavailable — ${result.reason ?? "unknown"}`;
      }
    };

    const refresh = async () => {
      try {
        await client.refreshAll();
      } catch (error) {
        console.warn("[hoststatus] Refresh failed:", error);
      }
    };

    const unsubscribe = client.subscribe(render);

    // Only poll when a session exists. Without one the service refuses every
    // request, and the window would report an unauthenticated service.
    if (client.authenticated) {
      refresh();
      client.startAutoRefresh(10000);
    } else {
      for (const row of rows.values()) {
        row.value.textContent = "Sign in to the host service to see host information.";
        row.indicator.textContent = "unavailable — not signed in";
      }
    }

    const stopTimer = () => {
      client.stopAutoRefresh();
      unsubscribe();
      unsubscribeClosed?.();
    };
    const unsubscribeClosed = ros.events?.on?.("ros:window:closed", (event) => {
      if (event?.id === win?.dataset?.winId) stopTimer();
    });

    return win;
  },
};

// Register as a built-in app so it appears in the application launcher.
try {
  ros.apps?.register("system-status", () => ros.hoststatus.open());
} catch (error) {
  console.warn("[hoststatus] Application registration failed:", error);
}
