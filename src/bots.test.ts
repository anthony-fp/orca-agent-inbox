import assert from 'node:assert/strict'
import { test } from 'node:test'

import { allRead, createBots, type BotsView } from './bots'
import type { OrcaReply } from './orca-cli'
import { fakeClock } from './test-clock'

const MIN = 60_000

type Answer = OrcaReply | Promise<OrcaReply>
const ok = (result: unknown): OrcaReply => ({ kind: 'ok', result })
const failed: OrcaReply = { kind: 'error', error: 'bots are off' }

const bot = (id: string, over: object = {}) => ({ id, name: `Bot ${id}`, agent: 'claude', paused: false, linked: [], specialty: null, ...over })
const roster = (bots: unknown[], over: object = {}) => ok({ bots, ...over })

const item = (uid: string, over: object = {}) => ({
  uid,
  title: `Title ${uid}`,
  status: 'needs_you',
  chat: { id: `chat-${uid}`, kind: 'chat', title: null },
  question: { eventId: 'e1', text: `Question ${uid}?` },
  snoozedUntil: null,
  ...over,
})
const items = (list: unknown[], over: object = {}) => ok({ botId: 'x', botName: 'x', items: list, counts: {}, ...over })
const row = (uid: string, over: object = {}) => ({ key: uid, chatId: `chat-${uid}`, title: `Title ${uid}`, asks: [{ question: `Question ${uid}?`, options: [] }], ...over })

/** A reader over a fake CLI. `list` answers `bot list`; `read` answers `bot item list` for one bot and cursor. */
function setup(list: () => Answer, read: (id: string, cursor: string | null) => Answer = () => items([])) {
  const { clock, run, now } = fakeClock(1_000_000)
  const start = now()
  const calls: { args: string[]; timeoutMs: number | undefined; at: number }[] = []
  const logs: string[] = []
  const seen = { changed: 0, running: 0, most: 0 }
  const answers = { list, read }
  const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : null)
  const bots = createBots({
    // A real timer with no end fires at once.
    clock: { now, sleep: ms => (assert.ok(Number.isFinite(ms)), clock.sleep(ms)) },
    orca: async (args, timeoutMs) => {
      calls.push({ args, timeoutMs, at: now() - start })
      seen.most = Math.max(seen.most, ++seen.running)
      try {
        return await (args[1] === 'list' ? answers.list() : answers.read(flag(args, '--bot')!, flag(args, '--cursor')))
      } finally {
        seen.running--
      }
    },
    changed: () => void seen.changed++,
    log: m => void logs.push(m),
  })
  /** Asks for a sweep and lets `ms` pass. The default is past the least time between sweeps. */
  const sweep = async (ms = MIN): Promise<BotsView> => {
    bots.refresh(0)
    await run(now() + ms)
    return bots.view()!
  }
  const later = (ms: number, reply: OrcaReply) => clock.sleep(ms).then(() => reply)
  const lists = () => calls.filter(c => c.args[1] === 'list')
  return { bots, answers, calls, lists, logs, seen, sweep, later, run, now, start }
}

test('one ask: the row, the calls, and null before the first read ends', async () => {
  const s = setup(() => roster([bot('a')]), () => items([item('1')]))
  assert.equal(s.bots.view(), null)
  const view = await s.sweep()
  assert.deepEqual(view, { roster: { ok: true, at: s.start }, bots: [{ id: 'a', name: 'Bot a', read: { ok: true, at: s.start }, rows: [row('1')], open: 1 }], missing: [] })
  assert.equal(allRead(view), true)
  assert.deepEqual(s.calls.map(c => [c.args, c.timeoutMs]), [
    [['bot', 'list'], 10_000],
    [['bot', 'item', 'list', '--bot', 'a', '--status', 'needs-you', '--limit', '100'], 5_000],
  ])
  assert.equal(s.seen.changed, 1)
})

