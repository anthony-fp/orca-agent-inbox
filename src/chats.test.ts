import assert from 'node:assert/strict'
import { test } from 'node:test'

import { REFUSALS, createChats, type AgentRow, type Caller, type Chat, type WorkspaceRow } from './chats'
import { fakeClock } from './test-clock'

const ROOT = '/home/me/.orca/bots'
const APP: WorkspaceRow = { id: 'ws-1', name: 'app', path: '/work/app' }
const OTHER: WorkspaceRow = { id: 'ws-2', name: 'other', path: '/work/other' }
const CHAT_1: Chat = { chatId: 'chat-1', sessionId: 'agent-1', workspaceId: 'ws-1', workspace: 'app' }

const claude = (id: string): Caller => ({ agent: 'claude', id })
const codex = (id: string, source = 'user'): Caller => ({ agent: 'codex', id, source })
const row = (sessionId: string | null, terminalId: string | null = null): AgentRow => ({ sessionId, terminalId })
const chatEvent = (chatId: string, sessionId: string, receivedAt = 1, workspaceListId = 'ws-1') =>
  ({ paneKey: `structured-agent-session-${chatId}:leaf-1`, sessionId, workspaceListId, receivedAt })
const terminalEvent = (sessionId: string, receivedAt = 1) => ({ paneKey: 'tab-1:leaf-1', sessionId, workspaceListId: 'ws-1', receivedAt })

/** `world` is what Orca answers; a test changes it in place. */
function setup(world: { agents?: Record<string, AgentRow[]>; workspaces?: WorkspaceRow[]; saved?: Omit<Chat, 'workspace'>[]; terminals?: string[] } = {}) {
  const time = fakeClock()
  const orca = { agents: { 'ws-1': [row('agent-1')] } as Record<string, AgentRow[]>, workspaces: [APP, OTHER], saved: [], terminals: [] as string[], ...world }
  const chats = createChats({
    clock: time.clock,
    ready: Promise.resolve(),
    agents: async id => orca.agents[id] ?? [],
    workspaces: async () => orca.workspaces,
    botsRoot: ROOT,
    saved: () => orca.saved,
    isTerminalThread: id => orca.terminals.includes(id),
  })
  /** The answer and how long it took. `steps` run that long after the call. */
  async function ask(caller: Caller, steps: Record<number, () => void> = {}) {
    const start = time.now()
    let done: { answer: unknown; at: number } | undefined
    void chats.identify(caller).then(answer => (done = { answer, at: time.now() - start }))
    for (const [at, step] of Object.entries(steps)) {
      await time.run(start + Number(at))
      assert.equal(done, undefined, `answered before ${at} ms`)
      step()
    }
    await time.run()
    return done!
  }
  return { chats, orca, time, ask }
}

test('a Claude chat is found by its chat id and a Codex chat by its thread id', async () => {
  const t = setup()
  t.chats.seen(chatEvent('chat-1', 'agent-1'))
  assert.deepEqual(await t.ask(claude('chat-1')), { answer: CHAT_1, at: 0 })
  assert.deepEqual(await t.ask(codex('agent-1')), { answer: CHAT_1, at: 0 })
  assert.equal(t.chats.of('agent-1'), 'chat-1')
  assert.equal(t.chats.of('agent-2'), null)
})

// The refusals.

test('a subagent is refused at once', async () => {
  const t = setup()
  t.chats.seen(chatEvent('chat-1', 'agent-1'))
  assert.deepEqual(await t.ask(codex('agent-1', 'subagent')), { answer: { error: REFUSALS.subagent }, at: 0 })
  assert.deepEqual(await t.ask({ agent: 'codex', id: 'agent-1' }), { answer: { error: REFUSALS.subagent }, at: 0 })
})

test("a terminal's thread is refused at once, also while no row has a terminal", async () => {
  const seen = setup()
  seen.chats.seen(terminalEvent('agent-1'))
  assert.deepEqual(await seen.ask(codex('agent-1')), { answer: { error: REFUSALS.terminal }, at: 0 })
  const tracked = setup({ terminals: ['agent-1'] })
  assert.deepEqual(await tracked.ask(codex('agent-1')), { answer: { error: REFUSALS.terminal }, at: 0 })
})

test("a bot's home, and a folder below it, are refused at once", async () => {
  for (const path of [`${ROOT}/ops`, `${ROOT}/ops/work/app`]) {
    // A bot's home can hold more chats than agents.list gives.
    const t = setup({ workspaces: [{ ...APP, path }], agents: {} })
    t.chats.seen(chatEvent('chat-1', 'agent-1'))
    assert.deepEqual(await t.ask(claude('chat-1')), { answer: { error: REFUSALS.bot }, at: 0 }, path)
  }
  const beside = setup({ workspaces: [{ ...APP, path: `${ROOT}-old/app` }] })
  beside.chats.seen(chatEvent('chat-1', 'agent-1'))
  assert.deepEqual((await beside.ask(claude('chat-1'))).answer, CHAT_1)
})

