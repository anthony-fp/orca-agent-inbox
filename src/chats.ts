// Which Orca chat makes a tool call (docs/orca-features-plan.md, part 3). The server sends only an id. Orca's own events
// and lists decide whose it is, and every doubt is a refusal, so no row can land under the wrong chat.
import type { Clock } from './turns'

/** `id`: Orca's chat id for Claude, the thread's id for Codex. `source`: Codex's `thread_source`. */
export type Caller = { agent: 'claude' | 'codex'; id: string; source?: string }
/** `sessionId` is the agent's own id, which `/clear` changes. `chatId` stays. `workspace` is a name. */
export type Chat = { chatId: string; sessionId: string; workspaceId: string; workspace: string }
/** The parts read of an `agent.status.changed` event, an `agents.list` row and a `workspace.list` row. */
export type StatusEvent = { paneKey: string; receivedAt: number; sessionId?: string; workspaceListId?: string }
export type AgentRow = { sessionId: string | null; terminalId: string | null }
export type WorkspaceRow = { id: string; name: string; path: string }

export const REFUSALS = {
  subagent: 'Not saved: only the main agent can use this. Put it in your reply to that agent.',
  terminal: 'Not saved: in this terminal, use the orca-inbox tools.',
  bot: "Not saved: a bot's chat cannot use Agent Inbox. Ask the user in your reply.",
  workspace: "Not saved: Orca does not list this chat's workspace. Ask the user in your reply.",
  // Orca lists only the 50 newest agents of a workspace, so a later call may be refused too.
  unknown: 'Not saved: Orca could not confirm this chat. Say it in your reply. A later call may work, but it can also be refused.',
}

/** From the call's arrival to the start of its save. The client gives up after 5 s (bin/ask.mjs), so this leaves 2 s for the save. */
const WAIT_MS = 3000
const RETRY_MS = 500
/** A chat's pane key is this, its chat id, and `:<leaf>`. A terminal's pane key never starts so. */
const CHAT_PANE = 'structured-agent-session-'

type Known = { sessionId: string; workspaceId: string; receivedAt: number }

