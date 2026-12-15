// proc.js: Simulated page-local task tracking for the browser prototype.

console.log("[proc] Module loaded");

ros.proc = {
  uptime: 0,
  start: Date.now(),
  tasks: [],

  addTask(task) {
    if (!task || typeof task !== "object" || !task.pid) {
      throw new TypeError("A task must have a unique pid");
    }
    if (this.tasks.some(existing => existing.pid === task.pid)) {
      throw new Error("A task with this pid already exists");
    }
    this.tasks.push(task);
    return task;
  },

  removeTask(pid) {
    const index = this.tasks.findIndex(task => task.pid === pid);
    if (index === -1) return false;
    this.tasks.splice(index, 1);
    return true;
  },

  getTask(pid) {
    return this.tasks.find(task => task.pid === pid) || null;
  },

  listTasks() {
    return this.tasks.slice();
  },

  update() {
    this.uptime = Math.floor((Date.now() - this.start) / 1000);
  }
};

setInterval(() => ros.proc.update(), 1000);
