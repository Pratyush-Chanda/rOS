// desktop.js — the actual desktop surface.
//
// Previously theme.js/diskman.js saved a wallpaper and desktopSettings
// (iconSize, showTrash, showHome, showDocs) but nothing ever rendered any
// of it — logging in just left a bare panel over a black screen, with no
// way to see files or launch anything (ros.apps.registry existed, but
// nothing in the UI ever called ros.apps.launch()).

console.log("[desktop] Module loaded");

const ICON_PX = { small: 40, medium: 56, large: 80 };

const MIME_BY_EXT = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  txt: "text/plain", md: "text/plain", ini: "text/plain", json: "application/json"
};

function extOf(name) {
  const i = name.lastIndexOf(".");
  return i === -1 ? "" : name.slice(i + 1).toLowerCase();
}

function guessMime(name) {
  return MIME_BY_EXT[extOf(name)] || "application/octet-stream";
}

function glyphFor(name) {
  const mime = guessMime(name);
  if (mime.startsWith("image/")) return "🖼️";
  if (mime.startsWith("text/") || mime === "application/json") return "📄";
  return "📦";
}

function bytesToBlobUrl(bytes, mime) {
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

function escapeHtml(str) {
  return str.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

function settingsBool(value, fallback) {
  return value === undefined ? fallback : value === "1";
}

// ---- File preview -----------------------------------------------------

function openFilePreview(name, bytes) {
  const mime = guessMime(name);
  let content;
  let objectUrl = null;
  if (mime.startsWith("image/")) {
    objectUrl = bytesToBlobUrl(bytes, mime);
    content = `<img src="${objectUrl}" style="max-width:100%; max-height:100%; display:block; margin:auto;">`;
  } else if (mime.startsWith("text/") || mime === "application/json") {
    const text = escapeHtml(new TextDecoder().decode(bytes));
    content = `<pre style="white-space:pre-wrap; word-break:break-word; margin:0; font-family:monospace; font-size:13px;">${text}</pre>`;
  } else {
    content = `<div style="padding:2em; text-align:center; opacity:0.7;">Can't preview "${escapeHtml(name)}" — unsupported file type.</div>`;
  }
  const win = ros.windows.open({ title: name, width: 480, height: 360, content });
  if (objectUrl) win.dataset.objectUrl = objectUrl;
  return win;
}

// ---- Folder browser -----------------------------------------------------

function isDirectoryNode(value) {
  return value !== null && typeof value === "object" &&
    !(value instanceof Uint8Array) &&
    !(value instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(value);
}

function openFolderWindow(title, files) {
  const entries = Object.entries(files || {});
  const win = ros.windows.open({ title, width: 420, height: 320, content: "" });
  const list = document.createElement("div");
  list.className = "ros-file-list";

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.style.opacity = "0.6";
    empty.style.padding = "1em";
    empty.textContent = "This folder is empty.";
    list.appendChild(empty);
  } else {
    for (const [name, value] of entries) {
      const isDirectory = isDirectoryNode(value);
      const row = document.createElement("div");
      row.className = "ros-file-row";
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.textContent = (isDirectory ? "📁" : glyphFor(name)) + "\u00a0 " + name;
      const openEntry = () => {
        if (isDirectory) openFolderWindow(title + "/" + name, value);
        else openFilePreview(name, value);
      };
      row.addEventListener("dblclick", openEntry);
      row.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openEntry();
        }
      });
      list.appendChild(row);
    }
  }

  win.querySelector(".ros-content").replaceChildren(list);
  return win;
}

function openHomeWindow() {
  const home = ros.user?.home || {};
  const win = ros.windows.open({ title: "Home", width: 320, height: 280, content: "" });
  const list = document.createElement("div");
  list.className = "ros-file-list";

  for (const [folder, contents] of Object.entries(home)) {
    const row = document.createElement("div");
    row.className = "ros-file-row";
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    row.textContent = "📁\u00a0 " + folder;
    const openFolder = () => openFolderWindow(folder, contents);
    row.addEventListener("dblclick", openFolder);
    row.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openFolder();
      }
    });
    list.appendChild(row);
  }

  if (Object.keys(home).length === 0) {
    const empty = document.createElement("div");
    empty.style.opacity = "0.6";
    empty.style.padding = "1em";
    empty.textContent = "No folders available.";
    list.appendChild(empty);
  }

  win.querySelector(".ros-content").replaceChildren(list);
  return win;
}

// ---- Wallpaper -----------------------------------------------------

let currentWallpaperUrl = null;

function applyWallpaper() {
  if (currentWallpaperUrl) {
    URL.revokeObjectURL(currentWallpaperUrl);
    currentWallpaperUrl = null;
  }
  document.body.style.backgroundImage = "";

  const path = ros.user?.desktopSettings?.wallpaper;
  const bytes = path ? ros.user?.config?.[path] : null;
  if (!(bytes instanceof Uint8Array)) return;

  currentWallpaperUrl = bytesToBlobUrl(bytes, guessMime(path));
  Object.assign(document.body.style, {
    backgroundImage: `url("${currentWallpaperUrl}")`,
    backgroundSize: "cover",
    backgroundPosition: "center",
    backgroundRepeat: "no-repeat"
  });
}

// ---- Desktop icons -----------------------------------------------------