export function createChats(deps: {
  clock: Clock
  /** Settles once the state is loaded. */
  ready: Promise<unknown>
  /** `agents.list` for one workspace. */
  agents(workspaceId: string): Promise<AgentRow[]>
  workspaces(): Promise<WorkspaceRow[]>
  /** The folder that holds each bot's home. */
  botsRoot: string
  /** The chats in our state, as they were at their last call. They stand in until a chat's first event. */
  saved(): Omit<Chat, 'workspace'>[]
  /** True for a thread our state ties to a terminal. */
  isTerminalThread(sessionId: string): boolean
}) {
  const seenChats = new Map<string, Known>()
  /** When each session id was last seen in a terminal. */
  const seenTerminals = new Map<string, number>()
  let wake = () => {}
  /** Ends at the next event of a chat. */
  let nextEvent = new Promise<void>(r => (wake = r))

  /** Gives the chat's id when the event tells where a chat is now. */
  function seen(event: StatusEvent): string | null {
    const { paneKey, sessionId, workspaceListId: workspaceId, receivedAt } = event
    if (!sessionId) return null
    if (!paneKey.startsWith(CHAT_PANE)) {
      seenTerminals.set(sessionId, receivedAt)
      return null
    }
    const chatId = paneKey.slice(CHAT_PANE.length, paneKey.lastIndexOf(':'))
    if (!workspaceId || receivedAt < (seenChats.get(chatId)?.receivedAt ?? -Infinity)) return null
    seenChats.set(chatId, { sessionId, workspaceId, receivedAt })
    wake()
    nextEvent = new Promise(r => (wake = r))
    return chatId
  }

  function known(): Map<string, Known> {
    return new Map([...deps.saved().map(c => [c.chatId, { ...c, receivedAt: -Infinity }] as const), ...seenChats])
  }

  /** The one chat whose current session this is. */
  function of(sessionId: string): string | null {
    const ids = [...known()].filter(([, c]) => c.sessionId === sessionId).map(([id]) => id)
    return ids.length === 1 ? ids[0] : null
  }

  /** The chat that Orca's events name for the caller now. */
  function claim(caller: Caller): Omit<Chat, 'workspace'> | keyof typeof REFUSALS {
    const chatId = caller.agent === 'claude' ? caller.id : of(caller.id)
    const chat = chatId === null ? undefined : known().get(chatId)
    if (caller.agent === 'codex') {
      if (caller.source !== 'user') return 'subagent'
      const inTerminal = seenTerminals.get(caller.id) ?? (deps.isTerminalThread(caller.id) ? -Infinity : null)
      if (inTerminal !== null && inTerminal >= (chat?.receivedAt ?? -Infinity)) return 'terminal'
    }
    return chatId === null || !chat ? 'unknown' : { chatId, sessionId: chat.sessionId, workspaceId: chat.workspaceId }
  }

  /** One look at what Orca says now. `changed`: an event moved the caller while Orca answered. */
  async function look(caller: Caller): Promise<Chat | keyof typeof REFUSALS | 'changed'> {
    await deps.ready
    const chat = claim(caller)
    if (typeof chat === 'string') return chat
    const found = await confirm(chat)
    return JSON.stringify(claim(caller)) === JSON.stringify(chat) ? found : 'changed'
  }

  /** Asks Orca whether it lists the chat, outside the bots' homes. */
  async function confirm(chat: Omit<Chat, 'workspace'>): Promise<Chat | keyof typeof REFUSALS> {
    const workspace = (await deps.workspaces()).find(w => w.id === chat.workspaceId)
    if (!workspace) return 'workspace'
    // Before the agents: a bot's home can hold more chats than agents.list gives.
    if (`${workspace.path}/`.startsWith(`${deps.botsRoot}/`)) return 'bot'
    const rows = (await deps.agents(chat.workspaceId)).filter(a => a.sessionId === chat.sessionId)
    // When Orca cannot list terminals, every row has none. So this can only refuse; the pane key proved the chat.
    if (rows.length !== 1 || rows[0].terminalId !== null) return 'unknown'
    return { ...chat, workspace: workspace.name }
  }

  /**
   * The chat that calls, or why its call is refused. Waits a little for a chat Orca does not list yet. The caller of this
   * function must file the row at once: no event comes between the last check and the next line, and the time is not up.
   */
  async function identify(caller: Caller): Promise<Chat | { error: string }> {
    const end = deps.clock.now() + WAIT_MS
    const timeUp = deps.clock.sleep(WAIT_MS).then(() => null)
    let refusal: keyof typeof REFUSALS = 'unknown'
    while (deps.clock.now() < end) {
      // Taken before the look, so an event that comes during it is not missed.
      const changed = nextEvent
      const found = await Promise.race([look(caller).catch(() => 'unknown' as const), timeUp])
      if (found === null || deps.clock.now() >= end) break
      if (found === 'changed') continue
      if (typeof found === 'object') return found
      refusal = found
      if (found !== 'unknown' && found !== 'workspace') break
      await Promise.race([changed, deps.clock.sleep(RETRY_MS), timeUp])
    }
    return { error: REFUSALS[refusal] }
  }

  /** What to save on a chat's session when Orca's events know more than `saved`, as after a rollback or a `/clear`. Null when nothing is new. */
  async function repair(chatId: string, saved: Omit<Chat, 'chatId'> | undefined): Promise<Omit<Chat, 'chatId'> | null> {
    const now = seenChats.get(chatId)
    if (!now || (saved?.sessionId === now.sessionId && saved.workspaceId === now.workspaceId)) return null
    const workspace = (await deps.workspaces()).find(w => w.id === now.workspaceId)
    // A newer event makes its own repair.
    if (!workspace || seenChats.get(chatId) !== now) return null
    return { sessionId: now.sessionId, workspaceId: now.workspaceId, workspace: workspace.name }
  }

  return { seen, of, identify, repair }
}
