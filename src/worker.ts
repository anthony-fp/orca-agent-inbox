// The plugin's worker. Orca transpiles this file when it loads: no build step.
// It tags each Claude Code launch, feeds the turn tracker from status changes, answers the panel's requests
// (src/protocol.ts), runs presses (src/presses.ts) and answers the agent's tools and prompt hook (src/socket.ts).
import { open, readFile, readdir } from 'node:fs/promises'
import type { Server } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import type { OrcaWorkerApi } from 'orca/worker'

import { createBots } from './bots'
import { createChats, type AgentRow, type WorkspaceRow } from './chats'
import { copyToClipboard } from './clipboard'
import { fileStore } from './file-store'
import { launchOf, runOrca, sendToChat, type OrcaReply } from './orca-cli'
import { parsePlan, planGoal, planNote, planPath, type PlanView } from './core/plan'
import { codexResumeStart, codexToolTurn, readCodexTurn, rolloutFor } from './core/codex-transcript'
import { tagLaunch, tokenize } from './launch'
import { runInboxModel } from './model'
import { nowRows } from './core/now'
import { headline, isAwake, needsOf, total, type MoreChats } from './needs'
import { createNotices } from './notices'
import { createPresses, drawnToken, dropLabel, handoffText, labelledRows, rowLabel, setLabel, type PressInput, type TerminalStatus } from './presses'
import type { CopyOutcome, FocusOutcome, HandoffOutcome, InboxSection, InboxView, MuteOutcome, OpenBotChatOutcome, OpenOutcome, OtherAgent, SnoozeOutcome } from './protocol'
import { HANDLE, binPaths, createAnswerer, listen, socketPath, stableBinPaths, writeChatFiles } from './socket'
import { chatIdOf, chatKey, emptySession, isObject, type CurrentState, type Handoff, type PressLabel, type SessionState } from './state'
import { cwdOf, promptsBefore, wholeLinesEnd } from './transcript'
import { createTracker, type Clock, type Storage, type TrackerDeps } from './turns'

const STATES = ['working', 'blocked', 'waiting', 'done']
/** How often the worker lists live terminals for the retention rule (src/turns.ts evictable). */
const LIST_MS = 60_000
/** How often the worker reads the bots when nothing else asks. */
const BOTS_MS = 5 * 60_000
/** How long the bot read waits after a status change: the end of a turn sends several. */
const BOTS_WAIT_MS = 2000
const OPEN_CHAT_MS = 10_000
/** Orca ends a panel's request after 30 s. */
const SEND_CHAT_MS = 20_000
/** The chats and their open rows in one view. Orca refuses a panel of more than 5000 nodes, and a long row takes about 40. */
const MAX_CHATS = 10
const MAX_CHAT_ROWS = 50

export type WorkerDeps = {
  clock: Clock
  home: string
  model: TrackerDeps['model']
  /** A file's bytes, or null when it does not exist. */
  readFile(path: string): Promise<Buffer | null>
  /** A file's bytes from `from` to its end, with one file handle. Null when it does not exist or is shorter than `from`. */
  readFrom(path: string, from: number): Promise<Buffer | null>
  /** The names of the folders in a folder; none when it does not exist. */
  listDirs(path: string): Promise<string[]>
  /** Codex's rollout lookup, replaceable for tests that use hand-written files. */
  codexRollout?: typeof rolloutFor
  /**
   * The socket the agent's tools and prompt hook reach, and their scripts. `chatFile`: where the server of Orca's chats
   * reads the socket's path. Null: no socket, and launches get no tools.
   */
  tools: { socketPath: string; mcpServer: string; promptHook: string; chatFile?: string } | null
  /** Writes the text to the system clipboard; throws when it cannot. Orca gives a panel no clipboard. */
  copy(text: string): Promise<void>
  /** Runs `orca <args> --json` (src/orca-cli.ts), for 60 s at most unless `timeoutMs` says less. It never throws. */
  orca(args: string[], timeoutMs?: number): Promise<OrcaReply>
  /** Where the tracker keeps the state, over Orca storage as its backup (src/file-store.ts). None: Orca storage. */
  store?(backup: OrcaWorkerApi['storage'], log: (m: string) => void): Storage
}

type PlanRead = { plan: PlanView | null; error: string | null; goal: string | null }

const realClock: Clock = { now: () => Date.now(), sleep: ms => new Promise(r => setTimeout(r, ms)) }

async function readOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

