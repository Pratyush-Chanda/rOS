/**
 * File routes for the host service (Stage 10) — split from files.js.
 *
 * Every route declares its storage permission; the storage broker then
 * enforces the grants on top. A route with no declared permission is either
 * unreachable by design.
 */

import { API_PREFIX, json } from "./routes.js";

/**
 * The file routes for the host service (Stage 10).
 */
export function fileRoutes(ctx) {
  const files = ctx.files ?? ctx.fileService;
  if (!files) throw new Error("The file routes need a files service");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/files/roots`,
      permission: "storage.list",
      handler: async ({ session, headers }) => files.roots(session, headers),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/entries`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.entries(session, headers, query),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/file`,
      permission: "storage.read",
      handler: async ({ session, headers, query, headers: requestHeaders }) => files.read(session, headers, query, requestHeaders),
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/files/file`,
      permission: "storage.write",
      handler: async ({ session, headers, query, body }) => files.write(session, headers, query, body),
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/files/file`,
      permission: "storage.write",
      handler: async ({ session, headers, query }) => files.remove(session, headers, query),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/content`,
      permission: "storage.read",
      handler: async ({ session, headers, query, headers: requestHeaders }) => files.content(session, headers, query, requestHeaders),
    },
    {
      method: "HEAD",
      path: `${API_PREFIX}/files/content`,
      permission: "storage.read",
      handler: async ({ session, headers, query, headers: requestHeaders }) => files.content(session, headers, query, requestHeaders),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/mkdir`,
      permission: "storage.write",
      handler: async ({ session, headers, query, body }) => files.makeDirectory(session, headers, query, body),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/move`,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => files.move(session, headers, body),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/copy`,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => files.copy(session, headers, body),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/search`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.search(session, headers, query),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/trash`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.trash(session, headers, query),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/files/trash/{root}/{name}/restore`,
      permission: "storage.write",
      handler: async ({ session, headers, params, body }) => files.restoreTrash(session, headers, params, body),
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/files/trash/{root}/{name}`,
      permission: "storage.write",
      handler: async ({ session, headers, params }) => files.emptyTrashItem(session, headers, params),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/files/quota`,
      permission: "storage.list",
      handler: async ({ session, headers, query }) => files.quota(session, headers, query),
    },
  ];
}