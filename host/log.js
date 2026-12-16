/**
 * Structured logging for the host service.
 *
 * Every line is one JSON object. Ordinary logs and the audit stream are separate
 * files: logs describe the service, the audit stream records decisions.
 */

import fs from "node:fs";
import path from "node:path";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({ level = "info", file = null, stream = process.stderr, service = "rosd" } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  let handle = null;
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    handle = fs.openSync(file, "a");
  }

  function write(levelName, message, fields) {
    if ((LEVELS[levelName] ?? LEVELS.info) < threshold) return;
    const record = {
      timestamp: new Date().toISOString(),
      level: levelName,
      service,
      message,
      ...fields,
    };
    let line;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({
        timestamp: record.timestamp,
        level: levelName,
        service,
        message: "Log record could not be serialised",
      });
    }
    try {
      stream.write(`${line}\n`);
    } catch {
      /* logging must never break request handling */
    }
    if (handle !== null) {
      try {
        fs.writeSync(handle, `${line}\n`);
      } catch {
        /* logging must never break request handling */
      }
    }
  }

  return {
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
    close() {
      if (handle !== null) {
        try {
          fs.closeSync(handle);
        } catch {
          /* ignore */
        }
        handle = null;
      }
    },
  };
}
