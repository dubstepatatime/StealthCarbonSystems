import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as sass from 'sass'
import { beforeAll, describe, expect, it } from 'vitest'
import GlobalError from '@/app/global-error'
import NotFound from '@/app/not-found'

const root = path.resolve(import.meta.dirname, '..')
const stylesheet = path.join(root, 'app/globals.scss')

/** app/globals.scss as the app ships it. A package import resolves from the importing file's real path, as the bundler does under pnpm. */
function compileStylesheet(): string {
  const packages: sass.FileImporter<'sync'> = {
    findFileUrl(url, { containingUrl }) {
      if (/^[./]/.test(url) || url.includes(':')) return null
      const parts = url.split('/')
      const n = url.startsWith('@') ? 2 : 1
      const name = parts.slice(0, n).join('/')
      const from = fs.realpathSync(containingUrl ? fileURLToPath(containingUrl) : stylesheet)
      const dir = (createRequire(from).resolve.paths(name) ?? []).map((d) => path.join(d, name)).find((d) => fs.existsSync(d))
      return dir ? pathToFileURL(path.join(fs.realpathSync(dir), ...parts.slice(n))) : null
    },
  }
  return sass.compile(stylesheet, { importers: [packages], silenceDeprecations: ['global-builtin', 'import', 'if-function'], quietDeps: true, logger: sass.Logger.silent }).css
}

let css = ''
beforeAll(() => {
  css = compileStylesheet()
})

/**
 * The production CSP (style-src 'self' 'nonce-…') refuses style attributes and
 * style elements without the nonce, so a page may only use classes, and only
 * classes the stylesheet defines.
 */
function expectStyledByClassesOnly(html: string) {
  expect(html).not.toMatch(/\sstyle=/)
  expect(html).not.toMatch(/<style[\s>]/)
  const classes = [...html.matchAll(/\sclass="([^"]*)"/g)].flatMap((m) => m[1]!.split(/\s+/).filter(Boolean))
  expect(classes.length).toBeGreaterThan(0)
  const undefinedClasses = classes.filter((c) => !new RegExp(`\\.${c.replace(/[^\w-]/g, '\\$&')}(?![\\w-])`).test(css))
  expect(undefinedClasses).toEqual([])
}

describe('fallback pages', () => {
  it('404: says the page does not exist and links home, styled by classes only', () => {
    const html = renderToStaticMarkup(createElement(NotFound))
    expectStyledByClassesOnly(html)
    expect(html).toContain('This page does not exist.')
    expect(html).toMatch(/<a [^>]*href="\/"/)
  })

  it('global error: its own document with the global stylesheet, an offer to try again, no error text', () => {
    const html = renderToStaticMarkup(createElement(GlobalError, { error: new Error('db password rejected'), unstable_retry: () => {} }))
    expectStyledByClassesOnly(html)
    expect(html).toMatch(/<html lang="en">/)
    expect(html).toMatch(/<body>/)
    expect(html).toMatch(/<button [^>]*>Try again<\/button>/)
    expect(html).not.toContain('db password')
    // It replaces the root layout, so it has to load the stylesheet itself.
    expect(fs.readFileSync(path.join(root, 'app/global-error.tsx'), 'utf8')).toMatch(/^import '\.\/globals\.scss'$/m)
  })
})
