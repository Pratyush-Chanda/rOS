// ipc.js: Local page-level message bus with removable subscriptions.

console.log("[ipc] Module loaded");

ros.ipc = {
  send(channel, data) {
    if (typeof channel !== "string" || channel.length === 0) {
      throw new TypeError("IPC channel must be a non-empty string");
    }
    document.dispatchEvent(new CustomEvent("ipc:" + channel, { detail: data }));
  },

  receive(channel, handler) {
    if (typeof channel !== "string" || channel.length === 0 || typeof handler !== "function") {
      throw new TypeError("A valid IPC channel and handler are required");
    }
    const eventName = "ipc:" + channel;
    const listener = event => handler(event.detail);
    document.addEventListener(eventName, listener);
    let active = true;
    return () => {
      if (!active) return false;
      active = false;
      document.removeEventListener(eventName, listener);
      return true;
    };
  }
};