test('a chat in a workspace Orca does not list is refused', async () => {
  const t = setup({ workspaces: [OTHER] })
  t.chats.seen(chatEvent('chat-1', 'agent-1'))
  assert.deepEqual(await t.ask(claude('chat-1')), { answer: { error: REFUSALS.workspace }, at: 3000 })
})

test('an unknown id is refused after 3 s, and the text promises nothing', async () => {
  const t = setup()
  assert.deepEqual(await t.ask(claude('chat-1')), { answer: { error: REFUSALS.unknown }, at: 3000 })
  assert.deepEqual(await t.ask(codex('agent-1')), { answer: { error: REFUSALS.unknown }, at: 3000 })
  assert.doesNotMatch(REFUSALS.unknown, /call again/i)
})

test('two rows with one id, a row with a terminal and no row are each refused', async () => {
  for (const rows of [[row('agent-1'), row('agent-1')], [row('agent-1', 'term-1')], [row('agent-2'), row(null)]]) {
    const t = setup({ agents: { 'ws-1': rows } })
    t.chats.seen(chatEvent('chat-1', 'agent-1'))
    assert.deepEqual(await t.ask(codex('agent-1')), { answer: { error: REFUSALS.unknown }, at: 3000 })
  }
})

test('one thread that two chats claim is refused, also when each workspace has one row', async () => {
  const t = setup({ agents: { 'ws-1': [row('agent-1')], 'ws-2': [row('agent-1')] } })
  t.chats.seen(chatEvent('chat-1', 'agent-1'))
  t.chats.seen(chatEvent('chat-2', 'agent-1', 2, 'ws-2'))
  assert.deepEqual((await t.ask(codex('agent-1'))).answer, { error: REFUSALS.unknown })
})

test('a host call that fails or never answers for 3 s is refused', async () => {
  for (const agents of [() => Promise.reject(new Error('busy')), () => new Promise<never>(() => undefined)]) {
    const time = fakeClock()
    const chats = createChats({ clock: time.clock, ready: Promise.resolve(), agents, workspaces: async () => [APP], botsRoot: ROOT, saved: () => [], isTerminalThread: () => false })
    chats.seen(chatEvent('chat-1', 'agent-1'))
    let done: unknown
    void chats.identify(claude('chat-1')).then(answer => (done = { answer, at: time.now() }))
    await time.run()
    assert.deepEqual(done, { answer: { error: REFUSALS.unknown }, at: 3000 })
  }
})

// The races.

test('a call before the first event is accepted when the event comes', async () => {
  const t = setup()
  assert.deepEqual(await t.ask(codex('agent-1'), { 1100: () => t.chats.seen(chatEvent('chat-1', 'agent-1')) }), { answer: CHAT_1, at: 1100 })
})

test('a call before agents.list has the chat is accepted at the next try', async () => {
  const t = setup({ agents: {} })
  t.chats.seen(chatEvent('chat-1', 'agent-1'))
  assert.deepEqual(await t.ask(claude('chat-1'), { 700: () => (t.orca.agents['ws-1'] = [row('agent-1')]) }), { answer: CHAT_1, at: 1000 })
})

test('after /clear, a call waits for the new session id and keeps the chat id; the old thread is refused', async () => {
  const t = setup({ agents: { 'ws-1': [row('agent-2')] } })
  t.chats.seen(chatEvent('chat-1', 'agent-1'))
  const cleared = await t.ask(claude('chat-1'), { 800: () => t.chats.seen(chatEvent('chat-1', 'agent-2', 2)) })
  assert.deepEqual(cleared, { answer: { ...CHAT_1, sessionId: 'agent-2' }, at: 800 })
  assert.deepEqual((await t.ask(codex('agent-1'))).answer, { error: REFUSALS.unknown })
})

test('an older event does not replace a newer one', async () => {
  const t = setup({ agents: { 'ws-1': [row('agent-2')] } })
  t.chats.seen(chatEvent('chat-1', 'agent-2', 2))
  t.chats.seen(chatEvent('chat-1', 'agent-1', 1))
  assert.deepEqual((await t.ask(claude('chat-1'))).answer, { ...CHAT_1, sessionId: 'agent-2' })
})

test('after a restart a saved chat is accepted, and one with an old session id waits for its event', async () => {
  const saved = [{ chatId: 'chat-1', sessionId: 'agent-1', workspaceId: 'ws-1' }]
  const t = setup({ saved })
  assert.deepEqual(await t.ask(codex('agent-1')), { answer: CHAT_1, at: 0 })
  assert.equal(t.chats.of('agent-1'), 'chat-1')
  const old = setup({ saved, agents: { 'ws-1': [row('agent-2')] } })
  assert.deepEqual((await old.ask(claude('chat-1'))).answer, { error: REFUSALS.unknown })
  old.chats.seen(chatEvent('chat-1', 'agent-2'))
  assert.deepEqual((await old.ask(claude('chat-1'))).answer, { ...CHAT_1, sessionId: 'agent-2' })
  assert.equal(old.chats.of('agent-1'), null)
})

