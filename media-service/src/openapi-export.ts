// Writes the OpenAPI document: `npm run openapi` (see openapi.ts).
import { writeFileSync } from 'node:fs'
import { render } from './openapi.js'

const path = process.argv[2] ?? 'openapi.json'
writeFileSync(path, render())
console.log(`wrote ${path}`)
