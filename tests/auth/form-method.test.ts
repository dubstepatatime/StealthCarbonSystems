import fs from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SignInForm } from '@/components/sign-in-form'
import { TwoFactorSetup } from '@/components/two-factor'

const root = path.resolve(import.meta.dirname, '../..')

/** Every opening form tag in the markup, so one without method="post" cannot hide among others. */
function formTags(markup: string): string[] {
  return markup.match(/<form\b[^>]*>/g) ?? []
}

describe('password forms never submit as GET', () => {
  // A form sent before hydration, or with scripts blocked, falls back to a native submit. As a GET that puts the password in the address.
  it.each(['sign-in', 'create'] as const)('the sign-in form in %s mode posts', (initialMode) => {
    const tags = formTags(renderToStaticMarkup(createElement(SignInForm, { initialMode })))
    expect(tags.length).toBeGreaterThan(0)
    for (const tag of tags) expect(tag).toContain('method="post"')
  })

  it('the two-factor setup form posts', () => {
    const tags = formTags(renderToStaticMarkup(createElement(TwoFactorSetup)))
    expect(tags.length).toBeGreaterThan(0)
    for (const tag of tags) expect(tag).toContain('method="post"')
  })

  // The second two-factor form only renders after client state changes, so read the source for it.
  it.each(['components/sign-in-form.tsx', 'components/two-factor.tsx'])('every form in %s carries method="post"', (file) => {
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    const forms = source.match(/<form\b/g) ?? []
    const posting = source.match(/<form\b[^>]*\bmethod="post"/g) ?? []
    expect(forms.length).toBeGreaterThan(0)
    expect(posting.length).toBe(forms.length)
  })
})
