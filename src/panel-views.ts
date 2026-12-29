// Inbox views written by hand, for panel.test.tsx and panel.check.ts.
import { choices, fixLabel, FINDING_GROUPS, stepsOf, type ClosedGroup } from './core/now'
import { parsePlan } from './core/plan'
import type { Finding, Help } from './core/types'
import { shownBots, type BotRow, type BotState, type BotsView } from './bots'
import type { LabelledFinding, LabelledFindings, LabelledRow } from './presses'
import type { InboxSection, InboxView } from './protocol'

const NONE: ClosedGroup = { shown: [], total: 0 }
const NO_FINDINGS: LabelledFindings = { issues: [], opportunities: [], closed: { issues: NONE, opportunities: NONE } }

export function section(
  n: number,
  rows: Partial<Pick<InboxSection, 'terminalId' | 'title' | 'questions' | 'tasks' | 'closed' | 'findings' | 'plan' | 'planError' | 'goal' | 'tools' | 'agent' | 'trustHook' | 'snoozed' | 'waiting'>> = {},
): InboxSection {
  return {
    terminalId: `terminal-${n}`,
    sessionId: `session-${n}`,
    title: `Agent ${n}`,
    waiting: false,
    drawn: `drawn-${n}`,
    lastActivity: 1000 - n,
    questions: [],
    tasks: [],
    closed: { questions: NONE, tasks: NONE },
    findings: NO_FINDINGS,
    plan: null,
    planError: null,
    goal: null,
    tools: true,
    snoozed: {},
    ...rows,
  }
}

/** A row as the worker sends it, with its option buttons built as the worker builds them. */
export function row(
  id: string,
  text: string,
  over: {
    options?: string[]
    rec?: string | null
    helps?: Help[]
    handle?: string
    age?: string | null
    label?: LabelledRow['label']
    explained?: boolean
    path?: string | null
    handedOff?: boolean
  } = {},
): LabelledRow {
  const { options = [], rec = null, helps = [], handle = '', age = '2h', label = null, explained = false, path = null, handedOff = false } = over
  return { id, handle, text, age, rec, choices: choices({ options, rec }), steps: stepsOf(helps), label, explained, path, handedOff }
}

/** A finding as the worker sends it. */
export function finding(
  id: string,
  kind: Finding['kind'],
  title: string,
  over: { detail?: string; path?: string | null; label?: LabelledFinding['label']; explained?: boolean; handedOff?: boolean } = {},
): LabelledFinding {
  const { detail = 'Found while working on the task.', path = null, label = null, explained = false, handedOff = false } = over
  const fileName = path === null ? null : (path.split('/').pop() ?? path)
  return { id, kind, mark: FINDING_GROUPS[kind].mark, title, detail, path, fileName, age: '1h', fix: fixLabel({ kind }), label, explained, handedOff }
}

/** Every bot was read, and none has a question. */
export const NO_BOTS: BotsView = { roster: { ok: true, at: 1 }, bots: [], missing: [] }

export function botRow(key: string, title: string, asks: BotRow['asks'], over: Partial<BotRow> = {}): BotRow {
  return { key, chatId: `chat-${key}`, title, asks, ...over }
}

export function bot(id: string, name: string, rows: BotRow[] = [], read: BotState['read'] = { ok: true, at: 1 }): BotState {
  return { id, name, read, rows, open: rows.length }
}

export const EMPTY_VIEW: InboxView = { sections: [], others: [], untracked: 0, unread: 0, muted: false, bots: NO_BOTS }

