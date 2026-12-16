/**
 * Append-only audit stream for the host service.
 *
 * Each decision is one JSON line appended to `audit.jsonl` in the state directory.
 * Records are never rewritten or removed by the service; rotation is an operator
 * action described in docs/DEPLOYMENT.md.
 */

import fs from "node:fs";
import path from "node:path";

export function createAuditStream({ stateDir, logger = null, now = () => new Date() } = {}) {
  const file = path.join(stateDir, "audit.jsonl");
  fs.mkdirSync(stateDir, { recursive: true });

  function record(entry) {
    const row = {
      timestamp: now().toISOString(),
      requestId: entry.requestId ?? null,
      actor: entry.actor ?? null,
      action: entry.action ?? null,
      object: entry.object ?? null,
      decision: entry.decision ?? null,
      reason: entry.reason ?? null,
    };
    try {
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    } catch (error) {
      logger?.error("Audit record could not be written", { error: error.message, action: row.action });
    }
    return row;
  }

  function read({ limit = 200, since = null } = {}) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const rows = text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const filtered = since ? rows.filter((row) => row.timestamp > since) : rows;
    return filtered.slice(-Math.max(1, Math.min(limit, 200)));
  }

  return { file, record, read };
}
