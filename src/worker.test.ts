// Runs src/worker.ts's createWorker(orca) over a mock host, with a fake clock, a fake file system and a fake model.
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { after, mock } from 'node:test'
import { EMPTY, applyUpdate, parseReply } from './core/ledger'
import type { ModelResult } from './model'
import type { OrcaReply } from './orca-cli'
import type { Finding, Item } from './core/types'
import { planPath } from './core/plan'
import { REFUSALS } from './chats'
import { headline, needsOf } from './needs'
import { drawnToken, type PressOutcome, type RowLabel } from './presses'
import { emptySession, type CurrentState, type State } from './state'
import { fakeClock } from './test-clock'
import { PRUNE_MS } from './turns'
import { RELOAD_MS, createWorker, liveStore, liveTools, readFromOrNull, type WorkerDeps } from './worker'
import { fileStore } from './file-store'
// @ts-expect-error: a plain Node script with no types
import { TIMEOUT_MS, ask } from '../bin/ask.mjs'
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { binPaths } from './socket'

const HOME = '/home/someone'
const WS = { id: 'ws-1', kind: 'worktree', name: 'one', path: '/work/my_app.v2', branch: null, hostId: null }
const S = '0b0b0b0b-1111-4222-8333-444444444444'
const PROJECTS = `${HOME}/.claude/projects`
// Claude Code's own folder name: the worker never builds it, it finds the file by the session id.
const FILE = `${PROJECTS}/-work-my-app-v2/${S}.jsonl`
const PLAN_FILE = planPath(WS.path, S)
const DAY = 24 * 60 * 60 * 1000
const NONE = { shown: [], total: 0 }
const NO_FINDINGS = { issues: [], opportunities: [], closed: { issues: NONE, opportunities: NONE } }

const prompt = (uuid: string, text: string) =>
  JSON.stringify({ type: 'user', uuid, cwd: WS.path, isSidechain: false, origin: { kind: 'human' }, turnPosition: { promptIndex: 1, turnIndex: 1 }, message: { role: 'user', content: text } }) + '\n'
const reply = (uuid: string, text: string) =>
  JSON.stringify({ type: 'assistant', uuid, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } }) + '\n'

const openLedger = () => {
  const u = parseReply('NEW: decide | 1 | Ship the parser today? | Yes / No | yes')
  assert.ok(u)
  return applyUpdate(EMPTY, u, 0, 1)
}

async function setup(opts: { state?: State; storage?: Record<string, unknown>; files?: Record<string, string>; unreadable?: string[]; agents?: unknown[] | (() => unknown); copyFails?: boolean; focus?: unknown; bar?: unknown; list?: unknown[]; truncated?: boolean; socket?: string; clockAt?: number; orca?: (args: string[], timeoutMs?: number) => Promise<OrcaReply>; bots?: (args: string[]) => OrcaReply | Promise<OrcaReply>; terminals?: string[] | OrcaReply; rejects?: (value: unknown) => boolean; codexRollout?: (home: string, threadId: string) => Promise<{ path: string; cwd: string } | null>; store?: WorkerDeps['store'] } = {}) {
  const time = fakeClock(opts.clockAt ?? 100 * DAY)
  const files = new Map(Object.entries(opts.files ?? {}))
  const reads: string[] = []
  const models: string[] = []
  const copied: string[] = []
  const orcaRuns: string[][] = []
  const botReads: string[][] = []
  const host = mockHost({
    storage: { ...(opts.state ? { state: opts.state } : {}), ...opts.storage },
    results: {
      'workspace.list': { workspaces: opts.list ?? [WS], truncated: opts.truncated ?? false },
      'editor.open': { opened: true },
      'agents.list': typeof opts.agents === 'function' ? opts.agents : { agents: opts.agents ?? [] },
      'terminal.sendText': { accepted: true },
      'terminal.focus': opts.focus ?? { focused: true },
      'statusBar.update': opts.bar ?? { ok: true },
      'notifications.show': { delivered: true },
    },
  })
  const deps = {
    clock: time.clock,
    home: HOME,
    tools: opts.socket ? { socketPath: opts.socket, ...binPaths(), chatFile: join(dirname(opts.socket), '.orca-agent-inbox', 'socket-path') } : null,
    copy: async (text: string) => {
      if (opts.copyFails) throw new Error('no clipboard command on this system')
      copied.push(text)
    },
    orca: async (args: string[], timeoutMs?: number): Promise<OrcaReply> => {
      // The terminal list for liveness: every live handle, in every workspace. Not counted in orcaRuns.
      if (args[0] === 'terminal' && args[1] === 'list') {
        const listed = opts.terminals ?? []
        return Array.isArray(listed) ? { kind: 'ok', result: { terminals: listed.map(handle => ({ handle })), truncated: false } } : listed
      }
      // The bot reads (src/bots.ts). Not counted in orcaRuns either.
      if (args[0] === 'bot' && args[1] !== 'chats') {
        botReads.push(args)
        return opts.bots ? opts.bots(args) : { kind: 'ok', result: { bots: [] } }
      }
      orcaRuns.push(args)
      return opts.orca ? opts.orca(args, timeoutMs) : { kind: 'error', error: 'no orca in this test' }
    },
    model: async (p: string): Promise<ModelResult> => {
      models.push(p)
      const update = parseReply('NEW: decide | 1 | Rename the folder to tools? | Yes / No | yes')
      assert.ok(update)
      return { ok: true, update, text: '', ms: 1 }
    },
    listDirs: async (path: string) =>
      [...new Set([...files.keys()].filter(f => f.startsWith(`${path}/`)).map(f => f.slice(path.length + 1).split('/')[0]))],
    codexRollout: opts.codexRollout,
    store: opts.store,
    readFile: async (path: string) => {
      reads.push(path)
      if (opts.unreadable?.includes(path)) throw new Error('EACCES: permission denied')
      const text = files.get(path)
      return text === undefined ? null : Buffer.from(text)
    },
    readFrom: async (path: string, from: number) => {
      reads.push(path)
      const text = files.get(path)
      return text === undefined || Buffer.byteLength(text) < from ? null : Buffer.from(text).subarray(from)
    },
  }
  let made: ReturnType<typeof createWorker> | null = null
  // A storage write that `rejects` picks fails, as Orca's does for a value over its limit.
  const wrap = (orca: Parameters<typeof createWorker>[0]) => {
    const rejects = opts.rejects
    if (!rejects) return orca
    const set = orca.storage.set.bind(orca.storage)
    return { ...orca, storage: { ...orca.storage, get: orca.storage.get.bind(orca.storage), set: async (key: string, value: unknown) => {
      if (rejects(value)) throw new Error('value exceeds 262144 bytes')
      return set(key, value)
    } } } as typeof orca
  }
  const worker = await mountWorker({ default: (orca: Parameters<typeof createWorker>[0]) => (made = createWorker(wrap(orca), deps)) }, { host })
  // listen() does real file work, so the fake clock's ticks may end before the socket file exists.
  await made?.listening
  await time.run()
  const saved = () => (host.data() as { storage: Record<string, CurrentState> }).storage.state
  return { worker, host, time, files, reads, models, saved, copied, orcaRuns, botReads, close: () => made?.close() }
}

const launch = (command: string, over: Record<string, unknown> = {}) => ({
  agent: 'claude',
  workspaceId: WS.id,
  workspaceKind: null,
  terminalId: 'term-1',
  command,
  env: {},
  ...over,
})

const status = (state: string, over: Record<string, unknown> = {}) => ({
  workspaceId: WS.id,
  paneKey: 'pane-1',
  terminalId: 'term-1',
  state,
  receivedAt: 1,
  ...over,
})

test("the transcript is found by the session id in any project folder, and its path and cwd are saved on the session", async () => {
  const state: State = { version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: emptySession(100 * DAY) } }
  const t = await setup({ state, files: { [`${PROJECTS}/-other/${'9'.repeat(8)}.jsonl`]: '' } })
  await t.worker.emit('agent.status.changed', status('done'))
  await t.time.run(t.time.now() + 3000)
  assert.equal(t.saved()?.sessions[S].transcript ?? null, null, 'no file yet: pending, looked for again at the next read')
  t.files.set(FILE, prompt('p-1', 'Hi') + reply('a-1', 'Ship it?'))
  await t.worker.emit('agent.status.changed', status('done'))
  await t.time.run()
  assert.equal(t.models.length, 1)
  assert.equal(t.saved().sessions[S].transcript, FILE)
  assert.equal(t.saved().sessions[S].cwd, WS.path, "the cwd comes from the transcript's lines")
  const reads = t.reads.length
  await t.worker.emit('agent.status.changed', status('done'))
  await t.time.run()
  assert.ok(t.reads.slice(reads).every(p => p === FILE || p === PLAN_FILE), 'the saved path is read; no folder is searched again')
  await t.worker.deactivate()
})

test('the launch hook tags a new claude session and tracks its terminal', async () => {
  const t = await setup()
  const out = await t.worker.hooks.fire('agent.launch.before', launch('claude'))
  assert.equal(out.kind, 'continue')
  const command = out.kind === 'continue' ? String(out.event.command) : ''
  const id = /--session-id (\S+)/.exec(command)?.[1]
  assert.ok(id, command)
  assert.deepEqual(t.saved().terminals, { 'term-1': { sessionId: id} })
  assert.equal(t.saved().sessions[id].offset, 0)
  await t.worker.deactivate()
})

test('a Claude launch in a former Codex terminal keeps its session after status', async () => {
  const old = { ...emptySession(100 * DAY), agent: 'codex' as const }
  const state: State = { version: 2, terminals: { 'term-1': { sessionId: 'thread-old', paneKey: 'pane-1' } },
    panes: { 'pane-1': { agent: 'codex', threadId: 'thread-old', codexHome: '/codex', promptHookSeen: true } },
    sessions: { 'thread-old': old } }
  const t = await setup({ state })
  await t.worker.hooks.fire('agent.launch.before', launch(`claude --session-id ${S}`))
  await t.worker.emit('agent.status.changed', status('working'))
  assert.deepEqual(t.saved().terminals['term-1'], { sessionId: S })
  assert.equal(t.saved().sessions[S].agent, 'claude')
  assert.equal(t.saved().panes['pane-1'], undefined)
  await t.worker.deactivate()
})

test('a tracked Codex relaunch clears its former pane before status', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const old = { ...emptySession(100 * DAY), agent: 'codex' as const }
  const state: State = { version: 2, terminals: { 'term-1': { sessionId: 'thread-old', paneKey: 'pane-1' } },
    panes: { 'pane-1': { agent: 'codex', threadId: 'thread-old', codexHome: '/codex', promptHookSeen: true } },
    sessions: { 'thread-old': old } }
  const t = await setup({ state, socket })
  try {
    const out = await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex' }))
    assert.equal(out.kind, 'continue')
    await t.worker.emit('agent.status.changed', status('working'))
    assert.equal(t.saved().panes['pane-1'], undefined)
    assert.equal(t.saved().terminals['term-1'], undefined)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a skipped Codex launch clears a saved pane and refuses its old row press', async () => {
  const ledger = openLedger()
  const session = { ...emptySession(100 * DAY), agent: 'codex' as const, ledger }
  const state: State = { version: 2, terminals: { 'term-1': { sessionId: 'thread-old', paneKey: 'pane-1' } },
    panes: { 'pane-1': { agent: 'codex', threadId: 'thread-old', codexHome: '/codex', promptHookSeen: true } },
    sessions: { 'thread-old': session } }
  const t = await setup({ state, agents: [{ terminalId: 'term-1', title: 'Codex', agent: 'codex', state: 'done', stateStartedAt: 1 }] })
  const out = await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex' }))
  assert.equal(out.kind === 'continue' && out.event.command, 'codex')
  await t.worker.emit('agent.status.changed', status('done'))
  await t.worker.request('inbox.press', { terminalId: 'term-1', sessionId: 'thread-old', drawn: drawnToken(session),
    id: ledger.items[0].id, action: 'answer', answer: 'Yes' })
  assert.equal(t.host.callsOf('terminal.sendText').length, 0)
  assert.equal(t.saved().terminals['term-1'], undefined)
  assert.equal(t.saved().panes['pane-1'], undefined)
  await t.worker.deactivate()
})

test('a skipped launch dates a known pane even before any thread binds', async () => {
  const t = await setup()
  await t.worker.emit('agent.status.changed', status('working'))
  await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex' }))
  assert.equal(t.saved().paneLaunches['pane-1'], 100 * DAY)
  assert.deepEqual(t.saved().panes, {})
  await t.worker.deactivate()
})

