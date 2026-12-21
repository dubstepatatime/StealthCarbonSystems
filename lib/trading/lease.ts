/**
 * The per-agent execution lock. Scheduled runs, manual runs, approvals, capital changes and changes to the
 * Coinbase link all take it, so only one of them touches an agent's book at a time.
 *
 * It has its own module so the Coinbase link can take it: the engine imports the link, so the link cannot
 * import the engine.
 */
import 'server-only'
import { and, eq, isNull, lt, or } from 'drizzle-orm'
import type { Db } from '@/lib/db/client'
import { agents } from '@/lib/db/schema'

export async function acquireLease(db: Db, agentId: string, now = new Date()): Promise<boolean> {
  const [row] = await db.update(agents).set({ leaseUntil: new Date(now.getTime() + 5 * 60_000) }).where(and(eq(agents.id, agentId), or(isNull(agents.leaseUntil), lt(agents.leaseUntil, now)))).returning({ id: agents.id })
  return Boolean(row)
}
export async function releaseLease(db: Db, agentId: string): Promise<void> {
  await db.update(agents).set({ leaseUntil: null }).where(eq(agents.id, agentId))
}
