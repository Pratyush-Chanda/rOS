// apps.js: Trusted built-in application registry for the browser prototype.

console.log("[apps] Module loaded");

const APP_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

ros.apps = {
  registry: Object.create(null),

  register(name, launchFn) {
    if (typeof name !== "string" || !APP_NAME_PATTERN.test(name)) {
      throw new TypeError("Application name must be 1–64 safe identifier characters");
    }
    if (typeof launchFn !== "function") {
      throw new TypeError("Application launch handler must be a function");
    }
    if (Object.prototype.hasOwnProperty.call(this.registry, name)) {
      throw new Error("Application is already registered: " + name);
    }

    this.registry[name] = launchFn;
    ros.events?.emit("ros:app:registered", { name });
    return true;
  },

  launch(name) {
    if (typeof name !== "string" ||
        !Object.prototype.hasOwnProperty.call(this.registry, name)) {
      console.warn("[apps] Application not found:", name);
      return null;
    }

    const task = {
      name,
      pid: ros.nanoid ? ros.nanoid(8) : String(Date.now()) + String(Math.random()).slice(2, 6),
      state: "starting",
      startedAt: Date.now(),
      windowId: null
    };
    ros.proc?.addTask(task);
    ros.events?.emit("ros:app:starting", { name, pid: task.pid });

    const complete = instance => {
      const windowId = instance?.dataset?.winId;
      if (windowId) {
        task.windowId = windowId;
        task.state = "running";
        ros.events?.emit("ros:app:started", { name, pid: task.pid, windowId });
      } else {
        task.state = "completed";
        ros.proc?.removeTask(task.pid);
        ros.events?.emit("ros:app:completed", { name, pid: task.pid });
      }
      return instance ?? null;
    };

    const fail = error => {
      task.state = "failed";
      task.error = error instanceof Error ? error.message : String(error);
      ros.proc?.removeTask(task.pid);
      ros.events?.emit("ros:app:failed", { name, pid: task.pid, error: task.error });
      console.error("[apps] Application failed to launch:", name, error);
      return null;
    };

    try {
      const result = this.registry[name]();
      if (result && typeof result.then === "function") {
        return result.then(complete).catch(fail);
      }
      return complete(result);
    } catch (error) {
      return fail(error);
    }
  }
};

// Window-backed app tasks end when their owning window closes.
ros.events?.on("ros:window:closed", ({ id }) => {
  for (const task of ros.proc?.listTasks() || []) {
    if (task.windowId === id) {
      ros.proc.removeTask(task.pid);
      ros.events?.emit("ros:app:stopped", { name: task.name, pid: task.pid, windowId: id });
    }
  }
});

ros.apps.register("test", () => {
  return ros.windows.open({
    title: "Test",
    content: "<p>Test dummy window.</p>"
  });
});

ros.apps.register("files", () => {
  if (ros.desktop?.openHomeWindow) return ros.desktop.openHomeWindow();
  throw new Error("Desktop file browser is not available");
});
