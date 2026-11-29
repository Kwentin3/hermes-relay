import assert from 'node:assert/strict'
import test from 'node:test'

import {
  __daemonTransportExitCodeForTests as daemonTransportExitCode,
  __daemonTransportOptionsForTests as daemonTransportOptions
} from '../src/commands/daemon.js'
import { RelayTransport } from '../src/transport/RelayTransport.js'

type Event = { data: string } | { code: number; reason: string } | undefined

class FakeWebSocket {
  readyState = 0
  sent: string[] = []
  private listeners = new Map<string, Array<(event: Event) => void>>()

  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  send(data: string): void { this.sent.push(data) }
  close(): void { this.readyState = 3 }
  open(): void { this.readyState = 1; this.emit('open', undefined) }
  auth(type: 'auth.ok' | 'auth.fail', reason = 'session expired'): void {
    this.emit('message', { data: JSON.stringify({ channel: 'system', type,
      payload: type === 'auth.ok' ? { session_token: 'fixture-token' } : { reason } }) })
  }
  drop(code: number, reason: string): void { this.readyState = 3; this.emit('close', { code, reason }) }
  private emit(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

function fixture(reconnectGate?: () => boolean, options: { attachTui?: boolean } = daemonTransportOptions) {
  const socket = new FakeWebSocket()
  let opened = false
  let resolveNext!: (socket: FakeWebSocket) => void
  const nextSocket = new Promise<FakeWebSocket>(resolve => { resolveNext = resolve })
  const relay = new RelayTransport({ url: 'ws://relay.example.test:8767', sessionToken: 'fixture-token',
    ...options, autoReconnect: true, emitWorkspaceEnvelope: false, reconnectGate, wsFactory: () => {
      if (!opened) { opened = true; return socket }
      const next = new FakeWebSocket(); resolveNext(next); return next
    } })
  return { socket, relay, nextSocket }
}

for (const [name, options, attaches] of [
  ['interactive default', {}, true],
  ['native daemon', daemonTransportOptions, false]
] as const) {
  test(`${name} preserves its TUI policy across auth/re-auth and desktop status`, { timeout: 5_000 }, async t => {
    const { socket, relay, nextSocket } = fixture(undefined, options)
    t.after(() => relay.kill())
    const check = (ws: FakeWebSocket) => {
      const frames = ws.sent.map(raw => JSON.parse(raw) as { channel: string; type: string })
      assert.equal(frames.some(frame => frame.type === 'tui.attach'), attaches)
      relay.sendChannel('desktop', 'desktop.status', { advertised_tools: [] })
      assert.equal(JSON.parse(ws.sent.at(-1)!).type, 'desktop.status')
    }
    relay.start(); socket.open(); socket.auth('auth.ok')
    assert.equal((await relay.whenAuthResolved()).ok, true)
    check(socket)
    socket.drop(1006, 'synthetic server restart')
    const replacement = await Promise.race([nextSocket, new Promise<never>((_, reject) => {
      const deadline = setTimeout(() => reject(new Error('reconnect deadline')), 3_000)
      t.after(() => clearTimeout(deadline))
    })])
    replacement.open(); replacement.auth('auth.ok')
    assert.equal(relay.getState(), 'connected')
    check(replacement)
  })
}

test('daemon reserves exit 78 for the transport native terminal auth state', async t => {
  const { socket, relay } = fixture()
  t.after(() => relay.kill())
  assert.equal(daemonTransportExitCode(relay), 1)
  relay.start()
  socket.open()
  socket.auth('auth.fail')
  assert.deepEqual(await relay.whenAuthResolved(), { ok: false, reason: 'session expired' })
  assert.equal(relay.hasTerminalAuthFailure(), true)
  assert.equal(daemonTransportExitCode(relay), 78)
})

test('socket failure with an auth-looking reason keeps the ordinary daemon exit', async t => {
  const { socket, relay } = fixture()
  t.after(() => relay.kill())
  relay.start()
  socket.open()
  socket.drop(-1, 'session expired')
  assert.equal((await relay.whenAuthResolved()).ok, false)
  assert.equal(relay.hasTerminalAuthFailure(), false)
  assert.equal(daemonTransportExitCode(relay), 1)
})

test('an authenticated transport policy stop keeps the ordinary daemon exit', async t => {
  const { socket, relay } = fixture(() => false)
  t.after(() => relay.kill())
  relay.start()
  socket.open()
  socket.auth('auth.ok')
  assert.equal((await relay.whenAuthResolved()).ok, true)
  socket.drop(-1, 'reconnect gate rejected')
  assert.equal(relay.getState(), 'idle')
  assert.equal(relay.hasTerminalAuthFailure(), false)
  assert.equal(daemonTransportExitCode(relay), 1)
})

test('a native broker network failure keeps the ordinary daemon exit', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    value: class { constructor() { throw new Error('synthetic broker network unavailable') } },
  })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'WebSocket', descriptor)
    else Reflect.deleteProperty(globalThis, 'WebSocket')
  })
  const relay = new RelayTransport({
    url: 'wss://inner.example.test', sessionToken: 'fixture-token', autoReconnect: true,
    broker: { url: 'wss://broker.example.test', hostId: 'fixture-host', credentialKind: 'route',
      token: 'fixture-route', innerUrl: 'wss://inner.example.test', innerPinSha256: 'fixture-pin',
      innerCertificateDerBase64: 'fixture-certificate' },
  })
  t.after(() => relay.kill())
  relay.start()
  const outcome = await relay.whenAuthResolved()
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok ? null : outcome.reason, 'synthetic broker network unavailable')
  assert.equal(relay.hasTerminalAuthFailure(), false)
  assert.equal(daemonTransportExitCode(relay), 1)
})
