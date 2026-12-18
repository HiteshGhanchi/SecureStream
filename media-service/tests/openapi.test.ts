// The published OpenAPI document matches the code (F13): the committed file is current, and every
// route the routers register is in the spec and the other way round.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { operationKeys, render } from '../src/openapi.js'
import { buildApp } from './helpers.js'

const SPEC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../openapi.json')

interface Layer {
  route?: { path: string; methods: Record<string, boolean> }
  handle?: { stack?: Layer[] }
}

const toKeys = (mount: string, layers: Layer[]): string[] =>
  layers.flatMap((layer) =>
    layer.route
      ? Object.keys(layer.route.methods).map((method) => {
          const full = `${mount}${layer.route!.path}`.replace(/:([A-Za-z0-9_]+)/g, '{$1}').replace(/\/+$/, '')
          return `${method.toUpperCase()} ${full}`
        })
      : [],
  )

/** Every route of the real app: the ones on the app itself, and those of each mounted router. */
function registeredRoutes(): string[] {
  const app = buildApp()
  const own = toKeys('', (app as unknown as { router: { stack: Layer[] } }).router.stack)
  const mounted = app.locals['mounts'] as { path: string; handlers: { stack?: Layer[] }[] }[]
  const nested = mounted.flatMap(({ path, handlers }) => handlers.flatMap((h) => (h.stack ? toKeys(path, h.stack) : [])))
  return [...own, ...nested].sort()
}

describe('OpenAPI document', () => {
  it('is the committed openapi.json', () => {
    expect(readFileSync(SPEC, 'utf8'), 'out of date: run `npm run openapi` in media-service/').toBe(render())
  })

  it('lists exactly the routes the real app registers', () => {
    expect(operationKeys()).toEqual(registeredRoutes())
  })

  it('describes request bodies from the validation schemas', () => {
    const spec = JSON.parse(render()) as { paths: Record<string, Record<string, { requestBody?: unknown }>> }
    const create = spec.paths['/api/media/videos/uploads']?.['post']?.requestBody as {
      content: { 'application/json': { schema: { required: string[] } } }
    }
    expect(create.content['application/json'].schema.required).toEqual(['filename', 'contentType', 'sizeBytes'])
  })
})
