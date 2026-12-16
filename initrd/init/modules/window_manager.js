// window_manager.js

console.log("[window_manager] Module loaded");

ros.windows = {
  windows: [],
  zIndex: 100,

  open({ title = "App", content = "", width = 500, height = 350 } = {}) {
    const safeTitle = String(title ?? "App");
    const minWidth = 200;
    const minHeight = 150;
    const panelHeight = document.getElementById("top-panel")?.getBoundingClientRect().height || 0;
    const maxInitialWidth = Math.max(minWidth, window.innerWidth);
    const maxInitialHeight = Math.max(minHeight, window.innerHeight - panelHeight);
    const requestedWidth = Number.isFinite(width) ? Math.max(minWidth, width) : 500;
    const requestedHeight = Number.isFinite(height) ? Math.max(minHeight, height) : 350;
    const initialWidth = Math.min(requestedWidth, maxInitialWidth);
    const initialHeight = Math.min(requestedHeight, maxInitialHeight);

    const win = document.createElement("div");
    win.className = "ros-window";
    win.setAttribute("role", "dialog");
    win.setAttribute("aria-label", safeTitle);

    const titlebar = document.createElement("div");
    titlebar.className = "ros-titlebar";
    const titleNode = document.createElement("span");
    titleNode.className = "ros-title";
    titleNode.textContent = safeTitle;

    const controls = document.createElement("div");
    controls.className = "ros-controls";
    const minBtn = document.createElement("button");
    minBtn.className = "min";
    minBtn.type = "button";
    minBtn.textContent = "🗕";
    minBtn.setAttribute("aria-label", "Minimise window");
    const maxBtn = document.createElement("button");
    maxBtn.className = "max";
    maxBtn.type = "button";
    maxBtn.textContent = "🗖";
    maxBtn.setAttribute("aria-label", "Maximise or restore window");
    const closeBtn = document.createElement("button");
    closeBtn.className = "close";
    closeBtn.type = "button";
    closeBtn.textContent = "✕";
    closeBtn.setAttribute("aria-label", "Close window");
    controls.append(minBtn, maxBtn, closeBtn);
    titlebar.append(titleNode, controls);

    const contentNode = document.createElement("div");
    contentNode.className = "ros-content";
    if (typeof Node !== "undefined" && content instanceof Node) {
      contentNode.append(content);
    } else {
      contentNode.innerHTML = String(content ?? "");
    }

    win.append(titlebar, contentNode);
    for (const direction of ["se", "sw", "ne", "nw", "n", "s", "e", "w"]) {
      const handle = document.createElement("div");
      handle.className = "ros-resizer " + direction;
      handle.setAttribute("aria-hidden", "true");
      win.appendChild(handle);
    }

    const offset = this.windows.length * 30;
    const left = Math.max(0, Math.min(100 + offset, Math.max(0, window.innerWidth - initialWidth)));
    const top = Math.max(panelHeight, Math.min(100 + offset, Math.max(panelHeight, window.innerHeight - initialHeight)));
    Object.assign(win.style, {
      width: initialWidth + "px",
      height: initialHeight + "px",
      left: left + "px",
      top: top + "px",
      zIndex: this.zIndex++
    });

    win.dataset.winId = ros.nanoid ? ros.nanoid(8) : "w" + Date.now() + Math.random().toString(36).slice(2, 8);
    document.body.appendChild(win);
    this.windows.push(win);
    requestAnimationFrame(() => win.classList.add("open"));
    ros.events?.emit("ros:window:opened", { id: win.dataset.winId, title: safeTitle });

    let dragState = null;
    let resizeState = null;
    let isMinimized = false;
    let isMaximized = false;
    let isClosing = false;
    let isClosed = false;
    let minimizeTimer = null;
    let closeTimer = null;
    let previousState = null;

    // Keep the window inside the viewport when the browser window is resized.
    // The listener is removed when the window closes.
    const clampToViewport = () => {
      if (isClosed || isMaximized) return;
      const currentPanel = document.getElementById("top-panel");
      const panelHeight = currentPanel ? currentPanel.getBoundingClientRect().height : 0;
      const maxWidth = Math.max(minWidth, window.innerWidth);
      const maxHeight = Math.max(minHeight, window.innerHeight - panelHeight);
      const width = Math.min(win.offsetWidth, maxWidth);
      const height = Math.min(win.offsetHeight, maxHeight);
      const left = Math.max(0, Math.min(win.offsetLeft, Math.max(0, window.innerWidth - width)));
      const top = Math.max(panelHeight, Math.min(win.offsetTop, Math.max(panelHeight, window.innerHeight - height)));
      Object.assign(win.style, {
        width: width + "px",
        height: height + "px",
        left: left + "px",
        top: top + "px"
      });
    };
    window.addEventListener("resize", clampToViewport);

    const removePointerListeners = () => {
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerUp);
    };

    const onPointerMove = event => {
      if (dragState && event.pointerId === dragState.pointerId) {
        const x = event.clientX - dragState.offsetX;
        const y = event.clientY - dragState.offsetY;
        const maxLeft = Math.max(0, window.innerWidth - Math.min(win.offsetWidth, 80));
        const maxTop = Math.max(panelHeight, window.innerHeight - 40);
        win.style.left = Math.max(0, Math.min(maxLeft, x)) + "px";
        win.style.top = Math.max(panelHeight, Math.min(maxTop, y)) + "px";
      } else if (resizeState && event.pointerId === resizeState.pointerId) {
        const dx = event.clientX - resizeState.startX;
        const dy = event.clientY - resizeState.startY;
        const dir = resizeState.direction;
        let nextWidth = resizeState.width;
        let nextHeight = resizeState.height;
        let nextLeft = resizeState.left;
        let nextTop = resizeState.top;

        if (dir.includes("e")) {
          const maxWidth = Math.max(minWidth, window.innerWidth - resizeState.left);
          nextWidth = Math.max(minWidth, Math.min(maxWidth, resizeState.width + dx));
        }
        if (dir.includes("s")) {
          const maxHeight = Math.max(minHeight, window.innerHeight - resizeState.top);
          nextHeight = Math.max(minHeight, Math.min(maxHeight, resizeState.height + dy));
        }
        if (dir.includes("w")) {
          const maxWidth = Math.max(minWidth, resizeState.left + resizeState.width);
          nextWidth = Math.max(minWidth, Math.min(maxWidth, resizeState.width - dx));
          nextLeft = resizeState.left + resizeState.width - nextWidth;
        }
        if (dir.includes("n")) {
          const maxHeight = Math.max(minHeight, resizeState.top + resizeState.height - panelHeight);
          nextHeight = Math.max(minHeight, Math.min(maxHeight, resizeState.height - dy));
          nextTop = resizeState.top + resizeState.height - nextHeight;
        }
        Object.assign(win.style, {
          width: nextWidth + "px",
          height: nextHeight + "px",
          left: nextLeft + "px",
          top: nextTop + "px"
        });
      }
    };

    const onPointerUp = event => {
      if ((dragState && event.pointerId === dragState.pointerId) ||
          (resizeState && event.pointerId === resizeState.pointerId)) {
        dragState = null;
        resizeState = null;
        removePointerListeners();
      }
    };

    const beginPointerTracking = () => {
      document.addEventListener("pointermove", onPointerMove);
      document.addEventListener("pointerup", onPointerUp);
      document.addEventListener("pointercancel", onPointerUp);
    };

    win.addEventListener("pointerdown", () => {
      if (!isClosed) win.style.zIndex = this.zIndex++;
    });

    titlebar.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.target.closest(".ros-controls") || isMinimized || isMaximized || isClosing || isClosed) return;
      event.preventDefault();
      dragState = {
        pointerId: event.pointerId,
        offsetX: event.clientX - win.offsetLeft,
        offsetY: event.clientY - win.offsetTop
      };
      beginPointerTracking();
    });

    win.querySelectorAll(".ros-resizer").forEach(handle => {
      handle.addEventListener("pointerdown", event => {
        if (event.button !== 0 || isMinimized || isMaximized || isClosing || isClosed) return;
        event.preventDefault();
        event.stopPropagation();
        const direction = Array.from(handle.classList).find(name =>
          ["se", "sw", "ne", "nw", "n", "s", "e", "w"].includes(name));
        const rect = win.getBoundingClientRect();
        resizeState = {
          pointerId: event.pointerId,
          direction,
          startX: event.clientX,
          startY: event.clientY,
          width: rect.width,
          height: rect.height,
          left: win.offsetLeft,
          top: win.offsetTop
        };
        beginPointerTracking();
      });
    });

    const completeMinimize = () => {
      if (minimizeTimer !== null) {
        clearTimeout(minimizeTimer);
        minimizeTimer = null;
      }
      win.removeEventListener("animationend", onMinimizeAnimation);
      if (isMinimized || isClosing || isClosed) return;
      isMinimized = true;
      win.classList.remove("minimizing");
      win.style.display = "none";
      ros.events?.emit("ros:window:minimized", { id: win.dataset.winId, title: safeTitle });
    };

    const onMinimizeAnimation = event => {
      if (event.target === win) completeMinimize();
    };

    const onWindowTransitionEnd = event => {
      if (event.target !== win) return;
      win.classList.remove("transitioning");
      win.removeEventListener("transitionend", onWindowTransitionEnd);
    };

    win.restoreWindow = () => {
      if (isClosing || isClosed || (!isMinimized && !win.classList.contains("minimizing"))) return false;
      if (minimizeTimer !== null) {
        clearTimeout(minimizeTimer);
        minimizeTimer = null;
      }
      win.removeEventListener("animationend", onMinimizeAnimation);
      isMinimized = false;
      win.classList.remove("minimizing");
      win.style.display = "";
      win.style.zIndex = this.zIndex++;
      ros.events?.emit("ros:window:restored", { id: win.dataset.winId, title: safeTitle });
      return true;
    };

    minBtn.addEventListener("click", () => {
      if (isMinimized || isClosing || isClosed) return;
      win.classList.add("minimizing");
      win.addEventListener("animationend", onMinimizeAnimation);
      minimizeTimer = setTimeout(completeMinimize, 250);
    });

    maxBtn.addEventListener("click", () => {
      if (isMinimized || isClosing || isClosed) return;
      win.classList.add("transitioning");
      if (!isMaximized) {
        previousState = { left: win.style.left, top: win.style.top, width: win.style.width, height: win.style.height };
        const currentPanel = document.getElementById("top-panel");
        const topInset = currentPanel ? currentPanel.getBoundingClientRect().height : 0;
        Object.assign(win.style, { left: "0px", top: topInset + "px", width: "100vw", height: "calc(100vh - " + topInset + "px)" });
        isMaximized = true;
      } else if (previousState) {
        Object.assign(win.style, previousState);
        isMaximized = false;
      }
      win.addEventListener("transitionend", onWindowTransitionEnd);
    });

    const finalizeClose = () => {
      if (isClosed) return;
      if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      win.removeEventListener("animationend", onCloseAnimation);
      isClosed = true;
      removePointerListeners();
      window.removeEventListener("resize", clampToViewport);
      dragState = null;
      resizeState = null;
      const objectUrl = win.dataset.objectUrl;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      win.remove();
      this.windows = this.windows.filter(item => item !== win);
      ros.events?.emit("ros:window:closed", { id: win.dataset.winId, title: safeTitle });
    };

    const onCloseAnimation = event => {
      if (event.target === win) finalizeClose();
    };

    closeBtn.addEventListener("click", () => {
      if (isClosing || isClosed) return;
      isClosing = true;
      if (minimizeTimer !== null) {
        clearTimeout(minimizeTimer);
        minimizeTimer = null;
      }
      win.removeEventListener("animationend", onMinimizeAnimation);
      win.classList.remove("minimizing");
      win.style.display = "";
      win.classList.add("closing");
      win.addEventListener("animationend", onCloseAnimation);
      closeTimer = setTimeout(finalizeClose, 250);
    });

    return win;
  },

  restore(id) {
    const win = this.windows.find(item => item.dataset.winId === id);
    if (!win) return false;
    return win.restoreWindow?.() ?? false;
  },

  focus(id) {
    const win = this.windows.find(item => item.dataset.winId === id);
    if (win) win.style.zIndex = this.zIndex++;
  },

  close(id) {
    const win = this.windows.find(item => item.dataset.winId === id);
    win?.querySelector(".ros-controls .close")?.click();
  }
};

