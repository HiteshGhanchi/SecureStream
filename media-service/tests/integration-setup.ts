// Applies the Prisma migrations to the test database once, the same way deployments do.
import { execFileSync } from 'node:child_process'

export const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@localhost:5433/mediastream_test'

export default function setup(): void {
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    stdio: 'inherit',
  })
}
