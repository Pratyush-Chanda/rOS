// files.js — "Files" window for the rOS host service (Stage 10).
//
// A browser-side Files app that lists storage roots, navigates directories,
// reads files, and reports errors through the host service's /api/v1/files/*
// endpoints. Every value from the service is untrusted input: it is rendered
// as textContent or escaped text, never as innerHTML.
//
// The window degrades gracefully when the host service is unreachable:
// entries show an explicit "service unavailable" message rather than invented
// data, and write actions are disabled until the service is live again.

console.log("[files] Module loaded");

const STATE = Object.freeze({
  LIVE: "live",
  STALE: "stale",
  UNAVAILABLE: "unavailable",
});

function el(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.text !== undefined && options.text !== null) {
    node.textContent = String(options.text);
  }
  if (options.html) {
    throw new Error("[files] innerHTML is not allowed; use textContent");
  }
  if (options.className) node.className = options.className;
  if (options.styles) Object.assign(node.style, options.styles);
  if (options.attrs) {
    for (const [key, value] of Object.entries(options.attrs)) {
      node.setAttribute(key, String(value));
    }
  }
  if (options.children) {
    for (const child of options.children) {
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
  }
  if (options.on) {
    for (const [event, handler] of Object.entries(options.on)) {
      node.addEventListener(event, handler);
    }
  }
  return node;
}

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