export async function readFromOrNull(path: string, from: number): Promise<Buffer | null> {
  let file
  try {
    file = await open(path, 'r')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  try {
    const { size } = await file.stat()
    if (size < from) return null
    const bytes = Buffer.alloc(size - from)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, from)
    return bytes.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

async function listDirs(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
}

/** `agent` is Orca's name for the agent, such as `claude` or `codex`: null when Orca does not know it, and an older Orca may leave it out. */
type Agent = { terminalId: string | null; title: string | null; state: string; agent?: string | null; sessionId?: string | null; mainAgent?: { state?: string } }

/** An agent with no name counts as Claude: older Orca may leave it out. */
const isOther = (agent: Agent) => agent.agent != null && agent.agent !== 'claude' && agent.agent !== 'codex'

/** Read from `agents.list`, never from the worker's `statuses`: the list is Orca's current state, so nothing old can outlive it. */
const isWaiting = (agent: Agent) => agent.state === 'blocked' || agent.state === 'waiting'

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** How long a launch waits for its tracking before Orca starts it anyway. The tracking goes on. */
const TRACK_WAIT_MS = 1000

/** How long the panel's reload after a status change waits, so a burst of changes reloads it once. */
export const RELOAD_MS = 250

/** The storage key of the snoozes, apart from the state: `"<sessionId>:<rowId>"` to the time (ms) each one ends. */
const SNOOZES = 'snoozes'
type Snoozes = Record<string, number>
/** The storage key of the panel's mute button: true while it stops the notices. */
const MUTED = 'muted'

/** Whether `path` is `folder` or inside it, by whole path parts: `/a/b` holds `/a/b/c`, not `/a/bc`. */
function holds(folder: string, path: string): boolean {
  const rel = relative(folder, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
}

/** A worktree name from a row's text: lower case words joined by `-`, at most 40 characters. */
export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'handoff'
}

/** `workspace.list` gives no local marker: Orca's own code names this machine `local`, and a folder may give null. */
const isLocal = (hostId: string | null) => hostId === null || hostId === 'local'

/**
 * Why `tagLaunch` left a launch untagged, for the launch log. It reads the command as `tagLaunch` does and never
 * changes it. The log never holds the command, which can hold a prompt.
 */
function untaggedReason(agent: string, command: string): string {
  if (agent !== 'claude') return 'not-claude'
  const words = tokenize(command)?.map(t => t.text)
  if (!words) return 'unparseable'
  const p = words.findIndex(w => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
  if (p < 0 || words[p].slice(words[p].lastIndexOf('/') + 1) !== 'claude') return 'not-claude'
  const end = words.indexOf('--', p)
  const args = words.slice(p + 1, end < 0 ? undefined : end).map(w => w.split('=')[0])
  if (args.some(a => a === '--continue' || a === '-c')) return 'continue'
  if (args.includes('--fork-session')) return 'fork'
  if (args.some(a => a === '--resume' || a === '-r')) return 'resume-name'
  return 'unparseable'
}

export function createWorker(orca: OrcaWorkerApi, deps: WorkerDeps): { listening: Promise<void>; close(): Promise<void> } {
  const log = (m: string) => orca.log(m)
  const launchTools = deps.tools
    ? stableBinPaths(deps.tools.socketPath, dirname(deps.tools.mcpServer)).then(paths => ({ ...deps.tools!, ...paths }))
      .catch(e => { log(`scripts: could not copy: ${message(e)}`); return deps.tools })
    : Promise.resolve(null)
  const codexLaunches = new Map<string, { kind: 'tracked' | 'skipped'; at: number }>()
  let codexLaunchWithoutTerminal = false
  const launchGenerations = new Map<string, number>()

  // Both are registered first, before any other work, so a launch or a status while the state loads still reaches
  // them. Each waits for `ready` inside.
  orca.hooks.on('agent.launch.before', async (event, next) => {
    const line = (tagged: string, tools: boolean, reason: string) =>
      log(`launch: agent=${event.agent} terminal=${event.terminalId ? 'yes' : 'no'} workspaceKind=${event.workspaceKind ?? 'none'} tagged=${tagged} tools=${tools ? 'yes' : 'no'} reason=${reason}`)
    // A launch with no terminal id is tagged too, and saved with no terminal: its prompt hook binds the terminal.
    const terminalId = event.terminalId ?? null
    const launchedAt = deps.clock.now()
    // Each launch in a terminal is a new generation: an older launch still reading its transcript must not bind over it.
    const generation = terminalId ? (launchGenerations.get(terminalId) ?? 0) + 1 : 0
    if (terminalId) launchGenerations.set(terminalId, generation)
    const oldPaneKey = terminalId ? [...paneTerminals].find(([, terminal]) => terminal === terminalId)?.[0] : undefined
    if (terminalId) {
      codexLaunches.set(terminalId, { kind: 'skipped', at: launchedAt })
      for (const [key, terminal] of paneTerminals) if (terminal === terminalId) paneTerminals.delete(key)
    }
    const clearing = terminalId ? ready.then(() => tracker.clearPane(terminalId, launchedAt, oldPaneKey)).catch(e => log(`launch: could not clear ${terminalId}: ${message(e)}`)) : Promise.resolve()
    const waitForClear = () => Promise.race([clearing, deps.clock.sleep(TRACK_WAIT_MS)])
    if (event.agent === 'codex' && !terminalId) codexLaunchWithoutTerminal = true
    let tagged: ReturnType<typeof tagLaunch>
    try {
      tagged = tagLaunch(event.agent, event.command, undefined, (await launchTools) ?? undefined)
    } catch (e) {
      await waitForClear()
      return line('no', false, `error:${message(e)}`)
    }
    if (!tagged.session) {
      await waitForClear()
      return line('no', false, untaggedReason(event.agent, event.command))
    }
    if (tagged.session.kind === 'codex') {
      if (terminalId) codexLaunches.set(terminalId, { kind: 'tracked', at: launchedAt })
      await waitForClear()
      line('codex', tagged.tools, '-')
      return next({ ...event, command: tagged.command })
    }
    const { id, kind } = tagged.session
    line(kind, tagged.tools, '-')
    const tracking = (async () => {
      await ready
      await clearing
      // A resumed session starts at its transcript's end, so the turns it had before are never read again.
      // Its turn count starts at the prompts before that end, so a prompt-start raises the turn the transcript gives.
      let offset = 0
      let turn = 0
      const found = kind === 'resume' && !tracker.state().sessions[id] ? await find(id) : null
      if (found) {
        offset = wholeLinesEnd(found.bytes)
        turn = promptsBefore(found.bytes, offset)
      }
      if (terminalId && launchGenerations.get(terminalId) !== generation) return
      await tracker.track(terminalId, id, { offset, turn, tools: tagged.tools })
      if (found) await learn(id, { transcript: found.path, cwd: cwdOf(found.bytes) })
    })().catch(e => log(`launch: could not track ${terminalId}: ${message(e)}`))
    // A slow state load must not hold the launch until Orca gives up on the hook and drops the tag.
    await Promise.race([tracking, deps.clock.sleep(TRACK_WAIT_MS)])
    return tagged.command === event.command ? undefined : next({ ...event, command: tagged.command })
  })

  /**
   * The panel reloads after every status change, at most once per RELOAD_MS: a new agent, a status or an untracked
   * agent saves nothing, so no save tells the panel.
   */
  let reloading = false
  function reloadSoon(): void {
    if (reloading) return
    reloading = true
    void deps.clock.sleep(RELOAD_MS).then(() => {
      reloading = false
      orca.panels.post('inbox.changed', {})
      void updateBar()
    })
  }

  orca.events.on('agent.status.changed', async event => {
    reloadSoon()
    bots.refresh(BOTS_WAIT_MS)
    const chatId = chats.seen(event)
    if (chatId !== null) void repairChat(chatId).catch(e => log(`chats: ${message(e)}`))
    // Spec step 2: the main agent's state, not the combined one; an older Orca has only `state`.
    const terminalId = event.terminalId
    if (!terminalId) return
    if (event.paneKey && codexLaunches.get(terminalId)?.kind !== 'skipped') paneTerminals.set(event.paneKey, terminalId)
    const state = (event.mainAgent?.state ?? event.state) as TerminalStatus
    statuses.set(terminalId, state)
    await ready
    if (event.paneKey && codexLaunches.get(terminalId)?.kind === 'tracked')
      await tracker.markPaneLaunch(event.paneKey, codexLaunches.get(terminalId)!.at)
    if (event.paneKey && codexLaunches.get(terminalId)?.kind !== 'skipped') {
      for (const pending of tracker.state().pendingCodex?.[event.paneKey] ?? [])
        await bindCodex(event.paneKey, pending.threadId, pending.codexHome, 'notify', pending.turnId)
    }
    const pane = event.paneKey && codexLaunches.get(terminalId)?.kind !== 'skipped' ? tracker.state().panes[event.paneKey] : undefined
    if (pane && (tracker.state().terminals[terminalId]?.sessionId !== pane.threadId || tracker.state().terminals[terminalId]?.paneKey !== event.paneKey))
      await tracker.track(terminalId, pane.threadId, { pane: { key: event.paneKey, codexHome: pane.codexHome, promptHookSeen: pane.promptHookSeen } })
    if (pane && state !== 'done') await tracker.codexStatus(pane.threadId, false)
    if (state !== 'done') return
    const sessionId = tracker.state().terminals[terminalId]?.sessionId
    if (sessionId) void readPlan(sessionId).catch(e => log(`plan: ${message(e)}`))
    void tracker.done(terminalId).catch(e => log(`done: ${message(e)}`))
  })

  // Orca sends this for a terminal's rename too: only another workspace changes what the bar counts. With no id there is
  // no telling, so the bar is counted again.
  let focused: string | null | undefined
  orca.events.on('workspace.changed', ({ context }) => {
    const now = context?.workspaceId ?? null
    // The first event only gives the current workspace, which the start already counts.
    if (focused !== undefined && (now === null || now !== focused)) reloadSoon()
    focused = now
  })

  log('start: hooks registered')

  const projects = join(deps.home, '.claude', 'projects')

  /**
   * Finds a session's transcript by its id alone: `~/.claude/projects/<any folder>/<session id>.jsonl`. The launch's
   * workspace id does not give the folder (docs/live-check.md), and Claude Code's folder name is its own.
   */
  async function find(sessionId: string): Promise<{ path: string; bytes: Buffer } | null> {
    for (const dir of await deps.listDirs(projects)) {
      const path = join(projects, dir, `${sessionId}.jsonl`)
      const bytes = await deps.readFile(path)
      if (bytes) return { path, bytes }
    }
    return null
  }

  /** Saves the transcript path and the folder once known. The first value found stays. */
  async function learn(sessionId: string, found: { transcript?: string; cwd?: string | null }): Promise<void> {
    const s = tracker.state().sessions[sessionId]
    if (!s || ((s.transcript || !found.transcript) && (s.cwd || !found.cwd))) return
    await tracker.edit(sessionId, cur => ({ ...cur, transcript: cur.transcript ?? found.transcript ?? null, cwd: cur.cwd ?? found.cwd ?? null }))
  }

  /** The session's whole transcript, or null before Claude Code writes it: the next read looks again. */
  async function read(sessionId: string): Promise<Buffer | null> {
    const s = tracker.state().sessions[sessionId]
    if (!s) return null
    if (s.agent === 'codex') return s.transcript ? deps.readFile(s.transcript) : null
    const hit = s.transcript ? { path: s.transcript, bytes: await deps.readFile(s.transcript) } : await find(sessionId)
    if (!hit?.bytes) return null
    // A failed save of what was learned still returns the bytes: the next read learns it again.
    await learn(sessionId, { transcript: hit.path, cwd: s.cwd ? undefined : cwdOf(hit.bytes) })
      .catch(e => log(`read: could not save ${sessionId}: ${message(e)}`))
    return hit.bytes
  }

  /** A Claude transcript from byte `from`, once its path is saved. Null otherwise: confirm() and the turn poll then read it whole. */
  async function readTail(sessionId: string, from: number): Promise<Buffer | null> {
    const s = tracker.state().sessions[sessionId]
    return s?.agent !== 'codex' && s?.transcript ? deps.readFrom(s.transcript, from) : null
  }

  /** The session's folder: its saved `cwd`, else the first `cwd` its transcript gives. A chat's is its workspace, when that is on this machine. */
  async function dirOf(sessionId: string): Promise<string | null> {
    const { cwd: known, chat } = tracker.state().sessions[sessionId] ?? {}
    if (known) return known
    if (chat) {
      const { workspaces } = (await orca.host.call('workspace.list', {})) as { workspaces: { id: string; path: string; hostId: string | null }[] }
      return workspaces.find(w => w.id === chat.workspaceId && isLocal(w.hostId))?.path ?? null
    }
    await read(sessionId)
    return tracker.state().sessions[sessionId]?.cwd ?? null
  }

  /** Each session's plan, as last read (spec "The session plan", step 2). The plugin only reads the file. */
  const plans = new Map<string, PlanRead>()

  /**
   * Reads the session's plan file, and tells the panel when the plan changed. Null when the folder is not known.
   * A file that cannot be read, or has text but no step, gives its path as the error, as `readPlan` in the inbox's
   * `hooks/register.tsx` does. A missing or empty file is no plan and no error.
   */
  async function readPlan(sessionId: string): Promise<({ path: string } & PlanRead) | null> {
    const dir = await dirOf(sessionId)
    if (!dir) return null
    const path = planPath(dir, sessionId)
    let read: PlanRead = { plan: null, error: null, goal: null }
    try {
      const text = (await deps.readFile(path))?.toString('utf8') ?? null
      const plan = text === null ? null : parsePlan(text)
      read = { plan, error: plan === null && text !== null && text.trim() !== '' ? path : null, goal: text === null ? null : planGoal(text) }
    } catch (e) {
      log(`plan: could not read ${sessionId}: ${message(e)}`)
      read = { plan: null, error: path, goal: null }
    }
    const before = plans.get(sessionId)
    plans.set(sessionId, read)
    if (before !== undefined && JSON.stringify(before) !== JSON.stringify(read)) orca.panels.post('inbox.changed', {})
    return { path, ...read }
  }

  /** The newest main-agent status per terminal, for the send check. Lost on a restart; agents.list fills it again. */
  const statuses = new Map<string, TerminalStatus>()
  const paneTerminals = new Map<string, string>()

  /**
   * The handles of live terminals in every workspace, from `orca terminal list` with no `--worktree`. Null until the
   * first list, and after a failed or truncated one: then nothing is evicted. The CLI stays: host `terminal.list` needs
   * a `workspaceId` and lists at most 50 terminals, so one global list would take a call per workspace.
   */
  let live: Set<string> | null = null
  /** The clock time the call that gave `live` started. A press's confirm() trusts only a list started after the press. */
  let liveAt = 0
  async function listTerminals(): Promise<void> {
    const at = deps.clock.now()
    const reply = await deps.orca(['terminal', 'list'])
    const terminals = reply.kind === 'ok' && reply.result?.truncated === false ? reply.result.terminals : null
    live = Array.isArray(terminals) ? new Set(terminals.map((t: { handle?: unknown }) => String(t.handle))) : null
    liveAt = at
    if (!live) log(`terminals: no list: ${reply.kind === 'ok' ? 'truncated' : reply.error}`)
    // A session that save() evicted keeps no plan.
    for (const id of plans.keys()) if (!tracker.state().sessions[id]) plans.delete(id)
  }
  const listing = setInterval(() => {
    void listTerminals()
    // Picks up a snooze that ended.
    void updateBar()
  }, LIST_MS)
  listing.unref?.()

  const bots = createBots({
    clock: deps.clock,
    orca: (args, timeoutMs) => deps.orca(args, timeoutMs),
    changed: () => orca.panels.post('inbox.changed', {}),
    log,
  })
  const botPoll = setInterval(() => bots.refresh(0), BOTS_MS)
  botPoll.unref?.()

  const tracker = createTracker({
    storage: deps.store?.(orca.storage, log) ?? orca.storage,
    live: () => live,
    clock: deps.clock,
    read,
    readTail,
    codexTurn: async (_sessionId, offset, bytes) => readCodexTurn(bytes, offset),
    model: deps.model,
    log,
    changed: reloadSoon,
    added: (sessionId, ids) => notices.add(sessionId, ids),
  })
  const chats = createChats({
    clock: deps.clock,
    // A function's promise, because `ready` is made below.
    ready: Promise.resolve().then(() => ready),
    agents: async workspaceId => ((await orca.host.call('agents.list', { workspaceId })) as { agents: AgentRow[] }).agents,
    workspaces: async () => ((await orca.host.call('workspace.list', {})) as { workspaces: WorkspaceRow[] }).workspaces,
    botsRoot: join(deps.home, '.orca', 'bots'),
    saved: () => Object.entries(tracker.state().sessions).flatMap(([key, { chat }]) => {
      const chatId = chatIdOf(key)
      return chatId !== null && chat ? [{ chatId, ...chat }] : []
    }),
    // A terminal's session has its own id as its key.
    isTerminalThread: id => tracker.state().sessions[id] !== undefined,
  })
  /** Brings the saved chat of a session up to date with Orca's events. */
  async function repairChat(chatId: string): Promise<void> {
    await ready
    const key = chatKey(chatId)
    const session = tracker.state().sessions[key]
    const chat = session && (await chats.repair(chatId, session.chat))
    if (chat) await tracker.edit(key, s => ({ ...s, chat }))
  }
  const isMuted = async () => (await orca.storage.get(MUTED)) === true
  const notices = createNotices({
    clock: deps.clock,
    openRow: async (sessionId, id) => {
      const { live } = await readSnoozes()
      const item = tracker.state().sessions[sessionId]?.ledger.items.find(i => i.id === id)
      return item && live[`${sessionId}:${id}`] === undefined ? { kind: item.kind, text: item.ask } : null
    },
    isMuted,
    send: async notice => ((await orca.host.call('notifications.show', notice)) as { delivered: boolean }).delivered,
    log,
  })
  const presses = createPresses({
    state: () => tracker.state(),
    edit: (id, change) => tracker.edit(id, change),
    status: id => statuses.get(id),
    send: async (terminalId, text) => {
      const { accepted } = (await orca.host.call('terminal.sendText', { terminalId, text, enter: true })) as { accepted: boolean }
      return accepted
    },
    sendToChat: (chatId, text) => sendToChat(args => deps.orca(args, SEND_CHAT_MS), chatId, text),
    read,
    readTail,
    live: () => (live ? { handles: live, at: liveAt } : null),
    clock: deps.clock,
    log,
  })

  const ready = tracker
    .start(listTerminals)
    .catch(e => log(`start: ${message(e)}`))

  /** The snoozes that have not ended, and how many are saved in all. It only reads. */
  async function readSnoozes(): Promise<{ live: Snoozes; saved: number }> {
    const raw = await orca.storage.get(SNOOZES)
    const saved = Object.entries(raw !== null && typeof raw === 'object' ? raw : {})
    const now = deps.clock.now()
    return { live: Object.fromEntries(saved.filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > now)), saved: saved.length }
  }

  /**
   * The snoozes that have not ended, after `change` when given. Ended ones are dropped from storage as they are read.
   * One read or change at a time, so two snoozes at once both save.
   */
  let snoozing: Promise<unknown> = Promise.resolve()
  function snoozes(change?: (live: Snoozes) => Snoozes): Promise<Snoozes> {
    const run = snoozing.then(async () => {
      const { live, saved } = await readSnoozes()
      const next = change ? change(live) : live
      if (change || saved !== Object.keys(live).length) await orca.storage.set(SNOOZES, next)
      return next
    })
    snoozing = run.catch(() => undefined)
    return run
  }

  /** The first session_meta time, or the timestamp Codex put in the rollout name. */
  async function rolloutStart(path: string): Promise<number | null> {
    const bytes = await deps.readFile(path)
    if (bytes) {
      try {
        const row = JSON.parse(bytes.toString('utf8', 0, bytes.indexOf(10) + 1 || bytes.length))
        const at = row.type === 'session_meta' ? Date.parse(row.timestamp) : NaN
        if (Number.isFinite(at)) return at
      } catch { /* use the rollout name */ }
    }
    const name = /rollout-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)/.exec(path)
    const at = name ? Date.parse(`${name[1]}T${name[2]}:${name[3]}:${name[4]}Z`) : NaN
    return Number.isFinite(at) ? at : null
  }

  async function bindCodexNow(paneKey: string, threadId: string, codexHome: string, source: 'prompt' | 'tool' | 'notify', turnId?: string): Promise<void> {
    const home = codexHome || tracker.state().panes[paneKey]?.codexHome || ''
    const known = tracker.state().sessions[threadId]
    const rollout = known?.transcript && tracker.state().panes[paneKey]?.threadId === threadId
      ? { path: known.transcript, cwd: known.cwd ?? '' }
      : home ? await (deps.codexRollout ?? rolloutFor)(home, threadId) : null
    const started = rollout ? await rolloutStart(rollout.path) : null
    if (source === 'notify' && rollout && started === null && tracker.state().paneLaunches[paneKey] !== undefined &&
        tracker.state().panes[paneKey]?.threadId !== threadId) return
    if (started !== null && started < (tracker.state().paneLaunches[paneKey] ?? -Infinity)) {
      if (turnId) await tracker.clearStagedCodex(paneKey, threadId, turnId)
      return
    }
    const previous = tracker.state().panes[paneKey]
    // Notify has no thread-source marker; the rollout's session_meta must prove it is the main chat.
    if (source === 'notify' && !rollout) {
      await tracker.stageCodex(paneKey, threadId, home, turnId ?? '')
      return
    }
    if (previous && previous.threadId !== threadId) {
      const boundPath = tracker.state().sessions[previous.threadId]?.transcript ??
        (previous.codexHome ? (await (deps.codexRollout ?? rolloutFor)(previous.codexHome, previous.threadId))?.path : null)
      const older = boundPath ? await rolloutStart(boundPath) : null
      const newer = rollout ? await rolloutStart(rollout.path) : null
      if ((source === 'notify' && (older === null || newer === null)) || (older !== null && newer !== null && newer <= older)) {
        if (newer !== null && older !== null && newer <= older && turnId) await tracker.clearStagedCodex(paneKey, threadId, turnId)
        return
      }
    }
    const needsStart = !known || (known.offset === 0 && known.lastTurnId === null && known.queue.length === 0 && !known.transcript)
    const bytes = (needsStart || source === 'tool') && rollout ? await deps.readFile(rollout.path) : null
    const { offset, turn } = needsStart && bytes ? codexResumeStart(bytes, turnId) : { offset: 0, turn: 0 }
    const currentOffset = known?.queue.at(-1)?.nextOffset ?? known?.offset ?? offset
    const toolTurn = source === 'tool' && bytes ? codexToolTurn(bytes, currentOffset, turnId) : null
    if (tracker.state().panes[paneKey]?.threadId !== previous?.threadId ||
        (started !== null && started < (tracker.state().paneLaunches[paneKey] ?? -Infinity))) return
    const terminalId = paneTerminals.get(paneKey) ??
      Object.entries(tracker.state().terminals).find(([id, t]) => codexLaunches.get(id)?.kind !== 'skipped' && t.sessionId === previous?.threadId)?.[0] ?? null
    await tracker.track(terminalId, threadId, {
      offset, turn,
      pane: { key: paneKey, codexHome: home, promptHookSeen: source === 'prompt' },
    })
    if (rollout || source === 'tool') await tracker.edit(threadId, s => ({
      ...s,
      transcript: rollout?.path ?? s.transcript,
      cwd: s.cwd ?? rollout?.cwd ?? null,
      ...(s.offset === 0 && s.lastTurnId === null && s.queue.length === 0 && offset > 0
        ? { offset, ledger: { ...s.ledger, turn: Math.max(s.ledger.turn, turn) } } : {}),
      activeTurn: source === 'tool' ? Math.max(s.activeTurn, toolTurn ?? turn + 1) : s.activeTurn,
    }))
    for (const pending of tracker.state().pendingCodex?.[paneKey] ?? []) {
      if (pending.threadId !== threadId) continue
      await tracker.codexNotify(threadId, pending.turnId)
      await tracker.clearStagedCodex(paneKey, threadId, pending.turnId)
    }
    tracker.retryCodex(threadId)
  }

  const codexBindings = new Map<string, Promise<void>>()
  function bindCodex(paneKey: string, threadId: string, codexHome: string, source: 'prompt' | 'tool' | 'notify', turnId?: string): Promise<void> {
    const prior = codexBindings.get(paneKey) ?? Promise.resolve()
    const run = prior.catch(() => undefined).then(() => bindCodexNow(paneKey, threadId, codexHome, source, turnId))
    codexBindings.set(paneKey, run)
    void run.then(() => { if (codexBindings.get(paneKey) === run) codexBindings.delete(paneKey) },
      () => { if (codexBindings.get(paneKey) === run) codexBindings.delete(paneKey) })
    return run
  }

  const claudeBindings = new Map<string, Promise<void>>()
  function bindClaude(launchSession: string, sessionId: string, transcript?: string, cwd?: string, terminalId?: string): Promise<void> {
    const state = tracker.state()
    const bound = state.moved?.[launchSession] ?? launchSession
    const key = Object.entries(state.terminals).find(([, t]) => t.sessionId === bound)?.[0] ?? terminalId ?? launchSession
    const prior = claudeBindings.get(key) ?? Promise.resolve()
    const run = prior.catch(() => undefined).then(async () => {
      const state = tracker.state()
      const launch = state.sessions[launchSession]
      if (!launch || launch.agent !== 'claude') return
      const bound = state.moved?.[launchSession] ?? launchSession
      const terminal = Object.entries(state.terminals).find(([, t]) => t.sessionId === bound)?.[0] ??
        (terminalId && HANDLE.test(terminalId) ? terminalId : null)
      if (!terminal) return
      const known = state.sessions[sessionId]
      const bytes = !known && transcript ? await deps.readFile(transcript) : null
      const found = !known && !bytes ? await find(sessionId) : null
      const contents = bytes ?? found?.bytes ?? null
      const offset = contents ? wholeLinesEnd(contents) : 0
      const turn = contents ? promptsBefore(contents, offset) : 0
      await tracker.track(terminal, sessionId, known ? {} : { offset, turn, tools: launch.tools })
      if (!known) await learn(sessionId, { transcript: bytes ? transcript : found?.path ?? transcript, cwd: cwd ?? (contents ? cwdOf(contents) : null) })
      await tracker.move(launchSession, sessionId)
    })
    claudeBindings.set(key, run)
    void run.finally(() => { if (claudeBindings.get(key) === run) claudeBindings.delete(key) }).catch(() => undefined)
    return run
  }

  const answer = createAnswerer({
    state: () => tracker.state(),
    edit: (id, change, opts) => tracker.edit(id, change, opts),
    now: () => deps.clock.now(),
    added: (sessionId, ids) => notices.add(sessionId, ids),
    identify: chats.identify,
    planNote: async id => {
      const read = await readPlan(id)
      return read ? planNote(read.path, read.plan) : null
    },
    bind: async (terminalId, sessionId, paneKey) => {
      if (!(await tracker.bind(terminalId, sessionId, paneKey))) return
      log('bind: terminal from prompt hook')
      orca.panels.post('inbox.changed', {})
    },
    adopt: async (terminalId, sessionId, transcript, cwd) => {
      const state = tracker.state()
      // track() would move the terminal off its session, so a terminal bound to another known session stays as it is.
      const bound = state.terminals[terminalId]?.sessionId
      if (state.sessions[sessionId] || (bound && state.sessions[bound])) return
      const bytes = transcript ? await deps.readFile(transcript) : null
      const found = bytes ? null : await find(sessionId)
      const contents = bytes ?? found?.bytes ?? null
      const offset = contents ? wholeLinesEnd(contents) : 0
      await tracker.track(terminalId, sessionId, { offset, turn: contents ? promptsBefore(contents, offset) : 0 })
      await learn(sessionId, { transcript: bytes ? transcript : found?.path ?? transcript, cwd: cwd ?? (contents ? cwdOf(contents) : null) })
      log('bind: unknown session from prompt hook')
      orca.panels.post('inbox.changed', {})
    },
    bindCodex,
    bindClaude,
    notifyCodex: async (paneKey, threadId, turnId) => {
      await tracker.codexNotify(threadId, turnId)
    },
  })
  void ready.then(async () => {
    for (const [paneKey, pending] of Object.entries(tracker.state().pendingCodex ?? {}))
      for (const notice of pending) await bindCodex(paneKey, notice.threadId, notice.codexHome, 'notify', notice.turnId)
  }).catch(e => log(`codex: could not retry notify: ${message(e)}`))
  const server: Promise<Server | null> = deps.tools
    ? listen(
        deps.tools.socketPath,
        async request => {
          // A chat's call waits for `ready` inside its own time limit.
          if (!isObject(request) || request.caller === undefined) await ready
          return answer(request)
        },
        log,
      ).catch(e => {
        log(`socket: could not listen: ${message(e)}`)
        return null
      })
    : Promise.resolve(null)
  const listening = server.then(async s => {
    if (s && deps.tools?.chatFile) await writeChatFiles(deps.tools.chatFile, deps.tools.socketPath, dirname(deps.tools.mcpServer))
  }).catch(e => log(`chats: could not write the server's files: ${message(e)}`))

  type Paired = { terminalId: string | null; sessionId: string; session: SessionState; title: string; waiting: boolean; mainState?: string; isLaunch: boolean }
  /**
   * Pairs each entry of `agents.list` with its session, and adds each chat that has an open row, in any workspace. The
   * panel and the status bar both count from it, so it only reads. A Codex launch with no thread yet has an empty session
   * and `isLaunch`. A chat has no terminal.
   */
  function sectionsOf(agents: Agent[], state: CurrentState) {
    const sections: Paired[] = []
    const add = (agent: Agent, terminalId: string, sessionId: string, session: SessionState, isLaunch: boolean) =>
      sections.push({ terminalId, sessionId, session, isLaunch, title: agent.title ?? (session.agent === 'codex' ? 'Codex' : 'Claude Code'), waiting: isWaiting(agent), mainState: agent.mainAgent?.state ?? agent.state })
    const chatSections = new Map<string, Paired>()
    for (const [sessionId, session] of Object.entries(state.sessions)) {
      if (chatIdOf(sessionId) === null || session.ledger.items.length + session.ledger.findings.length === 0) continue
      const title = [session.agent === 'codex' ? 'Codex chat' : 'Claude chat', session.chat?.workspace].filter(Boolean).join(' · ')
      chatSections.set(sessionId, { terminalId: null, sessionId, session, title, waiting: false, isLaunch: false })
    }
    const others: OtherAgent[] = []
    let untracked = 0
    // Orca gives one entry per status, and two statuses can resolve to one terminal: the newest entry comes first and
    // stands for the terminal, so a section and its unread turns count once.
    const seen = new Set<string>()
    for (const [n, agent] of agents.entries()) {
      const { terminalId } = agent
      if (terminalId) {
        if (seen.has(terminalId)) continue
        seen.add(terminalId)
      }
      const other = (title: string, name: string | null, reason?: OtherAgent['reason']) =>
        others.push({ key: terminalId ?? `agent-${n}`, terminalId, title: agent.title ?? title, waiting: isWaiting(agent), ...(name ? { agent: name } : {}), ...(reason ? { reason } : {}) })
      const chatId = !terminalId && agent.sessionId ? chats.of(agent.sessionId) : null
      const chat = chatId === null ? undefined : chatSections.get(chatKey(chatId))
      if (chat) {
        chat.waiting ||= isWaiting(agent)
        continue
      }
      const sessionId = terminalId ? state.terminals[terminalId]?.sessionId : undefined
      const session = sessionId ? state.sessions[sessionId] : undefined
      const launch = terminalId ? codexLaunches.get(terminalId) : undefined
      if (isOther(agent)) {
        const name = agent.agent ?? ''
        other(name.charAt(0).toUpperCase() + name.slice(1), name)
      } else if (chatId !== null && !isWaiting(agent)) {
        // A chat shows once it has a row or waits.
      } else if (terminalId && sessionId && session) {
        add(agent, terminalId, sessionId, session, false)
      } else if (agent.agent === 'codex') {
        if (terminalId && launch?.kind === 'tracked')
          add(agent, terminalId, `codex-launch:${terminalId}`, { ...emptySession(launch.at), agent: 'codex' }, true)
        else other('Codex', 'codex', launch?.kind === 'skipped' ? 'launch-skipped' : codexLaunchWithoutTerminal ? 'launch-unmatched' : undefined)
      } else if (agent.agent === null) other('Agent', null)
      else if (isWaiting(agent)) other('Claude Code', 'claude') // drawn under its own title, and so not counted too
      else untracked += 1
    }
    return { sections: [...sections, ...chatSections.values()], others, untracked }
  }

  /** One session's snoozed rows, by row id. */
  const snoozedIn = (snoozed: Snoozes, sessionId: string): Snoozes =>
    Object.fromEntries(Object.entries(snoozed).filter(([key]) => key.startsWith(`${sessionId}:`)).map(([key, end]) => [key.slice(sessionId.length + 1), end]))

  /** What `needsOf` reads of a section. */
  const needing = (s: Paired, snoozed: Snoozes) => ({ ...nowRows(s.session.ledger), waiting: s.waiting, snoozed: snoozedIn(snoozed, s.sessionId) })

  /** The sections to draw: each terminal, and the newest chats with an open row that is not snoozed, as many as fit. */
  function fit(sections: Paired[], snoozed: Snoozes): { drawn: Paired[]; moreChats?: MoreChats } {
    const now = deps.clock.now()
    const isOpen = (s: Paired) => s.waiting || [...s.session.ledger.items, ...s.session.ledger.findings].some(r => isAwake({ snoozed: snoozedIn(snoozed, s.sessionId) }, r.id, now))
    const chats = sections.filter(s => s.terminalId === null)
    const open = chats.filter(isOpen).sort((a, b) => b.session.touchedAt - a.session.touchedAt)
    let rows = 0
    const cut = open.findIndex((s, n) => n >= MAX_CHATS || (rows += s.session.ledger.items.length + s.session.ledger.findings.length) > MAX_CHAT_ROWS)
    const drawn = new Set(cut < 0 ? open : open.slice(0, cut))
    const left = chats.filter(s => !drawn.has(s))
    if (left.length === 0) return { drawn: sections }
    const ends = left.flatMap(s => Object.values(snoozedIn(snoozed, s.sessionId))).filter(end => end > now)
    return {
      drawn: sections.filter(s => s.terminalId !== null || drawn.has(s)),
      moreChats: { ...needsOf({ sections: left.map(s => needing(s, snoozed)), others: [] }, now), chats: open.length - drawn.size, wakeAt: ends.length > 0 ? Math.min(...ends) : null },
    }
  }

  let barRuns = 0
  /** The last values sent, as JSON. */
  let bar = ''
  /** Shows the panel's total in the status bar. A pure read: it caches no status, saves nothing and reads no plan file. */
  async function updateBar(): Promise<void> {
    const run = ++barRuns
    try {
      await ready
      const { agents } = (await orca.host.call('agents.list', {})) as { agents: Agent[] }
      const { live } = await readSnoozes()
      // A newer run has newer facts, and sends them.
      if (run !== barRuns) return
      const { sections, others } = sectionsOf(agents, tracker.state())
      const needs = needsOf({
        sections: sections.map(s => needing(s, live)),
        others,
      }, deps.clock.now())
      const text = headline(needs)
      const item = text === null
        ? { id: 'needs-you', visible: false }
        : { id: 'needs-you', visible: true, icon: 'bell' as const, tone: 'warning' as const, text: String(total(needs)), tooltip: text }
      const next = JSON.stringify(item)
      if (next === bar) return
      bar = next
      await orca.host.call('statusBar.update', item).catch(e => {
        if (bar === next) bar = ''
        throw e
      })
    } catch (e) {
      log(`status bar: ${message(e)}`)
    }
  }
  void updateBar()

  orca.panels.handle('inbox.view', async (): Promise<InboxView> => {
    // Not awaited: a read takes seconds, and tells the panel when something changed.
    bots.refresh(0)
    await ready
    const { agents } = (await orca.host.call('agents.list', {})) as { agents: Agent[] }
    const state = tracker.state()
    const snoozed = await snoozes().catch(e => (log(`snooze: could not read: ${message(e)}`), {} as Snoozes))
    const muted = await isMuted().catch(e => (log(`mute: could not read: ${message(e)}`), false))
    const paired = sectionsOf(agents, state)
    const { drawn, moreChats } = fit(paired.sections, snoozed)
    const sections: InboxSection[] = []
    let unread = 0
    for (const { terminalId, sessionId, session: s, title, waiting, mainState, isLaunch } of drawn) {
      // Prefer the main agent's state when the host reports both.
      if (!isLaunch && terminalId !== null && mainState && !statuses.has(terminalId) && STATES.includes(mainState)) statuses.set(terminalId, mainState as TerminalStatus)
      unread += s.unread
      const { plan, error: planError, goal } = (!isLaunch && terminalId !== null && (plans.get(sessionId) ?? (await readPlan(sessionId)))) || { plan: null, error: null, goal: null }
      const pane = state.panes[state.terminals[terminalId ?? '']?.paneKey ?? '']
      sections.push({
        terminalId,
        sessionId,
        title,
        ...(s.agent === 'codex' ? { agent: 'codex' as const, trustHook: terminalId !== null && (pane?.threadId !== sessionId || !pane.promptHookSeen) } : {}),
        waiting,
        drawn: isLaunch ? '' : drawnToken(s),
        lastActivity: s.touchedAt,
        plan,
        planError,
        goal,
        tools: s.tools,
        snoozed: snoozedIn(snoozed, sessionId),
        ...labelledRows(s, deps.clock.now()),
      })
    }
    sections.sort((a, b) => b.lastActivity - a.lastActivity)
    return { sections, ...(moreChats ? { moreChats } : {}), others: paired.others, untracked: paired.untracked, unread, muted, bots: bots.view() }
  })

  orca.panels.handle('inbox.copy', async ({ text }: { text: string }): Promise<CopyOutcome> => {
    try {
      await deps.copy(text)
      return { ok: true }
    } catch (e) {
      log(`copy: ${message(e)}`)
      return { ok: false, error: message(e) }
    }
  })

  // Orca opens only a path inside a workspace, relative to it: find the one local workspace that holds the session's folder.
  orca.panels.handle('inbox.openFile', async ({ sessionId, path }: { sessionId: string; path: string }): Promise<OpenOutcome> => {
    await ready
    try {
      const cwd = await dirOf(sessionId)
      if (!cwd) return { ok: false, error: "The agent's folder is not known" }
      const { workspaces, truncated } = (await orca.host.call('workspace.list', {})) as {
        workspaces: { id: string; path: string; hostId: string | null }[]
        truncated: boolean
      }
      if (truncated) return { ok: false, error: 'Orca listed only some workspaces' }
      // Every hit holds the cwd, so a longer path is a deeper one: the deepest wins, and only a tie at it fails.
      const hits = workspaces.filter(w => isLocal(w.hostId) && holds(w.path, cwd)).sort((x, y) => resolve(y.path).length - resolve(x.path).length)
      if (hits.length === 0) return { ok: false, error: 'No workspace holds this folder' }
      if (hits.length > 1 && resolve(hits[0].path) === resolve(hits[1].path)) return { ok: false, error: 'More than one workspace holds this folder' }
      const file = resolve(cwd, path)
      if (file === hits[0].path || !holds(hits[0].path, file)) return { ok: false, error: 'File is outside this workspace' }
      await orca.host.call('editor.open', { workspaceId: hits[0].id, path: relative(hits[0].path, file) })
      return { ok: true }
    } catch (e) {
      log(`open: ${message(e)}`)
      return { ok: false, error: message(e) }
    }
  })

  orca.panels.handle('inbox.focusTerminal', async ({ terminalId }: { terminalId: string }): Promise<FocusOutcome> => {
    try {
      const { focused } = (await orca.host.call('terminal.focus', { terminalId })) as { focused: boolean }
      return focused ? { ok: true } : { ok: false, error: 'Orca did not move to the terminal' }
    } catch (e) {
      log(`focus: ${message(e)}`)
      return { ok: false, error: message(e) }
    }
  })

  orca.panels.handle('inbox.openBotChat', async ({ botId, chatId }: { botId: string; chatId: string }): Promise<OpenBotChatOutcome> => {
    const rows = bots.view()?.bots.find(b => b.id === botId)?.rows ?? []
    if (typeof chatId !== 'string' || !rows.some(r => r.chatId === chatId)) return { ok: false, error: 'This chat is not in the list any more' }
    const reply = await deps.orca(['bot', 'chats', 'open', chatId, '--bot', botId, '--focus'], OPEN_CHAT_MS)
    if (reply.kind === 'ok') return { ok: true }
    log(`bots: could not open a chat of ${botId}: ${reply.error}`)
    return { ok: false, error: reply.error }
  })

  // Only the panel reads a snooze: the agent's `inbox:` text still lists the row as open.
  orca.panels.handle('inbox.snooze', async ({ sessionId, id, until }: { sessionId: string; id: string; until: number }): Promise<SnoozeOutcome> => {
    if (typeof sessionId !== 'string' || typeof id !== 'string' || typeof until !== 'number' || !(until > deps.clock.now()))
      return { ok: false, error: 'Not a snooze' }
    try {
      await snoozes(live => ({ ...live, [`${sessionId}:${id}`]: until }))
      orca.panels.post('inbox.changed', {})
      void updateBar()
      return { ok: true }
    } catch (e) {
      log(`snooze: ${message(e)}`)
      return { ok: false, error: message(e) }
    }
  })

  orca.panels.handle('inbox.mute', async ({ muted }: { muted: boolean }): Promise<MuteOutcome> => {
    try {
      await orca.storage.set(MUTED, muted === true)
      orca.panels.post('inbox.changed', {})
      return { ok: true }
    } catch (e) {
      log(`mute: ${message(e)}`)
      return { ok: false, error: message(e) }
    }
  })

  /** Rows with a hand-off out, by `<sessionId>:<rowId>`: one at a time per row. */
  const handingOff = new Set<string>()

  /**
   * A row's Hand off (spec "Hand off"): one `orca worktree create` that makes a child worktree of the session's folder
   * and starts the same agent kind there with the row's text. The receipt is saved on the row before the run, so a
   * restart mid-run reads "may have started". Only a clean error leaves the row as it was. Nothing is ever retried.
   */
  async function handOff(sessionId: string, id: string): Promise<HandoffOutcome> {
    await ready
    const s = tracker.state().sessions[sessionId]
    const row = s?.ledger.findings.find(f => f.id === id) ?? s?.ledger.items.find(i => i.id === id && i.kind === 'task')
    if (!s || !row) return { ok: false, error: 'Only an open finding or task can be handed off' }
    if (s.presses[id]?.handoff) return { ok: false, error: 'Handed off already' }
    const cwd = await dirOf(sessionId)
    if (!cwd) return { ok: false, error: "The agent's folder is not known" }
    const name = slug('ask' in row ? row.ask : row.title)
    const before = s.presses[id]
    const at = deps.clock.now()
    const label = (handoff: Handoff): PressLabel =>
      ({ state: handoff.outcome === 'running' ? 'sending' : handoff.outcome === 'started' ? 'answered' : 'undelivered', kind: 'handoff', answer: handoff.worktree, text: '', at, handoff })
    /** Puts back the row's label from before the press, and so its Hand off. */
    const restore = () => tracker.edit(sessionId, cur => dropLabel(cur, id, at, before))
    try {
      await tracker.edit(sessionId, cur => setLabel(cur, id, label({ worktree: name, operationId: null, outcome: 'running' })))
    } catch (e) {
      // No receipt saved, so no run: a restart could not tell that it may have started.
      log(`handoff: save failed: ${message(e)}`)
      await restore().catch(() => undefined)
      return { ok: false, error: message(e) }
    }
    // The CLI stays: host `workspace.create` has no parent-worktree option.
    const reply = await deps.orca([
      'worktree', 'create', '--name', name, '--repo', `path:${cwd}`, '--parent-worktree', `path:${cwd}`,
      '--agent', s.agent, '--prompt', handoffText(row),
    ])
    if (reply.kind === 'error') {
      log(`handoff: ${reply.error}`)
      // Orca made nothing: the row goes back to its label before the press, and keeps Hand off.
      await restore()
      return { ok: false, error: reply.error }
    }
    let receipt: Handoff
    if (reply.kind === 'uncertain') {
      log(`handoff: may have started: ${reply.error}`)
      receipt = { worktree: name, operationId: reply.operationId, outcome: 'uncertain' }
    } else {
      const launch = launchOf(reply.result)
      receipt = launch.worktree === null
        ? { worktree: name, operationId: launch.operationId, outcome: 'uncertain' }
        : { worktree: launch.worktree, operationId: launch.operationId, outcome: launch.started ? 'started' : 'made' }
    }
    const saved = label(receipt)
    await tracker.edit(sessionId, cur => (cur.presses[id]?.at === at ? setLabel(cur, id, saved) : cur))
    return { ok: true, label: rowLabel(saved) }
  }

  orca.panels.handle('inbox.handoff', async ({ sessionId, id }: { sessionId: string; id: string }): Promise<HandoffOutcome> => {
    if (typeof sessionId !== 'string' || typeof id !== 'string') return { ok: false, error: 'Not a hand-off' }
    const key = `${sessionId}:${id}`
    // Taken before any wait, so a second press in the same moment finds it.
    if (handingOff.has(key)) return { ok: false, error: 'A hand-off for this row is already running' }
    handingOff.add(key)
    try {
      return await handOff(sessionId, id)
    } catch (e) {
      log(`handoff: ${message(e)}`)
      return { ok: false, error: message(e) }
    } finally {
      handingOff.delete(key)
    }
  })

  orca.panels.handle('inbox.press', async (input: PressInput) => {
    await ready
    return presses.press(input)
  })

  return {
    /** Settles once the socket file answers and the chats' files are written, or once either failed. */
    listening,
    /** Closes the socket and removes its file. */
    async close(): Promise<void> {
      clearInterval(listing)
      clearInterval(botPoll)
      bots.close()
      notices.close()
      const s = await server
      if (!s) return
      await new Promise<void>(resolve => s.close(() => resolve()))
    },
  }
}

let worker: { close(): Promise<void> } | null = null

/**
 * The socket and scripts for a worker Orca runs. `orca plugin check` and `orca plugin test` set ORCA_PLUGIN_TEST_ROOT
 * and start the worker on this machine: there it gets no socket, since one on the shared path would replace the live
 * worker's socket and remove it on close.
 */
export function liveTools(env: NodeJS.ProcessEnv, home = homedir()): WorkerDeps['tools'] {
  return env.ORCA_PLUGIN_TEST_ROOT ? null : { socketPath: socketPath(), ...binPaths(), chatFile: join(home, '.orca-agent-inbox', 'socket-path') }
}

/** The state file in `~/.orca-agent-inbox`. None under `orca plugin check` and `orca plugin test`: Orca's own storage, so a test run never touches the folder. */
export function liveStore(env: NodeJS.ProcessEnv, home = homedir()): WorkerDeps['store'] {
  return env.ORCA_PLUGIN_TEST_ROOT ? undefined : (backup, log) => fileStore({ dir: join(home, '.orca-agent-inbox'), backup, log })
}

export default function activate(orca: OrcaWorkerApi): void {
  worker = createWorker(orca, {
    clock: realClock,
    home: homedir(),
    model: (prompt, source, codexHome) => runInboxModel(prompt, { source, ...(codexHome === undefined ? {} : { codexHome }) }),
    readFile: readOrNull,
    readFrom: readFromOrNull,
    listDirs,
    copy: text => copyToClipboard(text),
    orca: (args, timeoutMs) => runOrca(args, { timeoutMs }),
    tools: liveTools(process.env),
    store: liveStore(process.env),
  })
}

export async function deactivate(): Promise<void> {
  await worker?.close()
}
