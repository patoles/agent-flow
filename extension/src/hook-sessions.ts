/**
 * Routing for Claude Code hook events, and the sessions that reach Agent Flow
 * only through hooks.
 *
 * A session normally gets its tab when the session watcher finds its
 * transcript. Hook events for a session the watcher does not own (its
 * transcript was not found, or there is none, e.g. a made-up session_id)
 * used to be forwarded with no session lifecycle, so the webview buffered
 * them under an id it never showed. HookSessionTracker gives those sessions
 * their own lifecycle: a tab on the first event, an end on SessionEnd, a
 * place in the session list on panel reopen, and a hand-over once the
 * watcher picks the session up.
 *
 * No vscode import here, so the standalone relay can use the tracker too.
 */

import type { AgentEvent, ExtensionToWebviewMessage, SessionInfo } from './protocol'
import type { AgentSessionWatcher } from './session-runtime'
import { ORCHESTRATOR_NAME, SESSION_ID_DISPLAY } from './constants'

/** Events the session watcher already owns end-to-end via the transcript parser.
 *  Letting hooks re-emit these would create duplicate nodes with divergent names
 *  (hook = agent_type-id, transcript = description). */
const SUBAGENT_LIFECYCLE_EVENTS = new Set<AgentEvent['type']>([
  'agent_spawn', 'subagent_dispatch', 'subagent_return', 'agent_complete',
])

/** Convert orchestrator agent_complete to agent_idle unless it's a session end.
 *  Prevents premature "completed" state during long API calls. */
export function filterOrchestratorCompletion(event: AgentEvent): AgentEvent | null {
  if (event.type !== 'agent_complete') return event
  const agentName = event.payload?.agent ?? event.payload?.name
  const isOrchestrator = agentName === ORCHESTRATOR_NAME || !agentName
  if (!isOrchestrator) return event
  if (event.payload?.sessionEnd) return event
  return { ...event, type: 'agent_idle' }
}

function isSessionEnd(event: AgentEvent): boolean {
  return event.type === 'agent_complete' && !!event.payload?.sessionEnd
}

/** What a hook event changes about its session's tab. */
export type HookSessionChange = 'started' | 'ended' | null

/** Sessions seen only through hooks, keyed by session id. */
export class HookSessionTracker {
  private sessions = new Map<string, SessionInfo>()

  /** Record a hook event for a session the watcher does not own.
   *  Returns 'started' when the session's tab should open (or turn active
   *  again) before the event is shown, 'ended' when the event ends the
   *  session, and null otherwise. */
  record(event: AgentEvent): HookSessionChange {
    const sessionId = event.sessionId
    if (!sessionId) return null
    const ending = isSessionEnd(event)
    const now = Date.now()

    const session = this.sessions.get(sessionId)
    if (!session) {
      // A session that ends before anything else arrived has nothing to show
      if (ending) return null
      this.sessions.set(sessionId, {
        id: sessionId,
        label: `Session ${sessionId.slice(0, SESSION_ID_DISPLAY)}`,
        status: 'active',
        startTime: now,
        lastActivityTime: now,
      })
      return 'started'
    }

    session.lastActivityTime = now
    if (ending) {
      if (session.status === 'completed') return null
      session.status = 'completed'
      return 'ended'
    }
    if (session.status === 'completed') {
      // Resumed under the same id after SessionEnd
      session.status = 'active'
      return 'started'
    }
    return null
  }

  get(sessionId: string): SessionInfo | undefined {
    const session = this.sessions.get(sessionId)
    return session ? { ...session } : undefined
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /** Stop tracking a session, e.g. because the watcher now owns it.
   *  Returns whether the session was tracked. */
  release(sessionId: string): boolean {
    return this.sessions.delete(sessionId)
  }

  getActiveSessions(): SessionInfo[] {
    return Array.from(this.sessions.values(), s => ({ ...s }))
  }

  /** Events that rebuild a session's orchestrator in a freshly opened panel,
   *  mirroring SessionWatcher.replaySessionStart. */
  replayEvents(sessionIds?: string[]): AgentEvent[] {
    const events: AgentEvent[] = []
    for (const session of this.sessions.values()) {
      if (sessionIds && !sessionIds.includes(session.id)) continue
      events.push({
        time: 0,
        type: 'agent_spawn',
        payload: { name: ORCHESTRATOR_NAME, isMain: true, task: session.label },
        sessionId: session.id,
      })
    }
    return events
  }
}

/** The part of the visualizer panel hook routing talks to. */
export interface HookEventPanel {
  sendEvent(event: AgentEvent): void
  postMessage(message: ExtensionToWebviewMessage): void
}

/**
 * Route one hook event to the panel.
 *
 * Sessions the watcher owns get their hook events filtered so they don't
 * duplicate what the transcript parser emits. Any other session is tracked
 * in hookSessions and gets its own session-started / session-ended around
 * its events. Pass no panel when none is ready: the session is still
 * tracked, so it shows up in the session list once a panel opens.
 *
 * Returns which side owns the event's session.
 */
export function routeHookEvent(
  event: AgentEvent,
  watcher: Pick<AgentSessionWatcher, 'isActive' | 'isSessionActive'>,
  hookSessions: HookSessionTracker,
  panel: HookEventPanel | undefined,
): 'watcher' | 'hooks' {
  const sessionId = event.sessionId
  const watcherHandlesThis = sessionId
    ? watcher.isSessionActive(sessionId)
    : watcher.isActive()

  if (watcherHandlesThis) {
    if (!panel) return 'watcher'
    const agentName = event.payload?.agent ?? event.payload?.name
    const isOrchestrator = agentName === ORCHESTRATOR_NAME || !agentName

    if (isOrchestrator) {
      const filtered = filterOrchestratorCompletion(event)
      if (filtered) panel.sendEvent(filtered)
      return 'watcher'
    }

    // Subagent lifecycle events: let the watcher handle these (it has
    // the correct display name from transcript/meta files)
    if (SUBAGENT_LIFECYCLE_EVENTS.has(event.type)) return 'watcher'

    // Subagent tool/message events: pass through
    panel.sendEvent(event)
    return 'watcher'
  }

  const change = hookSessions.record(event)
  if (!panel) return 'hooks'

  if (change === 'started' && sessionId) {
    const session = hookSessions.get(sessionId)
    if (session) panel.postMessage({ type: 'session-started', session })
  }
  const filtered = filterOrchestratorCompletion(event)
  if (filtered) panel.sendEvent(filtered)
  if (change === 'ended' && sessionId) {
    panel.postMessage({ type: 'session-ended', sessionId })
  }
  return 'hooks'
}
