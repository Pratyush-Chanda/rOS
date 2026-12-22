/**
 * Files app for the host service (Stage 10) — public API re-export.
 *
 * This module re-exports the split implementation from `files-service.js` and
 * `files-routes.js` to preserve the original public surface:
 *   - createFilesService(ctx)
 *   - fileRoutes(ctx)
 *
 * Nothing here executes file operations or defines routes directly.
 */

export { createFilesService } from "./files-service.js";
export { fileRoutes } from "./files-routes.js";