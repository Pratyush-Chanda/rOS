// files.js — "Files" window for the rOS host service (Stage 10).
//
// A browser-side Files app that lists storage roots, navigates directories,
// reads files, and performs write actions (create, edit, delete, rename,
// move, copy, star, share links, search) through the host service's
// /api/v1/files/* endpoints. Every value from the service is untrusted
// input: it is rendered as textContent or escaped text, never as innerHTML.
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

// ---- Modal dialogs ----------------------------------------------------------

// A simple modal dialog shown over the current Files window. All values are
// rendered as textContent; dialog content comes only from trusted strings or
// escaped user input.
function modal(container, options) {
  const { title, actions = [], onClose } = options;

  const backdrop = el("div", {
    className: "ros-files-modal-backdrop",
    styles: {
      position: "fixed", inset: "0", zIndex: "10000",
      display: "flex", alignItems: "center", justifyContent: "center",
    },
    on: { click: close },
  });

  const panel = el("div", {
    className: "ros-files-modal-panel",
    styles: {
      background: "var(--ros-window-bg, #222)",
      color: "var(--ros-window-title, white)",
      border: "1px solid var(--ros-window-border, #444)",
      borderRadius: "6px",
      padding: "14px 16px",
      minWidth: "320px",
      boxShadow: "0 0 24px rgba(0,0,0,0.7)",
      display: "flex", flexDirection: "column", gap: "12px",
    },
  });

  const titleNode = el("div", { text: title, styles: { fontWeight: "600", fontSize: "14px" } });
  panel.appendChild(titleNode);

  if (options.body) panel.appendChild(options.body);

  const actionRow = el("div", {
    styles: { display: "flex", gap: "8px", justifyContent: "flex-end", paddingTop: "4px" },
  });
  for (const action of actions) {
    const btn = el("button", {
      text: action.label,
      className: action.className,
      styles: action.styles || {},
      attrs: { type: "button" },
      on: { click: (event) => { event.preventDefault(); action.run(); close(); } },
    });
    if (action.primary) {
      Object.assign(btn.style, { background: "var(--ros-accent, #5294e2)", color: "white" });
    }
    actionRow.appendChild(btn);
  }
  panel.appendChild(actionRow);
  backdrop.appendChild(panel);
  container.appendChild(backdrop);

  function close() {
    backdrop.remove();
    if (typeof onClose === "function") onClose();
  }

  // Escape closes the dialog.
  const onKey = (event) => { if (event.key === "Escape") close(); };
  window.addEventListener("keydown", onKey, { once: true });
  backdrop.addEventListener("remove", () => window.removeEventListener("keydown", onKey));

  return { close };
}

function alertDialog(container, title, message) {
  return modal(container, {
    title,
    body: el("div", { text: escapeHtml(message), styles: { fontSize: "13px", opacity: "0.95" } }),
    actions: [{ label: "OK", primary: true, run: () => {} }],
  });
}

function confirmDialog(container, title, message, onConfirm) {
  return modal(container, {
    title,
    body: el("div", { text: escapeHtml(message), styles: { fontSize: "13px", opacity: "0.95" } }),
    actions: [
      { label: "Cancel", run: () => {} },
      { label: "Delete", primary: true, run: onConfirm, styles: { color: "var(--ros-error, #ff6b6b)" } },
    ],
  });
}

function promptDialog(container, title, placeholder, initialValue, onSubmit) {
  const input = el("input", {
    attrs: { type: "text", placeholder },
    styles: { width: "100%", boxSizing: "border-box", padding: "6px 8px", fontSize: "13px" },
    value: initialValue ?? "",
    on: {
      keydown: (event) => {
        if (event.key === "Enter") { event.preventDefault(); submit(); }
        if (event.key === "Escape") closeFn();
      },
    },
  });
  let closeFn = () => {};
  const dlg = modal(container, {
    title,
    body: el("div", { children: [input], styles: { display: "flex", flexDirection: "column", gap: "6px" } }),
    actions: [
      { label: "Cancel", run: () => closeFn() },
      { label: "OK", primary: true, run: submit },
    ],
  });
  closeFn = dlg.close;
  function submit() {
    const value = input.value.trim();
    if (!value) { input.focus(); return; }
    onSubmit(value);
    dlg.close();
  }
  input.focus();
  return dlg;
}

