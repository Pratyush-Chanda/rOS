/**
 * Bulk operations for the host service (Stage 10.5 / F2).
 *
 * Runs a sequential batch of file operations (write, remove, mkdir, copy, move).
 * Each operation is authorised and executed through the same code paths as the
 * single-entry endpoints on the files service, so a batch can never do more than
 * its entries could have done one at a time. One failure never stops the others;
 * every item is authorised and attempted, and per-item results are returned.
 */

import { API_PREFIX, json } from "./routes.js";

/** The maximum number of operations a single bulk request may carry. */
export const MAX_BULK_OPERATIONS = 200;

/**
 * Create the bulk operation service.
 *
 * ctx: { files, audit, logger }
 *   files: the files service (provides write, remove, makeDirectory, copy, move)
 */
export function createBulkService({ files, audit, logger } = {}) {
  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  /**
   * Run a batch of file operations in order.
   *
   * Returns { ok: true, body: { results }, status }.
   * Every item is attempted; failures are reported per-item but do not stop the batch.
   */
  async function bulk(session, headers, body) {
    const operations = Array.isArray(body?.operations) ? body.operations : [];
    if (operations.length === 0) return json({ error: "invalid_input", reason: "empty_batch" }, 400);
    if (operations.length > MAX_BULK_OPERATIONS) {
      return json({ error: "invalid_input", reason: "too_many_operations", detail: String(MAX_BULK_OPERATIONS) }, 400);
    }

    const results = [];

    for (let index = 0; index < operations.length; index += 1) {
      const operation = operations[index];
      const kind = typeof operation?.op === "string" ? operation.op : "";
      let outcome;

      try {
        if (kind === "write") {
          outcome = await files.write(
            session,
            headers,
            new URLSearchParams({ root: operation.root ?? "", path: operation.path ?? "" }),
            { content: typeof operation.content === "string" ? operation.content : null, createOnly: operation.createOnly === true },
          );
        } else if (kind === "remove") {
          outcome = await files.remove(
            session,
            headers,
            new URLSearchParams({ root: operation.root ?? "", path: operation.path ?? "" }),
          );
        } else if (kind === "mkdir") {
          outcome = await files.makeDirectory(
            session,
            headers,
            new URLSearchParams({ root: operation.root ?? "" }),
            { path: operation.path },
          );
        } else if (kind === "copy") {
          outcome = await files.copy(session, headers, operation);
        } else if (kind === "move") {
          outcome = await files.move(session, headers, operation);
        } else {
          outcome = json({ error: "invalid_input", reason: "unknown_operation", detail: kind }, 400);
        }
      } catch (error) {
        outcome = json({ error: "internal_error", reason: "operation_exception", detail: error.message }, 500);
      }

      const ok = outcome?.ok === true;
      const result = {
        index,
        ok,
      };
      if (!ok) {
        result.reason = outcome?.body?.reason ?? "unknown_operation";
      }
      results.push(result);
    }

    record(session.user, "storage.bulk", `operations:${operations.length}`, "allowed", "grant");
    return { ok: true, body: { results } };
  }

  return { bulk, MAX_BULK_OPERATIONS };
}

/**
 * The bulk routes for the host service (Stage 10.5 / F2).
 *
 * Requires a session and the storage.write permission; the files service then
 * authorises each individual operation against the configured roots and grants.
 */
export function bulkRoutes(ctx) {
  const bulkService = ctx.bulk ?? ctx.bulkService;
  if (!bulkService) throw new Error("The bulk routes need a bulk service");
  const audit = ctx.audit ?? null;

  function record(actor, action, object, decision, reason) {
    if (audit && typeof audit.record === "function") {
      audit.record({ actor, action, object, decision, reason });
    }
  }

  return [
    {
      method: "POST",
      path: `${API_PREFIX}/files/bulk`,
      requiresSession: true,
      permission: "storage.write",
      handler: async ({ session, headers, body }) => {
        const outcome = await bulkService.bulk(session, headers, body);
        if (outcome?.ok === true) return json(outcome.body, outcome.status ?? 200);
        return json(outcome.body ?? { error: "invalid_input" }, outcome.status ?? 400);
      },
    },
  ];
}