/**
 * Compose import analyser (R3.1) — public API re-export.
 *
 * This module re-exports the split implementation from `compose-parse.js` and
 * `compose-analyse.js` to preserve the original public surface:
 *   - analyseCompose(input, options)
 *   - ARCH_FOR_NODE
 *   - All parsing helpers and constants used by downstream consumers.
 *
 * Nothing here executes a container, starts a service, writes to the host,
 * or resolves anything on the network.
 */

// Re-export all parse helpers and constants
export {
  MAX_COMPOSE_BYTES,
  APP_ID,
  IMAGE_DIGEST,
  DIGEST_ONLY,
  MEMORY,
  ENV_KEY,
  DOCUMENT_KEYS,
  IGNORED_KEYS,
  IGNORED_REASONS,
  REFUSED_KEYS,
  SUPPORTED_KEYS,
  ARCH_FOR_NODE,
  isString,
  isPlainObject,
  substitute,
  substituteWithNotes,
  parsePortEntry,
  parseVolumeEntry,
  parseEnvironment,
  extractDisplay,
  composeRefuse,
} from "./compose-parse.js";

// Re-export the main analysis function
export { analyseCompose } from "./compose-analyse.js";