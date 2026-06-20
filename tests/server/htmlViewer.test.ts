import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildApp } from '../../server/routes'

let root: string
let app: Awaited<ReturnType<typeof buildApp>>

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'cv-html-viewer-'))
  await writeFile(path.join(root, 'chapter.md'), '# Chapter\nText')
  app = await buildApp({ explicitRoot: root, configFile: path.join(root, '.cv.json') })
})

afterEach(async () => {
  await app.close()
  await rm(root, { recursive: true, force: true })
})

describe('html viewer routes', () => {
  it('lists and reads HTML without adding chapters', async () => {
    await mkdir(path.join(root, 'pages'))
    await writeFile(path.join(root, 'pages', 'demo.html'), '<!doctype html><title>Demo</title><h1>Hello HTML</h1>')

    const files = await app.inject({ method: 'GET', url: '/api/html-files' })
    expect(files.statusCode).toBe(200)
    expect(files.json()).toContainEqual({ path: 'pages/demo.html', name: 'demo.html' })

    const html = await app.inject({ method: 'GET', url: '/api/html-file?path=' + encodeURIComponent('pages/demo.html') })
    expect(html.statusCode).toBe(200)
    expect(html.json().content).toContain('Hello HTML')

    const chapters = (await app.inject({ method: 'GET', url: '/api/chapters' })).json()
    expect(chapters.some((c: { path: string }) => c.path === 'pages/demo.html')).toBe(false)
  })

  it('rejects traversal and non-HTML files', async () => {
    const traversal = await app.inject({ method: 'GET', url: '/api/html-file?path=' + encodeURIComponent('../x.html') })
    expect(traversal.statusCode).toBe(403)

    const nonHtml = await app.inject({ method: 'GET', url: '/api/html-file?path=' + encodeURIComponent('chapter.md') })
    expect(nonHtml.statusCode).toBe(400)
  })

  it('generates HTML preview for a chapter without writing an HTML file', async () => {
    const chapters = (await app.inject({ method: 'GET', url: '/api/chapters' })).json()
    const preview = await app.inject({ method: 'GET', url: `/api/chapters/${chapters[0].id}/html-preview` })
    expect(preview.statusCode).toBe(200)
    expect(preview.json().title).toBe('Chapter')
    expect(preview.json().content).toContain('<!doctype html>')
    expect(preview.json().content).toContain('class="reader-page"')
    expect(preview.json().content).not.toContain('<nav class="toc">')
    expect(preview.json().content.match(/<h1/g)).toHaveLength(1)
    expect(preview.json().content).toContain('Chapter')

    const files = await app.inject({ method: 'GET', url: '/api/html-files' })
    expect(files.json()).toEqual([])
  })
})