test('a tracked Codex launch followed by a skipped launch cannot send an old row', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ socket, agents: [{ terminalId: 'term-1', title: 'Codex', agent: 'codex', state: 'done', stateStartedAt: 1 }],
    codexRollout: async () => ({ path: '/codex/rollout-2026-11-05T12-00-00-thread-new.jsonl', cwd: WS.path }) })
  try {
    await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex' }))
    await t.worker.emit('agent.status.changed', status('working'))
    await ask(socket, { type: 'prompt-start', paneKey: 'pane-1', codexHome: '/codex', sessionId: 'thread-new' }, 2000)
    await ask(socket, { type: 'record', paneKey: 'pane-1', codexHome: '/codex', sessionId: 'thread-new',
      args: { kind: 'question', ask: 'Ship it?', options: ['Yes', 'No'] } }, 2000)
    const session = t.saved().sessions['thread-new']
    const id = session.ledger.items[0].id
    const drawn = drawnToken(session)
    const skipped = await t.worker.hooks.fire('agent.launch.before', launch('codex -c notify=custom', { agent: 'codex' }))
    assert.equal(skipped.kind === 'continue' && skipped.event.command, 'codex -c notify=custom')
    await t.worker.emit('agent.status.changed', status('done'))
    await t.worker.request('inbox.press', { terminalId: 'term-1', sessionId: 'thread-new', drawn, id, action: 'answer', answer: 'Yes' })
    assert.equal(t.host.callsOf('terminal.sendText').length, 0)
    assert.equal(t.saved().panes['pane-1'], undefined)
    assert.equal(t.saved().terminals['term-1'], undefined)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a late old notify cannot rebind a pane cleared by relaunch', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const old = { ...emptySession(), agent: 'codex' as const, touchedAt: Date.parse('2026-11-05T10:30:00Z') }
  const state: State = { version: 2, terminals: { 'term-1': { sessionId: 'thread-old', paneKey: 'pane-1' } },
    panes: { 'pane-1': { agent: 'codex', threadId: 'thread-old', codexHome: '/codex', promptHookSeen: true } },
    sessions: { 'thread-old': old } }
  const t = await setup({ state, socket, clockAt: Date.parse('2026-11-05T11:00:00Z'),
    codexRollout: async () => ({ path: '/codex/rollout-2026-11-05T10-00-00-thread-old.jsonl', cwd: WS.path }) })
  try {
    await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex' }))
    assert.equal(t.saved().paneLaunches['pane-1'], Date.parse('2026-11-05T11:00:00Z'))
    await ask(socket, { type: 'codex-turn', payload: { paneKey: 'pane-1', codexHome: '/codex', threadId: 'thread-old',
      turnId: 'turn-old', type: 'agent-turn-complete' } }, 2000)
    assert.equal(t.saved().panes['pane-1'], undefined)
    assert.equal(t.saved().terminals['term-1'], undefined)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('concurrent old and new binds leave the new Codex thread bound', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  let resolveOld!: (value: { path: string; cwd: string }) => void
  let oldStarted!: () => void
  const started = new Promise<void>(resolve => { oldStarted = resolve })
  const t = await setup({ socket, codexRollout: async (_home, threadId) => {
    if (threadId === 'thread-old') {
      oldStarted()
      return new Promise(resolve => { resolveOld = resolve })
    }
    return { path: '/codex/rollout-2026-11-05T11-00-00-thread-new.jsonl', cwd: WS.path }
  } })
  const notify = (threadId: string) => ask(socket, { type: 'codex-turn', payload: { paneKey: 'pane-1', codexHome: '/codex',
    threadId, turnId: `turn-${threadId}`, type: 'agent-turn-complete' } }, 2000)
  try {
    const oldCall = notify('thread-old')
    await started
    const newCall = notify('thread-new')
    resolveOld({ path: '/codex/rollout-2026-11-05T10-00-00-thread-old.jsonl', cwd: WS.path })
    await Promise.all([oldCall, newCall])
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-new')
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a first-turn Codex tool saves before notify; status ties its pane to the terminal', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ socket, codexRollout: async (home, threadId) => {
    assert.equal(home, '/codex', 'no other account home is guessed before notify')
    return { path: `/codex/sessions/2026/11/05/rollout-${threadId}.jsonl`, cwd: WS.path }
  } })
  try {
    const answer = await ask(socket, { type: 'record', paneKey: 'pane-1', codexHome: '', sessionId: 'thread-1', args: { kind: 'finding', finding_kind: 'issue', title: 'Retry loop', detail: 'It never stops.' } }, 2000)
    assert.match(answer?.text ?? '', /^Recorded\./)
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-1')
    assert.equal(t.saved().panes['pane-1'].codexHome, '')
    assert.equal(t.saved().sessions['thread-1'].ledger.findings[0].title, 'Retry loop')
    assert.equal(t.saved().sessions['thread-1'].activeTurn, 1)
    await t.worker.emit('agent.status.changed', status('working', { paneKey: 'pane-1' }))
    assert.deepEqual(t.saved().terminals, { 'term-1': { sessionId: 'thread-1', paneKey: 'pane-1' } })
    assert.deepEqual(await ask(socket, { type: 'codex-turn', payload: { paneKey: 'pane-1', codexHome: '/codex', threadId: 'thread-1', turnId: 'turn-1', type: 'agent-turn-complete' } }, 2000), { text: '' })
    assert.equal(t.saved().panes['pane-1'].codexHome, '/codex')
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a newer rollout rebinds a pane; late old notify, prompt and tool calls leave it bound', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ socket, codexRollout: async (_home, threadId) => threadId.startsWith('sub') ? null : ({ path: `/codex/sessions/2026/11/05/rollout-2026-11-05T${threadId === 'thread-1' ? '10' : '11'}-00-00-${threadId}.jsonl`, cwd: WS.path }) })
  const notify = async (threadId: string) => ask(socket, { type: 'codex-turn', payload: { paneKey: 'pane-1', codexHome: '/codex', threadId, turnId: `turn-${threadId}`, type: 'agent-turn-complete' } }, 2000)
  try {
    assert.deepEqual(await notify('thread-1'), { text: '' })
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-1')
    assert.deepEqual(await notify('sub-1'), { text: '' })
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-1')
    assert.deepEqual(await notify('thread-2'), { text: '' })
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-2')
    assert.equal(t.saved().panes['pane-1'].promptHookSeen, false)
    await notify('thread-1')
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-2')
    await ask(socket, { type: 'prompt-start', paneKey: 'pane-1', codexHome: '/codex', sessionId: 'thread-1' }, 2000)
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-2')
    await ask(socket, { type: 'record', paneKey: 'pane-1', codexHome: '/codex', sessionId: 'thread-1', args: { kind: 'finding', finding_kind: 'issue', title: 'Old', detail: 'Old thread' } }, 2000)
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-2')
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a prompt hook rebinds a new main thread without rollout times, while notify does not', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ socket, codexRollout: async (_home, threadId) =>
    ({ path: `/codex/rollout-${threadId}.jsonl`, cwd: WS.path }) })
  try {
    const notify = (threadId: string) => ask(socket, { type: 'codex-turn', payload: {
      paneKey: 'pane-1', codexHome: '/codex', threadId, turnId: `turn-${threadId}`, type: 'agent-turn-complete',
    } }, 2000)
    await ask(socket, { type: 'prompt-start', paneKey: 'pane-1', codexHome: '/codex', sessionId: 'thread-old' }, 2000)
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-old')
    await notify('thread-new')
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-old')
    await ask(socket, { type: 'prompt-start', paneKey: 'pane-1', codexHome: '/codex', sessionId: 'thread-new' }, 2000)
    assert.equal(t.saved().panes['pane-1'].threadId, 'thread-new')
    assert.equal(t.saved().panes['pane-1'].promptHookSeen, true)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a notify with a missing rollout is kept until a later status can verify it', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const path = '/codex/sessions/2026/11/05/rollout-chat-1.jsonl'
  let available = false
  const rollout = readFileSync(new URL('./core/fixtures/codex-one.jsonl', import.meta.url)).toString('utf8')
  const t = await setup({ socket, files: { [path]: rollout }, codexRollout: async () => available ? { path, cwd: WS.path } : null })
  try {
    const request = { type: 'codex-turn', payload: { paneKey: 'pane-1', codexHome: '/codex', threadId: 'chat-1', turnId: 'turn-1', type: 'agent-turn-complete' } }
    assert.deepEqual(await ask(socket, request, 2000), { text: '' })
    assert.equal(t.saved().panes['pane-1'], undefined, 'an unverified thread does not bind')
    assert.equal(t.saved().pendingCodex?.['pane-1']?.[0].turnId, 'turn-1')
    available = true
    await t.worker.emit('agent.status.changed', status('working', { paneKey: 'pane-1' }))
    assert.equal(t.saved().panes['pane-1'].threadId, 'chat-1')
    assert.equal(t.saved().pendingCodex, undefined)
    await t.worker.emit('agent.status.changed', status('done', { paneKey: 'pane-1' }))
    await t.time.run()
    assert.equal(t.models.length, 1)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a launch that is not tracked passes through unchanged', async () => {
  const t = await setup()
  for (const event of [launch('codex', { agent: 'codex' }), launch('claude --continue')]) {
    const out = await t.worker.hooks.fire('agent.launch.before', event)
    assert.equal(out.kind === 'continue' && out.event.command, event.command)
  }
  assert.equal(t.saved(), undefined)
  await t.worker.deactivate()
})

test('a launch with no terminal is tagged; the prompt hook\'s terminal binds it, and inbox.view then shows its section', async () => {
  const TERM = 'term_0f0f0f0f-1111-4222-8333-444444444444'
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ socket, agents: [{ terminalId: TERM, title: 'From the UI', agent: 'claude', state: 'working', stateStartedAt: 1 }] })
  const out = await t.worker.hooks.fire('agent.launch.before', launch('claude', { terminalId: undefined }))
  const id = /--session-id (\S+)/.exec(out.kind === 'continue' ? String(out.event.command) : '')?.[1]
  assert.ok(id, 'tagged without a terminal')
  assert.deepEqual(t.saved().terminals, {}, 'saved with no terminal mapping')
  assert.ok(t.saved().sessions[id])
  assert.deepEqual((await t.worker.request('inbox.view', undefined)).sections, [], 'no section before the first prompt')

  // A value that is not a terminal handle binds nothing.
  assert.deepEqual(await ask(socket, { type: 'prompt-start', sessionId: id, terminalId: '../etc' }, 2000), { text: '' })
  assert.deepEqual(t.saved().terminals, {})
  assert.deepEqual(await ask(socket, { type: 'prompt-start', sessionId: id, terminalId: TERM }, 2000), { text: '' })
  assert.deepEqual(t.saved().terminals, { [TERM]: { sessionId: id } })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.sections.map((s: { terminalId: string; sessionId: string }) => [s.terminalId, s.sessionId]), [[TERM, id]])
  await t.close()
  await t.worker.deactivate()
})

