import { describe, it, before, after, beforeEach } from 'node:test'
import * as assert from 'node:assert/strict'
import * as http from 'node:http'
import * as path from 'node:path'
import Module from 'node:module'

import type { HookServer as HookServerType } from '../src/hook-server'
import type { AgentEvent, ExtensionToWebviewMessage } from '../src/protocol'
import { HookSessionTracker, routeHookEvent } from '../src/hook-sessions'

// hook-server.ts imports `vscode`; point it at the shim the relay build uses.
function requireWithVscodeShim<T>(id: string): T {
  const shim = path.resolve(__dirname, '../../scripts/vscode-shim.js')
  const M = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string }
  const original = M._resolveFilename
  M._resolveFilename = function (request: string, ...rest: unknown[]) {
    return request === 'vscode' ? shim : original.call(this, request, ...rest)
  }
  try {
    return require(id) as T
  } finally {
    M._resolveFilename = original
  }
}

function post(port: number, body: Record<string, unknown>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

const event = (sessionId: string, type: AgentEvent['type'], payload: Record<string, unknown> = {}): AgentEvent =>
  ({ time: 0, type, payload, sessionId })
const sessionEnd = (sessionId: string) => event(sessionId, 'agent_complete', { name: 'orchestrator', sessionEnd: true })

describe('HookSessionTracker', () => {
  it('starts a session on its first event, once', () => {
    const tracker = new HookSessionTracker()
    assert.equal(tracker.record(event('abcdef1234567890', 'agent_spawn', { name: 'orchestrator' })), 'started')
    assert.equal(tracker.record(event('abcdef1234567890', 'tool_call_start')), null)
    assert.equal(tracker.record(event('abcdef1234567890', 'tool_call_end')), null)
    const [session] = tracker.getActiveSessions()
    assert.equal(session.id, 'abcdef1234567890')
    assert.equal(session.label, 'Session abcdef12')
    assert.equal(session.status, 'active')
  })

  it('ends a session on SessionEnd and starts it again if it resumes', () => {
    const tracker = new HookSessionTracker()
    tracker.record(event('s1', 'tool_call_start'))
    assert.equal(tracker.record(sessionEnd('s1')), 'ended')
    assert.equal(tracker.get('s1')?.status, 'completed')
    assert.equal(tracker.record(sessionEnd('s1')), null)
    assert.equal(tracker.record(event('s1', 'tool_call_start')), 'started')
    assert.equal(tracker.get('s1')?.status, 'active')
  })

  it('ignores a SessionEnd for a session it never saw, and events with no session', () => {
    const tracker = new HookSessionTracker()
    assert.equal(tracker.record(sessionEnd('ghost')), null)
    assert.equal(tracker.record({ time: 0, type: 'tool_call_start', payload: {} }), null)
    assert.deepEqual(tracker.getActiveSessions(), [])
  })

  it('replays an orchestrator spawn per session and forgets released sessions', () => {
    const tracker = new HookSessionTracker()
    tracker.record(event('s1', 'tool_call_start'))
    tracker.record(event('s2', 'tool_call_start'))
    assert.deepEqual(tracker.replayEvents(['s2']), [
      { time: 0, type: 'agent_spawn', payload: { name: 'orchestrator', isMain: true, task: 'Session s2' }, sessionId: 's2' },
    ])
    assert.equal(tracker.release('s1'), true)
    assert.equal(tracker.release('s1'), false)
    assert.deepEqual(tracker.getActiveSessions().map(s => s.id), ['s2'])
    assert.deepEqual(tracker.replayEvents().map(e => e.sessionId), ['s2'])
  })
})

describe('routeHookEvent with a real HookServer', () => {
  let server: HookServerType
  let port: number
  let tracker: HookSessionTracker
  let messages: ExtensionToWebviewMessage[]
  let panelReady: boolean
  const watched = new Set<string>()
  const watcher = {
    isActive: () => watched.size > 0,
    isSessionActive: (id: string) => watched.has(id),
  }
  const panel = {
    sendEvent: (e: AgentEvent) => { messages.push({ type: 'agent-event', event: e }) },
    postMessage: (m: ExtensionToWebviewMessage) => { messages.push(m) },
  }
  const hook = (session: string, hookEvent: string, extra: Record<string, unknown> = {}) => ({
    session_id: session,
    hook_event_name: hookEvent,
    tool_name: 'Read',
    tool_input: { file_path: '/tmp/a.ts' },
    tool_response: 'ok',
    ...extra,
  })
  // Compact view of what the panel received: lifecycle messages and event types
  const seen = () => messages.map(m => {
    if (m.type === 'agent-event') return `${m.event.type}:${m.event.sessionId}`
    if (m.type === 'session-started') return `session-started:${m.session.id}`
    if (m.type === 'session-ended') return `session-ended:${m.sessionId}`
    return m.type
  })

  before(async () => {
    const { HookServer } = requireWithVscodeShim<typeof import('../src/hook-server')>('../src/hook-server')
    server = new HookServer()
    server.onEvent(e => routeHookEvent(e, watcher, tracker, panelReady ? panel : undefined))
    port = await server.start()
  })

  after(() => server.dispose())

  beforeEach(() => {
    tracker = new HookSessionTracker()
    messages = []
    panelReady = true
    watched.clear()
  })

  it('opens a tab for a session that only reaches us through hooks', async () => {
    await post(port, hook('made-up-1', 'PreToolUse'))
    await post(port, hook('made-up-1', 'PostToolUse'))
    await post(port, hook('made-up-1', 'PreToolUse'))
    assert.deepEqual(seen(), [
      'session-started:made-up-1',
      'agent_spawn:made-up-1',
      'tool_call_start:made-up-1',
      'tool_call_end:made-up-1',
      'tool_call_start:made-up-1',
    ])
    const started = messages[0]
    assert.ok(started.type === 'session-started')
    assert.equal(started.session.label, 'Session made-up-')
  })

  it('ends the tab on SessionEnd and keeps Stop from completing the orchestrator', async () => {
    await post(port, hook('made-up-2', 'SessionStart'))
    await post(port, hook('made-up-2', 'Stop'))
    await post(port, hook('made-up-2', 'SessionEnd'))
    assert.deepEqual(seen(), [
      'session-started:made-up-2',
      'agent_spawn:made-up-2',
      'agent_idle:made-up-2',
      'agent_complete:made-up-2',
      'session-ended:made-up-2',
    ])
    assert.equal(tracker.get('made-up-2')?.status, 'completed')
  })

  it('tracks hook-only sessions while no panel is ready, for the next session list', async () => {
    panelReady = false
    await post(port, hook('made-up-3', 'PreToolUse'))
    assert.deepEqual(messages, [])
    assert.deepEqual(tracker.getActiveSessions().map(s => s.id), ['made-up-3'])
    assert.deepEqual(tracker.replayEvents(['made-up-3']).map(e => e.type), ['agent_spawn'])
  })

  it('leaves sessions the watcher owns to the watcher, with no tab of their own', async () => {
    watched.add('watched-1')
    await post(port, hook('watched-1', 'PreToolUse'))
    await post(port, hook('watched-1', 'SubagentStop', { agent_id: 'agent-abcdef', agent_type: 'general-purpose' }))
    await post(port, hook('watched-1', 'Stop'))
    // Same filtering as before hook-only sessions existed: the hook's own
    // agent_complete for the subagent is dropped, orchestrator events pass
    assert.deepEqual(seen(), [
      'agent_spawn:watched-1',
      'tool_call_start:watched-1',
      'subagent_return:watched-1',
      'agent_idle:watched-1',
    ])
    assert.equal(tracker.has('watched-1'), false)
  })

  it('stops opening tabs once the watcher takes over a hook-only session', async () => {
    await post(port, hook('made-up-4', 'PreToolUse'))
    // The watcher found the transcript: claude-runtime releases the session
    watched.add('made-up-4')
    assert.equal(tracker.release('made-up-4'), true)
    await post(port, hook('made-up-4', 'PostToolUse'))
    await post(port, hook('made-up-4', 'SessionEnd'))
    // No second tab, and the watcher, not the hooks, ends the session
    assert.deepEqual(seen(), [
      'session-started:made-up-4',
      'agent_spawn:made-up-4',
      'tool_call_start:made-up-4',
      'tool_call_end:made-up-4',
      'agent_complete:made-up-4',
    ])
    assert.deepEqual(tracker.getActiveSessions(), [])
  })
})
