/**
 * Bulk operations for the host service (Stage 10.5 / F2).
 *
 * Runs a sequential batch of file operations (write, remove, mkdir, copy, move).
 * Each operation is authorised and executed through the same code paths as the
 * single-entry endpoints on the files service, so a batch can never do more than
 * its entries could have done one at a time. Processing stops at the first
 * failure: operations before it have taken effect and are reported, together with
 * the failure index and reason. The batch is not transactional — there is no
 * rollback of completed operations — and the response says so through `completed`.
 */

import { API_PREFIX, json } from "./routes.js";

/** The maximum number of operations a single bulk request may carry. */
export const MAX_BULK_OPERATIONS = 64;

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
   * Returns { ok: true, body: { results, completed, requested }, status } on
   * full success, or { ok: false, body: { error, reason, index, results }, status }
   * on the first failure.
   */
  async function bulk(session, headers, body) {
    const operations = Array.isArray(body?.operations) ? body.operations : [];
    if (operations.length === 0) return json({ error: "invalid_input", reason: "empty_batch" }, 400);
    if (operations.length > MAX_BULK_OPERATIONS) {
      return json({ error: "invalid_input", reason: "too_many_operations", detail: String(MAX_BULK_OPERATIONS) }, 400);
    }

    const results = [];
    const complete = (outcome) => {
      if (outcome?.ok === true) {
        results.push({ ok: true, status: outcome.status ?? 200, ...(outcome.body ?? {}) });
        return true;
      }
      results.push({
        ok: false,
        status: outcome?.status ?? 400,
        error: outcome?.body?.error ?? "invalid_input",
        reason: outcome?.body?.reason ?? null,
      });
      return false;
    };

    for (let index = 0; index < operations.length; index += 1) {
      const operation = operations[index];
      const kind = typeof operation?.op === "string" ? operation.op : "";
      let outcome;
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

      if (!complete(outcome)) {
        return json({ error: "bulk_failed", reason: outcome?.body?.reason ?? "unknown_operation", index, results }, 400);
      }
    }

    record(session.user, "storage.bulk", `operations:${operations.length}`, "allowed", "grant");
    return { ok: true, body: { results, completed: results.length, requested: operations.length } };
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
