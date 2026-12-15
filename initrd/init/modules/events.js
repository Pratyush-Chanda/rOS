// events.js: Global dispatcher helper with removable subscriptions.

console.log("[events] Module loaded");

ros.events = {
  emit(name, data) {
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError("Event name must be a non-empty string");
    }
    dispatchEvent(new CustomEvent(name, { detail: data }));
  },

  on(name, handler) {
    if (typeof name !== "string" || name.length === 0 || typeof handler !== "function") {
      throw new TypeError("A valid event name and handler are required");
    }
    const listener = event => handler(event.detail);
    addEventListener(name, listener);
    let active = true;
    return () => {
      if (!active) return false;
      active = false;
      removeEventListener(name, listener);
      return true;
    };
  }
};
