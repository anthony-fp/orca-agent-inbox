import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EMPTY } from './core/ledger'
import type { Item, Ledger } from './core/types'
import { WAIT_MS, addedIds, createNotices, type NoticeRow } from './notices'
import { fakeClock } from './test-clock'

const S = 'session-1'

function setup(rows: Record<string, NoticeRow>, reply: () => Promise<boolean> = async () => true) {
  const time = fakeClock()
  const sent: { at: number; title: string; body?: string }[] = []
  const logs: string[] = []
  const ctl = { muted: false }
  const notices = createNotices({
    clock: time.clock,
    openRow: async (sessionId, id) => (sessionId === S ? rows[id] ?? null : null),
    isMuted: async () => ctl.muted,
    send: async notice => {
      sent.push({ at: time.now(), ...notice })
      return reply()
    },
    log: m => logs.push(m),
  })
  return { time, sent, logs, ctl, add: (...ids: string[]) => notices.add(S, ids), close: () => notices.close(), titles: () => sent.map(n => n.title) }
}

const question = (text: string): NoticeRow => ({ kind: 'question', text })
const task = (text: string): NoticeRow => ({ kind: 'task', text })
const FOUR = () => ({ i1: question('One?'), i2: question('Two?'), i3: question('Three?'), i4: task('Run it') })

test('the first row sends at once with its text, cut to 200 characters', async () => {
  const t = setup({ i1: question('One?'), i2: task('x'.repeat(201)) })
  t.add('i1')
  await t.time.run(0)
  assert.deepEqual(t.sent, [{ at: 0, title: '1 new question', body: 'One?' }])
  await t.time.run()
  t.add('i2')
  await t.time.run()
  assert.equal(t.sent[1].title, '1 new task')
  assert.equal(t.sent[1].body, `${'x'.repeat(199)}…`)
})

test('rows in the next 60 s send one notice with a count and no text', async () => {
  const t = setup(FOUR())
  t.add('i1')
  await t.time.run(10)
  for (const id of ['i2', 'i3', 'i4']) t.add(id)
  await t.time.run(WAIT_MS - 1)
  assert.equal(t.sent.length, 1)
  await t.time.run()
  assert.deepEqual(t.sent.slice(1), [{ at: WAIT_MS, title: '2 new questions, 1 new task' }])
})

test('a row that closed or was snoozed in the wait is not counted; no row left sends nothing', async () => {
  const rows: Record<string, NoticeRow> = FOUR()
  const t = setup(rows)
  t.add('i1')
  await t.time.run(10)
  t.add('i2')
  t.add('i3')
  delete rows.i2
  await t.time.run()
  assert.deepEqual(t.titles(), ['1 new question', '1 new question'])
  t.add('i4')
  delete rows.i4
  await t.time.run()
  assert.equal(t.sent.length, 2)
})

test('a row that sent nothing starts no wait', async () => {
  const t = setup({ i2: question('Two?') })
  t.add('gone')
  await t.time.run(0)
  t.add('i2')
  await t.time.run(1)
  assert.deepEqual(t.sent.map(n => n.at), [0])
})

test('rows from the time while muted do not come back after unmute', async () => {
  const t = setup(FOUR())
  t.add('i1')
  await t.time.run(10)
  t.ctl.muted = true
  t.add('i2')
  await t.time.run(20)
  t.ctl.muted = false
  await t.time.run()
  assert.deepEqual(t.titles(), ['1 new question'])
  // A row that waited before the mute is dropped at its send.
  t.add('i3')
  await t.time.run(t.time.now() + 1)
  t.add('i4')
  await t.time.run(t.time.now() + 1)
  t.ctl.muted = true
  await t.time.run()
  assert.equal(t.sent.length, 2)
})

test('a failed or undelivered send is logged and never sent again, and the next row still sends', async () => {
  for (const reply of [async () => false, async () => { throw new Error('denied') }]) {
    const t = setup(FOUR(), reply)
    t.add('i1')
    await t.time.run()
    assert.equal(t.sent.length, 1)
    assert.equal(t.logs.length, 1)
    t.add('i2')
    await t.time.run()
    assert.equal(t.sent.length, 2)
  }
})

test('addedIds: the open questions and tasks that were not open before', () => {
  const ledger = (...ids: string[]): Ledger => ({ ...EMPTY, items: ids.map(id => ({ id }) as Item) })
  assert.deepEqual(addedIds(ledger('i1', 'i2'), ledger('i2', 'i3', 'i4')), ['i3', 'i4'])
  assert.deepEqual(addedIds(ledger('i1'), { ...ledger('i1'), findings: [{ id: 'i2', kind: 'issue', title: '', detail: '', path: null, at: 0 }] }), [])
})

test('close drops the rows that wait, and nothing is sent after it', async () => {
  const t = setup(FOUR())
  t.add('i1')
  await t.time.run(10)
  t.add('i2')
  await t.time.run(20)
  t.close()
  t.add('i3')
  await t.time.run()
  assert.deepEqual(t.titles(), ['1 new question'])
})

test('close while a row is read sends nothing', async () => {
  const t = setup(FOUR())
  t.add('i1')
  await Promise.resolve()
  await Promise.resolve()
  t.close()
  await t.time.run()
  assert.deepEqual(t.sent, [])
})
