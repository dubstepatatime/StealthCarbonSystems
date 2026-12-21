/**
 * Global setup for the Postgres suite (`pnpm test:pg`): a throwaway database on a real server, so the
 * locks the app takes across server instances are exercised the way production runs them.
 *
 * TEST_DATABASE_URL names a database the role can connect to; the role must be allowed to create
 * databases. Each run creates its own database next to it, applies the migrations and drops it at the end.
 */
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Client, Pool } from 'pg'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string
  }
}

async function admin<T>(url: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const baseUrl = process.env.TEST_DATABASE_URL
  // vitest.pg.config.mts refuses to start without it, with the explanation.
  if (!baseUrl) throw new Error('TEST_DATABASE_URL is not set.')

  // Lowercase letters, digits and underscores only, so the double quotes below are all the quoting it needs.
  const name = `sc_test_${randomBytes(6).toString('hex')}`
  const url = new URL(baseUrl)
  url.pathname = `/${name}`
  const drop = () => admin(baseUrl, (c) => c.query(`drop database if exists "${name}" with (force)`))

  await admin(baseUrl, (c) => c.query(`create database "${name}"`))
  try {
    const pool = new Pool({ connectionString: url.toString(), max: 1 })
    try {
      await migrate(drizzle({ client: pool }), { migrationsFolder: path.join(import.meta.dirname, '..', '..', 'drizzle') })
    } finally {
      await pool.end()
    }
  } catch (err) {
    await drop()
    throw err
  }

  project.provide('databaseUrl', url.toString())
  return async () => {
    await drop()
  }
}