test('a prompt-start for a session the worker has no record of binds it to its terminal at the transcript end, and a record then works', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const TERM = 'term_0e0e0e0e-1111-4222-8333-444444444444'
  const old = prompt('p-1', 'Old prompt') + reply('a-1', 'Old reply')
  const t = await setup({ socket, files: { [FILE]: old } })
  try {
    assert.deepEqual(await ask(socket, { type: 'prompt-start', sessionId: S, terminalId: TERM, transcript: FILE, cwd: WS.path }, 2000), { text: '' })
    assert.equal(t.saved().terminals[TERM]?.sessionId, S)
    assert.equal(t.saved().sessions[S].offset, Buffer.byteLength(old), 'old turns are never read')
    assert.equal(t.saved().sessions[S].ledger.turn, 1)
    assert.match(JSON.stringify(await ask(socket, { type: 'record', sessionId: S, args: { kind: 'question', ask: 'Rebound?', options: ['Yes', 'No'] } }, 2000)), /Recorded/)
    assert.equal(t.saved().sessions[S].ledger.items[0].ask, 'Rebound?')
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('an unknown session stays unknown with no valid terminal handle, or when its terminal is bound to another known session', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const TERM = 'term_0e0e0e0e-1111-4222-8333-444444444444'
  const other = 'cccccccc-1111-4222-8333-444444444444'
  const state: State = { version: 3, terminals: { [TERM]: { sessionId: other } }, panes: {}, paneLaunches: {}, sessions: { [other]: emptySession(100 * DAY) } }
  const t = await setup({ socket, state, files: { [FILE]: prompt('p-1', 'Hi') } })
  try {
    assert.deepEqual(await ask(socket, { type: 'prompt-start', sessionId: S, terminalId: '../etc' }, 2000), { error: 'unknown session' })
    assert.deepEqual(await ask(socket, { type: 'prompt-start', sessionId: S }, 2000), { error: 'unknown session' })
    assert.deepEqual(await ask(socket, { type: 'prompt-start', sessionId: S, terminalId: TERM }, 2000), { error: 'unknown session' })
    assert.equal(t.saved().sessions[S], undefined)
    assert.deepEqual(t.saved().terminals, { [TERM]: { sessionId: other } })
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a --resume <uuid> session starts at the transcript end, not at 0', async () => {
  const old = prompt('p-1', 'Old prompt') + reply('a-1', 'Old reply?')
  const t = await setup({ files: { [FILE]: old + '{"type":"user","half' } })
  const out = await t.worker.hooks.fire('agent.launch.before', launch(`claude --resume ${S}`))
  assert.equal(out.kind === 'continue' && out.event.command, `claude --resume ${S}`)
  assert.equal(t.saved().sessions[S].offset, Buffer.byteLength(old))

  await t.worker.emit('agent.status.changed', status('done', { mainAgent: { state: 'done', stateStartedAt: 1 } }))
  await t.time.run()
  assert.equal(t.models.length, 0, 'the old turn is never read')
  await t.worker.deactivate()
})

test('a Claude /resume follows the new transcript without reading old turns and routes launch-id tools there', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const next = 'bbbbbbbb-1111-4222-8333-444444444444'
  const file = `${PROJECTS}/-work-my-app-v2/${next}.jsonl`
  const old = prompt('p-old', 'Old prompt') + reply('a-old', 'Old reply')
  const t = await setup({ socket, files: { [file]: old } })
  try {
    await t.worker.hooks.fire('agent.launch.before', launch(`claude --resume ${S}`))
    assert.deepEqual(await ask(socket, { type: 'prompt-start', sessionId: next, launchSession: S, transcript: file, cwd: WS.path }, 2000), { text: '' })
    assert.equal(t.saved().terminals['term-1'].sessionId, next)
    assert.equal(t.saved().sessions[next].offset, Buffer.byteLength(old))
    assert.equal(t.saved().sessions[next].ledger.turn, 1)
    await t.worker.emit('agent.status.changed', status('done'))
    await t.time.run()
    assert.equal(t.models.length, 0)
    assert.match(JSON.stringify(await ask(socket, { type: 'record', sessionId: S, args: { kind: 'question', ask: 'New conversation?', options: ['Yes', 'No'] } }, 2000)), /Recorded/)
    assert.equal(t.saved().sessions[next].ledger.items[0].ask, 'New conversation?')
    assert.equal(t.saved().sessions[S].ledger.items.length, 0)
    t.files.set(file, old + prompt('p-new', 'New prompt') + reply('a-new', 'New reply'))
    await t.worker.emit('agent.status.changed', status('done'))
    await t.time.run()
    assert.equal(t.models.length, 1)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('Claude /clear starts at zero, aliases chain, and switching back preserves a known offset', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const b = 'bbbbbbbb-1111-4222-8333-444444444444'
  const c = 'cccccccc-1111-4222-8333-444444444444'
  const bFile = `${PROJECTS}/-work-my-app-v2/${b}.jsonl`
  const cFile = `${PROJECTS}/-work-my-app-v2/${c}.jsonl`
  const t = await setup({ socket })
  try {
    await t.worker.hooks.fire('agent.launch.before', launch(`claude --resume ${S}`))
    await ask(socket, { type: 'prompt-start', sessionId: b, launchSession: S, transcript: bFile }, 2000)
    assert.equal(t.saved().sessions[b].offset, 0)
    assert.equal(t.saved().sessions[b].transcript, bFile)
    assert.equal(t.saved().terminals['term-1'].sessionId, b)
    t.files.set(bFile, prompt('p-b', 'B prompt') + reply('a-b', 'B reply'))
    await t.worker.emit('agent.status.changed', status('done'))
    await t.time.run()
    const savedOffset = t.saved().sessions[b].offset
    assert.ok(savedOffset > 0)
    await ask(socket, { type: 'prompt-start', sessionId: c, launchSession: S, transcript: cFile }, 2000)
    assert.equal(t.saved().moved?.[S], c)
    await ask(socket, { type: 'record', sessionId: S, args: { kind: 'question', ask: 'Third conversation?', options: ['Yes', 'No'] } }, 2000)
    assert.equal(t.saved().sessions[c].ledger.items[0].ask, 'Third conversation?')
    assert.deepEqual(t.saved().sessions[b].ledger.items.map(item => item.ask), ['Rename the folder to tools?'],
      'b keeps the question produced by the fake inbox model for its reply turn')
    await ask(socket, { type: 'prompt-start', sessionId: b, launchSession: S }, 2000)
    assert.equal(t.saved().terminals['term-1'].sessionId, b)
    assert.equal(t.saved().sessions[b].offset, savedOffset, 'a known session keeps its saved offset')
    assert.equal(t.saved().moved?.[S], b)
    await ask(socket, { type: 'prompt-start', sessionId: S }, 2000)
    assert.equal(t.saved().terminals['term-1'].sessionId, S)
    assert.equal(t.saved().moved?.[S], undefined)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('status changes tell the panel to reload, at most once per 250 ms', async () => {
  const t = await setup()
  const posts = () => t.worker.posts.filter(p => p.event === 'inbox.changed').length
  const before = posts()
  // A new agent's or untracked agent's status reloads the panel too: agents.list gives what it shows.
  await t.worker.emit('agent.status.changed', status('working', { terminalId: 'term-9' }))
  await t.worker.emit('agent.status.changed', status('working', { terminalId: undefined }))
  await t.worker.emit('agent.status.changed', status('blocked', { terminalId: 'term-9' }))
  await t.time.run(t.time.now() + 249)
  assert.equal(posts(), before)
  await t.time.run(t.time.now() + 1)
  assert.equal(posts(), before + 1)
  await t.worker.emit('agent.status.changed', status('waiting', { terminalId: 'term-9' }))
  await t.time.run(t.time.now() + 250)
  assert.equal(posts(), before + 2)
  await t.worker.deactivate()
})

test('three saves in one tick post inbox.changed once, 250 ms later', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const state: State = { version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: emptySession(100 * DAY) } }
  const t = await setup({ socket, state })
  try {
    const posts = () => t.worker.posts.filter(p => p.event === 'inbox.changed').length
    const before = posts()
    const record = (text: string) => ask(socket, { type: 'record', sessionId: S, args: { kind: 'question', ask: text, options: ['Yes', 'No'] } }, 2000)
    for (const answer of await Promise.all(['One?', 'Two?', 'Three?'].map(record))) assert.match(JSON.stringify(answer), /Recorded/)
    assert.equal(t.saved().sessions[S].ledger.items.length, 3)
    assert.equal(posts(), before)
    await t.time.run(t.time.now() + RELOAD_MS - 1)
    assert.equal(posts(), before)
    await t.time.run(t.time.now() + 1)
    assert.equal(posts(), before + 1)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a status without terminalId is ignored', async () => {
  const t = await setup({ state: { version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: emptySession(100 * DAY) } } })
  const before = t.reads.length
  await t.worker.emit('agent.status.changed', status('done', { terminalId: undefined }))
  await t.time.run()
  assert.equal(t.reads.length, before)
  await t.worker.deactivate()
})

test('a done reads the transcript; the main agent state wins over the combined one', async () => {
  const state: State = { version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: emptySession(100 * DAY) } }
  const t = await setup({ state, files: {} })
  await t.worker.emit('agent.status.changed', status('done', { mainAgent: { state: 'working', stateStartedAt: 1 } }))
  t.files.set(FILE, prompt('p-1', 'Hi') + reply('a-1', 'Ship it?'))
  await t.time.run()
  assert.equal(t.models.length, 0, 'the main agent still works')

  await t.worker.emit('agent.status.changed', status('working', { mainAgent: { state: 'done', stateStartedAt: 1 } }))
  await t.time.run()
  assert.equal(t.models.length, 1)
  // The transcript, and the plan file the done reads again (spec "The session plan", step 2).
  assert.ok(t.reads.includes(FILE) && t.reads.every(p => p === FILE || p === PLAN_FILE))
  await t.worker.deactivate()
})

test('start prunes a session with no open rows untouched for 7 days, and its terminal; a live session keeps its terminal across restarts', async () => {
  const now = 100 * DAY
  const state: State = {
    version: 1,
    terminals: { open: { sessionId: 'kept-open' }, stale: { sessionId: 'stale' }, live: { sessionId: 'recent' }, orphan: { sessionId: 'gone' } },
    sessions: {
      'kept-open': { ...emptySession(now - 30 * DAY), ledger: openLedger() },
      stale: emptySession(now - PRUNE_MS - 1),
      recent: emptySession(now - DAY),
    },
  }
  const t = await setup({ state })
  assert.deepEqual(Object.keys(t.saved().terminals), ['open', 'live'])
  assert.deepEqual(Object.keys(t.saved().sessions).sort(), ['kept-open', 'recent'])
  await t.worker.deactivate()
  const again = await setup({ state: t.saved() })
  assert.deepEqual(Object.keys(again.saved().terminals), ['open', 'live'])
  await again.worker.deactivate()
})

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
/** 60 unbound sessions of about 4.6 KB, touched 2 days ago or before: over 262144 bytes in all. */
const filler = () => Object.fromEntries(Array.from({ length: 60 }, (_, i) =>
  [`f${String(i).padStart(2, '0')}`, { ...emptySession(100 * DAY - 2 * DAY - i), cwd: `/w/${'x'.repeat(4500)}` }]))
const QUIET = 'dddddddd-1111-4222-8333-444444444444'
const QUIET_TERM = 'term_dddddddd-1111-4222-8333-444444444444'

test('after a reload, a quiet agent in another workspace has no status, and its old empty session survives start and the next save', async () => {
  const state: State = { version: 3, terminals: { [QUIET_TERM]: { sessionId: QUIET } }, panes: {}, paneLaunches: {}, sessions: { ...filler(), [QUIET]: emptySession(100 * DAY - 30 * DAY) } }
  const t = await setup({ state, terminals: [QUIET_TERM] })
  await t.worker.hooks.fire('agent.launch.before', launch(`claude --session-id ${S}`))
  await t.time.run()
  assert.ok(t.saved().sessions[QUIET])
  assert.deepEqual(t.saved().terminals[QUIET_TERM], { sessionId: QUIET })
  assert.ok(bytes(t.saved()) <= 200_000, `saved ${bytes(t.saved())} bytes`)
  await t.worker.deactivate()
})

test('an old live-bound session and an old session that holds only an open finding both survive start', async () => {
  const finding: Finding = { id: 'i1', kind: 'issue', title: 'Retry loop', detail: 'It never stops.', path: null, at: 0 }
  const old = emptySession(100 * DAY - 30 * DAY)
  const state: State = {
    version: 3, terminals: { [QUIET_TERM]: { sessionId: QUIET }, term_gone: { sessionId: 'gone' } }, panes: {}, paneLaunches: {},
    sessions: { [QUIET]: old, finding: { ...old, ledger: { ...EMPTY, findings: [finding] } }, gone: old },
  }
  const t = await setup({ state, terminals: [QUIET_TERM] })
  assert.deepEqual(Object.keys(t.saved().sessions).sort(), [QUIET, 'finding'].sort(), 'prune ran and dropped only the unbound session')
  assert.deepEqual(Object.keys(t.saved().terminals), [QUIET_TERM])
  await t.worker.deactivate()
})

test('a failed or truncated terminal list prunes nothing at start', async () => {
  const state: State = { version: 3, terminals: { term_gone: { sessionId: 'gone' } }, panes: {}, paneLaunches: {}, sessions: { gone: emptySession(100 * DAY - 30 * DAY) } }
  for (const terminals of [{ kind: 'error', error: 'no orca' }, { kind: 'ok', result: { terminals: [], truncated: true } }] as OrcaReply[]) {
    const t = await setup({ state, terminals })
    await t.worker.hooks.fire('agent.launch.before', launch(`claude --session-id ${S}`))
    await t.time.run()
    assert.ok(t.saved().sessions.gone)
    assert.deepEqual(t.saved().terminals.term_gone, { sessionId: 'gone' })
    await t.worker.deactivate()
  }
})

test('restart: a session bound to a listed terminal survives a save over the budget, then its status and prompt-start find it', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const file = `${PROJECTS}/-work-my-app-v2/${QUIET}.jsonl`
  const state: State = { version: 3, terminals: { [QUIET_TERM]: { sessionId: QUIET } }, panes: {}, paneLaunches: {}, sessions: { ...filler(), [QUIET]: emptySession(100 * DAY - 30 * DAY) } }
  const t = await setup({ socket, state, terminals: [QUIET_TERM], files: { [file]: prompt('p-1', 'Hi') + reply('a-1', 'Ship it?') } })
  try {
    await t.worker.hooks.fire('agent.launch.before', launch(`claude --session-id ${S}`))
    await t.time.run()
    assert.ok(bytes(t.saved()) <= 200_000, `saved ${bytes(t.saved())} bytes`)
    assert.ok(t.saved().sessions[QUIET])
    await t.worker.emit('agent.status.changed', status('done', { terminalId: QUIET_TERM }))
    await t.time.run()
    assert.ok(t.reads.includes(file), 'the done read the bound session\'s transcript')
    // The prompt-start raises the active turn past the ledger's turn, which the done's model run set (src/socket.ts:91-92).
    const turn = Math.max(t.saved().sessions[QUIET].activeTurn, t.saved().sessions[QUIET].ledger.turn)
    assert.equal(turn, 1, 'the done ran the model on the transcript turn')
    assert.deepEqual(await ask(socket, { type: 'prompt-start', sessionId: QUIET, terminalId: QUIET_TERM }, 2000), { text: '' })
    assert.equal(t.saved().sessions[QUIET].activeTurn, turn + 1, 'the prompt-start found the session')
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a terminal opened after the last list gets track for an old session, and a save over the budget keeps that session', async () => {
  const file = `${PROJECTS}/-work-my-app-v2/${QUIET}.jsonl`
  const state: State = { version: 3, terminals: {}, panes: {}, paneLaunches: {}, sessions: { ...filler(), [QUIET]: emptySession(100 * DAY - 3 * DAY) } }
  const t = await setup({ state, terminals: [], files: { [file]: prompt('p-1', 'Hi') + reply('a-1', 'Ship it?') } })
  await t.worker.hooks.fire('agent.launch.before', launch(`claude --resume ${QUIET}`, { terminalId: 'term_new' }))
  await t.time.run()
  assert.ok(bytes(t.saved()) <= 200_000, `saved ${bytes(t.saved())} bytes`)
  assert.ok(t.saved().sessions[QUIET])
  assert.deepEqual(t.saved().terminals.term_new, { sessionId: QUIET })
  await t.worker.deactivate()
})

test('prune keeps an alias while its target lives, so launch-id tools still reach the switched session', async () => {
  const now = 100 * DAY
  const current = 'cccccccc-1111-4222-8333-444444444444'
  const state: State = {
    version: 3, terminals: { 'term-1': { sessionId: current } }, panes: {}, paneLaunches: {},
    sessions: { [S]: emptySession(now - PRUNE_MS - 1), [current]: emptySession(now - DAY) },
    moved: { [S]: current },
  }
  const t = await setup({ state })
  assert.ok(t.saved().sessions[S], 'the launch session stays while its alias target lives')
  assert.equal(t.saved().moved?.[S], current)
  await t.worker.deactivate()
  const again = await setup({ state: t.saved() })
  assert.equal(again.saved().moved?.[S], current, 'the alias survives a restart')
  await again.worker.deactivate()
})

test('prune keeps a whole alias chain to a live session across a restart, and drops a chain with no live session', async () => {
  const now = 100 * DAY
  const [a, b, c, x, y] = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee'].map(p => `${p}-1111-4222-8333-444444444444`)
  const old = emptySession(now - PRUNE_MS - 1)
  const state: State = {
    version: 3, terminals: {}, panes: {}, paneLaunches: {},
    sessions: { [a]: old, [b]: old, [c]: emptySession(now - DAY), [x]: old, [y]: old },
    moved: { [a]: b, [b]: c, [x]: y, [y]: x },
  }
  const t = await setup({ state })
  await t.worker.deactivate()
  const again = await setup({ state: t.saved() })
  assert.deepEqual(Object.keys(again.saved().sessions).sort(), [a, b, c].sort())
  assert.deepEqual(again.saved().moved, { [a]: b, [b]: c })
  await again.worker.deactivate()
})

test('an older launch still reading its transcript does not bind over a newer launch in the same terminal', async () => {
  const t = await setup({ files: { [`${PROJECTS}/-work-my-app/${S}.jsonl`]: prompt('p-1', 'old') } })
  const older = t.worker.hooks.fire('agent.launch.before', launch(`claude --resume ${S}`))
  const newer = t.worker.hooks.fire('agent.launch.before', launch('claude'))
  await Promise.all([older, newer])
  await t.time.run()
  const bound = t.saved().terminals['term-1']?.sessionId
  assert.ok(bound && bound !== S, `the newer launch keeps the terminal, got ${bound}`)
  await t.worker.deactivate()
})

test('a new launch in a terminal ends its old Claude binding, so a press cannot reach the new process', async () => {
  const state: State = { version: 3, terminals: { 'term-1': { sessionId: S } }, panes: {}, paneLaunches: {}, sessions: { [S]: emptySession(100 * DAY) } }
  const t = await setup({ state })
  await t.worker.hooks.fire('agent.launch.before', launch('claude --continue'))
  await t.time.run()
  assert.equal(t.saved().terminals['term-1'], undefined)
  await t.worker.deactivate()
})

test('inbox.view: one section per tracked agent, newest first, with the untracked and unread counts; inbox.press sends', async () => {
  const state: State = {
    version: 1,
    terminals: { 'term-1': { sessionId: S }, 'term-2': { sessionId: 's-2' } },
    sessions: { [S]: { ...emptySession(100 * DAY), ledger: openLedger(), lastTurnId: 'p-1', unread: 1 }, 's-2': emptySession(100 * DAY - 5) },
  }
  const agents = [
    { terminalId: 'term-2', title: 'Older', agent: 'claude', state: 'working', stateStartedAt: 1 },
    { terminalId: 'term-1', title: 'Fixer', agent: 'claude', state: 'done', stateStartedAt: 1 },
    { terminalId: 'term-3', title: 'Typed by hand', agent: 'claude', state: 'done', stateStartedAt: 1 },
    { terminalId: null, title: null, agent: 'codex', state: 'working', stateStartedAt: 1 },
  ]
  const t = await setup({ state, agents })
  const id = state.sessions[S].ledger.items[0].id
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view, {
    sections: [
      {
        terminalId: 'term-1',
        sessionId: S,
        title: 'Fixer',
        drawn: JSON.stringify(['p-1', []]),
        lastActivity: 100 * DAY,
        questions: [
          {
            id,
            // The ledger's turn is not the batch's, so the question is not numbered, as in the inbox.
            handle: '',
            text: 'Ship the parser today?',
            age: '100d',
            rec: 'Yes',
            choices: [
              { option: 'Yes', label: 'Yes', isRec: true, isFolded: false },
              { option: 'No', label: 'No', isRec: false, isFolded: false },
            ],
            steps: [],
            path: null,
            label: null,
            explained: false,
            handedOff: false,
          },
        ],
        tasks: [],
        closed: { questions: NONE, tasks: NONE },
        findings: NO_FINDINGS,
        plan: null,
        planError: null,
        goal: null,
        tools: true,
        waiting: false,
        snoozed: {},
      },
      {
        terminalId: 'term-2',
        sessionId: 's-2',
        title: 'Older',
        drawn: JSON.stringify([null, []]),
        lastActivity: 100 * DAY - 5,
        questions: [],
        tasks: [],
        closed: { questions: NONE, tasks: NONE },
        findings: NO_FINDINGS,
        plan: null,
        planError: null,
        goal: null,
        tools: true,
        waiting: false,
        snoozed: {},
      },
    ],
    // The Codex agent gets its untracked note; the count covers only Claude agents.
    others: [{ key: 'agent-3', terminalId: null, title: 'Codex', agent: 'codex', waiting: false }],
    untracked: 1,
    unread: 1,
    muted: false,
    bots: null,
  })

  // agents.list's `done` lets a press go after a worker restart, before any status event.
  const out = await t.worker.request('inbox.press', { terminalId: 'term-1', sessionId: S, drawn: JSON.stringify(['p-1', []]), id, action: 'answer', answer: 'Yes' })
  assert.deepEqual(out, { ok: true, label: { text: 'Sending…', tone: 'muted', copy: null } })
  assert.deepEqual(t.host.callsOf('terminal.sendText'), [{ terminalId: 'term-1', text: 'Re "Ship the parser today?": Yes', enter: true }])
  await t.time.run(t.time.now() + RELOAD_MS)
  assert.ok(t.worker.posts.some(p => p.event === 'inbox.changed'))
  await t.worker.deactivate()
})

test('with storage near its limit every save rejects, yet inbox.press and then inbox.view read "✓ Yes" once the prompt shows', async () => {
  const text = prompt('p-1', 'Hi') + reply('a-1', 'Ship it?')
  const big: Finding = { id: 'i9', kind: 'issue', title: 'Big', detail: 'x'.repeat(120_000), path: null, at: 0 }
  const state: State = {
    version: 3, terminals: { 'term-1': { sessionId: S } }, panes: {}, paneLaunches: {},
    sessions: { [S]: { ...emptySession(100 * DAY), ledger: { ...openLedger(), findings: [big] }, lastTurnId: 'p-1', offset: Buffer.byteLength(text) } },
  }
  const agents = [{ terminalId: 'term-1', title: 'Fixer', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  const t = await setup({ state, agents, files: { [FILE]: text }, rejects: v => bytes(v) > 100_000 })
  const question = async () => (await t.worker.request('inbox.view', undefined)).sections[0].questions[0]
  const id = (await question()).id
  const out = await t.worker.request('inbox.press', { terminalId: 'term-1', sessionId: S, drawn: JSON.stringify(['p-1', []]), id, action: 'answer', answer: 'Yes' })
  assert.deepEqual(out, { ok: true, label: { text: 'Sending…', tone: 'muted', copy: null } })
  t.files.set(FILE, text + prompt('p-2', 'Re "Ship the parser today?": Yes'))
  await t.time.run(t.time.now() + 3000)
  assert.deepEqual((await question()).label, { text: '✓ Yes', tone: 'success', copy: null })
  await t.worker.deactivate()
})

test('inbox.view counts unread turns only for the sections it shows: the focused workspace, each terminal once', async () => {
  const state: State = {
    version: 1,
    terminals: { 'term-1': { sessionId: S }, 'term-2': { sessionId: 's-2' } },
    sessions: { [S]: { ...emptySession(100 * DAY), unread: 1 }, 's-2': { ...emptySession(100 * DAY), unread: 4 } },
  }
  // term-2 runs in another workspace, so agents.list (the focused workspace) leaves it out. Orca can give two
  // statuses that resolve to one terminal.
  const agents = [
    { terminalId: 'term-1', title: 'Here', agent: 'claude', state: 'done', stateStartedAt: 2 },
    { terminalId: 'term-1', title: 'Here', agent: 'claude', state: 'working', stateStartedAt: 1 },
  ]
  const t = await setup({ state, agents })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.sections.map((s: { terminalId: string }) => s.terminalId), ['term-1'])
  assert.deepEqual([view.unread, view.untracked, view.others.length], [1, 0, 0])
  await t.worker.deactivate()
})

test('inbox.view gives each section its plan, read again at a done; a changed plan tells the panel', async () => {
  const state: State = { version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: { ...emptySession(100 * DAY), cwd: WS.path } } }
  const agents = [{ terminalId: 'term-1', title: 'Fixer', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  const t = await setup({ state, agents, files: { [PLAN_FILE]: '## Parser\n- [x] Read the spec\n- [~] Write the tests\n' } })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.sections[0].plan, {
    tasks: [{ title: 'Parser', steps: [{ text: 'Read the spec', mark: 'done' }, { text: 'Write the tests', mark: 'current' }], isOpen: true }],
    done: 1,
    total: 2,
    current: [{ text: 'Write the tests', mark: 'current' }],
  })
  const posts = t.worker.posts.length
  t.files.set(PLAN_FILE, '## Parser\n- [x] Read the spec\n- [x] Write the tests\n')
  await t.worker.emit('agent.status.changed', status('done'))
  await t.time.run()
  assert.ok(t.worker.posts.slice(posts).some(p => p.event === 'inbox.changed'))
  const again = await t.worker.request('inbox.view', undefined)
  assert.equal(again.sections[0].plan?.done, 2)
  await t.worker.deactivate()
})

test("inbox.view gives each section its plan's goal line, read again when the plan file changes", async () => {
  const state: State = { version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: { ...emptySession(100 * DAY), cwd: WS.path } } }
  const agents = [{ terminalId: 'term-1', title: 'Fixer', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  const t = await setup({ state, agents, files: { [PLAN_FILE]: '# Plan\n##  Fix the parser \n- [~] Write the tests\n' } })
  assert.equal((await t.worker.request('inbox.view', undefined)).sections[0].goal, 'Fix the parser')
  const posts = t.worker.posts.length
  t.files.set(PLAN_FILE, '## Ship 0.4.0\n- [~] Write the tests\n')
  await t.worker.emit('agent.status.changed', status('done'))
  await t.time.run()
  assert.ok(t.worker.posts.slice(posts).some(p => p.event === 'inbox.changed'))
  assert.equal((await t.worker.request('inbox.view', undefined)).sections[0].goal, 'Ship 0.4.0')
  t.files.set(PLAN_FILE, '- [~] Write the tests\n')
  await t.worker.emit('agent.status.changed', status('done'))
  await t.time.run()
  assert.equal((await t.worker.request('inbox.view', undefined)).sections[0].goal, null)
  await t.worker.deactivate()
})

test("an evicted session's plan is dropped at the next list", async () => {
  const now = 100 * DAY
  // The worker's 60 s terminal list runs on a real interval: keep its callback, so the test runs the next list.
  const lists: (() => void)[] = []
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    if (ms === 60_000) lists.push(fn)
    return realSetInterval(fn, ms)
  }) as typeof setInterval
  // 50 sessions of about 4.6 KB, newer than S: over the budget, so a save 3 days later evicts the oldest, S, first.
  const big = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, { ...emptySession(now + DAY), cwd: `/w/${'x'.repeat(4500)}` }]))
  const state: State = { version: 3, terminals: { 'term-1': { sessionId: S } }, panes: {}, paneLaunches: {}, sessions: { ...big, [S]: { ...emptySession(now - 1000), cwd: WS.path } } }
  const agents = [{ terminalId: 'term-1', title: 'Fixer', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  let t: Awaited<ReturnType<typeof setup>>
  try {
    t = await setup({ state, agents, terminals: [], files: { [PLAN_FILE]: '## Old goal\n- [~] Write the tests\n', [FILE]: prompt('p-1', 'Hi') } })
  } finally {
    globalThis.setInterval = realSetInterval
  }
  assert.equal(lists.length, 1)
  assert.equal((await t.worker.request('inbox.view', undefined)).sections[0].goal, 'Old goal')
  await t.time.run(now + 3 * DAY)
  await t.worker.hooks.fire('agent.launch.before', launch('claude --session-id cccccccc-1111-4222-8333-444444444444', { terminalId: 'term-2' }))
  await t.time.run()
  assert.equal(t.saved().sessions[S], undefined, 'the save evicted S')
  t.files.set(PLAN_FILE, '## New goal\n- [~] Write the tests\n')
  lists[0]()
  await t.time.run()
  // S comes back: its section reads the plan file again, not the plan held from before it was evicted.
  await t.worker.hooks.fire('agent.launch.before', launch(`claude --resume ${S}`))
  await t.time.run()
  assert.equal((await t.worker.request('inbox.view', undefined)).sections[0].goal, 'New goal')
  await t.worker.deactivate()
})

test("inbox.view: a plan file that cannot be read, or has text but no step, gives its path as the error; a missing one gives none", async () => {
  const state: State = { version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: { ...emptySession(100 * DAY), cwd: WS.path } } }
  const agents = [{ terminalId: 'term-1', title: 'Fixer', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  const planOf = async (opts: { files?: Record<string, string>; unreadable?: string[] }) => {
    const t = await setup({ state: structuredClone(state), agents, ...opts })
    const { plan, planError } = (await t.worker.request('inbox.view', undefined)).sections[0]
    await t.worker.deactivate()
    return { plan, planError }
  }
  assert.deepEqual(await planOf({ unreadable: [PLAN_FILE] }), { plan: null, planError: PLAN_FILE })
  assert.deepEqual(await planOf({ files: { [PLAN_FILE]: 'Notes, no checkbox step\n' } }), { plan: null, planError: PLAN_FILE })
  assert.deepEqual(await planOf({ files: { [PLAN_FILE]: '  \n' } }), { plan: null, planError: null })
  assert.deepEqual(await planOf({}), { plan: null, planError: null })
})

test('inbox.view: no plan file, or an unreadable one, gives no goal line', async () => {
  const state: State = { version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: { ...emptySession(100 * DAY), cwd: WS.path } } }
  const agents = [{ terminalId: 'term-1', title: 'Fixer', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  for (const opts of [{}, { unreadable: [PLAN_FILE] }]) {
    const t = await setup({ state: structuredClone(state), agents, ...opts })
    assert.equal((await t.worker.request('inbox.view', undefined)).sections[0].goal, null)
    await t.worker.deactivate()
  }
})

test('inbox.view: Codex agents without a seen launch get the untracked section', async () => {
  const agents = [
    { terminalId: 'term-5', title: 'Codex: review', agent: 'codex', state: 'working', stateStartedAt: 1 },
    { terminalId: 'term-6', title: null, agent: 'codex', state: 'done', stateStartedAt: 1 },
  ]
  const t = await setup({ agents })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view, {
    sections: [],
    others: [
      { key: 'term-5', terminalId: 'term-5', title: 'Codex: review', agent: 'codex', waiting: false },
      { key: 'term-6', terminalId: 'term-6', title: 'Codex', agent: 'codex', waiting: false },
    ],
    untracked: 0,
    unread: 0,
    muted: false,
    bots: null,
  })
  await t.worker.deactivate()
})

test('inbox.view: a Codex launch has a hook-trust section before its first thread signal', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ socket, agents: [{ terminalId: 'term-1', title: 'Codex', agent: 'codex', state: 'waiting', stateStartedAt: 1 }] })
  const out = await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex' }))
  assert.equal(out.kind, 'continue')
  const view = await t.worker.request('inbox.view', undefined)
  assert.equal(view.sections.length, 1)
  assert.equal(view.sections[0].trustHook, true)
  assert.equal(view.sections[0].agent, 'codex')
  assert.deepEqual(view.others, [])
  assert.deepEqual(await t.worker.request('inbox.press', { terminalId: 'term-1', sessionId: view.sections[0].sessionId,
    drawn: '', id: 'i1', action: 'answer', answer: 'Yes' }), { ok: false, refused: 'invalid' })
  await t.close()
  await t.worker.deactivate()
  assert.equal(view.sections[0].waiting, true)
})

