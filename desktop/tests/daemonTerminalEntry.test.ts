import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const fixture = fileURLToPath(new URL('./fixtures/daemonTerminalFixture.ts', import.meta.url))

for (const [scenario, expected] of [
  ['initial-auth-failure', 78],
  ['reconnect-auth-failure', 78],
  ['reconnect-success', 143],
  ['socket-failure', 1],
  ['signal-int', 130],
  ['signal-term', 143],
] as const) {
  test(`normal CLI daemon entry: ${scenario} exits ${expected} and preserves stopped evidence`, async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-daemon-terminal-'))
    t.after(() => fs.rm(home, { recursive: true, force: true }))
    const result = spawnSync(process.execPath, ['--import', 'tsx', fixture, scenario, home], {
      encoding: 'utf8', timeout: 15_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, expected, result.stdout + result.stderr)
    if (scenario === 'signal-int' || scenario === 'signal-term' || scenario === 'reconnect-success') {
      assert.match(result.stderr, /"event":"shutdown"/)
      assert.doesNotMatch(result.stderr, /"event":"transport_exited"/)
      if (scenario === 'reconnect-success') {
        assert.match(result.stderr, /"event":"reconnecting"/)
        assert.match(result.stderr, /"event":"reconnected"/)
        assert.doesNotMatch(result.stderr, /"event":"auth_failed"/)
      }
      await assert.rejects(fs.stat(path.join(home, '.hermes', 'daemon-status.json')), { code: 'ENOENT' })
      return
    }
    const status = JSON.parse(await fs.readFile(path.join(home, '.hermes', 'daemon-status.json'), 'utf8'))
    assert.equal(status.state, 'stopped')
    assert.match(status.last_error, /session expired/)
    assert.equal(status.reconnect_attempt, null)
    assert.equal(status.retry_at, null)
    const audit = await fs.readFile(path.join(home, '.hermes', 'desktop-audit.jsonl'), 'utf8')
    assert.match(audit, /session expired/)
    if (scenario === 'reconnect-auth-failure') {
      assert.match(result.stderr, /"event":"authed"/)
      assert.match(result.stderr, /"event":"reconnecting"/)
      assert.match(result.stderr, /"event":"transport_exited"/)
    }
  })
}
