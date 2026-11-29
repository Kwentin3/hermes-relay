import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'

const [scenario, fixtureHome] = process.argv.slice(2)
if (!scenario || !fixtureHome) throw new Error('scenario and disposable home required')
// The parent owns the deadline. This child must stay alive through reconnect
// using the daemon's own handles, even when the synthetic socket has none.
// Only this disposable child sees the fixture home; never consult a saved pairing.
os.homedir = () => fixtureHome
syncBuiltinESMExports()

type Event = { data: string } | { code: number; reason: string } | undefined
let connections = 0
const initialSignalListeners = { SIGINT: process.listenerCount('SIGINT'), SIGTERM: process.listenerCount('SIGTERM') }

class FakeWebSocket {
  readyState = 0
  private listeners = new Map<string, Array<(event: Event) => void>>()
  private connection = ++connections

  constructor() {
    queueMicrotask(() => { this.readyState = 1; this.emit('open', undefined) })
  }
  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }
  send(data: string): void {
    const envelope = JSON.parse(data) as { channel: string; type: string }
    if (envelope.channel !== 'system' || envelope.type !== 'auth') return
    queueMicrotask(() => {
      if (scenario === 'socket-failure') {
        this.drop(-1, 'session expired')
      } else if (scenario === 'initial-auth-failure' || (this.connection > 1 && scenario !== 'reconnect-success')) {
        this.message('auth.fail', { reason: 'session expired' })
      } else {
        this.message('auth.ok', { session_token: 'fixture-token' })
        if (scenario === 'signal-int' || scenario === 'signal-term' || (scenario === 'reconnect-success' && this.connection > 1)) {
          const signal = scenario === 'signal-int' ? 'SIGINT' : 'SIGTERM'
          const deliverWhenReady = () => {
            if (process.listenerCount(signal) > initialSignalListeners[signal]) process.emit(signal)
            else setTimeout(deliverWhenReady, 10)
          }
          deliverWhenReady()
        } else {
          setTimeout(() => this.drop(1006, 'network interruption'), 100)
        }
      }
    })
  }
  close(): void { this.readyState = 3 }
  private drop(code: number, reason: string): void {
    this.readyState = 3
    this.emit('close', { code, reason })
  }
  private message(type: string, payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify({ channel: 'system', type, payload }) })
  }
  private emit(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true })
const { main } = await import('../../src/cli.js')
main([process.execPath, 'hermes-relay', 'daemon', '--remote',
  'ws://127.0.0.1:8767', '--token', 'fixture-token', '--no-voice', '--log-json'])
  .then(code => process.exit(code))
