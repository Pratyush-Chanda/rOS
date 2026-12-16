// shell.js: Basic shell command stub
//
// These commands operate on the browser prototype's own in-memory state only.
// Anything that resembles process information is explicitly labelled as
// simulated: it describes page-local tasks, never host processes.

console.log("[shell] Module loaded");

ros.shell = {
  exec(cmd) {
    switch (cmd) {
      case "help": return "Available: help, ls, ps, uptime, clear";
      case "ls": return ros.fs.list().join("\n");
      case "ps": return this.listTasks();
      case "uptime": return `Simulated page uptime: ${ros.proc?.uptime ?? 0}s (page-local, not host uptime)`;
      case "clear": return "__clear";
      default: return `Command not found: ${cmd}`;
    }
  },

  listTasks() {
    const tasks = ros.proc?.listTasks?.() ?? [];
    if (!tasks.length) {
      return "No simulated tasks are running (these are page-local, not host processes).";
    }
    const rows = tasks.map(task =>
      `${task.pid}  ${task.name}  ${task.state}${task.windowId ? `  window:${task.windowId}` : ""}`
    );
    return ["SIMULATED page-local tasks (not host processes):", ...rows].join("\n");
  }
};
