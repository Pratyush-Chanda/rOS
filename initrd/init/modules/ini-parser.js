// ini-parser.js — small INI parser and serializer for rOS.

console.log("[ini-parser] Module loaded");

function createConfigObject() {
  return Object.create(null);
}

ros["ini-parser"] = {
  parse(iniText) {
    if (typeof iniText !== "string") throw new TypeError("INI input must be text");
    if (iniText.length > 1024 * 1024) throw new Error("INI file exceeds the 1 MiB size limit");

    const result = createConfigObject();
    const lines = iniText.split(/\\r?\\n/);
    let section = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;

      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        section = trimmed.slice(1, -1).trim();
        if (!section || /[\\u0000-\\u001f\\u007f]/.test(section)) {
          throw new Error("Invalid INI section name");
        }
        if (!Object.prototype.hasOwnProperty.call(result, section)) result[section] = createConfigObject();
        continue;
      }

      const separator = trimmed.indexOf("=");
      if (separator <= 0) throw new Error("Invalid INI assignment");
      const key = trimmed.slice(0, separator).trim();
      const value = trimmed.slice(separator + 1).trim();
      if (!key || /[\\u0000-\\u001f\\u007f]/.test(key)) throw new Error("Invalid INI key");

      const target = section === null ? result : result[section];
      target[key] = value;
    }

    return result;
  },

  stringify(object) {
    if (!object || typeof object !== "object") throw new TypeError("INI value must be an object");
    const lines = [];
    for (const key of Object.keys(object)) {
      const value = object[key];
      if (value && typeof value === "object") {
        lines.push("[" + key + "]");
        for (const subKey of Object.keys(value)) {
          lines.push(subKey + "=" + String(value[subKey]));
        }
      } else {
        lines.push(key + "=" + String(value));
      }
    }
    return lines.join("\\n");
  }
};
