/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(process.cwd(), 'src/h5/h5.css'), 'utf8')
const indexHtml = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')

describe('H5 stylesheet contract', () => {
  it('centers the /m shell at 480px with dynamic viewport height', () => {
    expect(css).toMatch(/\.h5-shell\s*\{[^}]*max-width:\s*480px/s)
    expect(css).toContain('100dvh')
    expect(css).toContain('--h5-vvh')
  })

  it('hides inactive panels and locks body scroll for overlays', () => {
    expect(css).toMatch(/\.h5-panel\[hidden\]\s*\{[^}]*display:\s*none\s*!important/s)
    expect(css).toMatch(/\.h5-body-locked\s*\{[^}]*overflow:\s*hidden\s*!important/s)
  })

  it('keeps touch targets, inputs, safe areas and overflow guards', () => {
    expect(css).toMatch(/min-height:\s*44px/)
    expect(css).toMatch(/font-size:\s*16px/)
    expect(css).toContain('env(safe-area-inset-bottom')
    expect(css).toContain('overflow-x: hidden')
    expect(css).toContain('prefers-reduced-motion')
    expect(indexHtml).toContain('viewport-fit=cover')
  })

  it('truncates citation cards and constrains reader markdown overflow', () => {
    expect(css).toMatch(/\.h5-cite-title\s*\{[^}]*-webkit-line-clamp/s)
    expect(css).toMatch(/\.h5-reader-md[^{]*\{[^}]*overflow/s)
    expect(css).toContain('.h5-reader')
  })
})