test('a Codex launch without terminal identity gets an uncertain note until a thread binds', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ socket, agents: [{ terminalId: 'term-1', title: 'Codex', agent: 'codex', state: 'working', stateStartedAt: 1 }] })
  await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex', terminalId: undefined }))
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.sections, [])
  await t.close()
  await t.worker.deactivate()
  assert.deepEqual(view.others, [{ key: 'term-1', terminalId: 'term-1', title: 'Codex', agent: 'codex', waiting: false, reason: 'launch-unmatched' }])
})

test('inbox.view: a tracked Codex thread has Claude-shaped rows and clears hook-trust after a prompt', async () => {
  const ledger = openLedger()
  const session = { ...emptySession(100 * DAY), agent: 'codex' as const, codexHome: '/codex', ledger }
  const state: State = { version: 2, terminals: { 'term-1': { sessionId: S } },
    sessions: { [S]: session }, panes: { 'pane-1': { agent: 'codex', threadId: S, codexHome: '/codex', promptHookSeen: true } } }
  const t = await setup({ state, agents: [{ terminalId: 'term-1', title: 'Codex', agent: 'codex', state: 'done', stateStartedAt: 1 }] })
  assert.equal((await t.worker.request('inbox.view', undefined)).sections[0].trustHook, true)
  await t.worker.emit('agent.status.changed', status('done', { paneKey: 'pane-1' }))
  assert.equal(t.saved().terminals['term-1'].paneKey, 'pane-1')
  const view = await t.worker.request('inbox.view', undefined)
  assert.equal(view.sections.length, 1)
  assert.equal(view.sections[0].agent, 'codex')
  assert.equal(view.sections[0].trustHook, false)
  assert.equal(view.sections[0].questions[0].text, ledger.items[0].ask)
  assert.deepEqual(view.others, [])
  await t.worker.deactivate()

  const other = await setup({ state: { ...state, terminals: { 'term-2': { sessionId: S, paneKey: 'pane-2' } }, panes: {
    ...state.panes, 'pane-2': { agent: 'codex', threadId: S, codexHome: '/codex', promptHookSeen: false },
  } }, agents: [{ terminalId: 'term-2', title: 'Codex', agent: 'codex', state: 'done', stateStartedAt: 1 }] })
  assert.equal((await other.worker.request('inbox.view', undefined)).sections[0].trustHook, true)
  await other.worker.deactivate()
})

for (const main of ['working', 'blocked', 'waiting', 'done'] as const) {
  test(`Codex mainAgent ${main} allows the press send despite combined done`, async () => {
    const ledger = openLedger()
    const session = { ...emptySession(100 * DAY), agent: 'codex' as const, codexHome: '/codex', ledger }
    const state: State = { version: 2, terminals: { 'term-1': { sessionId: S, paneKey: 'pane-1' } },
      sessions: { [S]: session }, panes: { 'pane-1': { agent: 'codex', threadId: S, codexHome: '/codex', promptHookSeen: true } } }
    const t = await setup({ state, agents: [{ terminalId: 'term-1', title: 'Codex', agent: 'codex', state: 'done', stateStartedAt: 1 }] })
    await t.worker.emit('agent.status.changed', status('done', { mainAgent: { state: main, stateStartedAt: 1 } }))
    const out = await t.worker.request('inbox.press', { terminalId: 'term-1', sessionId: S, drawn: drawnToken(session),
      id: ledger.items[0].id, action: 'answer', answer: 'Yes' })
    assert.equal(out.ok && out.label?.text, 'Sending…')
    assert.equal(t.host.callsOf('terminal.sendText').length, 1)
    await t.worker.deactivate()
  })
}

const tracked = (): State => ({ version: 1, terminals: { 'term-1': { sessionId: S } }, sessions: { [S]: emptySession(100 * DAY) } })
const listed = (state: string, over: Record<string, unknown> = {}) => ({ terminalId: 'term-1', title: 'Fixer', agent: 'claude', state, stateStartedAt: 1, ...over })

test('a waiting agent in agents.list marks its section, after an older working event', async () => {
  for (const [state, waiting] of [['blocked', true], ['waiting', true], ['working', false], ['done', false]] as const) {
    const t = await setup({ state: tracked(), agents: [listed(state)] })
    await t.worker.emit('agent.status.changed', status('working'))
    assert.equal((await t.worker.request('inbox.view', undefined)).sections[0].waiting, waiting, state)
    await t.worker.deactivate()
  }
})

test('two entries for one terminal: the first one decides', async () => {
  for (const [first, second, waiting] of [['working', 'blocked', false], ['blocked', 'working', true]] as const) {
    const t = await setup({ state: tracked(), agents: [listed(first, { stateStartedAt: 2 }), listed(second)] })
    const { sections } = await t.worker.request('inbox.view', undefined)
    assert.deepEqual(sections.map((s: { waiting: boolean }) => s.waiting), [waiting])
    await t.worker.deactivate()
  }
})

test('a waiting agent the plugin does not track is marked too', async () => {
  const t = await setup({ agents: [
    listed('blocked', { terminalId: 'term-7', title: 'Gemini', agent: 'gemini' }),
    listed('waiting', { terminalId: null, title: null, agent: 'codex' }),
  ] })
  assert.deepEqual((await t.worker.request('inbox.view', undefined)).others, [
    { key: 'term-7', terminalId: 'term-7', title: 'Gemini', agent: 'gemini', waiting: true },
    { key: 'agent-1', terminalId: null, title: 'Codex', agent: 'codex', waiting: true },
  ])
  await t.worker.deactivate()
})

test('an agent whose kind Orca gives as null keeps its tracked section and counts; an untracked one has a title', async () => {
  const t = await setup({ state: withQuestion(), agents: [listed('done', { agent: null }), listed('blocked', { agent: null, terminalId: 'term-7', title: null })] })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.sections.map((s: { questions: unknown[] }) => s.questions.length), [1])
  assert.deepEqual(view.others, [{ key: 'term-7', terminalId: 'term-7', title: 'Agent', waiting: true }])
  assert.deepEqual(t.host.callsOf('statusBar.update'), [SHOWN('2', '1 agent needs you · 1 question')])
  await t.worker.deactivate()
})

test('an untracked Claude agent that waits is in others and not in the untracked count; a quiet one only counts', async () => {
  const t = await setup({ agents: [
    listed('waiting', { terminalId: 'term-7', title: 'Typed by hand' }),
    listed('blocked', { terminalId: null, title: null }),
    listed('done', { terminalId: 'term-8' }),
  ] })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.others, [
    { key: 'term-7', terminalId: 'term-7', title: 'Typed by hand', agent: 'claude', waiting: true },
    { key: 'agent-1', terminalId: null, title: 'Claude Code', agent: 'claude', waiting: true },
  ])
  assert.equal(view.untracked, 1)
  await t.worker.deactivate()
})

test('a launch that got no tools marks its session, and its section says so', async () => {
  const t = await setup({ agents: [{ terminalId: 'term-1', title: 'Fixer', agent: 'claude', state: 'done', stateStartedAt: 1 }] })
  // No socket in the test (`tools: null`), so every launch here gets no tools, as one that sets its own --settings does.
  await t.worker.hooks.fire('agent.launch.before', launch(`claude --resume ${S} --settings x.json`))
  assert.equal(t.saved().sessions[S].tools, false)
  const view = await t.worker.request('inbox.view', undefined)
  assert.equal(view.sections[0].tools, false)
  assert.deepEqual(view.sections[0].findings, NO_FINDINGS)
  await t.worker.deactivate()
})

const SHOWN = (text: string, tooltip: string) => ({ id: 'needs-you', visible: true, icon: 'bell', tone: 'warning', text, tooltip })
const HIDDEN = { id: 'needs-you', visible: false }
const withQuestion = (): State => ({ ...tracked(), sessions: { [S]: { ...emptySession(100 * DAY), ledger: openLedger() } } })
/** A status change, then its reload 250 ms later. */
async function reload(t: Awaited<ReturnType<typeof setup>>, state = 'working') {
  await t.worker.emit('agent.status.changed', status(state))
  await t.time.run(t.time.now() + RELOAD_MS)
}

test('the status bar shows the total and the headline of the panel, once per change, and hides at zero', async () => {
  let agents = [listed('blocked'), listed('waiting', { terminalId: null, title: null })]
  const t = await setup({ state: withQuestion(), agents: () => ({ agents }) })
  const bar = () => t.host.callsOf('statusBar.update')
  assert.deepEqual(bar(), [SHOWN('3', '2 agents need you · 1 question')], 'at start')
  assert.equal(headline(needsOf(await t.worker.request('inbox.view', undefined), t.time.now())), '2 agents need you · 1 question')
  await reload(t)
  assert.equal(bar().length, 1, 'the same total sends nothing')
  agents = []
  await reload(t)
  assert.deepEqual(bar().slice(1), [HIDDEN])
  await t.worker.deactivate()
})

test('a snooze takes its row off the status bar at once', async () => {
  const state = withQuestion()
  const t = await setup({ state, agents: [listed('done')] })
  await t.worker.request('inbox.snooze', { sessionId: S, id: state.sessions[S].ledger.items[0].id, until: t.time.now() + DAY })
  await t.time.run()
  assert.deepEqual(t.host.callsOf('statusBar.update'), [SHOWN('1', '1 question'), HIDDEN])
  await t.worker.deactivate()
})

test('the 60 s timer puts a row back in the status bar once its snooze ends', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const state = withQuestion()
    const end = 100 * DAY + 1000
    const t = await setup({ state, agents: [listed('done')], storage: { snoozes: { [`${S}:${state.sessions[S].ledger.items[0].id}`]: end } } })
    await t.time.run(end)
    mock.timers.tick(60_000)
    await t.time.run()
    assert.deepEqual(t.host.callsOf('statusBar.update'), [HIDDEN, SHOWN('1', '1 question')])
    await t.close()
    await t.worker.deactivate()
  } finally {
    mock.timers.reset()
  }
})

test('a workspace change updates the status bar; a terminal rename does not', async () => {
  let lists = 0
  const t = await setup({ agents: () => (lists++, { agents: [] }) })
  const change = async (context: Record<string, unknown>) => {
    const before = lists
    await t.worker.emit('workspace.changed', { context: { branch: 'main', displayName: 'one', terminals: [], ...context } })
    await t.time.run(t.time.now() + RELOAD_MS)
    return lists - before
  }
  await change({ workspaceId: 'ws-1' })
  assert.equal(await change({ workspaceId: 'ws-1', terminals: [{ id: 'term-1', title: 'New name' }] }), 0)
  assert.equal(await change({ workspaceId: 'ws-2' }), 1)
  await t.worker.deactivate()
})

test('a workspace change with no id always updates the status bar', async () => {
  let agents: unknown[] = [listed('blocked')]
  const t = await setup({ agents: () => ({ agents }) })
  const change = async (context: Record<string, unknown>) => {
    await t.worker.emit('workspace.changed', { context: { branch: 'main', displayName: 'one', terminals: [], ...context } })
    await t.time.run(t.time.now() + RELOAD_MS)
    return t.host.callsOf('statusBar.update').at(-1)
  }
  assert.deepEqual(await change({}), SHOWN('1', '1 agent needs you'))
  agents = []
  assert.deepEqual(await change({}), HIDDEN, 'the same name and branch')
  agents = [listed('blocked')]
  assert.deepEqual(await change({ workspaceId: 'ws-2' }), SHOWN('1', '1 agent needs you'), 'the first id after none')
  await t.worker.deactivate()
})

test('a failed status bar update still tells the panel, and the next reload sends the update again', async () => {
  let fails = true
  const t = await setup({ agents: [listed('blocked')], bar: () => { if (fails) throw hostError('action_failed', 'no bar'); return { ok: true } } })
  const posts = t.worker.posts.length
  fails = false
  await reload(t)
  assert.ok(t.worker.posts.slice(posts).some(p => p.event === 'inbox.changed'))
  assert.equal(t.host.callsOf('statusBar.update').length, 2)
  await t.worker.deactivate()
})

