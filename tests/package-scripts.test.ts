import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'

describe('package.json scripts', () => {
  it('run only files that exist', () => {
    const root = path.resolve(import.meta.dirname, '..')
    const missing = Object.entries(pkg.scripts).flatMap(([name, command]) =>
      [...command.matchAll(/(?:^|\s)((?:\.\/)?scripts\/\S+)/g)].map((m) => m[1]!).filter((file) => !fs.existsSync(path.join(root, file))).map((file) => `${name}: ${file}`),
    )
    expect(missing).toEqual([])
  })
})