test('two decisions give two asks with their options; no question gives the title only; a gone chat has no id', async () => {
  const decisions = [
    { question: 'Merge?', replies: [{ label: 'Now', recommended: false }, { label: 'Monday', detail: 'after the review', recommended: true }] },
    { question: 'Tell the team?', replies: [] },
  ]
  const s = setup(() => roster([bot('a')]), () => items([
    item('1', { question: { eventId: 'e1', text: 'all of it', decisions } }),
    item('2', { question: null, chat: { id: 'c', kind: 'chat', title: null, gone: true } }),
  ]))
  assert.deepEqual((await s.sweep()).bots[0]!.rows, [
    row('1', { asks: [
      { question: 'Merge?', options: [{ label: 'Now', recommended: false }, { label: 'Monday', recommended: true }] },
      { question: 'Tell the team?', options: [] },
    ] }),
    row('2', { chatId: null, asks: [] }),
  ])
})

test('a snoozed item is dropped, and returns by itself after its time', async () => {
  const s = setup(() => roster([bot('a')]))
  s.answers.read = () => items([item('1', { snoozedUntil: s.start + 5 * MIN }), item('2')])
  assert.deepEqual((await s.sweep()).bots[0]!.rows, [row('2')])
  await s.run(s.start + 5 * MIN)
  assert.deepEqual(s.bots.view()!.bots[0]!.rows, [row('1'), row('2')])
  await s.sweep()
  assert.equal(s.seen.changed, 2, 'the next sweep tells the panel')
})

test('a paused bot is not read; a paired bot and an unreachable server are missing', async () => {
  const s = setup(() => roster(
    [bot('a', { paused: true }), bot('b', { server: { name: 'Studio', on: 'Studio' } }), bot('c', { server: { name: 'Studio', on: 'Studio' } })],
    { unreachable: [{ name: 'Laptop' }] },
  ))
  const view = await s.sweep()
  assert.deepEqual([view.bots, view.missing], [[], ['Studio', 'Laptop']])
  assert.equal(s.calls.length, 1)
  assert.equal(allRead(view), true, 'a paired server is out of scope')
})

test('pages are followed, and an item that moved between pages shows once', async () => {
  const s = setup(() => roster([bot('a')]), (_, cursor) =>
    cursor === null ? items([item('1'), item('2')], { nextCursor: '9:2' }) : items([item('2'), item('3')]))
  assert.deepEqual((await s.sweep()).bots[0]!.rows, [row('1'), row('2'), row('3')])
  assert.deepEqual(s.calls[2]!.args.slice(-2), ['--cursor', '9:2'])
})

test('a second page that fails keeps the last good rows, not half a list', async () => {
  const s = setup(() => roster([bot('a')]), () => items([item('1')]))
  await s.sweep()
  s.answers.read = (_, cursor) => (cursor === null ? items([item('2')], { nextCursor: '9:2' }) : failed)
  const state = (await s.sweep()).bots[0]!
  assert.deepEqual([state.read, state.rows], [{ ok: false, at: s.start }, [row('1')]])
})

test('never more than 4 calls at once', async () => {
  const ids = Array.from({ length: 11 }, (_, i) => String(i))
  const s = setup(() => roster(ids.map(id => bot(id))))
  s.answers.read = id => s.later(100, items([item(id)]))
  const view = await s.sweep()
  assert.equal(s.seen.most, 4)
  assert.deepEqual(view.bots.map(b => b.rows[0]!.key), ids)
})

test('three refreshes during a sweep give one more sweep, never two at once', async () => {
  const s = setup(() => s.later(4_000, roster([])))
  s.bots.refresh(0)
  await s.run(s.start + 1_000)
  for (const ms of [0, 2_000, 0]) s.bots.refresh(ms)
  await s.run(s.start + 10 * MIN)
  assert.deepEqual(s.lists().map(c => c.at), [0, 30_000], 'sweeps start at least 30 s apart')
  assert.equal(s.seen.most, 1)
})

