// memfs.js: In-memory temporary mounts for the browser prototype.

console.log("[memfs] Module loaded");

function createMountFiles(source = null) {
  const files = Object.create(null);
  if (source && typeof source === "object") {
    for (const path of Object.keys(source)) files[path] = source[path];
  }
  return files;
}

function validateMountName(name) {
  if (typeof name !== "string" || name.length === 0) {
    throw new TypeError("Mount name must be a non-empty string");
  }
  return name;
}

function validateMountPath(path) {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("Mount path must be a non-empty string");
  }
  return path;
}

ros.memfs = {
  mounts: Object.create(null),

  mount(name, data = {}) {
    name = validateMountName(name);
    if (!data || typeof data !== "object") throw new TypeError("Mount data must be an object");
    this.mounts[name] = createMountFiles(data);
    return this.mounts[name];
  },

  unmount(name) {
    name = validateMountName(name);
    const existed = Object.prototype.hasOwnProperty.call(this.mounts, name);
    delete this.mounts[name];
    return existed;
  },

  write(name, path, content) {
    name = validateMountName(name);
    path = validateMountPath(path);
    const files = this.mounts[name];
    if (!files) throw new Error("Mount not found: " + name);
    files[path] = content;
    return content;
  },

  read(name, path) {
    name = validateMountName(name);
    path = validateMountPath(path);
    const files = this.mounts[name];
    if (!files || !Object.prototype.hasOwnProperty.call(files, path)) return null;
    return files[path];
  },

  exists(name, path) {
    name = validateMountName(name);
    path = validateMountPath(path);
    const files = this.mounts[name];
    return !!files && Object.prototype.hasOwnProperty.call(files, path);
  },

  delete(name, path) {
    name = validateMountName(name);
    path = validateMountPath(path);
    const files = this.mounts[name];
    if (!files) return false;
    const existed = Object.prototype.hasOwnProperty.call(files, path);
    delete files[path];
    return existed;
  },

  list(name) {
    name = validateMountName(name);
    return Object.keys(this.mounts[name] || {});
  }
};