export const ONE_AGENT: InboxView = {
  sections: [
    section(1, {
      questions: [row('q1', 'Rename the folder to tools?', { options: ['Yes', 'No'], handle: '1)' })],
      tasks: [row('t1', 'Run the migration on staging', { age: '5m' })],
    }),
  ],
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

/** One question with a recommended option and more options than the fold limit, and closed items in each group. */
export const MANY_OPTIONS: InboxView = {
  sections: [
    section(1, {
      questions: [
        row('q1', 'Which runtime should the build target?', {
          options: ['Node 20', 'Node 22', 'Bun', 'Deno', 'Workers', 'Lambda'],
          rec: 'Bun',
          handle: '1)',
        }),
      ],
      closed: {
        questions: {
          shown: [
            { id: 'q0', mark: '✓', text: 'Keep the lockfile?', outcome: 'Yes', age: '1h' },
            { id: 'q9', mark: '✕', text: 'Rename the repo?', outcome: 'Dismissed', age: '3h' },
            { id: 'q8', mark: '', text: 'Pin the old parser?', outcome: 'No longer applies', age: '1d' },
          ],
          total: 5,
        },
        tasks: { shown: [{ id: 't0', mark: '✓', text: 'Restart the dev server', outcome: 'Done', age: 'now' }], total: 1 },
      },
    }),
  ],
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

const RUN: Help = { kind: 'run', command: 'psql -f checks/friday.sql', name: 'Friday check query' }
const LINK: Help = { kind: 'link', url: 'https://example.com/runbook', name: 'runbook' }
const COPY: Help = { kind: 'copy', text: 'PORT=4000', name: 'env line' }

/** A task and a question with steps: a run step that hands off, a link and a copy that run in the panel. */
export const STEPS: InboxView = {
  sections: [
    section(1, {
      questions: [row('q1', 'Set the dev port?', { options: ['4000', '8080'], helps: [COPY], handle: '1)' })],
      tasks: [row('t1', 'Check the Friday numbers before the release', { helps: [RUN, LINK] })],
    }),
  ],
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

export const THREE_AGENTS: InboxView = {
  sections: [
    section(1, {
      questions: [
        row('q1', 'Keep the old config format?', { options: ['Keep it', 'Drop it'], rec: 'Drop it', handle: '1)' }),
        row('q2', 'Which port should the dev server use?', {
          handle: '2)',
          label: { text: 'Waits for the agent', tone: 'muted', copy: 'Re "Which port should the dev server use?": 4000' },
        }),
      ],
    }),
    section(2, {
      tasks: [
        row('t1', 'Review the new parser tests'),
        row('t2', 'Approve the schema change', {
          label: {
            text: 'Not delivered',
            tone: 'danger',
            copy: 'Re the task you left for me, "Approve the schema change": approved',
          },
        }),
      ],
    }),
    section(3, {
      questions: [
        row('q1', 'Split the release into two?', {
          options: ['Yes', 'No'],
          label: { text: '✓ Answered', tone: 'success', copy: null },
        }),
      ],
    }),
  ],
  others: [],
  untracked: 2,
  unread: 1,
  muted: false,
  bots: NO_BOTS,
}

/** A task, an issue with a file, and an opportunity; the opportunities have closed ones. */
export const FINDINGS: InboxView = {
  sections: [
    section(1, {
      tasks: [row('t1', 'Run the migration on staging')],
      findings: {
        issues: [
          finding('i4', 'issue', 'The retry loop never backs off', { detail: 'Each retry fires at once, so a down server gets a flood.', path: 'src/fetch.ts' }),
        ],
        opportunities: [finding('i5', 'opportunity', 'Cache the parsed config')],
        closed: {
          issues: NONE,
          opportunities: { shown: [{ id: 'i2', mark: '✕', text: 'Drop the old flag', outcome: 'Dismissed', age: '2h' }], total: 1 },
        },
      },
    }),
  ],
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

/** Only closed findings: both groups show, each with its empty line. */
export const CLOSED_FINDINGS: InboxView = {
  sections: [
    section(1, {
      findings: {
        issues: [],
        opportunities: [],
        closed: { issues: { shown: [{ id: 'i1', mark: '✓', text: 'Fix the typo', outcome: 'Fixed in the parser', age: '3h' }], total: 1 }, opportunities: NONE },
      },
    }),
  ],
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

const PLAN_TEXT = [
  '## Read the code',
  '- [x] Find the parser',
  '- [x] Read its tests',
  '## Write the fix',
  '- [x] Add a failing test',
  '- [~] Change the parser',
  '- [ ] Run the suite',
  '## Ship it',
  '- [ ] Open the PR',
].join('\n')

/** A plan of three tasks: one done, one with a step in progress, one waiting. */
export const PLAN: InboxView = {
  sections: [section(1, { plan: parsePlan(PLAN_TEXT) })],
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

/** A Claude Code agent whose launch got no tools, beside an untracked Codex agent. */
export const MIXED: InboxView = {
  sections: [section(1, { tools: false, questions: [row('q1', 'Keep the cache?', { options: ['Yes', 'No'] })] })],
  others: [{ key: 'terminal-9', terminalId: 'terminal-9', title: 'Codex', waiting: false, agent: 'codex' }],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

/** A workspace with only a Codex agent. */
export const CODEX_ONLY: InboxView = { sections: [], others: [{ key: 'terminal-9', terminalId: 'terminal-9', title: 'Codex', waiting: false, agent: 'codex' }], untracked: 0, unread: 0, muted: false, bots: NO_BOTS }

/** Two agents that wait in the terminal, one of them older and one untracked with no terminal id, beside a quiet agent. */
export const WAITING: InboxView = {
  sections: [section(1), section(2, { waiting: true, questions: [row('q1', 'Keep the cache?', { options: ['Yes', 'No'] })] })],
  others: [{ key: 'agent-2', terminalId: null, title: 'Codex', waiting: true, agent: 'codex' }],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

/** Two chats: a waiting Codex chat with a question, and a Claude chat with a task and a finding. */
export const CHATS: InboxView = {
  sections: [
    section(1, {
      terminalId: null,
      title: 'Codex chat · app',
      agent: 'codex',
      waiting: true,
      questions: [row('i1', 'Keep the cache?', { options: ['Yes', 'No'], rec: 'No', path: 'src/cache.ts' })],
    }),
    section(2, {
      terminalId: null,
      title: 'Claude chat · site',
      tasks: [row('i1', 'Sign in to npm', { helps: [{ kind: 'terminal', command: 'npm login', name: null }, { kind: 'link', url: 'https://npmjs.com/login', name: 'npm' }] })],
      findings: { ...NO_FINDINGS, issues: [finding('i2', 'issue', 'The retry loop never backs off', { path: 'src/fetch.ts' })] },
    }),
  ],
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

/** Every row kind with a file, under a goal line: each row has Open and Snooze, the task and the finding have Hand off. */
export const ROW_BUTTONS: InboxView = {
  sections: [
    section(1, {
      goal: 'Make the fetch client retry safely',
      questions: [row('q1', 'Keep the old retry flag?', { options: ['Yes', 'No'], path: 'src/fetch.ts' })],
      tasks: [row('t1', 'Review the backoff limits', { path: 'src/config.ts' })],
      findings: {
        ...NO_FINDINGS,
        issues: [finding('i4', 'issue', 'The retry loop never backs off', { path: 'src/fetch.ts' })],
      },
    }),
  ],
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: NO_BOTS,
}

const MERGE = botRow('i1', 'Merge the parser fix', [
  { question: 'Merge without the review?', options: [{ label: 'Merge now', recommended: false }, { label: 'Wait for Monday', recommended: true }] },
])

/** A bot with a question and options beside a quiet agent; one item has no question and no chat. */
export const BOTS: InboxView = {
  ...EMPTY_VIEW,
  sections: [section(1)],
  bots: { ...NO_BOTS, bots: [bot('b1', 'Ranger', [MERGE, botRow('i2', 'Check the logs', [], { chatId: null })]), bot('b2', 'Scout')] },
}

/** An old row, two bots that were never read, and a paired server. */
export const BOTS_FAILED: InboxView = {
  ...EMPTY_VIEW,
  sections: [section(1)],
  bots: {
    roster: { ok: true, at: 1 },
    bots: [
      bot('b1', 'Ranger', [MERGE], { ok: false, at: new Date(2026, 0, 5, 14, 5).getTime() }),
      bot('b2', 'Scout', [], { ok: false, at: null }),
      bot('b3', 'Piper', [], { ok: false, at: 1 }),
    ],
    missing: ['Studio'],
  },
}

/** Three bots with 120 items each, every one with the most questions and options Orca takes, and each text as long as it can be. */
export const BOTS_FULL: InboxView = {
  ...ONE_AGENT,
  bots: {
    ...NO_BOTS,
    bots: shownBots(
      ['b1', 'b2', 'b3'].map(id => ({
        id,
        name: '名'.repeat(64),
        read: { ok: true, at: 1 },
        rows: Array.from({ length: 120 }, (_, n) => ({
          ...botRow(`i${n}`, '題'.repeat(200), Array.from({ length: 5 }, () => ({
            question: '長'.repeat(8000),
            options: Array.from({ length: 8 }, (_, k) => ({ label: '選'.repeat(150), recommended: k === 0 })),
          }))),
          snoozedUntil: null,
        })),
      })),
      0,
    ),
  },
}

/** The most the worker sends of the chats: ten of them and 50 rows, each row and closed list at its largest, and more left out. */
export const CHATS_FULL: InboxView = {
  sections: Array.from({ length: 10 }, (_, n) => {
    const closed = { shown: Array.from({ length: 3 }, (_, c) => ({ id: `c${c}`, mark: '✓', text: 'An old row '.repeat(18), age: '2h', outcome: 'done' })), total: 9 }
    const helps = Array.from({ length: 3 }, (): Help => ({ kind: 'terminal', command: 'x'.repeat(4000), name: null }))
    return section(n, {
      terminalId: null,
      title: `Claude chat · workspace-${n}`,
      waiting: true,
      questions: [1, 2, 3].map(q => row(`q${q}`, 'A long question '.repeat(12), { options: Array.from({ length: 8 }, (_, o) => `${o} ${'option '.repeat(8)}`) })),
      tasks: [row('t1', 'A long task '.repeat(16), { helps })],
      closed: { questions: closed, tasks: closed },
      findings: { issues: [finding('f1', 'issue', 'A long title '.repeat(9), { path: 'src/fetch.ts' })], opportunities: [], closed: { issues: closed, opportunities: closed } },
    })
  }),
  others: [],
  untracked: 0,
  unread: 0,
  muted: false,
  bots: BOTS_FULL.bots,
  moreChats: { chats: 491, agents: 0, questions: 491, tasks: 0, wakeAt: null },
}