test('a sweep that runs to its deadline ends before the next one starts', async () => {
  const s = setup(() => {
    toldAt.push(s.seen.changed)
    return roster(Array.from({ length: 30 }, (_, i) => bot(String(i))))
  }, () => new Promise<OrcaReply>(() => {}))
  const toldAt: number[] = []
  s.bots.refresh(0)
  await s.run(s.start + 1_000)
  s.bots.refresh(0)
  await s.run(s.start + 31_000)
  assert.deepEqual(toldAt, [0, 1])
})

test('refreshes before a sweep make one sweep, at the earliest time asked', async () => {
  const s = setup(() => roster([]))
  for (const ms of [2_000, 2_000, 500]) s.bots.refresh(ms)
  await s.run(s.start + 10 * MIN)
  assert.deepEqual(s.lists().map(c => c.at), [500])
})

const BAD: [string, OrcaReply][] = [
  ['an error', failed],
  ['a timeout', { kind: 'uncertain', error: 'no answer in 5 s', operationId: null }],
  ['no result', ok(undefined)],
  ['no items', ok({ rows: [] })],
  ['an item with no title', items([item('1'), item('2', { title: undefined })])],
  ['an item with no question field', items([item('1', { question: undefined })])],
  ['decisions that are not a list', items([item('1', { question: { text: 'secret', decisions: 'x' } })])],
  ['options with no recommended field', items([item('1', { question: { text: 'secret', decisions: [{ question: 'secret', replies: [{ label: 'secret' }] }] } })])],
  ['a chat with no id', items([item('1', { chat: {} })])],
  ['a snooze that is not a time', items([item('1', { snoozedUntil: 'secret' })])],
  ['a cursor that is not text', items([], { nextCursor: 7 })],
]
for (const [what, reply] of BAD)
  test(`${what}: that bot keeps its old rows, marked old, and the others get their new ones`, async () => {
    const s = setup(() => roster([bot('a'), bot('b')]), id => items([item(`${id}1`)]))
    await s.sweep()
    s.answers.read = id => (id === 'a' ? reply : items([item('b2')]))
    const view = await s.sweep()
    assert.deepEqual(view.bots.map(b => [b.read, b.rows]), [
      [{ ok: false, at: s.start }, [row('a1')]],
      [{ ok: true, at: s.start + MIN }, [row('b2')]],
    ])
    assert.equal(allRead(view), false)
    assert.equal(s.logs.length, 1)
    assert.match(s.logs[0]!, /\ba\b/)
    assert.doesNotMatch(s.logs[0]!, /secret|Title|Question/)
  })

for (const [what, reply] of [
  ['an error', failed],
  ['no bots field', ok({})],
  ['a bot with no paused field', roster([bot('a', { paused: undefined })])],
  ['a server with no name', roster([bot('a', { server: {} })])],
  ['unreachable that is not a list', roster([], { unreachable: 'x' })],
] as const)
  test(`bot list gives ${what}: never a clean empty inbox`, async () => {
    const s = setup(() => reply)
    const first = await s.sweep()
    assert.deepEqual(first, { roster: { ok: false, at: null }, bots: [], missing: [] })
    assert.equal(allRead(first), false)

    s.answers.list = () => roster([bot('a')], { unreachable: [{ name: 'Laptop' }] })
    s.answers.read = () => items([item('1')])
    await s.sweep()
    const good = s.start + MIN
    s.answers.list = () => reply
    const calls = s.calls.length
    assert.deepEqual(await s.sweep(), {
      roster: { ok: false, at: good },
      bots: [{ id: 'a', name: 'Bot a', read: { ok: false, at: good }, rows: [row('1')], open: 1 }],
      missing: ['Laptop'],
    })
    assert.equal(s.calls.length, calls + 1, 'no bot is read')
  })

test('a first item read that fails has no rows and no good read', async () => {
  const s = setup(() => roster([bot('a')]), () => failed)
  const view = await s.sweep()
  assert.deepEqual(view.bots, [{ id: 'a', name: 'Bot a', read: { ok: false, at: null }, rows: [], open: 0 }])
  assert.equal(allRead(view), false)
})

