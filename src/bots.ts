// Reads the bots' open questions with the orca CLI. Orca owns them: nothing here is saved, and the log has no item text.
// The panel uses this file too, so it imports types only.
import type { OrcaReply } from './orca-cli'
import type { Clock } from './turns'

const SWEEP_MS = 30_000
/** Orca waits 4 s for a paired server that is offline. */
const LIST_MS = 10_000
const ITEMS_MS = 5_000
const AT_ONCE = 4
/** The least time between the starts of two sweeps. */
const GAP_MS = 30_000

export type BotAsk = { question: string; options: { label: string; recommended: boolean }[] }
/** `chatId` is null when the item's chat is gone. */
export type BotRow = { key: string; chatId: string | null; title: string; asks: BotAsk[] }
/** `ok`: the last read worked. `at`: the last good read, null when there was none. */
export type ReadHealth = { ok: boolean; at: number | null }
/** `open`: how many rows are open. `rows` can hold fewer of them (`shownBots`). */
export type BotState = { id: string; name: string; read: ReadHealth; rows: BotRow[]; open: number }
/** `missing`: the paired servers whose bots are not read. */
export type BotsView = { roster: ReadHealth; bots: BotState[]; missing: string[] }

export type Row = BotRow & { snoozedUntil: number | null }
export type Bot = { id: string; name: string; read: ReadHealth; rows: Row[] }
type Swept = { roster: ReadHealth; bots: Bot[]; missing: string[] }

/** True when every unpaused bot of this Mac was read, so no rows means that nothing waits. */
export const allRead = (view: BotsView): boolean => view.roster.ok && view.bots.every(b => b.read.ok)

/** Throws when Orca's output has a new shape. It names the field, never the value. */
function expect(right: boolean, field: string): asserts right {
  if (!right) throw new Error(`unexpected output: ${field}`)
}
function text(value: unknown, field: string): string {
  expect(typeof value === 'string', field)
  return value
}
function list(value: unknown, field: string): any[] {
  expect(Array.isArray(value), field)
  return value
}

function readRoster(result: any): { bots: { id: string; name: string }[]; missing: string[] } {
  const bots: { id: string; name: string }[] = []
  const missing = new Set<string>()
  for (const bot of list(result?.bots, 'bots')) {
    const id = text(bot?.id, 'bot.id')
    const name = text(bot.name, 'bot.name')
    expect(typeof bot.paused === 'boolean', 'bot.paused')
    if (bot.paused) continue
    if (bot.server === undefined) bots.push({ id, name })
    else missing.add(text(bot.server?.name, 'bot.server'))
  }
  for (const server of list(result.unreachable ?? [], 'unreachable')) missing.add(text(server?.name, 'unreachable.name'))
  return { bots, missing: [...missing] }
}

function readAsks(question: any): BotAsk[] {
  if (question === null) return []
  const whole = text(question?.text, 'item.question')
  const decisions = list(question.decisions ?? [], 'question.decisions')
  if (decisions.length === 0) return whole ? [{ question: whole, options: [] }] : []
  return decisions.map(decision => ({
    question: text(decision?.question, 'decision.question'),
    options: list(decision.replies, 'decision.replies').map(reply => {
      const label = text(reply?.label, 'reply.label')
      expect(typeof reply.recommended === 'boolean', 'reply.recommended')
      return { label, recommended: reply.recommended }
    }),
  }))
}

/** One item as a row. On a shared bot it can be a teammate's: `bot item list` does not say so. */
function readItem(item: any): Row {
  const key = text(item?.uid, 'item.uid')
  const title = text(item.title, 'item.title')
  const chatId = text(item.chat?.id, 'item.chat')
  const snoozedUntil = item.snoozedUntil ?? null
  expect(snoozedUntil === null || typeof snoozedUntil === 'number', 'item.snoozedUntil')
  const asks = readAsks(item.question)
  return { key, chatId: item.chat.gone ? null : chatId, title, asks, snoozedUntil }
}

/** Small, so the bots cannot push the panel over what Orca draws (512 KiB, 5000 nodes) or a request gives (1 MiB). */
const MAX_ROWS = 15
const MAX_BOT_ROWS = 5
/** What Orca takes for one item now. Longer text comes from an ask with no decisions, or another Orca version. */
const MAX = { title: 200, asks: 5, question: 500, options: 8, label: 150 }

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** The bots as the panel gets them: the first rows that are not snoozed, cut to size, and the count of all of them. */
export function shownBots(bots: Bot[], now: number): BotState[] {
  let left = MAX_ROWS
  return bots.map(b => {
    const open = b.rows.filter(r => r.snoozedUntil === null || r.snoozedUntil <= now)
    const rows = open.slice(0, Math.min(MAX_BOT_ROWS, left)).map(({ key, chatId, title, asks }) => ({
      key,
      chatId,
      title: cut(title, MAX.title),
      asks: asks.slice(0, MAX.asks).map(a => ({
        question: cut(a.question, MAX.question),
        options: a.options.slice(0, MAX.options).map(o => ({ ...o, label: cut(o.label, MAX.label) })),
      })),
    }))
    left -= rows.length
    return { ...b, open: open.length, rows }
  })
}