function formatSize(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return "—";
  const value = Number(bytes);
  if (value < 1024) return `${value} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let size = value;
  let unit = "B";
  for (const u of units) {
    size /= 1024;
    if (size < 1024) { unit = u; break; }
  }
  return `${size.toFixed(1)} ${unit}`;
}

function typeLabel(entry) {
  if (entry.type === "directory") return "folder";
  if (entry.type === "file") return "file";
  return entry.type || "item";
}

ros.files = {
  /** Open the Files window. Creates a new window each call; callers are
   *  responsible for closing any existing one. */
  open() {
    const client = ros.hostclient;
    if (!client) {
      console.warn("[files] Host client module is not available");
      return null;
    }

    const win = ros.windows?.open
      ? ros.windows.open({ title: "Files", width: 560, height: 420, content: "" })
      : null;
    if (!win) {
      console.warn("[files] Window manager is not available");
      return null;
    }

    const content = win.querySelector(".ros-content");
    if (!content) {
      console.warn("[files] Window has no content area");
      return null;
    }
    content.replaceChildren();

    // ---- State -----------------------------------------------------------

    let currentRoot = null;   // root id of the location being viewed
    let currentPath = "";     // relative path within the root
    let currentRootLabel = ""; // human-readable label of the current root
    let roots = [];           // { id, label, kind, readOnly, owner, totalBytes, freeBytes }
    let session = { user: null, permissions: [] };

    // ---- UI pieces -------------------------------------------------------

    const banner = el("div", {
      className: "ros-files-banner",
      styles: { padding: "8px 10px", fontSize: "12px", borderBottom: "1px solid var(--ros-border, #444)", display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 },
    });
    const location = el("span", { text: "Files", styles: { fontWeight: "600", flex: "1" } });
    const status = el("span", { text: "signing in…", styles: { fontSize: "11px", opacity: "0.7", whiteSpace: "nowrap" } });
    banner.append(location, status);

    const toolbar = el("div", {
      className: "ros-files-toolbar",
      styles: { padding: "6px 10px", display: "flex", gap: "6px", alignItems: "center", borderBottom: "1px solid var(--ros-border, #444)", flexShrink: 0 },
    });
    const upButton = el("button", {
      text: "↑ Up",
      className: "ros-files-up",
      styles: { padding: "4px 10px", fontSize: "12px", cursor: "pointer" },
      attrs: { disabled: "true", title: "Already at the root" },
      on: { click: () => goUp() },
    });
    const rootSelect = el("select", {
      className: "ros-files-root-select",
      styles: { fontSize: "12px", padding: "4px 8px", flex: "1" },
      on: { change: (event) => switchRoot(event.target.value) },
    });
    const refreshButton = el("button", {
      text: "↻",
      className: "ros-files-refresh",
      styles: { padding: "4px 10px", fontSize: "12px", cursor: "pointer" },
      on: { click: () => load() },
    });
    toolbar.append(upButton, rootSelect, refreshButton);

    const list = el("div", {
      className: "ros-files-list",
      styles: { flex: "1", overflow: "auto", borderBottom: "1px solid var(--ros-border, #444)" },
    });

    const footer = el("div", {
      className: "ros-files-footer",
      styles: { padding: "6px 10px", fontSize: "11px", opacity: "0.7", borderTop: "1px solid var(--ros-border, #444)", flexShrink: 0 },
    });

    content.append(banner, toolbar, list, footer);

    const style = document.createElement("style");
    style.textContent = `
.ros-files-banner { color: var(--ros-fg, #eee); }
.ros-files-toolbar button[disabled] { opacity: 0.5; cursor: not-allowed; }
.ros-files-list { color: var(--ros-fg, #eee); }
.ros-files-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  cursor: pointer;
  border-radius: 4px;
  user-select: none;
}
.ros-files-row:hover { background: rgba(255,255,255,0.08); }
.ros-files-row:focus-visible { outline: 2px solid var(--ros-accent, #5294e2); outline-offset: -2px; }
.ros-files-glyph { font-size: 14px; min-width: 20px; text-align: center; }
.ros-files-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ros-files-meta { font-size: 11px; opacity: 0.7; min-width: 70px; text-align: right; }
.ros-files-empty { padding: 2em; text-align: center; opacity: 0.6; }
.ros-files-error { padding: 1em; color: var(--ros-error, #ff6b6b); background: rgba(255,0,0,0.1); border-radius: 4px; margin: 10px; }
`;
    content.appendChild(style);

    // ---- Actions ---------------------------------------------------------

    function setStatus(text, opts = {}) {
      status.textContent = text;
      if (opts.state === STATE.UNAVAILABLE) status.style.color = "var(--ros-error, #ff6b6b)";
      else if (opts.state === STATE.STALE) status.style.color = "var(--ros-warn, #f2c14e)";
      else status.style.color = "";
    }

    function showError(message) {
      const existing = list.querySelector(".ros-files-error");
      if (existing) existing.remove();
      const error = el("div", {
        className: "ros-files-error",
        text: escapeHtml(message),
      });
      list.prepend(error);
    }

    function clearError() {
      const existing = list.querySelector(".ros-files-error");
      if (existing) existing.remove();
    }

    function renderRoots() {
      rootSelect.replaceChildren();
      const placeholder = el("option", { text: "Select a storage root…", attrs: { value: "", disabled: "true", selected: "true", hidden: "true" } });
      rootSelect.appendChild(placeholder);
      for (const root of roots) {
        const option = el("option", {
          text: `${root.label || root.id} (${root.kind})`,
          attrs: { value: root.id },
        });
        if (root.readOnly) option.setAttribute("title", "read-only");
        rootSelect.appendChild(option);
      }
      if (currentRoot) rootSelect.value = currentRoot;
    }

    function renderEntries(entries) {
      list.replaceChildren();
      if (!entries || entries.length === 0) {
        const empty = el("div", {
          className: "ros-files-empty",
          text: currentRoot === null ? "Select a storage root to browse." : "This folder is empty.",
        });
        list.appendChild(empty);
        return;
      }
      // Directories first, then files, both alphabetical.
      const ordered = [...entries].sort((a, b) => {
        const aDir = a.type === "directory" ? 1 : 0;
        const bDir = b.type === "directory" ? 1 : 0;
        if (aDir !== bDir) return bDir - aDir;
        return String(a.name ?? "").localeCompare(String(b.name ?? ""));
      });
      for (const entry of ordered) {
        const row = el("div", {
          className: "ros-files-row",
          attrs: { role: "button", tabIndex: "0" },
          on: {
            click: () => openEntry(entry),
            keydown: (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                openEntry(entry);
              }
            },
          },
          children: [
            el("span", { className: "ros-files-glyph", text: entry.type === "directory" ? "📁" : "📄" }),
            el("span", { className: "ros-files-name", text: escapeHtml(entry.name ?? "") }),
            el("span", { className: "ros-files-meta", text: entry.type === "directory" ? "—" : formatSize(entry.size) }),
          ],
        });
        list.appendChild(row);
      }
    }

    function setLocationText() {
      if (currentRoot === null) {
        location.textContent = "Files";
      } else {
        const label = currentRootLabel || currentRoot;
        const pathPart = currentPath ? `/${currentPath}` : "";
        location.textContent = `${label}${pathPart}`;
      }
      upButton.disabled = currentRoot === null || currentPath === "";
    }

    // ---- Navigation ------------------------------------------------------

    async function load() {
      if (currentRoot === null) {
        await loadRoots();
        return;
      }
      await loadEntries();
    }

    async function loadRoots() {
      clearError();
      const result = await client.request("/api/v1/files/roots");
      if (!result.ok) {
        setStatus(`roots: ${result.reason}`, { state: STATE.UNAVAILABLE });
        showError(`Could not list storage roots: ${escapeHtml(String(result.reason))}`);
        renderRoots();
        renderEntries([]);
        setLocationText();
        return;
      }
      const body = result.data && result.data.roots ? result.data.roots : [];
      roots = Array.isArray(body) ? body : [];
      session = result.data && result.data.session ? result.data.session : session;
      setStatus("live", { state: STATE.LIVE });
      renderRoots();
      renderEntries([]);
      setLocationText();
    }

    async function loadEntries() {
      await loadEntriesWithQuery(currentRoot, currentPath);
    }

    async function loadEntriesWithQuery(rootId, relativePath) {
      clearError();
      const query = new URLSearchParams({ root: rootId, path: relativePath });
      const result = await client.request(`/api/v1/files/entries?${query.toString()}`);
      if (!result.ok) {
        setStatus(`entries: ${result.reason}`, { state: STATE.UNAVAILABLE });
        showError(`Could not list "${escapeHtml(relativePath || "/")}": ${escapeHtml(String(result.reason))}`);
        renderEntries([]);
        return;
      }
      const body = result.data || {};
      roots = body.roots ? [...body.roots] : roots;
      session = body.session ? body.session : session;
      setStatus("live", { state: STATE.LIVE });
      renderRoots();
      renderEntries(body.entries || []);
      setLocationText();
      const free = body.freeBytes !== undefined ? body.freeBytes : null;
      const total = body.totalBytes !== undefined ? body.totalBytes : null;
      footer.textContent = free !== null && total !== null
        ? `Free ${formatSize(free)} of ${formatSize(total)}`
        : "";
    }

    async function switchRoot(rootId) {
      if (!rootId) {
        currentRoot = null;
        currentPath = "";
        currentRootLabel = "";
        setLocationText();
        renderRoots();
        renderEntries([]);
        footer.textContent = "";
        setStatus("root cleared", { state: STATE.LIVE });
        return;
      }
      const root = roots.find((r) => r.id === rootId);
      currentRoot = rootId;
      currentPath = "";
      currentRootLabel = root ? (root.label || rootId) : rootId;
      setStatus("loading…", { state: STATE.LIVE });
      await loadEntriesWithQuery(rootId, "");
    }

    async function goUp() {
      if (!currentRoot || currentPath === "") return;
      const parts = currentPath.split("/");
      parts.pop();
      currentPath = parts.join("/");
      setStatus("loading…", { state: STATE.LIVE });
      await loadEntriesWithQuery(currentRoot, currentPath);
    }

    async function openEntry(entry) {
      if (!entry || !currentRoot) return;
      if (entry.type === "directory") {
        currentPath = currentPath ? `${currentPath}/${entry.name}` : String(entry.name);
        setStatus("loading…", { state: STATE.LIVE });
        await loadEntriesWithQuery(currentRoot, currentPath);
        return;
      }
      // Read a file and open a preview window.
      const query = new URLSearchParams({ root: currentRoot, path: currentPath ? `${currentPath}/${entry.name}` : String(entry.name) });
      const readResult = await client.request(`/api/v1/files/file?${query.toString()}`);
      if (!readResult.ok) {
        showError(`Could not read "${escapeHtml(entry.name)}": ${escapeHtml(String(readResult.reason))}`);
        return;
      }
      const body = readResult.data || {};
      openFilePreview(entry.name, body.content ?? "", body.mime);
    }

    function openFilePreview(name, content, mime) {
      const preview = ros.windows?.open({ title: name, width: 480, height: 360, content: "" });
      if (!preview) return;
      const pcontent = preview.querySelector(".ros-content");
      if (!pcontent) return;
      pcontent.replaceChildren();
      if (mime && mime.startsWith("image/")) {
        // Render image previews as an img element with a data URL is not
        // possible here without binary handling; show the text length instead.
        const info = el("div", {
          styles: { padding: "2em", textAlign: "center", opacity: "0.7" },
          text: `Image preview ("${escapeHtml(name)}", ${mime}) — binary preview not yet implemented in the browser Files app.`,
        });
        pcontent.appendChild(info);
      } else if (mime && (mime.startsWith("text/") || mime === "application/json")) {
        const pre = el("pre", {
          text: escapeHtml(String(content)),
          styles: { whiteSpace: "pre-wrap", wordBreak: "break-word", margin: "0", fontFamily: "monospace", fontSize: "13px", padding: "1em", flex: "1", overflow: "auto" },
        });
        pcontent.appendChild(pre);
      } else {
        const info = el("div", {
          styles: { padding: "2em", textAlign: "center", opacity: "0.7" },
          text: `Can't preview "${escapeHtml(name)}" (${mime || "unknown type"}) — unsupported file type.`,
        });
        pcontent.appendChild(info);
      }
    }

    // ---- Bootstrap -------------------------------------------------------

    // Sign in if not already authenticated, then load roots.
    if (!client.authenticated) {
      setStatus("signing in…", { state: STATE.UNAVAILABLE });
      // No credentials available here; the user must sign in through another
      // window (e.g. Administration or Permissions) first. Show what we can.
      setStatus("not signed in", { state: STATE.UNAVAILABLE });
      showError("Sign in to the host service first (through the Administration or Permissions window), then open Files again.");
      renderRoots();
      renderEntries([]);
      setLocationText();
      return;
    }

    load();
  },

  /** Release resources held by this module. */
  destroy() {
    // No timers or listeners to clean up; windows are owned by the window manager.
  },
};

// Register the module so it is available as ros.files, and register a
// "files" application so it can be launched from the dock or app registry.
if (typeof ros !== "undefined" && ros) {
  ros.files = ros.files;
  ros.apps?.register("files", () => ros.files.open());
}
