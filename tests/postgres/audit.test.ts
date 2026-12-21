import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { auditEvents } from '@/lib/db/schema'
import { audit } from '@/lib/security/audit'
import { serverInstance } from './instances'

describe('audit log on Postgres', () => {
  it('refuses to delete an audit event', async () => {
    const db = serverInstance()
    await audit(db, { actor: 'system', action: 'test.pg.audit', summary: 'Written by the Postgres suite.' })
    const written = await db.select().from(auditEvents).where(eq(auditEvents.action, 'test.pg.audit'))
    expect(written).toHaveLength(1)

    await expect(db.delete(auditEvents).where(eq(auditEvents.id, written[0]!.id))).rejects.toMatchObject({ cause: expect.objectContaining({ message: 'audit_events is append-only' }) })
    expect(await db.select().from(auditEvents).where(eq(auditEvents.action, 'test.pg.audit'))).toEqual(written)
  })
})