// Styles
const style = document.createElement("style");
style.textContent = `
.ros-window {
  position: absolute;
  box-sizing: border-box;
  background: var(--ros-window-bg, #222);
  color: var(--ros-window-title, white);
  border-radius: 6px;
  box-shadow: 0 0 12px rgba(0,0,0,0.6);
  overflow: hidden;
  border: 1px solid var(--ros-window-border, #444);
  min-width: 200px;
  min-height: 150px;
  display: flex;
  flex-direction: column;
  opacity: 0;
  transform: scale(0.95);
  animation: fadeIn 0.2s ease-out forwards;
}
.ros-window.open        { opacity: 1; transform: scale(1); }
.ros-window.transitioning { transition: all 0.25s ease; }
.ros-window.minimizing  { animation: minimize 0.2s ease-out forwards; }
.ros-window.closing     { animation: fadeOut 0.2s ease-out forwards; }
@keyframes fadeIn   { from { opacity:0; transform:scale(0.95); } to { opacity:1; transform:scale(1); } }
@keyframes fadeOut  { from { opacity:1; transform:scale(1);    } to { opacity:0; transform:scale(0.9); } }
@keyframes minimize { from { opacity:1; transform:scale(1);    } to { opacity:0; transform:scale(0.8) translateY(20px); } }
.ros-titlebar {
  background: var(--ros-window-titlebar, #111);
  touch-action: none;
  padding: 0.5em;
  display: flex;
  justify-content: space-between;
  align-items: center;
  cursor: move;
  user-select: none;
}
.ros-titlebar .ros-title { flex: 1; }
.ros-controls button {
  background: transparent;
  border: none;
  color: var(--ros-window-title, white);
  font-size: 0.9em;
  cursor: pointer;
  margin-left: 4px;
}
.ros-controls button.close:hover { color: var(--ros-window-close, #ff5f56); }
.ros-content { flex: 1; padding: 1em; overflow: auto; }
.ros-resizer { position: absolute; background: transparent; z-index: 10; touch-action: none; }
.ros-resizer.n  { top:-2px;    left:0;    right:0;   height:5px;  cursor:n-resize;  }
.ros-resizer.s  { bottom:-2px; left:0;    right:0;   height:5px;  cursor:s-resize;  }
.ros-resizer.e  { top:0;       bottom:0;  right:-2px; width:5px;  cursor:e-resize;  }
.ros-resizer.w  { top:0;       bottom:0;  left:-2px;  width:5px;  cursor:w-resize;  }
.ros-resizer.ne { top:-2px;    right:-2px;  width:10px; height:10px; cursor:ne-resize; }
.ros-resizer.nw { top:-2px;    left:-2px;   width:10px; height:10px; cursor:nw-resize; }
.ros-resizer.se { bottom:-2px; right:-2px;  width:10px; height:10px; cursor:se-resize; }
.ros-resizer.sw { bottom:-2px; left:-2px;   width:10px; height:10px; cursor:sw-resize; }
`;
document.head.appendChild(style);