test('two chats that call at once each get their own chat id', async () => {
  const t = setup({ agents: { 'ws-1': [row('agent-1'), row('agent-2')] } })
  const both = Promise.all([t.chats.identify(codex('agent-1')), t.chats.identify(codex('agent-2'))])
  t.chats.seen(chatEvent('chat-2', 'agent-2'))
  t.chats.seen(chatEvent('chat-1', 'agent-1'))
  await t.time.run()
  assert.deepEqual((await both).map(c => 'chatId' in c && c.chatId), ['chat-1', 'chat-2'])
})

test('a chat that moved is looked up in its new workspace', async () => {
  const t = setup({ agents: { 'ws-2': [row('agent-1')] } })
  t.chats.seen(chatEvent('chat-1', 'agent-1'))
  t.chats.seen(chatEvent('chat-1', 'agent-1', 2, 'ws-2'))
  assert.deepEqual((await t.ask(claude('chat-1'))).answer, { ...CHAT_1, workspaceId: 'ws-2', workspace: 'other' })
})

test('a conversation that moves between a terminal and a chat follows the newest event', async () => {
  const t = setup({ terminals: ['agent-1'] })
  t.chats.seen(terminalEvent('agent-1', 1))
  t.chats.seen(chatEvent('chat-1', 'agent-1', 2))
  assert.deepEqual((await t.ask(codex('agent-1'))).answer, CHAT_1)
  t.chats.seen(terminalEvent('agent-1', 3))
  assert.deepEqual((await t.ask(codex('agent-1'))).answer, { error: REFUSALS.terminal })
})

/** A setup whose first `agents.list` runs `during` before it answers. */
function interrupted(during: (chats: ReturnType<typeof createChats>) => void, workspaces = [APP, OTHER]) {
  const time = fakeClock()
  let asked = 0
  const chats: ReturnType<typeof createChats> = createChats({
    clock: time.clock,
    ready: Promise.resolve(),
    agents: async () => {
      if (asked++ === 0) during(chats)
      return [row('agent-1'), row('agent-2')]
    },
    workspaces: async () => workspaces,
    botsRoot: ROOT,
    saved: () => [],
    isTerminalThread: () => false,
  })
  chats.seen(chatEvent('chat-1', 'agent-1'))
  return async (caller: Caller) => {
    let done: unknown
    void chats.identify(caller).then(answer => (done = { answer, at: time.now() }))
    await time.run()
    return done
  }
}

test('an event that comes while Orca answers throws the look away, and the next one starts at once', async () => {
  const cleared = interrupted(chats => chats.seen(chatEvent('chat-1', 'agent-2', 2)))
  assert.deepEqual(await cleared(claude('chat-1')), { answer: { ...CHAT_1, sessionId: 'agent-2' }, at: 0 })
  const moved = interrupted(chats => chats.seen(chatEvent('chat-1', 'agent-1', 2, 'ws-2')))
  assert.deepEqual(await moved(codex('agent-1')), { answer: { ...CHAT_1, workspaceId: 'ws-2', workspace: 'other' }, at: 0 })
  // Orca's rows show no terminal here, as when it cannot list terminals: only the event tells.
  const resumed = interrupted(chats => chats.seen(terminalEvent('agent-1', 2)))
  assert.deepEqual(await resumed(codex('agent-1')), { answer: { error: REFUSALS.terminal }, at: 0 })
  const toBot = interrupted(chats => chats.seen(chatEvent('chat-1', 'agent-1', 2, 'ws-b')), [APP, { id: 'ws-b', name: 'bot', path: `${ROOT}/b-1` }])
  assert.deepEqual(await toBot(claude('chat-1')), { answer: { error: REFUSALS.bot }, at: 0 })
})

test('a status of the same chat does not restart the look', async () => {
  const busy = interrupted(chats => chats.seen(chatEvent('chat-1', 'agent-1', 2)))
  assert.deepEqual(await busy(claude('chat-1')), { answer: CHAT_1, at: 0 })
})

test('the wait for the worker to be ready is part of the 3 s', async () => {
  const time = fakeClock()
  const chats = createChats({ clock: time.clock, ready: time.clock.sleep(3500), agents: async () => [row('agent-1')], workspaces: async () => [APP], botsRoot: ROOT, saved: () => [], isTerminalThread: () => false })
  chats.seen(chatEvent('chat-1', 'agent-1'))
  let done: unknown
  void chats.identify(claude('chat-1')).then(answer => (done = { answer, at: time.now() }))
  await time.run()
  assert.deepEqual(done, { answer: { error: REFUSALS.unknown }, at: 3000 })
})