function renderIcons() {
  document.getElementById("ros-desktop-icons")?.remove();
  const settings = ros.user?.desktopSettings || {};
  const iconPx = ICON_PX[settings.iconSize] || ICON_PX.medium;
  const showTrash = settingsBool(settings.showTrash, true);
  const showHome  = settingsBool(settings.showHome,  true);
  const showDocs  = settingsBool(settings.showDocs,  true);

  const layer = document.createElement("div");
  layer.id = "ros-desktop-icons";

  const items = [];
  if (showHome)  items.push({ label: "Home", glyph: "🏠", onOpen: openHomeWindow });
  if (showDocs)  items.push({ label: "Documents", glyph: "📁", onOpen: () => openFolderWindow("Documents", ros.user?.home?.Documents || {}) });
  if (showTrash) items.push({ label: "Trash", glyph: "🗑️", onOpen: () => openFolderWindow("Trash", {}) });

  const desktopFiles = ros.user?.home?.Desktop || {};
  for (const name of Object.keys(desktopFiles)) {
    const value = desktopFiles[name];
    const isDirectory = isDirectoryNode(value);
    items.push({
      label: name,
      glyph: isDirectory ? "📁" : glyphFor(name),
      onOpen: () => isDirectory ? openFolderWindow(name, value) : openFilePreview(name, value)
    });
  }

  for (const item of items) {
    const icon = document.createElement("div");
    icon.className = "ros-icon";
    icon.setAttribute("role", "button");
    icon.tabIndex = 0;

    const glyph = document.createElement("div");
    glyph.className = "glyph";
    glyph.style.fontSize = iconPx + "px";
    glyph.textContent = item.glyph;

    const label = document.createElement("div");
    label.className = "label";
    label.textContent = item.label;

    icon.append(glyph, label);
    icon.addEventListener("click", e => {
      e.stopPropagation();
      layer.querySelectorAll(".ros-icon.selected").forEach(el => el.classList.remove("selected"));
      icon.classList.add("selected");
    });
    icon.addEventListener("dblclick", item.onOpen);
    icon.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        item.onOpen();
      }
    });
    layer.appendChild(icon);
  }

  layer.addEventListener("click", () => {
    layer.querySelectorAll(".ros-icon.selected").forEach(el => el.classList.remove("selected"));
  });

  document.body.appendChild(layer);
}

// ---- App dock -----------------------------------------------------

function renderDock() {
  document.getElementById("ros-dock")?.remove();
  const names = Object.keys(ros.apps?.registry || {});
  if (!names.length) return;

  const dock = document.createElement("div");
  dock.id = "ros-dock";
  for (const name of names) {
    const btn = document.createElement("button");
    btn.className = "ros-dock-item";
    btn.textContent = name;
    btn.title = `Launch ${name}`;
    btn.onclick = () => ros.apps.launch(name);
    dock.appendChild(btn);
  }
  document.body.appendChild(dock);
}

// ---- Styles -----------------------------------------------------

const style = document.createElement("style");
style.textContent = `
#ros-desktop-icons {
  position: fixed;
  inset: 36px 0 0 0; /* leave room for the panel */
  padding: 16px;
  display: flex;
  flex-direction: column;
  flex-wrap: wrap;
  align-content: flex-start;
  gap: 4px;
  z-index: 1;
}
.ros-icon {
  width: 92px;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 8px 4px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  color: var(--ros-fg, white);
  text-shadow: 0 1px 3px rgba(0,0,0,0.8);
}
.ros-icon:hover, .ros-icon.selected { background: rgba(255,255,255,0.15); }
.ros-icon:focus-visible, .ros-file-row:focus-visible { outline: 2px solid var(--ros-accent, #5294e2); outline-offset: 2px; }
.ros-icon .label { font-size: 12px; text-align: center; word-break: break-word; max-width: 84px; margin-top: 4px; }
.ros-file-list { display: flex; flex-direction: column; }
.ros-file-row {
  padding: 6px 8px;
  border-radius: 4px;
  cursor: default;
  user-select: none;
}
.ros-file-row:hover { background: rgba(255,255,255,0.1); }
#ros-dock {
  position: fixed;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  gap: 8px;
  padding: 8px;
  background: var(--ros-dock-bg, #252525);
  border-radius: 12px;
  z-index: 900;
  box-shadow: 0 4px 16px rgba(0,0,0,0.4);
}
.ros-dock-item {
  background: transparent;
  border: none;
  color: var(--ros-fg, white);
  padding: 6px 14px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
}
.ros-dock-item:hover { background: var(--ros-dock-highlight, #5294e2); }
`;
document.head.appendChild(style);

// Public API — apps (e.g. apps.js's "files" app) reach back into the
// desktop this way instead of duplicating folder/preview rendering.
ros.desktop = { openHomeWindow, openFolderWindow, openFilePreview, applyWallpaper };

addEventListener("ros:ui:start", () => {
  try {
    applyWallpaper();
    renderIcons();
    renderDock();
  } catch (error) {
    // A failed optional UI module must not leave half-created interface state.
    document.getElementById("ros-desktop-icons")?.remove();
    document.getElementById("ros-dock")?.remove();
    if (currentWallpaperUrl) {
      URL.revokeObjectURL(currentWallpaperUrl);
      currentWallpaperUrl = null;
    }
    console.error("[desktop] Initialisation failed — the desktop was removed", error);
  }
});
