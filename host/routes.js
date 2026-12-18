/**
 * Shared route contract for the host service (Stage 6).
 *
 * The API prefix and the response helper live here rather than in `api.js` so that
 * a feature module can build its own routes without importing `api.js`. `api.js`
 * imports the feature route factories, so a feature module importing `api.js`
 * would create a cycle.
 *
 * A route looks like this:
 *
 *   {
 *     method: "GET",
 *     path: `${API_PREFIX}/things`,
 *     permission: "things.manage",   // required unless `public` or `requiresSession`
 *     handler: async ({ session, body, params, query, requestId, headers }) => ...
 *   }
 *
 * A handler returns `{ status, body, headers?, extra? }`. The server turns that
 * into the wire format: a status of 200 or more sends `body` as-is, and a status
 * of 400 or more is wrapped in the documented error envelope.
 */

export const API_PREFIX = "/api/v1";

/**
 * Build a handler result.
 *
 * `extra` carries server-side results that must not reach the client, such as
 * the session to set in a Set-Cookie header.
 */
export function json(body, status = 200, extra = {}) {
  const { headers, ...rest } = extra ?? {};
  return { status, body, headers: headers ?? {}, extra: rest };
}

/** A refusal with a reason slug, in the short form the server wraps. */
export function refuse(reason, status = 400, error = "invalid_input") {
  return json({ error, reason }, status);
}
