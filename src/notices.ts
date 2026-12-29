// One notification for new questions and tasks (docs/orca-features-spec.md, part 1). The callers add a row only once
// its own save succeeded, so this file never decides whether a row is saved. The minute between sends only groups rows.
import type { Item, Ledger } from './core/types'
import type { Clock } from './turns'

/** After a send, new rows wait this long and go out as one notice. */
export const WAIT_MS = 60_000
/** The longest row text in a notice. */
const MAX_BODY = 200

export type NoticeRow = { kind: Item['kind']; text: string }

/** The questions and tasks open in `after` that were not open in `before`. */
export function addedIds(before: Ledger, after: Ledger): string[] {
  const old = new Set(before.items.map(i => i.id))
  return after.items.map(i => i.id).filter(id => !old.has(id))
}

const count = (rows: NoticeRow[], kind: Item['kind']) => {
  const n = rows.filter(r => r.kind === kind).length
  return n === 0 ? [] : [`${n} new ${kind}${n === 1 ? '' : 's'}`]
}

/** "1 new question" with the row's text, or "3 new questions, 1 new task" with none. */
function noticeOf(rows: NoticeRow[]): { title: string; body?: string } {
  const title = [...count(rows, 'question'), ...count(rows, 'task')].join(', ')
  const { text } = rows[0]
  return rows.length > 1 ? { title } : { title, body: text.length > MAX_BODY ? `${text.slice(0, MAX_BODY - 1)}…` : text }
}

export function createNotices(deps: {
  clock: Clock
  /** The row, or null when it is closed or snoozed. */
  openRow(sessionId: string, id: string): Promise<NoticeRow | null>
  isMuted(): Promise<boolean>
  /** Shows the notice. False when Orca did not deliver it on this machine. */
  send(notice: { title: string; body?: string }): Promise<boolean>
  log(message: string): void
}) {
  let queue: { sessionId: string; id: string }[] = []
  let running = false
  let closed = false

  /** Sends the rows of the queue that are still open, once. True when it asked Orca to show a notice. */
  async function flush(): Promise<boolean> {
    const batch = queue
    queue = []
    let isSent = false
    try {
      if (await deps.isMuted()) return false
      const rows = (await Promise.all(batch.map(r => deps.openRow(r.sessionId, r.id)))).filter(r => r !== null)
      if (closed || rows.length === 0) return false
      isSent = true
      // Never sent again: the phone push is separate, so a second try could alert twice.
      if (!(await deps.send(noticeOf(rows)))) deps.log('notice: not delivered')
    } catch (e) {
      deps.log(`notice: ${e instanceof Error ? e.message : String(e)}`)
    }
    return isSent
  }

  async function run(sessionId: string, ids: string[]): Promise<void> {
    // Checked here too: a row that comes while muted is dropped, though the mute may end before the next send.
    if ((await deps.isMuted()) || closed) return
    queue.push(...ids.map(id => ({ sessionId, id })))
    if (running) return
    running = true
    while (queue.length > 0) if (await flush()) await deps.clock.sleep(WAIT_MS)
    running = false
  }

  return {
    /** Drops the rows that wait. Nothing is sent after this. */
    close(): void {
      closed = true
      queue = []
    },
    /** New rows whose own save succeeded. */
    add(sessionId: string, ids: string[]): void {
      run(sessionId, ids).catch(e => deps.log(`notice: ${e instanceof Error ? e.message : String(e)}`))
    },
  }
}
