import { sessionTurns, taskRuns } from "@cohub/db";
import type { GenerationHookTurn } from "@cohub/protocol";
import { GENERATION_TASK_TYPE } from "@cohub/protocol/generation";
import { and, eq, sql } from "drizzle-orm";
import type { db as database } from "../db/index.js";

/**
 * A Turn's cost so far. Generations are charged on success, so queued and running ones count at the
 * quote their gate saw. Submissions racing each other may miss one another.
 */
export async function readTurnSpend(db: Pick<typeof database, "select">, turnId: string): Promise<GenerationHookTurn> {
  const active = sql`${taskRuns.status} in ('pending', 'running')`;
  const quote = sql`(${taskRuns.payload}->'data'->>'quoteUsd')::float8`;
  const billing = sql`${taskRuns.result}->'billing'`;
  const [[models], [generations]] = await Promise.all([
    db.select({
      usd: sql<number>`coalesce((select sum((request.value->'usage'->'cost'->>'total')::float8)
        from jsonb_each(${sessionTurns.meta}->'metrics'->'requests') request), 0)::float8`,
    }).from(sessionTurns).where(eq(sessionTurns.id, turnId)).limit(1),
    db.select({
      chargedUsd: sql<number>`coalesce(sum((${billing}->>'amountUsd')::float8) filter (where ${billing}->>'status' in ('recorded', 'overage')), 0)::float8`,
      pendingUsd: sql<number>`coalesce(sum(${quote}) filter (where ${active}), 0)::float8`,
      unquoted: sql<number>`(count(*) filter (where ${active} and ${quote} is null))::int`,
    }).from(taskRuns).where(and(eq(taskRuns.turnId, turnId), eq(taskRuns.taskType, GENERATION_TASK_TYPE))),
  ]);
  return {
    spentUsd: (models?.usd ?? 0) + (generations?.chargedUsd ?? 0),
    pendingUsd: generations?.unquoted ? null : generations?.pendingUsd ?? 0,
  };
}