test('the status bar only reads: it caches no status for a press, and an ended snooze stays in storage', async () => {
  const state = withQuestion()
  const snoozes = { [`${S}:gone`]: 1 }
  const t = await setup({ state, agents: [listed('done')], storage: { snoozes } })
  assert.equal(t.host.callsOf('statusBar.update').length, 1)
  assert.deepEqual((t.host.data() as { storage: Record<string, unknown> }).storage.snoozes, snoozes)
  const s = t.saved()?.sessions[S] ?? state.sessions[S]
  const id = s.ledger.items[0].id
  await t.worker.request('inbox.press', { terminalId: 'term-1', sessionId: S, drawn: drawnToken(s), id, action: 'answer', answer: 'Yes' })
  await t.time.run(t.time.now() + 30_000)
  assert.equal(t.saved().sessions[S].presses[id].state, 'sending', 'a cached `done` would make it undelivered after 10 s')
  await t.worker.deactivate()
})

test('a slow status bar run that ends after a newer one sends nothing', async () => {
  const waits: ((agents: unknown[]) => void)[] = []
  let isSlow = false
  const t = await setup({ agents: () => (isSlow ? new Promise(done => waits.push(agents => done({ agents }))) : { agents: [] }) })
  isSlow = true
  for (const run of [1, 2]) {
    // Not awaited: the test host waits there for every call that is out.
    void t.worker.emit('agent.status.changed', status('working'))
    await t.time.run(t.time.now() + RELOAD_MS)
    assert.equal(waits.length, run)
  }
  waits[1]([listed('blocked'), listed('blocked', { terminalId: 'term-2' })])
  await t.time.run()
  waits[0]([listed('blocked')])
  await t.time.run()
  assert.deepEqual(t.host.callsOf('statusBar.update'), [HIDDEN, SHOWN('2', '2 agents need you')])
  await t.worker.deactivate()
})

const notices = (t: Awaited<ReturnType<typeof setup>>) => t.host.callsOf('notifications.show')
const newSocket = () => join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
const recordRow = (socket: string, text = 'Rename the folder to tools?') =>
  ask(socket, { type: 'record', sessionId: S, args: { kind: 'question', ask: text, options: ['Yes', 'No'] } }, 2000)

test('a record call sends one notice', async () => {
  const socket = newSocket()
  const t = await setup({ socket, state: tracked() })
  await recordRow(socket)
  await t.time.run()
  assert.deepEqual(notices(t), [{ title: '1 new question', body: 'Rename the folder to tools?' }])
  await t.close()
  await t.worker.deactivate()
})

test('a row from the inbox model sends one notice; the model repeating a recorded row sends no second one', async () => {
  const files = { [FILE]: prompt('p-1', 'Hi') + reply('a-1', 'Rename the folder to tools?') }
  const model = await setup({ state: tracked(), files })
  await model.time.run()
  assert.equal(model.models.length, 1)
  assert.deepEqual(notices(model), [{ title: '1 new question', body: 'Rename the folder to tools?' }])
  await model.worker.deactivate()

  const socket = newSocket()
  const t = await setup({ socket, state: tracked() })
  await recordRow(socket)
  t.files.set(FILE, files[FILE])
  await t.worker.emit('agent.status.changed', status('done'))
  await t.time.run()
  assert.equal(t.models.length, 1)
  assert.equal(t.saved().sessions[S].ledger.items.length, 1)
  assert.equal(notices(t).length, 1)
  await t.close()
  await t.worker.deactivate()
})

test('a record whose save fails sends no notice', async () => {
  const socket = newSocket()
  const t = await setup({ socket, state: tracked(), rejects: v => JSON.stringify(v).includes('Rename the folder') })
  assert.deepEqual(await recordRow(socket), { error: 'failed' })
  await t.time.run()
  assert.deepEqual(notices(t), [])
  await t.close()
  await t.worker.deactivate()
})

test('a worker that lost the state sends no notice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oai-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...tracked(), version: 3, panes: {}, paneLaunches: {} }))
  const socket = newSocket()
  const t = await setup({ socket, store: (backup, log) => fileStore({ dir, backup, log }) })
  await fileStore({ dir, backup: { get: async () => null, set: async () => undefined }, log: () => undefined }).get('state')
  assert.deepEqual(await recordRow(socket), { maybeSaved: true })
  await t.time.run()
  assert.deepEqual(notices(t), [])
  await t.close()
  await t.worker.deactivate()
})

test('a row that waits when the worker closes sends no notice', async () => {
  const socket = newSocket()
  const t = await setup({ socket, state: tracked() })
  await recordRow(socket)
  await t.time.run(t.time.now() + 10)
  await recordRow(socket, 'Upgrade node before Friday?')
  await t.close()
  await t.time.run()
  assert.equal(notices(t).length, 1)
  await t.worker.deactivate()
})

test('a restart with open rows sends no notice', async () => {
  const t = await setup({ state: withQuestion(), agents: [listed('done')] })
  await reload(t)
  await t.time.run()
  assert.deepEqual(notices(t), [])
  await t.worker.deactivate()
})

test('a row snoozed while it waits sends no notice', async () => {
  const socket = newSocket()
  const t = await setup({ socket, state: tracked() })
  await recordRow(socket)
  await t.time.run(t.time.now() + 10)
  await recordRow(socket, 'Upgrade node before Friday?')
  const id = t.saved().sessions[S].ledger.items[1].id
  await t.worker.request('inbox.snooze', { sessionId: S, id, until: t.time.now() + DAY })
  await t.time.run()
  assert.equal(notices(t).length, 1)
  await t.close()
  await t.worker.deactivate()
})

test('mute is saved, and stops the notices', async () => {
  const socket = newSocket()
  const t = await setup({ socket, state: tracked() })
  assert.equal((await t.worker.request('inbox.view', undefined)).muted, false)
  assert.deepEqual(await t.worker.request('inbox.mute', { muted: true }), { ok: true })
  assert.equal((await t.worker.request('inbox.view', undefined)).muted, true)
  await recordRow(socket)
  await t.time.run()
  assert.deepEqual(notices(t), [])
  await t.close()
  await t.worker.deactivate()

  const restarted = await setup({ storage: (t.host.data() as { storage: Record<string, unknown> }).storage })
  assert.equal((await restarted.worker.request('inbox.view', undefined)).muted, true)
  assert.deepEqual(await restarted.worker.request('inbox.mute', { muted: false }), { ok: true })
  assert.equal((await restarted.worker.request('inbox.view', undefined)).muted, false)
  await restarted.worker.deactivate()
})

test('inbox.focusTerminal calls terminal.focus', async () => {
  const t = await setup()
  assert.deepEqual(await t.worker.request('inbox.focusTerminal', { terminalId: 'term-1' }), { ok: true })
  assert.deepEqual(t.host.callsOf('terminal.focus'), [{ terminalId: 'term-1' }])
  await t.worker.deactivate()
})

test('focused false gives an error, and a thrown error gives its message', async () => {
  const gone = () => { throw hostError('action_failed', 'No such terminal') }
  for (const [focus, error] of [[{ focused: false }, 'Orca did not move to the terminal'], [gone, 'No such terminal']] as const) {
    const t = await setup({ focus })
    assert.deepEqual(await t.worker.request('inbox.focusTerminal', { terminalId: 'term-1' }), { ok: false, error })
    await t.worker.deactivate()
  }
})

const botItem = (uid: string, over: object = {}) => ({ uid, title: `Bot title ${uid}`, chat: { id: `chat-${uid}` }, question: { text: `Bot question ${uid}?` }, snoozedUntil: null, ...over })
/** One bot, `ranger`, with these items. */
const ranger = (items: unknown[]) => (args: string[]): OrcaReply =>
  ({ kind: 'ok', result: args[1] === 'list' ? { bots: [{ id: 'ranger', name: 'Ranger', paused: false }] } : { items } })
const changes = (t: Awaited<ReturnType<typeof setup>>) => t.worker.posts.filter(p => p.event === 'inbox.changed').length

test('inbox.view comes back before the first bot read ends, and the read then tells the panel once', async () => {
  let answer = (_: OrcaReply) => {}
  const first = new Promise<OrcaReply>(r => (answer = r))
  const t = await setup({ bots: args => (args[1] === 'list' ? first : ranger([botItem('1')])(args)) })
  assert.equal((await t.worker.request('inbox.view', undefined)).bots, null)
  await t.time.run(t.time.now())
  const before = changes(t)
  answer(ranger([])(['bot', 'list']))
  await t.time.run(t.time.now())
  assert.equal(changes(t), before + 1)
  const { bots } = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(bots?.bots[0].rows, [{ key: '1', chatId: 'chat-1', title: 'Bot title 1', asks: [{ question: 'Bot question 1?', options: [] }] }])
  await t.time.run(t.time.now() + 60_000)
  assert.equal(t.botReads.length, 4, 'the reload reads once more')
  assert.equal(changes(t), before + 1, 'and equal rows do not reload the panel again')
  await t.worker.deactivate()
})

test('a status change reads the bots after 2 s, and a slow poll reads them each 5 min until close', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const t = await setup({ bots: ranger([]) })
    assert.equal(t.botReads.length, 0)
    await t.worker.emit('agent.status.changed', status('working'))
    await t.time.run(t.time.now() + 1_999)
    assert.equal(t.botReads.length, 0)
    await t.time.run(t.time.now() + 1)
    assert.equal(t.botReads.length, 2)
    await t.time.run(t.time.now() + 60_000)
    mock.timers.tick(5 * 60_000)
    await t.time.run()
    assert.equal(t.botReads.length, 4)
    await t.close()
    mock.timers.tick(5 * 60_000)
    await t.time.run()
    assert.equal(t.botReads.length, 4)
    await t.worker.deactivate()
  } finally {
    mock.timers.reset()
  }
})

test('a bot read that ends after close tells the panel nothing', async () => {
  let answer = (_: OrcaReply) => {}
  const t = await setup({ bots: () => new Promise(r => (answer = r)) })
  await t.worker.request('inbox.view', undefined)
  await t.time.run(t.time.now())
  const before = changes(t)
  await t.close()
  answer(ranger([])(['bot', 'list']))
  await t.time.run()
  assert.equal(changes(t), before)
  assert.equal(t.botReads.length, 1, 'no item read starts')
  await t.worker.deactivate()
})

test('bot rows send no notice, leave the status bar alone, and are not saved', async () => {
  const t = await setup({ state: withQuestion(), agents: [listed('done')], bots: ranger([botItem('1')]) })
  await t.worker.request('inbox.view', undefined)
  await t.time.run()
  await reload(t)
  await t.time.run()
  assert.equal((await t.worker.request('inbox.view', undefined)).bots?.bots[0].rows.length, 1)
  assert.deepEqual(notices(t), [])
  assert.deepEqual(t.host.callsOf('statusBar.update'), [SHOWN('1', '1 question')])
  assert.doesNotMatch(JSON.stringify(t.host.data()), /Bot (title|question)|Ranger/i)
  await t.worker.deactivate()
})

test('inbox.openBotChat opens a chat of the current rows, and says why when Orca does not', async () => {
  const replies: OrcaReply[] = [
    { kind: 'ok', result: { focused: true } },
    { kind: 'error', error: 'Ranger has no chat chat-1' },
    { kind: 'uncertain', error: 'no answer in 10 s', operationId: null },
  ]
  const timeouts: unknown[] = []
  const t = await setup({ bots: ranger([botItem('1'), botItem('2', { chat: { id: 'chat-2', gone: true } })]), orca: async (_, ms) => (timeouts.push(ms), replies.shift()!) })
  const press = (botId: string, chatId: string) => t.worker.request('inbox.openBotChat', { botId, chatId })
  assert.equal((await press('ranger', 'chat-1')).ok, false, 'nothing is read yet')
  await t.worker.request('inbox.view', undefined)
  await t.time.run()
  for (const [botId, chatId] of [['ranger', 'chat-9'], ['ranger', 'chat-2'], ['scout', 'chat-1'], ['ranger', null as never]])
    assert.deepEqual(await press(botId, chatId), { ok: false, error: 'This chat is not in the list any more' })
  assert.deepEqual(t.orcaRuns, [])
  assert.deepEqual(await press('ranger', 'chat-1'), { ok: true })
  assert.deepEqual(t.orcaRuns, [['bot', 'chats', 'open', 'chat-1', '--bot', 'ranger', '--focus']])
  assert.deepEqual(await press('ranger', 'chat-1'), { ok: false, error: 'Ranger has no chat chat-1' })
  assert.deepEqual(await press('ranger', 'chat-1'), { ok: false, error: 'no answer in 10 s' })
  assert.deepEqual(timeouts, [10_000, 10_000, 10_000])
  await t.worker.deactivate()
})

test('inbox.copy writes the clipboard, and says why when it cannot', async () => {
  const t = await setup()
  assert.deepEqual(await t.worker.request('inbox.copy', { text: 'PORT=4000' }), { ok: true })
  assert.deepEqual(t.copied, ['PORT=4000'])
  await t.worker.deactivate()
  const failing = await setup({ copyFails: true })
  assert.deepEqual(await failing.worker.request('inbox.copy', { text: 'x' }), { ok: false, error: 'no clipboard command on this system' })
  await failing.worker.deactivate()
})

test('inbox.openFile opens the file in the one local workspace that holds the folder, by its path relative to it', async () => {
  /** Opens `path` for a session in `cwd`, and gives the outcome and the editor.open calls. */
  const openIn = async (cwd: string, path: string, opts: { list?: unknown[]; truncated?: boolean } = {}) => {
    const state: State = { version: 1, terminals: {}, sessions: { [S]: { ...emptySession(100 * DAY), cwd } } }
    const t = await setup({ state, ...opts })
    const out = await t.worker.request('inbox.openFile', { sessionId: S, path })
    const calls = t.host.callsOf('editor.open')
    await t.worker.deactivate()
    return { out, calls }
  }
  const sub = `${WS.path}/pkg`
  assert.deepEqual(await openIn(sub, 'src/a.ts'), { out: { ok: true }, calls: [{ workspaceId: WS.id, path: 'pkg/src/a.ts' }] })
  assert.deepEqual((await openIn(sub, `${WS.path}/README.md`)).calls, [{ workspaceId: WS.id, path: 'README.md' }], 'an absolute path inside')
  const remote = { ...WS, id: 'ws-remote', hostId: 'ssh:box' }
  assert.deepEqual((await openIn(sub, 'a.ts', { list: [remote, WS] })).calls, [{ workspaceId: WS.id, path: 'pkg/a.ts' }], 'the same path on another host is not this one')
  const B = { ...WS, id: 'ws-b', path: '/a/b' }
  const BC = { ...WS, id: 'ws-bc', path: '/a/bc', hostId: 'local' }
  const FOLDER = { ...WS, id: 'ws-a', kind: 'folder', path: '/a' }
  const WT = { ...WS, id: 'ws-wt', path: '/a/wt', hostId: 'local' }
  assert.deepEqual((await openIn('/a/wt/sub', 'x.ts', { list: [FOLDER, WT] })).calls, [{ workspaceId: 'ws-wt', path: 'sub/x.ts' }], 'the deepest workspace wins')
  assert.deepEqual((await openIn('/a/bc', 'x.ts', { list: [B, BC] })).calls, [{ workspaceId: 'ws-bc', path: 'x.ts' }], '/a/b does not hold /a/bc')

  const fails = async (cwd: string, path: string, error: string, opts: { list?: unknown[]; truncated?: boolean } = {}) =>
    assert.deepEqual(await openIn(cwd, path, opts), { out: { ok: false, error }, calls: [] })
  await fails(sub, '../../../etc/hosts', 'File is outside this workspace')
  await fails(sub, '/etc/hosts', 'File is outside this workspace')
  await fails('/a/bc', 'x.ts', 'No workspace holds this folder', { list: [B, remote] })
  await fails(sub, 'a.ts', 'More than one workspace holds this folder', { list: [{ ...WS, path: '/work' }, WS, { ...WS, id: 'ws-2', hostId: 'local' }] })
  await fails(sub, 'a.ts', 'Orca listed only some workspaces', { truncated: true })
})

