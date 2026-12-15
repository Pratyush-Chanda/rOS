// fs.js: In-memory virtual filesystem for the browser prototype.

console.log("[fs] Module loaded");

function createFileMap(source = null) {
  const files = Object.create(null);
  if (source && typeof source === "object") {
    for (const path of Object.keys(source)) files[path] = source[path];
  }
  return files;
}

ros.fs = {
  files: createFileMap(),

  write(path, content) {
    if (typeof path !== "string" || path.length === 0) {
      throw new TypeError("Filesystem path must be a non-empty string");
    }
    this.files[path] = content;
    return content;
  },

  read(path) {
    return Object.prototype.hasOwnProperty.call(this.files, path) ? this.files[path] : null;
  },

  exists(path) {
    return Object.prototype.hasOwnProperty.call(this.files, path);
  },

  delete(path) {
    const existed = this.exists(path);
    delete this.files[path];
    return existed;
  },

  replaceAll(source) {
    this.files = createFileMap(source);
    return this.files;
  },

  list() {
    return Object.keys(this.files);
  }
};
