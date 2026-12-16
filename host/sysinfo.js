/**
 * Read-only host information.
 *
 * Everything here is a read of already-public operating system state. No command is
 * executed, no file outside the configured roots is read, and nothing is mutated.
 */

import fs from "node:fs/promises";
import os from "node:os";

function roundBytes(bytes) {
  if (!Number.isFinite(bytes)) return null;
  return Math.round(bytes);
}

export function hostIdentity() {
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    osRelease: os.release(),
    osType: os.type(),
    architecture: os.arch(),
  };
}

export function hostUptime() {
  const bootTime = new Date(Date.now() - os.uptime() * 1000).toISOString();
  return {
    uptimeSeconds: Math.round(os.uptime()),
    bootTime,
    processUptimeSeconds: Math.round(process.uptime()),
  };
}

export function hostCpu() {
  const cpus = os.cpus();
  return {
    model: cpus.length > 0 ? cpus[0].model : "unknown",
    cores: cpus.length,
    loadAverage: os.loadavg().map((value) => Number(value.toFixed(2))),
  };
}

export function hostMemory() {
  const total = os.totalmem();
  const free = os.freemem();
  return {
    totalBytes: roundBytes(total),
    freeBytes: roundBytes(free),
    usedBytes: roundBytes(total - free),
  };
}

/**
 * Capacity and usage of the configured storage roots.
 * Roots that cannot be read are reported with an error rather than skipped silently.
 */
export async function hostDisk(roots = []) {
  const results = [];
  for (const root of roots) {
    try {
      const stats = await fs.statfs(root.path);
      const blockSize = stats.bsize;
      const totalBytes = stats.blocks * blockSize;
      const freeBytes = stats.bavail * blockSize;
      results.push({
        id: root.id,
        label: root.label,
        path: root.path,
        readOnly: root.readOnly === true,
        totalBytes: roundBytes(totalBytes),
        freeBytes: roundBytes(freeBytes),
        usedBytes: roundBytes(totalBytes - freeBytes),
        error: null,
      });
    } catch (error) {
      results.push({
        id: root.id,
        label: root.label,
        path: root.path,
        readOnly: root.readOnly === true,
        totalBytes: null,
        freeBytes: null,
        usedBytes: null,
        error: error.code ?? "unavailable",
      });
    }
  }
  return { roots: results };
}

export function serviceHealth({ startedAt, version = "0.1.0", configPath = null, stateDir = null } = {}) {
  return {
    status: "ok",
    version,
    startedAt,
    uptimeSeconds: Math.round(process.uptime()),
    configPath,
    stateDir,
    pid: process.pid,
  };
}
