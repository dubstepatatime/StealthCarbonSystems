import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { afterAll, inject } from 'vitest'
import type { Db } from '@/lib/db/client'
import * as schema from '@/lib/db/schema'

const pools: Pool[] = []

/**
 * A database handle as one server instance holds it: its own connection pool, sized as in production
 * (lib/db/client), so two handles share nothing but the database.
 */
export function serverInstance(): Db {
  const pool = new Pool({ connectionString: inject('databaseUrl'), max: 5, statement_timeout: 15_000 })
  pools.push(pool)
  return drizzle({ client: pool, schema }) as unknown as Db
}

afterAll(async () => {
  await Promise.all(pools.splice(0).map((p) => p.end()))
})
