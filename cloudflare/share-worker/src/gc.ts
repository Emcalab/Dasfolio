import type { ShareWorkerEnv } from "./types";
import { COORDINATOR_NAME } from "./types";

const MAX_DELETE_KEYS_PER_RUN = 2000;
const MAX_SHARES_PER_CRON = 5;

export interface DeleteShareResult {
  deleted_keys: number;
  fully_empty: boolean;
}

/**
 * Deletes R2 objects under `shares/<shareId>/` using bounded cursor pagination.
 * Marks `fully_empty = true` ONLY when `list()` returns 0 objects and `truncated === false`.
 */
export async function deleteShareObjectsBounded(
  env: ShareWorkerEnv,
  shareId: string,
  maxKeysBudget: number
): Promise<DeleteShareResult> {
  const prefix = `shares/${shareId}/`;
  let deleted = 0;
  let cursor: string | undefined;

  while (deleted < maxKeysBudget) {
    const batchLimit = Math.min(1000, maxKeysBudget - deleted);
    const listed = await env.SHARES_BUCKET.list({
      prefix,
      limit: batchLimit,
      cursor,
    });

    if (listed.objects.length === 0 && !listed.truncated) {
      return { deleted_keys: deleted, fully_empty: true };
    }

    if (listed.objects.length > 0) {
      const keys = listed.objects.map((o) => o.key);
      await env.SHARES_BUCKET.delete(keys);
      deleted += keys.length;
    }

    if (!listed.truncated) {
      // Double-check prefix is completely empty before certifying deletion
      const verify = await env.SHARES_BUCKET.list({ prefix, limit: 1 });
      return {
        deleted_keys: deleted,
        fully_empty: verify.objects.length === 0 && !verify.truncated,
      };
    }
    cursor = listed.cursor;
  }

  return { deleted_keys: deleted, fully_empty: false };
}

export async function runScheduledGc(env: ShareWorkerEnv): Promise<{
  claimed: number;
  completed: number;
  deleted_keys: number;
}> {
  const coordinator = env.SHARE_COORDINATOR.getByName(COORDINATOR_NAME);
  const batch = await coordinator.claimGcBatch(MAX_SHARES_PER_CRON);

  let remainingBudget = MAX_DELETE_KEYS_PER_RUN;
  let completed = 0;
  let totalDeleted = 0;

  for (const item of batch) {
    if (remainingBudget <= 0) break;
    try {
      const res = await deleteShareObjectsBounded(env, item.share_id, remainingBudget);
      totalDeleted += res.deleted_keys;
      remainingBudget -= res.deleted_keys;
      if (res.fully_empty) {
        await coordinator.markDeleted(item.share_id);
        completed += 1;
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "gc_share_error",
          internal_id: item.internal_id,
          error: err instanceof Error ? err.message : "unknown",
        })
      );
    }
  }

  console.log(
    JSON.stringify({
      event: "gc_run_complete",
      claimed: batch.length,
      completed,
      deleted_keys: totalDeleted,
    })
  );
  return { claimed: batch.length, completed, deleted_keys: totalDeleted };
}