function editDialog(container, filename, content, onSave) {
  const textarea = el("textarea", {
    text: String(content ?? ""),
    styles: {
      width: "100%", height: "240px", boxSizing: "border-box",
      padding: "8px", fontSize: "13px", fontFamily: "monospace",
      resize: "vertical", whiteSpace: "pre-wrap",
    },
    attrs: { spellcheck: "false" },
  });
  let closeFn = () => {};
  const dlg = modal(container, {
    title: `Edit ${escapeHtml(filename)}`,
    body: el("div", { children: [textarea], styles: { display: "flex", flexDirection: "column", gap: "8px", flex: "1" } }),
    actions: [
      { label: "Cancel", run: () => closeFn() },
      { label: "Save", primary: true, run: () => { onSave(textarea.value); dlg.close(); } },
    ],
  });
  closeFn = dlg.close;
  textarea.focus();
  return dlg;
}

function shareDialog(container, filename, token, baseUrl, onCloseCopy) {
  const link = `${baseUrl || ""}/s/${token}`;
  const label = el("div", { text: "Link", styles: { fontSize: "11px", opacity: "0.7" } });
  const linkRow = el("div", {
    styles: { display: "flex", gap: "6px", alignItems: "center", marginBottom: "4px" },
    children: [
      el("input", {
        attrs: { type: "text", value: link, readonly: "readonly" },
        styles: { flex: "1", boxSizing: "border-box", padding: "6px 8px", fontSize: "12px", fontFamily: "monospace" },
      }),
      el("button", {
        text: "Copy",
        attrs: { type: "button" },
        styles: { padding: "4px 10px", fontSize: "12px", cursor: "pointer" },
        on: {
          click: async () => {
            try {
              await navigator.clipboard.writeText(link);
              btn.textContent = "Copied";
              setTimeout(() => { btn.textContent = "Copy"; }, 1200);
            } catch {
              btn.textContent = "Failed";
              setTimeout(() => { btn.textContent = "Copy"; }, 1200);
            }
            if (typeof onCloseCopy === "function") onCloseCopy();
          },
        },
      }),
    ],
  });
  let btn = linkRow.querySelector("button");
  return modal(container, {
    title: `Share ${escapeHtml(filename)}`,
    body: el("div", { children: [label, linkRow], styles: { display: "flex", flexDirection: "column", gap: "6px" } }),
    actions: [{ label: "Close", primary: true, run: () => {} }],
  });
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
      ? ros.windows.open({ title: "Files", width: 700, height: 520, content: "" })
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
    let starredPaths = new Set(); // starred relative paths in the current root
    let session = { user: null, permissions: [] };
    let searchActive = false;
    let backups = [];             // backups for the current root, newest first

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
    const newFileButton = el("button", {
      text: "New file",
      className: "ros-files-new-file",
      styles: { padding: "4px 10px", fontSize: "12px", cursor: "pointer" },
      attrs: { disabled: "true", title: "Create a new file" },
      on: { click: () => createNew("file") },
    });
    const newFolderButton = el("button", {
      text: "New folder",
      className: "ros-files-new-folder",
      styles: { padding: "4px 10px", fontSize: "12px", cursor: "pointer" },
      attrs: { disabled: "true", title: "Create a new folder" },
      on: { click: () => createNew("folder") },
    });
    const backupButton = el("button", {
      text: "Backup root",
      className: "ros-files-backup",
      styles: { padding: "4px 10px", fontSize: "12px", cursor: "pointer" },
      attrs: { disabled: "true", title: "Create a backup of the current root" },
      on: { click: () => createBackup() },
    });
    const refreshButton = el("button", {
      text: "↻",
      className: "ros-files-refresh",
      styles: { padding: "4px 10px", fontSize: "12px", cursor: "pointer" },
      on: { click: () => load() },
    });
    const searchInput = el("input", {
      className: "ros-files-search",
      attrs: { type: "text", placeholder: "Search…", disabled: "true" },
      styles: { fontSize: "12px", padding: "4px 8px", minWidth: "150px" },
      on: {
        keydown: (event) => {
          if (event.key === "Enter") { event.preventDefault(); doSearch(); }
        },
      },
    });
    toolbar.append(upButton, rootSelect, newFileButton, newFolderButton, backupButton, refreshButton, searchInput);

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
.ros-files-actions { display: flex; gap: 4px; align-items: center; }
.ros-files-actions button {
  padding: 3px 8px; font-size: 11px; cursor: pointer; border-radius: 3px;
  border: 1px solid var(--ros-border, #444); background: transparent; color: inherit;
}
.ros-files-actions button:hover { background: rgba(255,255,255,0.08); }
.ros-files-empty { padding: 2em; text-align: center; opacity: 0.6; }
.ros-files-error { padding: 1em; color: var(--ros-error, #ff6b6b); background: rgba(255,0,0,0.1); border-radius: 4px; margin: 10px; }
.ros-files-modal-backdrop { }
.ros-files-modal-panel { }
`;
    content.appendChild(style);

    // ---- Actions ---------------------------------------------------------

    /** Build a full request path with query string (client.request takes a
     *  single target string, not a separate query option). */
    function apiPath(base, params) {
      return `${base}?${params.toString()}`;
    }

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

    function writeActionsEnabled() {
      return Boolean(client.authenticated && currentRoot);
    }

    function setWriteActionsEnabled(enabled) {
      const disabled = !enabled;
      newFileButton.disabled = disabled;
      newFolderButton.disabled = disabled;
      backupButton.disabled = disabled;
      searchInput.disabled = disabled || currentRoot === null;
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

    function starIcon(starred) {
      return starred ? "★" : "☆";
    }

    function renderEntries(entries) {
      list.replaceChildren();
      if (!entries || entries.length === 0) {
        const empty = el("div", {
          className: "ros-files-empty",
          text: currentRoot === null ? "Select a storage root to browse." : searchActive ? "No matches." : "This folder is empty.",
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
        const isStarred = starredPaths.has(entry.name);
        const entryPath = currentPath ? `${currentPath}/${entry.name}` : String(entry.name);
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
            el("span", {
              className: "ros-files-actions",
              children: [
                el("button", {
                  text: starIcon(isStarred),
                  attrs: { title: isStarred ? "Unstar" : "Star", "aria-label": isStarred ? "Unstar" : "Star" },
                  styles: { padding: "2px 6px", fontSize: "12px" },
                  on: {
                    click: (event) => {
                      event.stopPropagation();
                      event.preventDefault();
                      toggleStar(entry, entryPath);
                    },
                  },
                }),
                entry.type === "file" ? el("button", {
                  text: "↗",
                  attrs: { title: "Share link", "aria-label": "Share link" },
                  styles: { padding: "2px 6px", fontSize: "12px" },
                  on: {
                    click: (event) => {
                      event.stopPropagation();
                      event.preventDefault();
                      createShareLink(entry, entryPath);
                    },
                  },
                }) : null,
                el("button", {
                  text: "•",
                  attrs: { title: "More actions", "aria-label": "More actions" },
                  styles: { padding: "2px 6px", fontSize: "14px", lineHeight: "1" },
                  on: {
                    click: (event) => {
                      event.stopPropagation();
                      event.preventDefault();
                      openMoreMenu(entry, entryPath);
                    },
                  },
                }),
              ].filter(Boolean),
            }),
          ],
        });
        list.appendChild(row);
      }
    }

    function openMoreMenu(entry, entryPath) {
      const actions = [];
      if (entry.type === "file") {
        actions.push({ label: "Edit", run: () => editFile(entry, entryPath) });
      }
      actions.push({ label: "Rename", run: () => renameEntry(entry, entryPath) });
      actions.push({ label: "Move", run: () => moveEntry(entry, entryPath) });
      actions.push({ label: "Copy", run: () => copyEntry(entry, entryPath) });
      actions.push({ label: "Delete", run: () => deleteEntry(entry, entryPath) });

      // Build a compact inline menu instead of a full modal so it sits next to
      // the row. Render it as a positioned panel.
      const menu = el("div", {
        className: "ros-files-menu",
        styles: {
          position: "absolute",
          background: "var(--ros-window-bg, #222)",
          color: "var(--ros-window-title, white)",
          border: "1px solid var(--ros-window-border, #444)",
          borderRadius: "4px",
          padding: "4px 0",
          minWidth: "140px",
          boxShadow: "0 0 16px rgba(0,0,0,0.7)",
          zIndex: "1000",
          display: "flex", flexDirection: "column",
        },
      });
      for (const action of actions) {
        const item = el("button", {
          text: action.label,
          attrs: { type: "button" },
          styles: {
            width: "100%", textAlign: "left", padding: "6px 12px", fontSize: "12px",
            cursor: "pointer", background: "transparent", color: "inherit", border: "none",
          },
          on: {
            click: (event) => {
              event.preventDefault();
              event.stopPropagation();
              action.run();
              removeMenu();
            },
            mouseenter: (event) => { event.currentTarget.style.background = "rgba(255,255,255,0.08)"; },
            mouseleave: (event) => { event.currentTarget.style.background = "transparent"; },
          },
        });
        menu.appendChild(item);
      }
      const removeMenu = () => { menu.remove(); window.removeEventListener("mousedown", onOutsideClick); };
      const onOutsideClick = (event) => {
        if (!menu.contains(event.target)) { removeMenu(); }
      };
      window.addEventListener("mousedown", onOutsideClick);
      // Position near the row: append to body and place at cursor area.
      document.body.appendChild(menu);
      const rect = win.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(rect.left + 200, window.innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(8, Math.min(rect.top + 140, window.innerHeight - menu.offsetHeight - 8)) + "px";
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
        setWriteActionsEnabled(false);
        return;
      }
      const body = result.data && result.data.roots ? result.data.roots : [];
      roots = Array.isArray(body) ? body : [];
      session = result.data && result.data.session ? result.data.session : session;
      setStatus("live", { state: STATE.LIVE });
      renderRoots();
      renderEntries([]);
      setLocationText();
      setWriteActionsEnabled(client.authenticated);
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
      await loadStarred(rootId, relativePath);
      await loadBackups();
      const free = body.freeBytes !== undefined ? body.freeBytes : null;
      const total = body.totalBytes !== undefined ? body.totalBytes : null;
      footer.textContent = free !== null && total !== null
        ? `Free ${formatSize(free)} of ${formatSize(total)}`
        : "";
      setWriteActionsEnabled(client.authenticated);
    }

    async function loadStarred(rootId, relativePath) {
      try {
        const result = await client.request(`/api/v1/files/starred?${new URLSearchParams({ root: rootId }).toString()}`);
        if (result.ok && result.data && Array.isArray(result.data.paths)) {
          starredPaths = new Set(result.data.paths);
        } else {
          starredPaths = new Set();
        }
      } catch {
        starredPaths = new Set();
      }
    }

    // ---- Backup/restore (Stage 6 host service, Stage 10.17 desktop wiring) ----

    async function loadBackups() {
      if (!currentRoot) return;
      try {
        const result = await client.listBackups();
        if (!result.ok) {
          backups = [];
          return;
        }
        const all = Array.isArray(result.data?.backups) ? result.data.backups : [];
        backups = all.filter((b) => b && b.rootId === currentRoot);
      } catch {
        backups = [];
      }
    }

    async function createBackup() {
      if (!writeActionsEnabled() || !currentRoot) return;
      setStatus("creating backup…", { state: STATE.LIVE });
      const result = await client.createBackup(currentRoot);
      if (!result.ok) {
        alertDialog(win, "Could not create backup", result.reason ?? "unknown error");
        setStatus("backup failed", { state: STATE.LIVE });
        return;
      }
      setStatus("backup created", { state: STATE.LIVE });
      await loadBackups();
    }

    async function restoreBackup(backupId) {
      if (!writeActionsEnabled() || !currentRoot) return;
      confirmDialog(win, "Restore backup", `Restore backup "${escapeHtml(backupId)}" into the current root? Existing files are not overwritten.`, async () => {
        setStatus("restoring…", { state: STATE.LIVE });
        const result = await client.restoreBackup(backupId, false);
        if (!result.ok) {
          alertDialog(win, "Could not restore backup", result.reason ?? "unknown error");
          setStatus("restore failed", { state: STATE.LIVE });
          return;
        }
        setStatus("restored", { state: STATE.LIVE });
        await loadBackups();
        await loadEntries();
      });
    }

    async function verifyBackup(backupId) {
      if (!writeActionsEnabled() || !currentRoot) return;
      setStatus("verifying…", { state: STATE.LIVE });
      const result = await client.verifyBackup(backupId);
      if (!result.ok) {
        alertDialog(win, "Could not verify backup", result.reason ?? "unknown error");
        setStatus("verify failed", { state: STATE.LIVE });
        return;
      }
      const data = result.data || {};
      const valid = data.valid === true;
      alertDialog(win, "Backup verification", valid
        ? `Backup "${escapeHtml(backupId)}" is valid (${data.checked ?? 0} file(s) checked).`
        : `Backup "${escapeHtml(backupId)}" has problems:\n${(data.problems ?? []).map((p) => `${p.path ?? "?"}: ${p.reason ?? "?"}`).join("\n")}`);
      setStatus(valid ? "verified OK" : "verified with problems", { state: STATE.LIVE });
    }

    async function removeBackup(backupId) {
      if (!writeActionsEnabled() || !currentRoot) return;
      confirmDialog(win, "Remove backup", `Remove backup "${escapeHtml(backupId)}"? This cannot be undone.`, async () => {
        const result = await client.removeBackup(backupId);
        if (!result.ok) {
          alertDialog(win, "Could not remove backup", result.reason ?? "unknown error");
          return;
        }
        await loadBackups();
      });
    }

    function openBackupDialog() {
      const container = el("div", null, {
        display: "flex", flexDirection: "column", gap: "8px", maxHeight: "400px", overflowY: "auto",
      });

      const header = el("div", null, {
        display: "flex", gap: "8px", alignItems: "center", borderBottom: "1px solid var(--ros-border, #444)", paddingBottom: "4px",
      });
      header.append(
        el("div", "Backups", { fontWeight: "600", fontSize: "13px", flex: "1" }),
        el("button", {
          text: "New backup",
          attrs: { type: "button" },
          styles: { padding: "4px 10px", fontSize: "12px", cursor: "pointer" },
          on: { click: () => { createBackup(); dlg.close(); } },
        })
      );
      container.appendChild(header);

      const list = el("div", null, { flex: "1", overflowY: "auto", display: "flex", flexDirection: "column", gap: "4px" });
      container.appendChild(list);

      const render = () => {
        list.replaceChildren();
        if (backups.length === 0) {
          list.appendChild(el("div", { text: "No backups for this root.", styles: { fontSize: "12px", opacity: "0.6", padding: "1em" } }));
          return;
        }
        for (const backup of backups) {
          const id = backup.id ?? "?";
          const created = backup.createdAt ? new Date(backup.createdAt).toLocaleString() : "?";
          const files = typeof backup.fileCount === "number" ? backup.fileCount : 0;
          const bytes = formatSize(backup.byteCount);
          const row = el("div", null, {
            display: "flex", gap: "6px", alignItems: "center", padding: "4px 6px",
            border: "1px solid var(--ros-border, #444)", borderRadius: "4px",
          });
          const info = el("div", null, { flex: "1", fontSize: "12px" });
          info.appendChild(el("div", `Backup ${escapeHtml(id)} — ${escapeHtml(created)}`));
          info.appendChild(el("div", `${files} file(s), ${bytes}`, { fontSize: "11px", opacity: "0.7" }));
          row.appendChild(info);
          const actions = el("div", null, { display: "flex", gap: "4px" });
          const verifyBtn = el("button", { text: "Verify", attrs: { type: "button" }, styles: { padding: "2px 8px", fontSize: "11px", cursor: "pointer" }, on: { click: () => { verifyBackup(id); dlg.close(); } } });
          const restoreBtn = el("button", { text: "Restore", attrs: { type: "button" }, styles: { padding: "2px 8px", fontSize: "11px", cursor: "pointer" }, on: { click: () => { restoreBackup(id); dlg.close(); } } });
          const removeBtn = el("button", { text: "Remove", attrs: { type: "button" }, styles: { padding: "2px 8px", fontSize: "11px", cursor: "pointer", color: "var(--ros-error, #ff6b6b)" }, on: { click: () => { removeBackup(id); dlg.close(); } } });
          actions.appendChild(verifyBtn);
          actions.appendChild(restoreBtn);
          actions.appendChild(removeBtn);
          row.appendChild(actions);
          list.appendChild(row);
        }
      };
      render();

      let dlg = modal(win, {
        title: `Backups — ${escapeHtml(currentRootLabel || currentRoot)}`,
        body: container,
        actions: [{ label: "Close", primary: true, run: () => {} }],
      });
    }

    async function switchRoot(rootId) {
      if (!rootId) {
        currentRoot = null;
        currentPath = "";
        currentRootLabel = "";
        starredPaths = new Set();
        backups = [];
        setLocationText();
        renderRoots();
        renderEntries([]);
        footer.textContent = "";
        setStatus("root cleared", { state: STATE.LIVE });
        setWriteActionsEnabled(false);
        return;
      }
      const root = roots.find((r) => r.id === rootId);
      currentRoot = rootId;
      currentPath = "";
      currentRootLabel = root ? (root.label || rootId) : rootId;
      starredPaths = new Set();
      backups = [];
      setStatus("loading…", { state: STATE.LIVE });
      await loadEntriesWithQuery(rootId, "");
      await loadBackups();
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
        starredPaths = new Set();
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
      openFilePreview(entry.name, body.content ?? "", body.mime, entry.size);
    }

    // ---- Write actions -----------------------------------------------------

    async function createNew(kind) {
      if (!writeActionsEnabled()) return;
      const promptTitle = kind === "folder" ? "New folder name" : "New file name";
      promptDialog(win, promptTitle, kind === "folder" ? "folder name" : "file name", "", async (name) => {
        // Validate: no path separators, no traversal segments.
        if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
          alertDialog(win, "Invalid name", "Names must not contain /, \\, ., or ..");
          return;
        }
        const relativePath = currentPath ? `${currentPath}/${name}` : name;
        if (kind === "folder") {
          const result = await client.request(apiPath("/api/v1/files/mkdir", new URLSearchParams({ root: currentRoot, path: relativePath })), {
            method: "POST",
            body: { root: currentRoot, path: relativePath },
          });
          if (!result.ok) {
            alertDialog(win, "Could not create folder", result.reason ?? "unknown error");
            return;
          }
        } else {
          const result = await client.request(apiPath("/api/v1/files/file", new URLSearchParams({ root: currentRoot, path: relativePath })), {
            method: "PUT",
            body: { root: currentRoot, path: relativePath, content: "" },
          });
          if (!result.ok) {
            alertDialog(win, "Could not create file", result.reason ?? "unknown error");
            return;
          }
        }
        setStatus("created", { state: STATE.LIVE });
        await loadEntries();
      });
    }

    async function editFile(entry, entryPath) {
      if (!writeActionsEnabled()) return;
      const query = new URLSearchParams({ root: currentRoot, path: entryPath });
      const readResult = await client.request(`/api/v1/files/file?${query.toString()}`);
      if (!readResult.ok) {
        alertDialog(win, "Could not read file", readResult.reason ?? "unknown error");
        return;
      }
      const body = readResult.data || {};
      editDialog(win, entry.name, body.content ?? "", async (newContent) => {
        const writeResult = await client.request(apiPath("/api/v1/files/file", query), {
          method: "PUT",
          body: { root: currentRoot, path: entryPath, content: newContent },
        });
        if (!writeResult.ok) {
          alertDialog(win, "Could not save file", writeResult.reason ?? "unknown error");
          return;
        }
        setStatus("saved", { state: STATE.LIVE });
        await loadEntries();
      });
    }

    async function renameEntry(entry, entryPath) {
      if (!writeActionsEnabled()) return;
      promptDialog(win, "Rename", "New name", entry.name, async (newName) => {
        if (newName.includes("/") || newName.includes("\\") || newName === "." || newName === "..") {
          alertDialog(win, "Invalid name", "Names must not contain /, \\, ., or ..");
          return;
        }
        const parent = currentPath ? currentPath : "";
        const dest = parent ? `${parent}/${newName}` : newName;
        const result = await client.request("/api/v1/files/move", {
          method: "POST",
          body: { root: currentRoot, from: entryPath, to: dest, destRoot: currentRoot },
        });
        if (!result.ok) {
          alertDialog(win, "Could not rename", result.reason ?? "unknown error");
          return;
        }
        setStatus("renamed", { state: STATE.LIVE });
        await loadEntries();
      });
    }

    async function moveEntry(entry, entryPath) {
      if (!writeActionsEnabled()) return;
      promptDialog(win, "Move", "Destination path", "", async (dest) => {
        if (!dest) return;
        const result = await client.request("/api/v1/files/move", {
          method: "POST",
          body: { root: currentRoot, from: entryPath, to: dest, destRoot: currentRoot },
        });
        if (!result.ok) {
          alertDialog(win, "Could not move", result.reason ?? "unknown error");
          return;
        }
        setStatus("moved", { state: STATE.LIVE });
        await loadEntries();
      });
    }

    async function copyEntry(entry, entryPath) {
      if (!writeActionsEnabled()) return;
      promptDialog(win, "Copy", "Destination path", "", async (dest) => {
        if (!dest) return;
        const result = await client.request("/api/v1/files/copy", {
          method: "POST",
          body: { root: currentRoot, from: entryPath, to: dest },
        });
        if (!result.ok) {
          alertDialog(win, "Could not copy", result.reason ?? "unknown error");
          return;
        }
        setStatus("copied", { state: STATE.LIVE });
        await loadEntries();
      });
    }

    async function deleteEntry(entry, entryPath) {
      if (!writeActionsEnabled()) return;
      confirmDialog(win, "Delete", `Delete "${escapeHtml(entry.name)}"? This moves it to the trash.`, async () => {
        const query = new URLSearchParams({ root: currentRoot, path: entryPath });
        const result = await client.request(apiPath("/api/v1/files/file", query), { method: "DELETE" });
        if (!result.ok) {
          alertDialog(win, "Could not delete", result.reason ?? "unknown error");
          return;
        }
        setStatus("deleted", { state: STATE.LIVE });
        await loadEntries();
      });
    }

    async function toggleStar(entry, entryPath) {
      if (!writeActionsEnabled()) return;
      const isStarred = starredPaths.has(entry.name);
      if (isStarred) {
        const query = new URLSearchParams({ root: currentRoot, path: entryPath });
        const result = await client.request(apiPath("/api/v1/files/star", query), { method: "DELETE" });
        if (!result.ok) {
          alertDialog(win, "Could not unstar", result.reason ?? "unknown error");
          return;
        }
        starredPaths.delete(entry.name);
      } else {
        const result = await client.request("/api/v1/files/star", {
          method: "POST",
          body: { root: currentRoot, path: entryPath },
        });
        if (!result.ok) {
          alertDialog(win, "Could not star", result.reason ?? "unknown error");
          return;
        }
        starredPaths.add(entry.name);
      }
      await loadEntries();
    }

    async function createShareLink(entry, entryPath) {
      if (!writeActionsEnabled()) return;
      const result = await client.request("/api/v1/files/shares", {
        method: "POST",
        body: { root: currentRoot, path: entryPath },
      });
      if (!result.ok) {
        alertDialog(win, "Could not create share link", result.reason ?? "unknown error");
        return;
      }
      const share = (result.data || {}).share || {};
      const token = share.token;
      if (!token) {
        alertDialog(win, "Could not create share link", "No token returned");
        return;
      }
      shareDialog(win, entry.name, token, client.baseUrl);
    }

    async function doSearch() {
      if (!currentRoot) return;
      const q = searchInput.value.trim();
      if (!q) {
        searchActive = false;
        await loadEntries();
        return;
      }
      searchActive = true;
      const query = new URLSearchParams({ root: currentRoot, path: currentPath, q });
      const result = await client.request(`/api/v1/files/search?${query.toString()}`);
      if (!result.ok) {
        setStatus(`search: ${result.reason}`, { state: STATE.UNAVAILABLE });
        showError(`Search failed: ${escapeHtml(String(result.reason))}`);
        renderEntries([]);
        return;
      }
      const body = result.data || {};
      renderEntries(body.entries || []);
      setLocationText();
      setWriteActionsEnabled(client.authenticated);
    }

    // ---- File preview ------------------------------------------------------

    function openFilePreview(name, content, mime, size) {
      const preview = ros.windows?.open({ title: name, width: 560, height: 420, content: "" });
      if (!preview) return;
      const pcontent = preview.querySelector(".ros-content");
      if (!pcontent) return;
      pcontent.replaceChildren();

      const closeButton = el("button", {
        text: "Close",
        attrs: { type: "button" },
        styles: { padding: "4px 10px", fontSize: "12px", alignSelf: "flex-end", cursor: "pointer" },
        on: { click: () => ros.windows.close(preview.dataset.winId) },
      });
      pcontent.appendChild(closeButton);

      if (mime && mime.startsWith("image/")) {
        // The read endpoint returns text content; binary image decoding is not
        // supported by the browser Files app yet (10.13 thumbnails). Show file
        // info instead of attempting to render binary data.
        const info = el("div", {
          styles: { padding: "2em", textAlign: "center", opacity: "0.7" },
          text: `Image "${escapeHtml(name)}" (${mime}, ${formatSize(size)}) — binary preview not yet implemented in the browser Files app.`,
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

    // ---- Bootstrap ---------------------------------------------------------

    // Sign in if not already authenticated, then load roots.
    if (!client.authenticated) {
      setStatus("signing in…", { state: STATE.UNAVAILABLE });
      setWriteActionsEnabled(false);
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
