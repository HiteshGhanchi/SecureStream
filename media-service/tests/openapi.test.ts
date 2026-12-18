// The published OpenAPI document matches the code (F13): the committed file is current, and every
// route the routers register is in the spec and the other way round.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Router } from 'express'
import { describe, expect, it } from 'vitest'
import { MOUNTS } from '../src/mounts.js'
import { operationKeys, render } from '../src/openapi.js'
import { playbackRoutes } from '../src/playback.js'
import { recipientRoutes, sharingRoutes } from '../src/sharing.js'
import { usageRoutes } from '../src/usage.js'
import { videoRoutes } from '../src/videos/routes.js'

const SPEC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../openapi.json')

// The routers only close over their dependencies while building, so stand-ins are enough here.
const anything: never = new Proxy({}, { get: () => 1 }) as never

interface Layer {
  route?: { path: string; methods: Record<string, boolean> }
}

function routesOf(router: Router, mount: string): string[] {
  const keys: string[] = []
  for (const layer of (router as unknown as { stack: Layer[] }).stack) {
    if (!layer.route) continue
    for (const method of Object.keys(layer.route.methods)) {
      const full = `${mount}${layer.route.path}`.replace(/:([A-Za-z]+)/g, '{$1}').replace(/\/+$/, '')
      keys.push(`${method.toUpperCase()} ${full}`)
    }
  }
  return keys
}

describe('OpenAPI document', () => {
  it('is the committed openapi.json', () => {
    expect(readFileSync(SPEC, 'utf8'), 'out of date: run `npm run openapi` in media-service/').toBe(render())
  })

  it('lists exactly the routes the code registers', () => {
    const deps = { db: anything, storage: anything, config: anything, tokens: anything, mailer: anything }
    const registered = [
      'GET /health',
      'GET /ready',
      ...routesOf(playbackRoutes(deps), MOUNTS.playback),
      ...routesOf(recipientRoutes(deps), MOUNTS.share),
      ...routesOf(videoRoutes(anything, anything, anything), MOUNTS.videos),
      ...routesOf(sharingRoutes(deps), MOUNTS.videos),
      ...routesOf(usageRoutes(anything, anything), MOUNTS.usage),
    ].sort()
    expect(operationKeys()).toEqual(registered)
  })

  it('describes request bodies from the validation schemas', () => {
    const spec = JSON.parse(render()) as { paths: Record<string, Record<string, { requestBody?: unknown }>> }
    const create = spec.paths['/api/media/videos/uploads']?.['post']?.requestBody as {
      content: { 'application/json': { schema: { required: string[] } } }
    }
    expect(create.content['application/json'].schema.required).toEqual(['filename', 'contentType', 'sizeBytes'])
  })
})
