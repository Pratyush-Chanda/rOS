// cache.js: Prototype in-memory cache stores.

console.log("[cache] Module loaded");

function createCacheStore() {
  return Object.create(null);
}

function validateCacheKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("Cache key must be a non-empty string");
  }
  return key;
}

ros.cache = {
  app: createCacheStore(),
  system: createCacheStore(),

  setApp(key, value) {
    this.app[validateCacheKey(key)] = value;
    return value;
  },

  getApp(key) {
    key = validateCacheKey(key);
    return Object.prototype.hasOwnProperty.call(this.app, key) ? this.app[key] : undefined;
  },

  hasApp(key) {
    return Object.prototype.hasOwnProperty.call(this.app, validateCacheKey(key));
  },

  deleteApp(key) {
    key = validateCacheKey(key);
    const existed = this.hasApp(key);
    delete this.app[key];
    return existed;
  },

  setSystem(key, value) {
    this.system[validateCacheKey(key)] = value;
    return value;
  },

  getSystem(key) {
    key = validateCacheKey(key);
    return Object.prototype.hasOwnProperty.call(this.system, key) ? this.system[key] : undefined;
  },

  hasSystem(key) {
    return Object.prototype.hasOwnProperty.call(this.system, validateCacheKey(key));
  },

  deleteSystem(key) {
    key = validateCacheKey(key);
    const existed = this.hasSystem(key);
    delete this.system[key];
    return existed;
  },

  clearApp() {
    this.app = createCacheStore();
  },

  clearSystem() {
    this.system = createCacheStore();
  }
};
