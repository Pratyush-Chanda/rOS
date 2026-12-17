/**
 * Application catalogue (Stage 4).
 *
 * The catalogue is a directory of manifest files. The operator puts a manifest in the
 * directory and the catalogue knows about the application. This is deliberately local:
 * a network catalogue, a repository, and signing are later work.
 *
 * A manifest that does not validate does not take the catalogue down. It is skipped
 * and recorded, so the owner can see that a file is broken.
 *
 * The catalogue is read on every call rather than cached, so a manifest that the
 * operator adds or fixes is picked up without restarting the service.
 */

import fs from "node:fs";
import path from "node:path";

import { parseManifest } from "./manifest.js";

/**
 * Create the catalogue.
 *
 * directory: the directory that holds the manifest files, or null for an empty
 * catalogue.
 */
export function createCatalogue({ directory = null, logger = null } = {}) {
  function manifestFiles() {
    if (!directory) return [];
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => path.join(directory, entry.name))
      .sort();
  }

  /**
   * Every catalogue entry.
   * Returns { entries: [{ manifest, file }], errors: [{ file, reason, detail }] }.
   */
  function read() {
    const entries = [];
    const errors = [];
    const seen = new Map();
    for (const file of manifestFiles()) {
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (error) {
        errors.push({ file, reason: "unreadable", detail: error.message });
        continue;
      }
      const parsed = parseManifest(text);
      if (!parsed.ok) {
        errors.push({ file, reason: parsed.reason, detail: parsed.detail ?? null });
        logger?.warn("Catalogue manifest refused", { file, reason: parsed.reason });
        continue;
      }
      const manifest = parsed.manifest;
      if (seen.has(manifest.id)) {
        errors.push({
          file,
          reason: "duplicate_id",
          detail: `already provided by ${seen.get(manifest.id)}`,
        });
        logger?.warn("Catalogue manifest refused", { file, reason: "duplicate_id" });
        continue;
      }
      seen.set(manifest.id, file);
      entries.push({ manifest, file });
    }
    entries.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
    return { entries, errors };
  }

  /** One catalogue entry, or null. */
  function get(id) {
    if (typeof id !== "string" || !id) return null;
    return read().entries.find((entry) => entry.manifest.id === id) ?? null;
  }

  return { read, get, directory };
}