test('an empty good read, then a failed one: ok turns false and changed runs', async () => {
  const s = setup(() => roster([bot('a')]))
  assert.equal(allRead(await s.sweep()), true)
  s.answers.read = () => failed
  const view = await s.sweep()
  assert.deepEqual([view.bots[0]!.read, view.bots[0]!.rows], [{ ok: false, at: s.start }, []])
  assert.equal(s.seen.changed, 2)
})

test('the deadline: calls get the time left, none starts after it, and a bot not reached is not read', async () => {
  const ids = Array.from({ length: 30 }, (_, i) => String(i))
  const s = setup(() => s.later(9_000, roster(ids.map(id => bot(id)))))
  s.answers.read = () => s.later(4_000, items([]))
  s.bots.refresh(0)
  await s.run(s.start + 29_999)
  assert.equal(s.bots.view(), null)
  await s.run(s.start + 30_000)
  const view = s.bots.view()!
  // From 9 s, 4 bots end each 4 s: 20 by 29 s. The next 4 get the last second, and the rest never start.
  assert.deepEqual(view.bots.filter(b => b.read.ok).length, 20)
  assert.deepEqual(view.bots[29]!.read, { ok: false, at: null })
  assert.deepEqual(s.calls.slice(-4).map(c => [c.at, c.timeoutMs]), Array(4).fill([29_000, 1_000]))
  assert.equal(s.calls.length, 25)
})

test('a call that never answers does not stop later sweeps', async () => {
  const s = setup(() => new Promise<OrcaReply>(() => {}))
  assert.equal((await s.sweep()).roster.ok, false)
  s.answers.list = () => roster([])
  assert.equal((await s.sweep()).roster.ok, true)
})

test('an equal result does not call changed, though its time is new', async () => {
  const s = setup(() => roster([bot('a')]), () => items([item('1')]))
  await s.sweep()
  const view = await s.sweep()
  assert.equal(view.bots[0]!.read.at, s.start + MIN)
  assert.equal(s.seen.changed, 1)
})

test('a bot that is paused or deleted leaves with its rows', async () => {
  const s = setup(() => roster([bot('a')]), () => items([item('1')]))
  await s.sweep()
  s.answers.list = () => roster([bot('a', { paused: true })])
  assert.deepEqual((await s.sweep()).bots, [])
  assert.equal(s.seen.changed, 2)
})

test('after close a sweep under way tells and logs nothing, and no other starts', async () => {
  const s = setup(() => roster(['a', 'b', 'c', 'd', 'e'].map(id => bot(id))))
  s.answers.read = () => s.later(100, failed)
  s.bots.refresh(0)
  await s.run(s.start + 50)
  s.bots.refresh(0)
  s.bots.close()
  s.bots.refresh(0)
  await s.run(s.start + 10 * MIN)
  assert.deepEqual([s.calls.length, s.seen.changed, s.logs], [5, 0, []])
})

test('the view has at most 5 rows of a bot and 15 in all, with short texts; the counts stay true', async () => {
  const s = setup(() => roster(['a', 'b', 'c', 'd'].map(id => bot(id))))
  const question = { text: 'x', decisions: Array(6).fill({ question: 'q'.repeat(8000), replies: Array(9).fill({ label: 'l'.repeat(400), recommended: true }) }) }
  s.answers.read = id => items(Array.from({ length: 7 }, (_, i) => item(`${id}${i}`, { title: 't'.repeat(400), question })))
  const view = await s.sweep()
  assert.deepEqual(view.bots.map(b => [b.rows.length, b.open]), [[5, 7], [5, 7], [5, 7], [0, 7]])
  assert.equal(allRead(view), true)
  const { title, asks } = view.bots[0]!.rows[0]!
  assert.equal(title, `${'t'.repeat(199)}…`)
  assert.equal(asks.length, 5)
  assert.equal(asks[0]!.question, `${'q'.repeat(499)}…`)
  assert.equal(asks[0]!.options.length, 8)
  assert.equal(asks[0]!.options[0]!.label, `${'l'.repeat(149)}…`)
})
