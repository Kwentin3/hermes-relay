import assert from 'node:assert/strict'
import test from 'node:test'

import { __daemonTransportExitCodeForTests as daemonTransportExitCode } from '../src/commands/daemon.js'
import { RelayTransport } from '../src/transport/RelayTransport.js'

type Event = { data: string } | { code: number; reason: string } | undefined

class FakeWebSocket {
  readyState = 0
  private listeners = new Map<string, Array<(event: Event) => void>>()

  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  send(_data: string): void {}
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

function fixture(reconnectGate?: () => boolean) {
  const socket = new FakeWebSocket()
  const relay = new RelayTransport({ url: 'ws://relay.example.test:8767', sessionToken: 'fixture-token',
    autoReconnect: true, emitWorkspaceEnvelope: false, reconnectGate, wsFactory: () => socket })
  return { socket, relay }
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