test('a snooze saves under its own key and leaves the state alone, survives a restart, and is dropped once it ends; the inbox: text still lists the row', async () => {
  const HOUR = 60 * 60 * 1000
  const ledger = openLedger()
  const id = ledger.items[0].id
  const state: State = { version: 3, terminals: { 'term-1': { sessionId: S } }, panes: {}, paneLaunches: {}, sessions: { [S]: { ...emptySession(100 * DAY), ledger } } }
  const agents = [{ terminalId: 'term-1', title: 'Agent', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ state, agents, socket })
  const until = 100 * DAY + HOUR
  const before = JSON.stringify(t.saved())
  assert.deepEqual(await t.worker.request('inbox.snooze', { sessionId: S, id, until }), { ok: true })
  const storage = () => (t.host.data() as { storage: Record<string, unknown> }).storage
  assert.deepEqual(storage().snoozes, { [`${S}:${id}`]: until })
  assert.equal(JSON.stringify(t.saved()), before, 'the state, and its version 3, do not change')
  assert.deepEqual(await t.worker.request('inbox.snooze', { sessionId: S, id, until: 100 * DAY }), { ok: false, error: 'Not a snooze' }, 'a time already past')
  const section = (await t.worker.request('inbox.view', undefined)).sections[0]
  assert.deepEqual(section.snoozed, { [id]: until })
  assert.equal(section.questions.length, 1, 'the worker still sends the row; the panel hides it')
  const told = await ask(socket, { type: 'inbox-text', sessionId: S, prompt: 'next' }, 2000)
  assert.match(String(told.text), /Ship the parser today\?/, 'the agent still sees the row open')
  await t.close()
  await t.worker.deactivate()

  const restarted = await setup({ state: t.saved(), storage: { snoozes: storage().snoozes }, agents })
  assert.deepEqual((await restarted.worker.request('inbox.view', undefined)).sections[0].snoozed, { [id]: until }, 'kept across a restart')
  await restarted.worker.deactivate()

  const ended = await setup({ state: t.saved(), storage: { snoozes: storage().snoozes }, agents, clockAt: until })
  assert.deepEqual((await ended.worker.request('inbox.view', undefined)).sections[0].snoozed, {})
  assert.deepEqual((ended.host.data() as { storage: Record<string, unknown> }).storage.snoozes, {}, 'dropped from storage once it ends')
  await ended.worker.deactivate()
})

// The live check (docs/live-check.md): the launch gives `<repoId>::<path>`, workspace.list gives `identity:<key>`.
test('repro: a launch workspaceId that workspace.list does not give still finds the transcript, and a restart keeps the terminal', async () => {
  const LIVE_WS = { ...WS, id: 'identity:wt2:local:x' }
  const t = await setup({ files: {}, list: [LIVE_WS] })
  const out = await t.worker.hooks.fire('agent.launch.before', launch(`claude --session-id ${S}`, { workspaceId: `repo-1::${WS.path}` }))
  assert.equal(out.kind, 'continue')
  t.files.set(FILE, prompt('p-1', 'Hi') + reply('a-1', 'Ship it?'))
  await t.worker.emit('agent.status.changed', status('done'))
  await t.time.run()
  assert.equal(t.models.length, 1, 'the turn was read and the inbox model ran')
  assert.ok(t.saved().sessions[S].offset > 0)
  const again = await setup({ files: { [FILE]: t.files.get(FILE)! }, list: [LIVE_WS], state: t.saved() })
  assert.deepEqual(Object.keys(again.saved().terminals), ['term-1'])
  await t.worker.deactivate()
  await again.worker.deactivate()
})

/** The worker over a mock host whose log lines are kept, and whose storage load can be held forever. */
async function logged(opts: { hang?: boolean; tools?: { socketPath: string; mcpServer: string; promptHook: string } } = {}) {
  const time = fakeClock(100 * DAY)
  const logs: string[] = []
  const host = mockHost({ storage: {}, results: { 'agents.list': { agents: [] } } })
  const deps = { clock: time.clock, home: HOME, tools: opts.tools ?? null, copy: async () => {}, model: async (): Promise<ModelResult> => ({ ok: false, reason: 'failed', detail: '', ms: 1 }), listDirs: async () => [], readFile: async () => null, readFrom: async () => null }
  const hung = { get: () => new Promise<never>(() => {}), set: async () => {}, delete: async () => {} }
  const wrap = (orca: Parameters<typeof createWorker>[0]) =>
    ({ ...orca, log: (m: string) => void logs.push(m), ...(opts.hang ? { storage: hung } : {}) }) as typeof orca
  let made: ReturnType<typeof createWorker> | null = null
  const worker = await mountWorker({ default: (orca: Parameters<typeof createWorker>[0]) => (made = createWorker(wrap(orca), deps)) }, { host })
  await time.run()
  return { worker, time, logs, launches: () => logs.filter(l => l.startsWith('launch: ')), close: async () => { await made?.close() } }
}

test('each launch logs one line with its tag and why it was not tagged, never the command', async () => {
  const t = await logged()
  assert.equal(t.logs[0], 'start: hooks registered')
  await t.worker.hooks.fire('agent.launch.before', launch('claude "secret prompt"', { workspaceKind: 'worktree' }))
  await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex' }))
  await t.worker.hooks.fire('agent.launch.before', launch('claude', { terminalId: undefined, workspaceKind: 'folder' }))
  await t.worker.hooks.fire('agent.launch.before', launch('claude --continue'))
  assert.deepEqual(t.launches(), [
    'launch: agent=claude terminal=yes workspaceKind=worktree tagged=new tools=no reason=-',
    'launch: agent=codex terminal=yes workspaceKind=none tagged=no tools=no reason=not-claude',
    'launch: agent=claude terminal=no workspaceKind=folder tagged=new tools=no reason=-',
    'launch: agent=claude terminal=yes workspaceKind=none tagged=no tools=no reason=continue',
  ])
  assert.ok(t.logs.every(l => !l.includes('secret')))
  await t.worker.deactivate()
})

test('Claude and Codex launches use copied scripts beside the socket', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'inbox-scripts-')), 'worker.sock')
  const t = await logged({ tools: { socketPath: socket, ...binPaths() } })
  const claude = await t.worker.hooks.fire('agent.launch.before', launch('claude', { terminalId: undefined }))
  const codex = await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex', terminalId: undefined }))
  const claudeCommand = String(claude.event.command)
  const codexCommand = String(codex.event.command)
  for (const command of [claudeCommand, codexCommand]) {
    assert.ok(command.includes(join(socket, '..', 'bin', 'mcp-server.mjs')))
    assert.ok(command.includes(join(socket, '..', 'bin', 'prompt-hook.mjs')))
    assert.ok(!command.includes(dirname(binPaths().mcpServer)))
  }
  assert.ok(codexCommand.includes(join(socket, '..', 'bin', 'codex-notify.mjs')))
  await t.close()
  await t.worker.deactivate()
})

test('script copy failure logs and uses install paths for the launch', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'inbox-scripts-')), 'worker.sock')
  const install = join(socket, '..', 'missing-bin')
  const t = await logged({ tools: { socketPath: socket, mcpServer: join(install, 'mcp-server.mjs'), promptHook: join(install, 'prompt-hook.mjs') } })
  const result = await t.worker.hooks.fire('agent.launch.before', launch('codex', { agent: 'codex', terminalId: undefined }))
  assert.match(String(result.event.command), /missing-bin\/mcp-server\.mjs/)
  assert.ok(t.logs.some(line => line.startsWith('scripts: could not copy: ')))
  await t.close()
  await t.worker.deactivate()
})

test('the hook is registered before the state loads: a launch while storage never answers is still tagged and logged', async () => {
  const t = await logged({ hang: true })
  assert.equal(t.logs[0], 'start: hooks registered')
  const fired = t.worker.hooks.fire('agent.launch.before', launch('claude'))
  await t.time.run()
  const out = await fired
  assert.ok(out.kind === 'continue' && /--session-id \S+/.test(String(out.event.command)))
  assert.deepEqual(t.launches(), ['launch: agent=claude terminal=yes workspaceKind=none tagged=new tools=no reason=-'])
  await t.worker.deactivate()
})

test("a worker that orca plugin check or test starts gets no socket, so it never replaces the live worker's", () => {
  assert.equal(liveTools({ ORCA_PLUGIN_TEST_ROOT: '/some/plugin' }), null)
  assert.match(liveTools({})?.socketPath ?? '', /worker\.sock$/)
  assert.equal(liveTools({}, '/home/someone')?.chatFile, '/home/someone/.orca-agent-inbox/socket-path')
})

test('the tracker saves through the injected store, and snoozes stay in Orca storage', async () => {
  const ledger = openLedger()
  const id = ledger.items[0].id
  const state: State = { version: 3, terminals: { 'term-1': { sessionId: S } }, panes: {}, paneLaunches: {}, sessions: { [S]: { ...emptySession(100 * DAY), ledger } } }
  const kept = new Map<string, unknown>([['state', state]])
  const store: WorkerDeps['store'] = () => ({ get: async key => kept.get(key) ?? null, set: async (key, value) => void kept.set(key, value) })
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const agents = [{ terminalId: 'term-1', title: 'Agent', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  const t = await setup({ socket, store, agents })
  try {
    assert.match(JSON.stringify(await ask(socket, { type: 'record', sessionId: S, args: { kind: 'question', ask: 'Stored?', options: ['Yes', 'No'] } }, 2000)), /Recorded/)
    assert.ok((kept.get('state') as CurrentState).sessions[S].ledger.items.some(i => i.ask === 'Stored?'))
    const storage = () => (t.host.data() as { storage: Record<string, unknown> }).storage
    assert.equal(storage().state, undefined, 'the host storage has no state write')
    const until = 100 * DAY + 60 * 60 * 1000
    assert.deepEqual(await t.worker.request('inbox.snooze', { sessionId: S, id, until }), { ok: true })
    assert.deepEqual(storage().snoozes, { [`${S}:${id}`]: until })
    assert.equal(kept.has('snoozes'), false)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a worker that orca plugin check or test starts gets no file store and creates no file', () => {
  const home = mkdtempSync(join(tmpdir(), 'oai-'))
  assert.equal(liveStore({ ORCA_PLUGIN_TEST_ROOT: '/x' }, home), undefined)
  assert.deepEqual(readdirSync(home), [])
  assert.equal(typeof liveStore({}, home), 'function')
  assert.deepEqual(readdirSync(home), [], 'making the hook touches no file')
})

test('a state file that upgradeState rejects stays byte-identical through tracking and record calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oai-'))
  const bad = JSON.stringify({ version: 3, terminals: {}, panes: {}, paneLaunches: {}, sessions: { [S]: { ...emptySession(100 * DAY), ledger: { ...EMPTY, items: [null] } } } })
  writeFileSync(join(dir, 'state.json'), bad)
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const t = await setup({ socket, files: { [FILE]: prompt('p-1', 'Hi') }, store: (backup, log) => fileStore({ dir, backup, log }) })
  try {
    // The start does real file work, which setup's fake-clock run does not wait for.
    const failed = () => t.worker.logs.some(l => l.startsWith('start:') && l !== 'start: hooks registered')
    for (let i = 0; i < 200 && !failed(); i++) await new Promise(r => setTimeout(r, 10))
    assert.ok(failed(), `logs: ${t.worker.logs.join(' | ')}`)
    await t.worker.hooks.fire('agent.launch.before', launch(`claude --session-id ${S}`))
    await t.worker.emit('agent.status.changed', status('working'))
    await t.time.run()
    const answer = await ask(socket, { type: 'record', sessionId: S, args: { kind: 'question', ask: 'Saved?', options: ['Yes', 'No'] } }, 2000)
    // The latched save rejects, and so does the save of the undo (src/turns.ts:520-521): the agent hears "may have been saved".
    assert.deepEqual(answer, { maybeSaved: true })
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), bad)
    assert.deepEqual(readdirSync(dir).filter(n => n.startsWith('state.json.tmp-')), [])
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

test('a record or close that a replaced worker cannot save gets an error, and leaves no trace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oai-'))
  const ledger = openLedger()
  const id = ledger.items[0].id
  const state: State = { version: 3, terminals: { 'term-1': { sessionId: S } }, panes: {}, paneLaunches: {}, sessions: { [S]: { ...emptySession(100 * DAY), ledger } } }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state))
  const socket = join(mkdtempSync(join(tmpdir(), 'oai-')), 'w.sock')
  const agents = [{ terminalId: 'term-1', title: 'Agent', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  const store: WorkerDeps['store'] = (backup, log) => fileStore({ dir, backup, log })
  const t = await setup({ socket, store, agents })
  const record = (text: string) => ask(socket, { type: 'record', sessionId: S, args: { kind: 'question', ask: text, options: ['Yes', 'No'] } }, 2000)
  const rows = async () => (await t.worker.request('inbox.view', undefined)).sections[0]
  try {
    assert.match(JSON.stringify(await record('Before?')), /Recorded/)
    const before = await rows()
    // The next worker starts on the same folder and takes ownership.
    const next = fileStore({ dir, backup: { get: async () => null, set: async () => undefined }, log: () => undefined })
    await next.get('state')
    const saved = readFileSync(join(dir, 'state.json'), 'utf8')
    // The undo's save rejects too, so the client reads "may have been saved, call again": an MCP error, never "Recorded".
    assert.deepEqual(await record('After?'), { maybeSaved: true })
    assert.deepEqual(await ask(socket, { type: 'close', sessionId: S, args: { id, answer: 'Yes' } }, 2000), { maybeSaved: true })
    assert.deepEqual(await rows(), before, 'both changes are undone in memory')
    // Background writes: a launch still runs, and a status and the shutdown do not throw.
    const fired = await t.worker.hooks.fire('agent.launch.before', launch('claude'))
    assert.equal(fired.kind, 'continue')
    await t.worker.emit('agent.status.changed', status('done'))
    await t.time.run()
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), saved)
    assert.equal(t.worker.logs.filter(l => l === 'turns: another worker owns the state').length, 1)
  } finally {
    await t.close()
    await t.worker.deactivate()
  }
})

const HANDOFF_ISSUE: Finding = { id: 'i7', kind: 'issue', title: 'The retry loop never backs off!', detail: 'Each retry fires at once.', path: 'src/fetch.ts', at: 0 }
const HANDOFF_TASK: Item = { id: 't3', kind: 'task', label: null, ask: 'Rotate the API key', options: [], rec: null, helps: [], turn: 1, at: 0, from: 'record', path: null }
const HANDOFF_QUESTION: Item = { ...HANDOFF_TASK, id: 'q4', kind: 'question', ask: 'Ship it?', options: ['Yes', 'No'] }

/** A session in WS.path with an open issue, task and question, and a worker whose `orca` answers with `reply`. */
async function handoffSetup(reply: (args: string[]) => Promise<OrcaReply>, state?: State, rejects?: (value: unknown) => boolean) {
  const ledger = { ...EMPTY, items: [HANDOFF_TASK, HANDOFF_QUESTION], findings: [HANDOFF_ISSUE] }
  const fresh: State = { version: 3, terminals: { 'term-1': { sessionId: S } }, panes: {}, paneLaunches: {}, sessions: { [S]: { ...emptySession(100 * DAY), ledger, cwd: WS.path } } }
  const agents = [{ terminalId: 'term-1', title: 'Agent', agent: 'claude', state: 'done', stateStartedAt: 1 }]
  const t = await setup({ state: state ?? fresh, agents, orca: reply, rejects })
  const view = async () => (await t.worker.request('inbox.view', undefined)).sections[0]
  return { ...t, view }
}

const created = (prompt: string, over: Record<string, unknown> = {}): OrcaReply => ({
  kind: 'ok',
  result: {
    worktree: { displayName: 'the-retry-loop-never-backs-off', path: '/w/the-retry-loop-never-backs-off' },
    launch: { outcome: { kind: 'terminal', handle: 'term_9' }, prompt: { delivery: 'submit', outcome: prompt }, operationId: 'op-1', ...over },
  },
})

test('Hand off runs one orca worktree create with the row text, reads "✓ Handed off to <name>", keeps the receipt across a restart, and sends the agent nothing', async () => {
  const t = await handoffSetup(async () => created('handed-to-terminal'))
  const out = await t.worker.request('inbox.handoff', { sessionId: S, id: 'i7' })
  assert.deepEqual(out, { ok: true, label: { text: '✓ Handed off to the-retry-loop-never-backs-off', tone: 'success', copy: null } })
  assert.deepEqual(t.orcaRuns, [[
    'worktree', 'create', '--name', 'the-retry-loop-never-backs-off', '--repo', `path:${WS.path}`, '--parent-worktree', `path:${WS.path}`,
    '--agent', 'claude', '--prompt', 'Issue: The retry loop never backs off! Each retry fires at once. File: src/fetch.ts',
  ]])
  assert.deepEqual(t.saved().sessions[S].presses.i7.handoff, { worktree: 'the-retry-loop-never-backs-off', operationId: 'op-1', outcome: 'started' })
  const row = (await t.view()).findings.issues[0]
  assert.equal(row.handedOff, true, 'the row has no Hand off')
  assert.equal(row.label?.text, '✓ Handed off to the-retry-loop-never-backs-off')
  assert.equal(t.host.callsOf('terminal.sendText').length, 0, 'no text goes to the agent')
  assert.deepEqual(await t.worker.request('inbox.handoff', { sessionId: S, id: 'i7' }), { ok: false, error: 'Handed off already' })
  assert.equal(t.orcaRuns.length, 1)

  // A task gives its ask; a question cannot be handed off.
  await t.worker.request('inbox.handoff', { sessionId: S, id: 't3' })
  assert.deepEqual(t.orcaRuns[1].slice(3, 4), ['rotate-the-api-key'])
  assert.equal(t.orcaRuns[1].at(-1), 'Rotate the API key')
  assert.deepEqual(await t.worker.request('inbox.handoff', { sessionId: S, id: 'q4' }), { ok: false, error: 'Only an open finding or task can be handed off' })
  assert.equal(t.orcaRuns.length, 2)
  await t.worker.deactivate()

  const restarted = await handoffSetup(async () => created('handed-to-terminal'), t.saved())
  const again = (await restarted.view()).findings.issues[0]
  assert.equal(again.handedOff, true, 'the receipt survives a restart')
  assert.equal(again.label?.text, '✓ Handed off to the-retry-loop-never-backs-off')
  assert.deepEqual(restarted.saved().sessions[S].presses.i7.handoff?.operationId, 'op-1')
  await restarted.worker.deactivate()
})