export type BotsDeps = {
  clock: Clock
  orca(args: string[], timeoutMs?: number): Promise<OrcaReply>
  /** Runs when the view differs from the last one told, apart from the read times. */
  changed(): void
  log(message: string): void
}

export function createBots({ clock, orca, changed, log: write }: BotsDeps) {
  let closed = false
  const log = (m: string) => void (closed || write(m))
  let state: Swept | null = null
  let told: string | null = null
  let sweeping = false
  let lastStart = -Infinity
  /** When the next sweep is asked for, and when the pending timer fires. */
  let due = Infinity
  let armed = Infinity

  function view(): BotsView | null {
    if (!state) return null
    return { ...state, bots: shownBots(state.bots, clock.now()) }
  }

  /** One CLI call. It throws on each failure, and at its timeout also when the CLI does not end. */
  async function call(args: string[], ms: number, deadline: number): Promise<any> {
    const timeout = Math.min(ms, deadline - clock.now())
    if (closed || timeout <= 0) throw new Error('not read before the deadline')
    const late = clock.sleep(timeout).then((): OrcaReply => ({ kind: 'error', error: `no answer in ${timeout / 1000} s` }))
    const reply = await Promise.race([orca(args, timeout), late])
    if (reply.kind !== 'ok') throw new Error(reply.error)
    return reply.result
  }

  async function readRows(id: string, deadline: number): Promise<Row[]> {
    // By key: an item can move to the next page between two calls.
    const rows = new Map<string, Row>()
    let cursor: string | undefined
    do {
      const args = ['bot', 'item', 'list', '--bot', id, '--status', 'needs-you', '--limit', '100']
      const page = await call(cursor === undefined ? args : [...args, '--cursor', cursor], ITEMS_MS, deadline)
      for (const item of list(page?.items, 'items')) {
        const row = readItem(item)
        rows.set(row.key, row)
      }
      cursor = page.nextCursor === undefined ? undefined : text(page.nextCursor, 'nextCursor')
    } while (cursor !== undefined)
    return [...rows.values()]
  }

  async function sweep(deadline: number): Promise<Swept> {
    const old: Swept = state ?? { roster: { ok: false, at: null }, bots: [], missing: [] }
    const failed = (read: ReadHealth): ReadHealth => ({ ok: false, at: read.at })
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e))
    let found: ReturnType<typeof readRoster>
    try {
      found = readRoster(await call(['bot', 'list'], LIST_MS, deadline))
    } catch (e) {
      log(`bots: could not read the list: ${why(e)}`)
      return { roster: failed(old.roster), bots: old.bots.map(b => ({ ...b, read: failed(b.read) })), missing: old.missing }
    }
    const roster = { ok: true, at: clock.now() }
    const bots: Bot[] = found.bots.map(b => {
      const known = old.bots.find(o => o.id === b.id)
      return { ...b, read: failed(known?.read ?? { ok: false, at: null }), rows: known?.rows ?? [] }
    })
    const queue = bots.values()
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (const bot of queue) {
        try {
          bot.rows = await readRows(bot.id, deadline)
          bot.read = { ok: true, at: clock.now() }
        } catch (e) {
          log(`bots: could not read ${bot.id}: ${why(e)}`)
        }
      }
    }))
    return { roster, bots, missing: found.missing }
  }

  /** Sets a timer for the next sweep, unless an earlier one is set. The end of a sweep calls this again. */
  function arm(): void {
    const at = Math.max(due, lastStart + GAP_MS)
    if (sweeping || at >= armed) return
    armed = at
    void clock.sleep(Math.max(0, at - clock.now())).then(() => (armed === at ? start() : undefined))
  }

  async function start(): Promise<void> {
    if (closed) return
    due = armed = Infinity
    sweeping = true
    lastStart = clock.now()
    state = await sweep(lastStart + SWEEP_MS)
    sweeping = false
    if (closed) return
    const now = JSON.stringify(view(), (key, value) => (key === 'at' ? undefined : value))
    if (now !== told) {
      told = now
      changed()
    }
    arm()
  }

  return {
    /** Null before the first sweep ends. */
    view,
    /** Asks for a sweep after `delayMs`. Requests join: one sweep runs at a time, and at most one waits. */
    refresh(delayMs: number): void {
      due = Math.min(due, clock.now() + delayMs)
      arm()
    },
    /** Stops: no call starts after this, and a sweep under way tells nobody. */
    close(): void {
      closed = true
    },
  }
}
