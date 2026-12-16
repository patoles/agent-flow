import { describe, it, before, after } from 'node:test'
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

import type { Relay } from './relay'

// The relay reads ~/.claude at load time: point HOME at a scratch dir first
// so the test never touches the real discovery or projects folders.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-relay-home-'))
process.env.HOME = home
process.env.USERPROFILE = home
const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-relay-ws-')))

// relay.ts pulls in hook-server.ts, which imports `vscode`; use the relay build's shim.
function requireWithVscodeShim<T>(id: string): T {
  const shim = path.resolve(__dirname, 'vscode-shim.js')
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

type Message = { type: string; [key: string]: any }

/** An SSE client: hands the relay fake req/res objects and collects what it writes. */
function connect(relay: Relay): Message[] {
  const messages: Message[] = []
  const req = new EventEmitter() as unknown as http.IncomingMessage
  const res = {
    writeHead: () => res,
    write: (chunk: string) => {
      messages.push(JSON.parse(chunk.replace(/^data: /, '').trim()))
      return true
    },
  } as unknown as http.ServerResponse
  relay.handleSSE(req, res)
  return messages
}

const hook = (session: string, hookEvent: string) => ({
  session_id: session,
  hook_event_name: hookEvent,
  tool_name: 'Read',
  tool_input: { file_path: '/tmp/a.ts' },
  tool_response: 'ok',
})

// Compact view of what a client received
const seen = (messages: Message[]) => messages.map(m => {
  if (m.type === 'agent-event') return `${m.event.type}:${m.event.sessionId}`
  if (m.type === 'session-started') return `session-started:${m.session.id}`
  if (m.type === 'session-ended' || m.type === 'session-updated') return `${m.type}:${m.sessionId}`
  return m.type
})

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 50))
  }
}

describe('relay: sessions that only reach it through hooks', () => {
  let relay: Relay
  let port: number

  before(async () => {
    const { createRelay } = requireWithVscodeShim<typeof import('./relay')>('./relay')
    relay = await createRelay({ workspace, runtime: 'claude' })
    const discoveryDir = path.join(home, '.claude', 'agent-flow')
    const [file] = fs.readdirSync(discoveryDir)
    port = JSON.parse(fs.readFileSync(path.join(discoveryDir, file), 'utf-8')).port
  })

  after(() => {
    relay.dispose()
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  it('opens a tab for a made-up session and ends it on SessionEnd', async () => {
    const client = connect(relay)
    await post(port, hook('made-up-1', 'PreToolUse'))
    await post(port, hook('made-up-1', 'PostToolUse'))
    await post(port, hook('made-up-1', 'SessionEnd'))
    assert.deepEqual(seen(client), [
      'session-started:made-up-1',
      'agent_spawn:made-up-1',
      'tool_call_start:made-up-1',
      'tool_call_end:made-up-1',
      'agent_complete:made-up-1',
      'session-ended:made-up-1',
    ])
    assert.equal(client[0].session.label, 'Session made-up-')
  })

  it('lists the session and replays its events for a client that connects later', async () => {
    await post(port, hook('made-up-2', 'PreToolUse'))
    const late = connect(relay)
    const list = late.find(m => m.type === 'session-list')
    assert.ok(list, 'no session-list sent')
    assert.equal(list.sessions.filter((s: { id: string }) => s.id === 'made-up-2').length, 1)
    const batch = late.find(m => m.type === 'agent-event-batch')
    assert.ok(batch, 'no events replayed')
    assert.deepEqual(batch.events.map((e: { type: string }) => e.type), ['agent_spawn', 'tool_call_start'])
  })

  it('hands the session to the transcript watcher with no second tab', async () => {
    const sessionId = '0f6c1e2a-hook-first-session'
    const client = connect(relay)
    await post(port, hook(sessionId, 'PreToolUse'))

    // Its transcript shows up: the relay's scan picks it up within a second
    const projectDir = path.join(home, '.claude', 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'))
    fs.mkdirSync(projectDir, { recursive: true })
    fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix login' } }) + '\n')
    await waitFor(() => client.some(m => m.type === 'session-updated'))

    const updated = client.find(m => m.type === 'session-updated')
    assert.equal(updated?.label, 'Fix login')
    const later = connect(relay)
    const list = later.find(m => m.type === 'session-list')
    assert.deepEqual(list?.sessions.filter((s: { id: string }) => s.id === sessionId).map((s: { label: string }) => s.label), ['Fix login'])
  })
})
