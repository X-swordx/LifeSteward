/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = process.cwd()
const indexHtml = readFileSync(resolve(root, 'index.html'), 'utf8')
const manifest = JSON.parse(
  readFileSync(resolve(root, 'public/manifest.webmanifest'), 'utf8'),
) as {
  name: string
  short_name: string
  start_url: string
  scope: string
  display: string
  icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>
}
const sw = readFileSync(resolve(root, 'public/sw.js'), 'utf8')
const mainTsx = readFileSync(resolve(root, 'src/main.tsx'), 'utf8')
const nginxConf = readFileSync(resolve(root, 'nginx.conf'), 'utf8')

function pngSize(file: string) {
  const buf = readFileSync(resolve(root, 'public', file.replace(/^\//, '')))
  return `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`
}

describe('PWA installability', () => {
  it('links manifest and iOS/Android home-screen meta tags in index.html', () => {
    expect(indexHtml).toContain('rel="manifest" href="/manifest.webmanifest"')
    expect(indexHtml).toContain('name="theme-color"')
    expect(indexHtml).toContain('name="mobile-web-app-capable"')
    expect(indexHtml).toContain('name="apple-mobile-web-app-capable"')
    expect(indexHtml).toContain('rel="apple-touch-icon" href="/apple-touch-icon.png"')
  })

  it('declares a standalone manifest for /m with valid 192 and 512 PNG icons', () => {
    expect(manifest.name).toContain('人生管家')
    expect(manifest.short_name).toBe('人生管家')
    expect(manifest.start_url).toBe('/m')
    expect(manifest.scope).toBe('/')
    expect(manifest.display).toBe('standalone')

    for (const size of ['192x192', '512x512']) {
      const anyIcon = manifest.icons.find(
        (icon) => icon.sizes === size && (icon.purpose ?? 'any') === 'any',
      )
      const maskableIcon = manifest.icons.find(
        (icon) => icon.sizes === size && icon.purpose === 'maskable',
      )
      expect(anyIcon?.type).toBe('image/png')
      expect(maskableIcon?.type).toBe('image/png')
      expect(pngSize(anyIcon!.src)).toBe(size)
      expect(pngSize(maskableIcon!.src)).toBe(size)
    }
    expect(pngSize('/apple-touch-icon.png')).toBe('180x180')
  })

  it('registers a fetch-handling service worker in production and serves PWA files uncached', () => {
    expect(sw).toContain("addEventListener('fetch'")
    expect(sw).toContain('respondWith')
    expect(sw).toContain("url.pathname.startsWith('/api/')")
    expect(mainTsx).toContain("navigator.serviceWorker.register('/sw.js')")
    expect(mainTsx).toContain('import.meta.env.PROD')
    expect(nginxConf).toContain('location = /manifest.webmanifest')
    expect(nginxConf).toContain('application/manifest+json')
    expect(nginxConf).toContain('location = /sw.js')
    expect(existsSync(resolve(root, 'public/sw.js'))).toBe(true)
  })
})