test('each Hand off outcome gives its label; after any outcome but a clean error the row has no Hand off; nothing is retried', async () => {
  const cases: { reply: OrcaReply; text: string; handedOff: boolean; ok: boolean }[] = [
    { reply: created('not-delivered'), text: 'Worktree the-retry-loop-never-backs-off made, agent not started', handedOff: true, ok: true },
    { reply: created('handed-to-terminal', { outcome: undefined }), text: 'Worktree the-retry-loop-never-backs-off made, agent not started', handedOff: true, ok: true },
    { reply: { kind: 'uncertain', error: 'no answer in 60 s', operationId: null }, text: 'Hand off may have started: check worktree the-retry-loop-never-backs-off', handedOff: true, ok: true },
    { reply: { kind: 'uncertain', error: 'unknown', operationId: 'op-2' }, text: 'Hand off may have started: check worktree the-retry-loop-never-backs-off', handedOff: true, ok: true },
    { reply: { kind: 'error', error: 'No repo at path' }, text: 'No repo at path', handedOff: false, ok: false },
  ]
  for (const c of cases) {
    const t = await handoffSetup(async () => c.reply)
    const out = await t.worker.request('inbox.handoff', { sessionId: S, id: 'i7' })
    assert.deepEqual(out, c.ok ? { ok: true, label: { text: c.text, tone: 'danger', copy: null } } : { ok: false, error: c.text })
    const row = (await t.view()).findings.issues[0]
    assert.equal(row.handedOff, c.handedOff, c.text)
    if (c.ok) assert.equal(row.label?.text, c.text)
    else assert.equal(row.label, null, 'a clean error leaves the row as it was')
    assert.equal(t.orcaRuns.length, 1, 'no automatic retry')
    assert.equal(t.host.callsOf('terminal.sendText').length, 0)
    await t.worker.deactivate()
  }
})

test('a hand-off whose first save rejects runs no worktree create, leaves no "Handing off…", and a later hand-off runs', async () => {
  const storage = { fails: true }
  const t = await handoffSetup(async () => created('handed-to-terminal'), undefined, () => storage.fails)
  const first = await t.worker.request('inbox.handoff', { sessionId: S, id: HANDOFF_ISSUE.id })
  assert.equal(first.ok, false)
  assert.deepEqual(t.orcaRuns, [])
  const issue = (await t.view()).findings.issues.find((f: { id: string }) => f.id === HANDOFF_ISSUE.id)
  assert.equal(issue.label, null)
  storage.fails = false
  const second = await t.worker.request('inbox.handoff', { sessionId: S, id: HANDOFF_ISSUE.id })
  assert.equal(second.ok, true)
  assert.equal(t.orcaRuns.length, 1)
  assert.deepEqual(t.orcaRuns[0].slice(0, 2), ['worktree', 'create'])
  await t.worker.deactivate()
})

test('C3: a reply still sending on a handed-off task keeps the receipt across a restart, so a second hand-off is refused', async () => {
  const handoff = { worktree: 'rotate-the-api-key', operationId: 'op-1', outcome: 'started' as const }
  const ledger = { ...EMPTY, items: [HANDOFF_TASK, HANDOFF_QUESTION], findings: [HANDOFF_ISSUE] }
  const presses = { [HANDOFF_TASK.id]: { state: 'sending' as const, kind: 'reply' as const, answer: 'Any news?', text: 'Re the task', at: 1, handoff } }
  const state: State = { version: 3, terminals: { 'term-1': { sessionId: S } }, panes: {}, paneLaunches: {}, sessions: { [S]: { ...emptySession(100 * DAY), ledger, presses, cwd: WS.path } } }
  const t = await handoffSetup(async () => created('handed-to-terminal'), state)
  assert.deepEqual(await t.worker.request('inbox.handoff', { sessionId: S, id: HANDOFF_TASK.id }), { ok: false, error: 'Handed off already' })
  assert.deepEqual(t.orcaRuns, [])
  await t.worker.deactivate()
})

test('two Hand off presses at once start one hand-off', async () => {
  const waiting: ((reply: OrcaReply) => void)[] = []
  const t = await handoffSetup(() => new Promise(resolve => waiting.push(resolve)))
  const first = t.worker.request('inbox.handoff', { sessionId: S, id: 'i7' })
  const second = t.worker.request('inbox.handoff', { sessionId: S, id: 'i7' })
  await t.time.run()
  for (const finish of waiting) finish(created('handed-to-terminal'))
  const outs = await Promise.all([first, second])
  assert.equal(t.orcaRuns.length, 1, 'one orca run')
  assert.equal(outs.filter(o => o.ok).length, 1)
  await t.worker.deactivate()
})

test('a hand-off saved while its run was out reads "may have started" after a restart, and a later press keeps the receipt', async () => {
  let finish: (reply: OrcaReply) => void = () => {}
  const t = await handoffSetup(() => new Promise(resolve => (finish = resolve)))
  const out = t.worker.request('inbox.handoff', { sessionId: S, id: 't3' })
  await t.time.run()
  assert.equal(t.saved().sessions[S].presses.t3.handoff?.outcome, 'running')
  const mid = t.saved()
  finish(created('handed-to-terminal'))
  await out
  await t.worker.deactivate()

  const restarted = await handoffSetup(async () => created('handed-to-terminal'), mid)
  const row = (await restarted.view()).tasks[0]
  assert.equal(row.label?.text, 'Hand off may have started: check worktree rotate-the-api-key')
  assert.equal(row.handedOff, true)
  await restarted.worker.request('inbox.press', { terminalId: 'term-1', sessionId: S, drawn: '', id: 't3', action: 'explain' })
  assert.equal((await restarted.view()).tasks[0].handedOff, true, 'Explain replaces the label but keeps the receipt')
  await restarted.worker.deactivate()
})

test('readFromOrNull reads from an offset; a missing file or one shorter than the offset gives null', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'inbox-tail-')), 'session.jsonl')
  assert.equal(await readFromOrNull(path, 0), null)
  writeFileSync(path, 'abcdef')
  assert.equal((await readFromOrNull(path, 2))?.toString(), 'cdef')
  assert.equal((await readFromOrNull(path, 6))?.toString(), '')
  writeFileSync(path, 'abc')
  assert.equal(await readFromOrNull(path, 4), null, 'a replaced, shorter file: confirm() reads it whole')
})

// Chats (docs/orca-features-spec.md, part 3).
const APP = { ...WS, id: 'ws-app', name: 'app', path: '/work/app' }
const BOT_HOME = { ...WS, id: 'ws-bot', name: 'bot', path: `${HOME}/.orca/bots/b-1/home` }
const inChat = (chatId: string, sessionId: string, over: Record<string, unknown> = {}) =>
  status('working', { workspaceId: null, workspaceListId: APP.id, paneKey: `structured-agent-session-${chatId}:leaf`, terminalId: undefined, sessionId, ...over })
const chatRow = (sessionId: string, over: Record<string, unknown> = {}) =>
  ({ terminalId: null, title: 'A chat', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId, ...over })
const claude = (id: string) => ({ agent: 'claude', id })
const codex = (id: string, source = 'user') => ({ agent: 'codex', id, source })
const asks = (text: string) => ({ kind: 'question', ask: text, options: ['Yes', 'No'], rec: 'Yes' })
const chatCall = (socket: string, caller: unknown, args: Record<string, unknown>, type = 'record') => ask(socket, { type, caller, args }, TIMEOUT_MS)

/** A failed test leaves its socket open, which would keep the whole run alive. */
const openSockets: (() => Promise<void> | undefined)[] = []
after(async () => { for (const close of openSockets) await close() })

/** A worker that saw a Claude chat (chat-1, session agent-1) and a Codex chat (chat-2, thread-2) in the workspace `app`. `rows` is what Orca lists; change it as Orca's list changes. */
async function chatSetup(opts: Parameters<typeof setup>[0] = {}) {
  const socket = opts.socket ?? newSocket()
  const rows: unknown[] = [chatRow('agent-1'), chatRow('thread-2', { agent: 'codex' })]
  const t = await setup({ list: [WS, APP, BOT_HOME], agents: () => ({ agents: rows }), ...opts, socket })
  openSockets.push(t.close)
  await t.worker.emit('agent.status.changed', inChat('chat-1', 'agent-1'))
  await t.worker.emit('agent.status.changed', inChat('chat-2', 'thread-2'))
  await t.time.run()
  const view = async () => t.worker.request('inbox.view', undefined)
  const items = (key: string) => t.saved().sessions[key]?.ledger.items.map(i => i.ask)
  return { ...t, socket, rows, view, items, end: async () => { await t.close(); await t.worker.deactivate() } }
}

test('a Claude chat and a Codex chat each record into a session of their own, with one notice for each row', async () => {
  const t = await chatSetup()
  const one = await chatCall(t.socket, claude('chat-1'), asks('Merge PR 12?'))
  assert.match(one.text, /^Recorded\. .* Open here: i1 "Merge PR 12\?"\.$/)
  await t.time.run()
  await chatCall(t.socket, codex('thread-2'), { kind: 'task', ask: 'Sign in to npm' })
  await t.time.run()
  assert.deepEqual(t.items('chat:chat-1'), ['Merge PR 12?'])
  assert.deepEqual(t.items('chat:chat-2'), ['Sign in to npm'])
  assert.deepEqual(t.saved().sessions['chat:chat-1'].chat, { sessionId: 'agent-1', workspaceId: 'ws-app', workspace: 'app' })
  assert.equal(t.saved().sessions['chat:chat-2'].agent, 'codex')
  assert.deepEqual(t.saved().terminals, {})
  assert.deepEqual(notices(t), [{ title: '1 new question', body: 'Merge PR 12?' }, { title: '1 new task', body: 'Sign in to npm' }])
  await t.end()
})

test('a bot, a subagent, a terminal thread and an unknown caller are refused, and nothing is written', async () => {
  const known = { ...emptySession(100 * DAY), agent: 'codex' as const }
  const t = await chatSetup({ state: { version: 3, terminals: { 'term-1': { sessionId: 'thread-t', paneKey: 'pane-1' } }, sessions: { 'thread-t': known }, paneLaunches: {},
    panes: { 'pane-1': { agent: 'codex', threadId: 'thread-t', codexHome: '/codex', promptHookSeen: true } } } })
  await t.worker.emit('agent.status.changed', inChat('chat-b', 'agent-b', { workspaceListId: BOT_HOME.id }))
  t.rows.push(chatRow('agent-b'))
  await t.time.run()
  const before = JSON.stringify(t.saved())
  const refused = async (caller: unknown) => {
    const answer = chatCall(t.socket, caller, asks('Ship it?'))
    // The socket is real and the clock is not: give the request time to arrive.
    let done = false
    void answer.then(() => (done = true))
    while (!done) { await new Promise(r => setTimeout(r, 5)); await t.time.run() }
    return answer
  }
  assert.deepEqual(await refused(claude('chat-b')), { text: REFUSALS.bot, refused: true })
  assert.deepEqual(await refused(codex('thread-2', 'subagent')), { text: REFUSALS.subagent, refused: true })
  assert.deepEqual(await refused(codex('thread-t')), { text: REFUSALS.terminal, refused: true })
  const start = t.time.now()
  assert.deepEqual(await refused(claude('nobody')), { text: REFUSALS.unknown, refused: true })
  assert.equal(t.time.now() - start, TIMEOUT_MS - 2000, 'the wait leaves the client 2 s')
  assert.deepEqual(await refused({ agent: 'gemini', id: 'chat-1' }), { error: 'bad request' })
  assert.deepEqual(await refused('chat-1'), { error: 'bad request' })
  assert.equal(JSON.stringify(t.saved()), before)
  assert.deepEqual(notices(t), [])
  await t.end()
})

test('two first calls of one chat make one session with two rows; a retry adds none', async () => {
  const t = await chatSetup()
  await Promise.all([chatCall(t.socket, claude('chat-1'), asks('Merge PR 12?')), chatCall(t.socket, claude('chat-1'), asks('Delete the branch?'))])
  assert.match((await chatCall(t.socket, claude('chat-1'), asks('Merge PR 12?'))).text, /^Already open\./)
  assert.deepEqual(Object.keys(t.saved().sessions), ['chat:chat-1'])
  assert.deepEqual(t.items('chat:chat-1').sort(), ['Delete the branch?', 'Merge PR 12?'])
  await t.end()
})

test('a chat record that cannot be saved is an error and leaves no row', async () => {
  const t = await chatSetup({ rejects: v => JSON.stringify(v).includes('Merge PR 12') })
  assert.deepEqual(await chatCall(t.socket, claude('chat-1'), asks('Merge PR 12?')), { error: 'failed' })
  assert.deepEqual((await t.view()).sections, [])
  assert.deepEqual(t.saved().sessions, {}, 'the undo takes the new session away too')
  await t.end()

  const dir = mkdtempSync(join(tmpdir(), 'oai-'))
  const lost = await chatSetup({ store: (backup, log) => fileStore({ dir, backup, log }) })
  await fileStore({ dir, backup: { get: async () => null, set: async () => undefined }, log: () => undefined }).get('state')
  const answer = await chatCall(lost.socket, claude('chat-1'), asks('Merge PR 12?'))
  assert.equal(answer.text, undefined, 'a worker that lost the state never says Recorded')
  assert.deepEqual((await lost.view()).sections, [])
  await lost.end()
})

test('after /clear a chat keeps its section, and closes a row from before', async () => {
  const t = await chatSetup()
  await chatCall(t.socket, claude('chat-1'), asks('Merge PR 12?'))
  await t.worker.emit('agent.status.changed', inChat('chat-1', 'agent-1b', { receivedAt: 2 }))
  t.rows[0] = chatRow('agent-1b')
  assert.match((await chatCall(t.socket, claude('chat-1'), asks('Delete the branch?'))).text, /Open here: i1 "Merge PR 12\?", i2 "Delete the branch\?"\.$/)
  assert.match((await chatCall(t.socket, claude('chat-1'), { id: 'i1', answer: 'Yes' }, 'close')).text, /^Closed\. .* Open here: i2 "Delete the branch\?"\.$/)
  assert.deepEqual(Object.keys(t.saved().sessions), ['chat:chat-1'])
  assert.deepEqual(t.items('chat:chat-1'), ['Delete the branch?'])
  await t.end()
})

test('a close in a chat with no session makes none; a wrong id points to the list in the answer', async () => {
  const t = await chatSetup()
  assert.deepEqual(await chatCall(t.socket, claude('chat-1'), { id: 'i1', answer: 'Yes' }, 'close'), { text: 'Not closed: this chat has no open items.' })
  assert.equal(t.saved()?.sessions['chat:chat-1'], undefined)
  await chatCall(t.socket, claude('chat-1'), asks('Merge PR 12?'))
  assert.equal((await chatCall(t.socket, claude('chat-1'), { id: 'i9', answer: 'Yes' }, 'close')).text,
    'Not closed: no open item or finding has the id i9. Open here: i1 "Merge PR 12?".')
  await t.end()
})

test('chat rows stay after the chat closes and after a restart, from any workspace, and count as the panel counts them', async () => {
  const first = await chatSetup()
  await chatCall(first.socket, claude('chat-1'), asks('Merge PR 12?'))
  await chatCall(first.socket, codex('thread-2'), { kind: 'finding', finding_kind: 'issue', title: 'No backoff', detail: 'It retries at once.' })
  first.rows.length = 0
  await first.end()

  // Orca lists no agent, and the workspace is gone.
  const t = await setup({ state: first.saved(), list: [WS], agents: [] })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.sections.map(s => [s.sessionId, s.terminalId, s.title, s.waiting]).sort(), [
    ['chat:chat-1', null, 'Claude chat · app', false],
    ['chat:chat-2', null, 'Codex chat · app', false],
  ])
  assert.equal(view.untracked + view.others.length, 0)
  const bar = t.host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
  assert.deepEqual([bar.text, bar.tooltip], ['1', headline(needsOf(view, t.time.now()))])
  await t.worker.request('inbox.snooze', { sessionId: 'chat:chat-1', id: 'i1', until: t.time.now() + DAY })
  await t.time.run()
  assert.equal((t.host.callsOf('statusBar.update').at(-1) as { visible: boolean }).visible, false, 'a snoozed chat row does not count')
  await t.worker.deactivate()
})

