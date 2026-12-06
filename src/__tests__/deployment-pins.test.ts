import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const EXPECTED = {
  'cycles-server': '0.1.25.62',
  'cycles-server-admin': '0.1.25.58',
  'cycles-server-events': '0.1.25.33',
} as const

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf8')
}

describe('published server deployment pins', () => {
  it('pins the patch dashboard image in production Compose and the README example', () => {
    for (const file of ['docker-compose.prod.yml', 'README.md']) {
      expect(source(file)).toContain('ghcr.io/runcycles/cycles-dashboard:0.1.25.88')
      expect(source(file)).not.toMatch(/ghcr\.io\/runcycles\/cycles-dashboard:(?:latest|main)\b/)
    }
    expect(JSON.parse(source('package.json')).version).toBe('0.1.25.88')
    expect(JSON.parse(source('package-lock.json')).version).toBe('0.1.25.88')
  })

  it.each(['docker-compose.yml', 'docker-compose.prod.yml', 'README.md'])(
    '%s uses the reviewed exact server fleet',
    (file) => {
      const text = source(file)
      for (const [image, version] of Object.entries(EXPECTED)) {
        expect(text).toContain(`ghcr.io/runcycles/${image}:${version}`)
        expect(text).not.toMatch(new RegExp(`ghcr\\.io/runcycles/${image}:(?:latest|main)\\b`))
      }
    },
  )

  it('documents the rollout-sensitive events upgrade and ordered fleet rollout', () => {
    const operations = source('OPERATIONS.md')
    expect(operations).toContain('runtime `0.1.25.62`, admin `0.1.25.58`')
    expect(operations).toContain('`evidence:processing`')
    const readers = operations.indexOf('up -d --wait --no-deps cycles-server cycles-events')
    const stopAdmin = operations.indexOf('stop cycles-admin', readers)
    const backup = operations.indexOf('redis-cli --rdb', stopAdmin)
    const startAdmin = operations.indexOf('up -d --wait --no-deps cycles-admin', backup)
    expect(readers).toBeGreaterThan(-1)
    expect(stopAdmin).toBeGreaterThan(readers)
    expect(backup).toBeGreaterThan(stopAdmin)
    expect(startAdmin).toBeGreaterThan(backup)
  })

  it('upgrades events before admin and runtime from the 0.1.25.87 bundle', () => {
    const operations = source('OPERATIONS.md')
    const start = operations.indexOf('### From the 0.1.25.87 bundle')
    const end = operations.indexOf('### From a bundle with admin before 0.1.25.56', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const section = operations.slice(start, end)
    const events = section.indexOf('up -d --wait --no-deps cycles-events')
    const rest = section.indexOf('up -d --wait --no-deps cycles-admin cycles-server')
    expect(events).toBeGreaterThan(-1)
    expect(rest).toBeGreaterThan(events)
    expect(section).toContain('rolling-back-tenant-ordered-dispatch')
    const checks = operations.indexOf('### Before starting the new events worker')
    expect(checks).toBeGreaterThan(-1)
    expect(checks).toBeLessThan(start)
  })

  it.each(['docker-compose.prod.yml', 'README.md'])(
    '%s passes the same retention settings to every service that writes events',
    (file) => {
      const text = source(file)
      for (const name of ['cycles-server', 'cycles-events', 'cycles-admin']) {
        const header = new RegExp(String.raw`\r?\n  ${name}:\r?\n`).exec(text)
        expect(header).not.toBeNull()
        const rest = text.slice(header!.index + header![0].length)
        const next = rest.search(/\r?\n  [a-z-]+:\r?\n/)
        const block = next === -1 ? rest : rest.slice(0, next)
        // Whole-line matches, so a commented-out mapping does not count.
        expect(block).toMatch(/^ {6}EVENT_TTL_DAYS: \$\{EVENT_TTL_DAYS:-90\}\r?$/m)
        expect(block).toMatch(/^ {6}DELIVERY_TTL_DAYS: \$\{DELIVERY_TTL_DAYS:-14\}\r?$/m)
      }
    },
  )

  it('keeps webhook-secret and private-network escape hatches development-only', () => {
    const development = source('docker-compose.yml')
    const production = source('docker-compose.prod.yml')

    expect(development.match(/WEBHOOK_SECRET_ALLOW_PLAINTEXT: \$\{WEBHOOK_SECRET_ALLOW_PLAINTEXT:-true\}/g)).toHaveLength(2)
    expect(development).toContain(
      'WEBHOOK_URL_GUARD_ALLOW_PRIVATE_NETWORKS: ${WEBHOOK_URL_GUARD_ALLOW_PRIVATE_NETWORKS:-true}',
    )
    expect(production.match(/WEBHOOK_SECRET_ALLOW_PLAINTEXT: "false"/g)).toHaveLength(2)
    expect(production.match(/WEBHOOK_SECRET_ENCRYPTION_KEY: \$\{WEBHOOK_SECRET_ENCRYPTION_KEY:\?/g)).toHaveLength(2)
    expect(production).not.toContain('WEBHOOK_URL_GUARD_ALLOW_PRIVATE_NETWORKS')
    expect(production).not.toContain('WEBHOOK_SECRET_ENCRYPTION_REQUIRED')
  })
})