test('after a rollback dropped the chat field, the rows show with a plain title, and the next event repairs it', async () => {
  const t = await setup({ list: [APP], state: { version: 3, terminals: {}, panes: {}, paneLaunches: {}, sessions: { 'chat:chat-1': { ...emptySession(1), ledger: openLedger() } } } })
  const titles = async () => (await t.worker.request('inbox.view', undefined)).sections.map(s => s.title)
  assert.deepEqual(await titles(), ['Claude chat'])
  await t.worker.emit('agent.status.changed', inChat('chat-1', 'agent-1'))
  await t.time.run()
  assert.deepEqual(await titles(), ['Claude chat · app'])
  assert.deepEqual(t.saved().sessions['chat:chat-1'].chat, { sessionId: 'agent-1', workspaceId: 'ws-app', workspace: 'app' })
  assert.equal(t.saved().sessions['chat:chat-1'].ledger.items.length, 1)
  await t.worker.deactivate()
})

test('after a restart a saved chat records before its first event', async () => {
  const first = await chatSetup()
  await chatCall(first.socket, codex('thread-2'), asks('Merge PR 12?'))
  await first.end()
  const socket = newSocket()
  const t = await setup({ socket, state: first.saved(), list: [APP], agents: [chatRow('thread-2', { agent: 'codex' })] })
  assert.match((await chatCall(socket, codex('thread-2'), asks('Delete the branch?'))).text, /^Recorded\./)
  assert.equal(t.saved().sessions['chat:chat-2'].ledger.items.length, 2)
  await t.close()
  await t.worker.deactivate()
})

test('a listed chat marks its section as waiting and shows once; a quiet chat with no rows shows nowhere', async () => {
  const t = await chatSetup()
  assert.deepEqual([(await t.view()).others, (await t.view()).untracked], [[], 0], 'no note for a chat, Codex too')
  t.rows[1] = chatRow('thread-2', { agent: 'codex', state: 'waiting' })
  assert.equal((await t.view()).others.length, 1, 'a waiting chat with no rows still shows')
  await chatCall(t.socket, codex('thread-2'), asks('Merge PR 12?'))
  await t.time.run()
  const view = await t.view()
  assert.deepEqual([view.others, view.sections.map(s => s.waiting)], [[], [true]])
  assert.equal((t.host.callsOf('statusBar.update').at(-1) as { tooltip: string }).tooltip, headline(needsOf(view, t.time.now())))
  assert.equal(headline(needsOf(view, t.time.now())), '1 agent needs you · 1 question')
  await t.end()
})

test('mute stops the notice of a chat row', async () => {
  const t = await chatSetup({ storage: { muted: true } })
  await chatCall(t.socket, claude('chat-1'), asks('Merge PR 12?'))
  await t.time.run()
  assert.deepEqual(notices(t), [])
  await t.end()
})

/** A chat with one question, one task and one finding; `press` presses a row of it. */
async function answering(opts: Parameters<typeof setup>[0] = {}, caller: { agent: string; id: string } = claude('chat-1'), key = 'chat:chat-1') {
  const t = await chatSetup(opts)
  await chatCall(t.socket, caller, asks('Merge PR 12?'))
  await chatCall(t.socket, caller, { kind: 'task', ask: 'Sign in to npm', steps: ['npm login'] })
  await chatCall(t.socket, caller, { kind: 'finding', finding_kind: 'issue', title: 'No backoff', detail: 'It retries at once.' })
  await t.time.run()
  const section = async () => (await t.view()).sections[0]
  const { questions: [q], tasks: [task], findings: { issues: [f] } } = await section()
  const press = (id: string, action: string, over = {}) => t.worker.request('inbox.press', { terminalId: '', sessionId: key, drawn: '', id, action, ...over } as never) as Promise<PressOutcome>
  return { ...t, section, q, task, f, press }
}
const ACCEPTED: OrcaReply = { kind: 'ok', result: { status: 'accepted', receipt: { delivery: 'admitted_queued' } } }

test('Done and Dismiss close a chat row and send nothing; the empty section goes', async () => {
  const t = await answering()
  assert.deepEqual(await t.press(t.q.id, 'done'), { ok: true, label: null })
  assert.deepEqual(await t.press(t.task.id, 'done'), { ok: true, label: null })
  assert.deepEqual(await t.press(t.f.id, 'dismiss'), { ok: true, label: null })
  assert.deepEqual((await t.view()).sections, [])
  assert.equal(t.host.callsOf('terminal.sendText').length + t.orcaRuns.length, 0)
  await t.end()
})

test('each press on a chat row sends one message that names the row, and the row stays open', async () => {
  for (const [caller, key, id] of [[claude('chat-1'), 'chat:chat-1', 'chat-1'], [codex('thread-2'), 'chat:chat-2', 'chat-2']] as const) {
    const t = await answering({ orca: async () => ACCEPTED }, caller, key)
    const label = (text: string) => ({ ok: true, label: { text, tone: 'success', copy: null } })
    assert.deepEqual(await t.press(t.q.id, 'answer', { answer: 'Yes' }), label('✓ Sent: Yes'))
    assert.deepEqual(await t.press(t.q.id, 'reply', { answer: '--now' }), label('✓ Sent'))
    assert.deepEqual(await t.press(t.task.id, 'reply', { answer: 'Signed in' }), label('✓ Sent'))
    assert.deepEqual(await t.press(t.f.id, 'fix'), label(`✓ Sent: ${t.f.fix}`))
    assert.deepEqual(await t.press(t.q.id, 'answer', { answer: 'Maybe' }), { ok: false, refused: 'invalid' })
    assert.ok(t.orcaRuns.every(run => run.length === 4 && run.slice(0, 3).join(' ') === `agent send orca_session_id:${id}`))
    assert.deepEqual(t.orcaRuns.map(run => run[3]), [
      '--text=Re "Merge PR 12?": Yes', '--text=Re "Merge PR 12?": --now', '--text=Re the task you left for me, "Sign in to npm": Signed in',
      '--text=Please address this finding you recorded: Issue: No backoff It retries at once.',
    ])
    const { questions, tasks, findings } = await t.section()
    assert.deepEqual([questions.length, tasks.length, findings.issues.length], [1, 1, 1])
    assert.equal(t.host.callsOf('terminal.sendText').length, 0)
    await t.end()
  }
})

test('a second press while a chat send is out sends nothing', async () => {
  let reply: (r: OrcaReply) => void = () => {}
  const t = await answering({ orca: () => new Promise(r => (reply = r)) })
  const first = t.press(t.q.id, 'answer', { answer: 'Yes' })
  const second = await t.press(t.q.id, 'answer', { answer: 'No' })
  assert.equal(second.ok && second.label?.text, 'Sending…')
  await t.time.run()
  reply(ACCEPTED)
  assert.equal(((await first) as { label: { text: string } }).label.text, '✓ Sent: Yes')
  assert.equal(t.orcaRuns.length, 1)
  await t.end()
})

test('a refused chat send says why and can be pressed again; one with no sure answer says it may have arrived', async () => {
  const text = 'Re "Merge PR 12?": Yes'
  const maybe = { text: 'May have arrived: check the chat', tone: 'danger', copy: text }
  const refused = (why: string) => ({ text: `Not sent: ${why}`, tone: 'danger', copy: text })
  const cases: [OrcaReply, RowLabel][] = [
    [{ kind: 'error', error: 'No agent x on this Orca. If it runs on another host, run this there.', code: 'agent_unknown' }, refused('No agent x on this Orca.')],
    [{ kind: 'error', error: 'The orca CLI was not found' }, refused('The orca CLI was not found')],
    [{ kind: 'error', error: 'It may have reached the chat', code: 'operation_unknown' }, maybe],
    [{ kind: 'error', error: 'No reply', code: 'runtime_timeout' }, maybe],
    [{ kind: 'error', error: 'Closed', code: 'runtime_unavailable' }, maybe],
    [{ kind: 'uncertain', error: 'no answer in 20 s', operationId: null }, maybe],
    [{ kind: 'ok', result: {} }, maybe],
  ]
  let reply = ACCEPTED
  let limit: number | undefined
  const t = await answering({ orca: async (_, timeoutMs) => ((limit = timeoutMs), reply) })
  for (const [n, [given, label]] of cases.entries()) {
    reply = given
    assert.deepEqual(await t.press(t.q.id, 'answer', { answer: 'Yes' }), { ok: true, label })
    assert.deepEqual((await t.section()).questions[0].label, label)
    await t.time.run()
    assert.equal(t.orcaRuns.length, n + 1, 'nothing is sent again by itself')
  }
  assert.ok(limit! < 30_000, "the answer comes before Orca's 30 s limit for a panel request")
  await t.end()
})

test('a chat press is saved before it is sent; when that save fails, nothing is sent and the row can be pressed again', async () => {
  let isFull = false
  const atSend: (string | undefined)[] = []
  const t: Awaited<ReturnType<typeof answering>> = await answering({
    rejects: () => isFull,
    orca: async () => (atSend.push(t.saved().sessions['chat:chat-1'].presses[t.q.id]?.state), { kind: 'error', error: 'Busy.' }),
  })
  const label = async () => (await t.section()).questions[0].label?.text
  isFull = true
  assert.deepEqual(await t.press(t.q.id, 'answer', { answer: 'Yes' }), { ok: false, refused: 'unsaved' })
  assert.deepEqual([t.orcaRuns.length, await label()], [0, undefined])
  isFull = false
  await t.press(t.q.id, 'answer', { answer: 'Yes' })
  assert.deepEqual([atSend, await label()], [['sending'], 'Not sent: Busy.'])
  isFull = true
  assert.deepEqual(await t.press(t.q.id, 'answer', { answer: 'Yes' }), { ok: false, refused: 'unsaved' })
  assert.deepEqual([t.orcaRuns.length, await label()], [1, 'Not sent: Busy.'], 'the label from before is back')
  await t.end()
})

test('a chat send that was out when the worker stopped reads "May have arrived"', async () => {
  const t = await answering({ orca: () => new Promise(() => undefined) })
  void t.press(t.q.id, 'answer', { answer: 'Yes' }).catch(() => undefined)
  await t.time.run()
  const state = t.saved()
  assert.equal(state.sessions['chat:chat-1'].presses[t.q.id].state, 'sending')
  await t.end()
  const next = await setup({ state })
  assert.equal((await next.worker.request('inbox.view', undefined)).sections[0].questions[0].label?.text, 'May have arrived: check the chat')
  await next.worker.deactivate()
})

test("Open and Hand off on a chat row use the folder of the chat's workspace", async () => {
  const t = await answering({ orca: async () => ({ kind: 'error', error: 'No repo at path' }) })
  assert.deepEqual(await t.worker.request('inbox.openFile', { sessionId: 'chat:chat-1', path: 'src/a.ts' }), { ok: true })
  assert.deepEqual(t.host.callsOf('editor.open'), [{ workspaceId: 'ws-app', path: 'src/a.ts' }])
  assert.deepEqual(await t.worker.request('inbox.handoff', { sessionId: 'chat:chat-1', id: t.f.id }), { ok: false, error: 'No repo at path' })
  assert.equal(t.orcaRuns[0][5], 'path:/work/app')
  await t.end()
})

test("a chat's server finds the scripts and the socket path, and an old worker that closes leaves them to the new one", async () => {
  const socket = newSocket()
  const old = await chatSetup({ socket })
  const file = join(dirname(socket), '.orca-agent-inbox', 'socket-path')
  const next = await chatSetup({ socket })
  await old.end()
  assert.equal(readFileSync(file, 'utf8'), socket)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(dirname(file)).mode & 0o777, 0o700)
  for (const name of ['mcp-server.mjs', 'ask.mjs', 'tools.json'])
    assert.equal(readFileSync(join(dirname(file), 'bin', name), 'utf8'), readFileSync(join(dirname(binPaths().mcpServer), name), 'utf8'))
  assert.deepEqual(readdirSync(dirname(file)).sort(), ['bin', 'socket-path'], 'no temp file is left')
  // The server as the manifest starts it, with this folder as the user's home.
  const { command, args } = JSON.parse(readFileSync(join(dirname(binPaths().mcpServer), '..', 'orca-plugin.json'), 'utf8')).contributes.mcpServers[0]
  const server = spawn(command, args, { env: { PATH: '/usr/bin:/bin', HOME: dirname(socket), ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'chat-1' }, timeout: 5000 })
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'record', arguments: asks('Merge PR 12?') } })}\n`)
  const [line] = await once(server.stdout, 'data')
  server.kill()
  assert.match(JSON.parse(String(line)).result.content[0].text, /^Recorded\./)
  assert.deepEqual(next.items('chat:chat-1'), ['Merge PR 12?'])
  await next.end()
  assert.equal(existsSync(file), true)
})

test('a chat call that waited 3 s for the worker to start writes nothing, then or later', async () => {
  const socket = newSocket()
  let listed: (r: OrcaReply) => void = () => {}
  const slow = new Promise<OrcaReply>(r => (listed = r))
  const time = fakeClock(100 * DAY)
  const host = mockHost({ storage: {}, results: { 'workspace.list': { workspaces: [APP], truncated: false }, 'agents.list': { agents: [chatRow('agent-1')] }, 'statusBar.update': { ok: true } } })
  let made: ReturnType<typeof createWorker> | null = null
  const deps: WorkerDeps = {
    clock: time.clock, home: HOME, tools: { socketPath: socket, ...binPaths() }, copy: async () => undefined,
    orca: async args => (args[0] === 'terminal' ? slow : { kind: 'ok', result: { bots: [] } }),
    model: async () => ({ ok: false, reason: 'unavailable', detail: '' }) as ModelResult, listDirs: async () => [], readFile: async () => null, readFrom: async () => null,
  }
  const worker = await mountWorker({ default: (orca: Parameters<typeof createWorker>[0]) => (made = createWorker(orca, deps)) }, { host })
  openSockets.push(() => made?.close())
  await made!.listening
  await worker.emit('agent.status.changed', inChat('chat-1', 'agent-1'))
  let answer: unknown
  void chatCall(socket, claude('chat-1'), asks('Merge PR 12?')).then(a => (answer = a))
  while (!answer) { await new Promise(r => setTimeout(r, 5)); await time.run(100 * DAY + 3000) }
  assert.deepEqual(answer, { text: REFUSALS.unknown, refused: true })
  listed({ kind: 'ok', result: { terminals: [], truncated: false } })
  await time.run()
  assert.equal((host.data() as { storage: Record<string, CurrentState> }).storage.state?.sessions['chat:chat-1'], undefined)
  await made!.close()
  await worker.deactivate()
})

test('the first record of a chat is one save, with its session and its row', async () => {
  const saves: string[][] = []
  const t = await chatSetup({ rejects: v => {
    const sessions = (v as CurrentState).sessions
    if (sessions) saves.push(Object.values(sessions).flatMap(s => s.ledger.items.map(i => i.ask)))
    return false
  } })
  await chatCall(t.socket, claude('chat-1'), asks('Merge PR 12?'))
  assert.deepEqual(saves, [['Merge PR 12?']])
  await t.end()
})

/** `n` saved chats, the newest first, each with one question. */
const manyChats = (n: number, rows = 1): State => ({ version: 3, terminals: {}, panes: {}, paneLaunches: {}, sessions: Object.fromEntries(Array.from({ length: n }, (_, c) => [`chat:c${c}`, {
  ...emptySession(100 * DAY - c), chat: { sessionId: `s${c}`, workspaceId: APP.id, workspace: `w${c}` },
  ledger: { ...EMPTY, items: Array.from({ length: rows }, (_, i) => ({ id: `i${i}`, kind: 'question' as const, label: null, ask: `Ask ${i}?`, options: ['Yes'], rec: null, helps: [], turn: 0, at: 1, from: 'record' as const, path: null })) },
}])) })

test('of many chats the view holds the newest ones and says how many more; each count stays complete', async () => {
  const waiting = { ...chatRow('s400'), state: 'waiting' }
  const t = await setup({ state: manyChats(501), agents: [waiting] })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.sections.map(s => s.sessionId), Array.from({ length: 10 }, (_, c) => `chat:c${c}`))
  assert.deepEqual(view.moreChats, { chats: 491, agents: 1, questions: 491, tasks: 0, wakeAt: null })
  assert.equal(headline(needsOf(view, t.time.now())), '1 agent needs you · 501 questions')
  assert.equal((t.host.callsOf('statusBar.update').at(-1) as { text: string }).text, '502')
  await t.worker.deactivate()

  // 20 rows each: two chats hold 40 rows, and a third would pass 50.
  const long = await setup({ state: manyChats(4, 20) })
  const cut = await long.worker.request('inbox.view', undefined)
  assert.deepEqual([cut.sections.length, cut.moreChats?.chats, cut.moreChats?.questions], [2, 2, 40])
  await long.worker.deactivate()
})

test('a chat whose rows are all snoozed takes no place, and the view says when it comes back', async () => {
  const t = await setup({ state: manyChats(11) })
  const until = t.time.now() + DAY
  await t.worker.request('inbox.snooze', { sessionId: 'chat:c0', id: 'i0', until })
  const view = await t.worker.request('inbox.view', undefined)
  assert.deepEqual(view.sections.map(s => s.sessionId), Array.from({ length: 10 }, (_, c) => `chat:c${c + 1}`))
  assert.deepEqual(view.moreChats, { chats: 0, agents: 0, questions: 0, tasks: 0, wakeAt: until })
  assert.equal(headline(needsOf(view, t.time.now())), '10 questions')
  await t.worker.deactivate()
})
