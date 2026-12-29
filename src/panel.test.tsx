// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import { mock } from 'node:test'
import * as panel from './panel'
import { parsePlan } from './core/plan'
import { BOTS, BOTS_FAILED, BOTS_FULL, CHATS, CHATS_FULL, CLOSED_FINDINGS, CODEX_ONLY, EMPTY_VIEW, FINDINGS, MANY_OPTIONS, MIXED, NO_BOTS, ONE_AGENT, PLAN, STEPS, THREE_AGENTS, WAITING, bot, row, section } from './panel-views'
import type { CopyOutcome, InboxView } from './protocol'
import type { PressInput, PressOutcome } from './presses'

const texts = (view: Awaited<ReturnType<typeof mount>>, type: string) =>
  view.findAll({ type }).map(e => e.text)

const MUTE = 'Mute notifications'
/** The agents' buttons: every one but the footer's. */
const buttons = (view: Awaited<ReturnType<typeof mount>>) => texts(view, 'Button').filter(t => t !== MUTE)

async function open(view: InboxView, press?: (input: PressInput) => PressOutcome | Promise<PressOutcome>) {
  const host = mockHost({ requests: { 'inbox.view': () => view, ...(press ? { 'inbox.press': press } : {}) } })
  return mount(panel, { host })
}

/** A label's Copy, which copies the text a press left: an extra-small button, unlike each row's own Copy. */
const labelCopies = (view: Awaited<ReturnType<typeof mount>>) =>
  view.findAll({ type: 'Button', text: 'Copy' }).filter(b => b.props.size === 'xs')

const NO_TOOLS = /^No tools: /
const UNTRACKED_CODEX = 'Started before Agent Inbox; not tracked.'

/**
 * What the panel draws while a press is still out. view.settled() would wait for the press, so this waits task by task:
 * the harness draws on a setImmediate, and a setTimeout(0) may fire before it.
 */
async function drawn(view: Awaited<ReturnType<typeof mount>>, query: { text: string }) {
  for (let i = 0; i < 10 && !view.find(query); i++) await new Promise(r => setImmediate(r))
  return view.find(query)
}

async function clean(view: Awaited<ReturnType<typeof mount>>) {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
}

test('zero agents: says no agents are in this workspace', async () => {
  const view = await open(EMPTY_VIEW)
  assert.ok(view.find({ type: 'EmptyState', label: 'No agents in this workspace' }))
  assert.equal(view.find({ text: /not tracked/ }), null)
  await clean(view)
})

test('agents with nothing open: says nothing waits on you', async () => {
  const view = await open({ sections: [section(1), section(2)], others: [], untracked: 0, unread: 0, muted: false, bots: NO_BOTS })
  assert.ok(view.find({ type: 'EmptyState', label: 'Nothing waits on you' }))
  await clean(view)
})

test('one agent: its title, then Questions and Tasks with their counts and buttons in the Now order', async () => {
  const view = await open(ONE_AGENT)
  assert.deepEqual(texts(view, 'Heading'), ['Agent 1'])
  assert.ok(view.find({ text: 'Questions · 1' }))
  assert.ok(view.find({ text: 'Tasks · 1' }))
  // A question's number goes before its text, and each row's age on its right, as the inbox draws them.
  assert.ok(view.find({ text: '1) Rename the folder to tools?' }))
  assert.ok(view.find({ text: '2h' }))
  assert.ok(view.find({ text: 'Run the migration on staging' }))
  assert.ok(view.find({ text: '5m' }))
  // The inbox's rowActions (hooks/view.ts), then Explain and Copy before Dismiss: question options, Reply, Explain,
  // Copy, Dismiss; task Done, Reply, Explain, Copy. No field until Reply.
  assert.deepEqual(buttons(view), ['Yes', 'No', 'Reply', 'Explain', 'Copy', 'Snooze', 'Dismiss', 'Done', 'Reply', 'Explain', 'Copy', 'Hand off', 'Snooze'])
  assert.equal(view.find({ type: 'Input' }), null)
  await clean(view)
})

test('the recommended option comes first, marked, and options past five fold behind "All N options"', async () => {
  const view = await open(MANY_OPTIONS)
  const order = ['Bun (recommended)', 'Node 20', 'Node 22', 'Deno']
  assert.deepEqual(buttons(view), [...order, 'All 6 options', 'Reply', 'Explain', 'Copy', 'Snooze', 'Dismiss'])
  assert.equal(view.find({ type: 'Button', text: 'Bun (recommended)' })?.props.variant, 'solid')
  assert.equal(view.find({ type: 'Button', text: 'Node 20' })?.props.variant, 'outline')
  await view.press({ type: 'Button', text: 'All 6 options' })
  assert.deepEqual(buttons(view), [...order, 'Workers', 'Lambda', 'Reply', 'Explain', 'Copy', 'Snooze', 'Dismiss'])
  await clean(view)
})

test("steps come after a question's options and before a task's Done, as the inbox's rowActions orders them", async () => {
  const view = await open(STEPS)
  assert.deepEqual(buttons(view), [
    '4000',
    '8080',
    'Copy env line',
    'Reply',
    'Explain',
    'Copy',
    'Snooze',
    'Dismiss',
    'Run Friday check query',
    'Open runbook',
    'Done',
    'Reply',
    'Explain',
    'Copy',
    'Hand off',
    'Snooze',
  ])
  await clean(view)
})

test('a run step goes to the worker with its place and label; a link opens; a copy goes to the clipboard', async () => {
  const inputs: PressInput[] = []
  const copied: string[] = []
  const host = mockHost({
    requests: {
      'inbox.view': () => STEPS,
      'inbox.press': (input: PressInput) => {
        inputs.push(input)
        return { ok: true, label: { text: 'Sending…', tone: 'muted', copy: null } }
      },
      'inbox.copy': (input: { text: string }) => {
        copied.push(input.text)
        return { ok: true }
      },
    },
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Run Friday check query' })
  assert.deepEqual(inputs.map(i => [i.id, i.action, i.step]), [['t1', 'step', { index: 0, label: 'Run Friday check query' }]])
  await view.press({ type: 'Button', text: 'Open runbook' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://example.com/runbook' }])
  assert.ok(view.find({ text: '✓ Opened runbook' }))
  await view.press({ type: 'Button', text: 'Copy env line' })
  assert.deepEqual(copied, ['PORT=4000'])
  assert.ok(view.find({ text: '✓ Copied env line' }))
  assert.equal(view.find({ type: 'CodeView' }), null, 'nothing to select once the clipboard has it')
  assert.equal(inputs.length, 1, 'local steps send nothing to the agent')
  await clean(view)
})

test('a copy step the worker cannot copy shows its text to select', async () => {
  const host = mockHost({ requests: { 'inbox.view': () => STEPS, 'inbox.copy': () => ({ ok: false, error: 'no clipboard command on this system' }) } })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Copy env line' })
  assert.ok(view.find({ text: 'Select env line below to copy it' }))
  assert.equal(view.find({ type: 'CodeView' })?.props.code, 'PORT=4000')
  await clean(view)
})

test('each group folds its closed items under "N closed", newest first, with "N earlier" past three', async () => {
  const view = await open(MANY_OPTIONS)
  assert.deepEqual(
    view.findAll({ type: 'Collapsible' }).map(c => c.props.title),
    ['5 closed', '1 closed'],
  )
  assert.equal(view.find({ text: '✓ Keep the lockfile?' }), null, 'the fold starts closed')
  const fold = view.findAll({ type: 'Collapsible' })[0]
  assert.ok(fold)
  await view.toggle(fold)
  assert.ok(view.find({ text: '✓ Keep the lockfile?' }))
  assert.ok(view.find({ text: '✕ Rename the repo?' }))
  assert.ok(view.find({ text: 'Pin the old parser?' }))
  assert.ok(view.find({ text: '2 earlier' }))
  // A group with no open rows still shows its title, its empty line and its closed fold.
  assert.ok(view.find({ text: 'Tasks · 0' }))
  assert.ok(view.find({ text: 'No open tasks' }))
  await clean(view)
})

test('three agents: one section each, newest first, with the labels the worker gave', async () => {
  const view = await open(THREE_AGENTS)
  assert.deepEqual(texts(view, 'Heading'), ['Agent 1', 'Agent 2', 'Agent 3'])
  assert.ok(view.find({ text: 'Questions · 2' }))
  assert.ok(view.find({ text: 'Tasks · 2' }))
  assert.ok(view.find({ text: 'Waits for the agent' }))
  assert.ok(view.find({ text: 'Not delivered' }))
  assert.ok(view.find({ text: '✓ Answered' }))
  assert.deepEqual(buttons(view).slice(0, 2), ['Drop it (recommended)', 'Keep it'])
  // Copy shows only on the labels that carry text to copy.
  assert.equal(labelCopies(view).length, 2)
  await clean(view)
})

test('Copy writes the clipboard through the worker and reads "✓ Copied"', async () => {
  const copied: string[] = []
  const host = mockHost({
    requests: {
      'inbox.view': () => THREE_AGENTS,
      'inbox.copy': (input: { text: string }) => {
        copied.push(input.text)
        return { ok: true }
      },
    },
  })
  const view = await mount(panel, { host })
  const [first] = labelCopies(view)
  assert.ok(first)
  await view.press(first)
  assert.deepEqual(copied, ['Re "Which port should the dev server use?": 4000'])
  assert.equal(view.findAll({ text: '✓ Copied' }).length, 1, 'only the pressed label reads it')
  assert.equal(view.find({ type: 'CodeView' }), null)
  await clean(view)
})

test('a Copy the worker cannot do shows the answer text to select, and Hide closes it', async () => {
  const host = mockHost({ requests: { 'inbox.view': () => THREE_AGENTS, 'inbox.copy': () => ({ ok: false, error: 'no clipboard command on this system' }) } })
  const view = await mount(panel, { host })
  const [first] = labelCopies(view)
  assert.ok(first)
  await view.press(first)
  assert.equal(view.find({ text: '✓ Copied' }), null)
  const code = view.find({ type: 'CodeView' })
  assert.equal(code?.props.code, 'Re "Which port should the dev server use?": 4000')
  assert.equal(code?.props.label, 'Could not copy: select the text to copy it')
  await view.press({ type: 'Button', text: 'Hide' })
  assert.equal(view.find({ type: 'CodeView' }), null)
  await clean(view)
})

/** Mounts a view whose `inbox.copy` records each text and answers with `answer`. */
async function withCopy(view: InboxView, answer: { ok: true } | { ok: false; error: string } = { ok: true }) {
  const copied: string[] = []
  const host = mockHost({ requests: { 'inbox.view': () => view, 'inbox.copy': (input: { text: string }) => (copied.push(input.text), answer) } })
  return { view: await mount(panel, { host }), copied }
}

/** Each row kind's own Copy: a small outline button, unlike a label's extra-small one. */
const rowCopies = (view: Awaited<ReturnType<typeof mount>>) =>
  view.findAll({ type: 'Button', text: 'Copy' }).filter(b => b.props.size === 'sm')

test('Copy on a row writes its Markdown block, or a task\'s terminal commands, through the worker and reads "✓ Copied"', async () => {
  const commands = row('t2', 'Migrate staging', {
    helps: [
      { kind: 'terminal', command: 'npm run migrate', name: 'migration' },
      { kind: 'terminal', command: 'npm run seed', name: 'seed' },
    ],
  })
  const [s] = FINDINGS.sections
  const { view, copied } = await withCopy({ ...FINDINGS, sections: [{ ...s, questions: [row('q1', 'Keep the old parser?')], tasks: [commands] }] })
  const copies = rowCopies(view)
  assert.equal(copies.length, 4, 'a question, a task and two findings each have Copy')
  for (const button of copies) await view.press(button)
  assert.deepEqual(copied, [
    '**Keep the old parser?**',
    'npm run migrate\nnpm run seed',
    '**The retry loop never backs off**\n\nEach retry fires at once, so a down server gets a flood.\n\nFile: `src/fetch.ts`',
    '**Cache the parsed config**\n\nFound while working on the task.',
  ])
  const done = view.findAll({ text: '✓ Copied' })
  assert.equal(done.length, 4, 'each row reads it')
  assert.equal(done[0]?.props.tone, 'success')
  await clean(view)
})

test('Open shows only on rows with a path, after Explain and before Copy, and asks the worker to open the file', async () => {
  const opened: { sessionId: string; path: string }[] = []
  let finish = (_out: { ok: true } | { ok: false; error: string }) => {}
  const host = mockHost({
    requests: {
      'inbox.view': () => ({
        ...ONE_AGENT,
        sections: [section(1, { questions: [row('q1', 'Keep the old parser?', { path: 'src/parse.ts' })], tasks: [row('t1', 'Run the migration')] })],
      }),
      'inbox.openFile': (input: { sessionId: string; path: string }) => (opened.push(input), new Promise(r => (finish = r))),
    },
  })
  const view = await mount(panel, { host })
  assert.deepEqual(buttons(view), ['Reply', 'Explain', 'Open', 'Copy', 'Snooze', 'Dismiss', 'Done', 'Reply', 'Explain', 'Copy', 'Hand off', 'Snooze'])
  const pressing = view.press({ type: 'Button', text: 'Open' })
  assert.ok(await drawn(view, { text: 'Opening parse.ts…' }))
  finish({ ok: true })
  await pressing
  assert.deepEqual(opened, [{ sessionId: 'session-1', path: 'src/parse.ts' }])
  assert.equal(view.find({ text: '✓ Opened parse.ts' })?.props.tone, 'success')
  await clean(view)
})

test('an Open the worker cannot do shows its error in red on the row', async () => {
  const host = mockHost({
    requests: {
      'inbox.view': () => ({ ...ONE_AGENT, sections: [section(1, { tasks: [row('t1', 'Fix the parser', { path: '/etc/hosts' })] })] }),
      'inbox.openFile': () => ({ ok: false, error: 'File is outside this workspace' }),
    },
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Open' })
  assert.equal(view.find({ text: 'File is outside this workspace' })?.props.tone, 'danger')
  await clean(view)
})

test('an open step opens the file through the worker, and copies nothing', async () => {
  const opened: string[] = []
  const copied: string[] = []
  const host = mockHost({
    requests: {
      'inbox.view': () => ({ ...ONE_AGENT, sections: [section(1, { tasks: [row('t1', 'Read the parser', { helps: [{ kind: 'open', path: 'src/parse.ts' }] })] })] }),
      'inbox.openFile': (input: { path: string }) => (opened.push(input.path), { ok: true }),
      'inbox.copy': (input: { text: string }) => (copied.push(input.text), { ok: true }),
    },
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Open parse.ts' })
  assert.deepEqual(opened, ['src/parse.ts'])
  assert.deepEqual(copied, [])
  assert.ok(view.find({ text: '✓ Opened parse.ts' }))
  await clean(view)
})

test('a Copy the worker cannot do shows why in red on the row, and the text to select', async () => {
  const { view, copied } = await withCopy(ONE_AGENT, { ok: false, error: 'no clipboard tool worked (tried wl-copy, xclip, xsel)' })
  const [copy] = rowCopies(view)
  assert.ok(copy)
  await view.press(copy)
  assert.deepEqual(copied, ['**Rename the folder to tools?**'])
  assert.equal(view.find({ text: '✓ Copied' }), null)
  const why = view.find({ text: 'Could not copy: no clipboard tool worked (tried wl-copy, xclip, xsel)' })
  assert.equal(why?.props.tone, 'danger')
  assert.equal(view.find({ type: 'CodeView' })?.props.code, '**Rename the folder to tools?**')
  await clean(view)
})

test('footer: counts agents not tracked and turns not read', async () => {
  const view = await open({ ...ONE_AGENT, untracked: 1, unread: 2 })
  assert.ok(view.find({ text: '1 agent not tracked' }))
  assert.ok(view.find({ text: "Started outside Orca's launch, or restored after a restart." }))
  assert.ok(view.find({ text: '2 turns not read' }))
  await view.unmount()
  const three = await open(THREE_AGENTS)
  assert.ok(three.find({ text: '2 agents not tracked' }))
  assert.ok(three.find({ text: '1 turn not read' }))
  await clean(three)
})

const CHAT_UI_NOTE = 'Chats show here when they record something.'

test('footer: the chat note shows only when an agent is not tracked', async () => {
  const shown = await open({ ...ONE_AGENT, untracked: 1, unread: 0 })
  assert.ok(shown.find({ text: CHAT_UI_NOTE }))
  await clean(shown)
  const hidden = await open({ ...ONE_AGENT, untracked: 0, unread: 1 })
  assert.ok(hidden.find({ text: '1 turn not read' }))
  assert.equal(hidden.find({ text: CHAT_UI_NOTE }), null)
  await clean(hidden)
})

test('an option press shows Sending… at once, sends the drawn row, then shows the worker label', async () => {
  let release: (out: PressOutcome) => void = () => {}
  const inputs: PressInput[] = []
  const view = await open(ONE_AGENT, input => {
    inputs.push(input)
    return new Promise(done => (release = done))
  })
  const pressing = view.press({ type: 'Button', text: 'Yes' })
  assert.ok(await drawn(view, { text: 'Sending…' }), 'the label shows before the worker answers')
  assert.equal(view.find({ type: 'Button', text: 'Yes' })?.disabled, true)
  release({ ok: true, label: { text: 'Waits for the agent', tone: 'muted', copy: 'Re "Rename the folder to tools?": Yes' } })
  await pressing
  assert.deepEqual(inputs, [
    { terminalId: 'terminal-1', sessionId: 'session-1', drawn: 'drawn-1', id: 'q1', action: 'answer', answer: 'Yes' },
  ])
  assert.ok(view.find({ text: 'Waits for the agent' }))
  assert.equal(labelCopies(view).length, 1)
  await clean(view)
})

test('Reply opens a field on a question and on a task; Send sends the words, and Done sends done', async () => {
  const inputs: PressInput[] = []
  const view = await open(ONE_AGENT, input => {
    inputs.push(input)
    return { ok: true, label: input.action === 'answer' ? { text: 'Sending…', tone: 'muted', copy: null } : null }
  })
  const [questionReply, taskReply] = view.findAll({ type: 'Button', text: 'Reply' })
  assert.ok(questionReply && taskReply)
  await view.press(questionReply)
  await view.type({ type: 'Input', label: 'Your answer' }, 'Call it utils')
  await view.press({ type: 'Button', text: 'Send' })
  assert.equal(view.find({ type: 'Input', label: 'Your answer' }), null, 'the field closes once the reply is sent')
  await view.press(taskReply)
  await view.type({ type: 'Input', label: 'Your reply to Claude' }, 'Ran it, all green')
  await view.press({ type: 'Button', text: 'Send' })
  await view.press({ type: 'Button', text: 'Done' })
  assert.deepEqual(
    inputs.map(i => [i.id, i.action, i.answer]),
    [
      // Typed words go as `reply`, which never closes the row at once: the inbox model decides.
      ['q1', 'reply', 'Call it utils'],
      ['t1', 'reply', 'Ran it, all green'],
      ['t1', 'done', undefined],
    ],
  )
  await clean(view)
})

test('Cancel closes the reply field and sends nothing', async () => {
  const inputs: PressInput[] = []
  const view = await open(ONE_AGENT, input => {
    inputs.push(input)
    return { ok: true, label: null }
  })
  await view.press({ type: 'Button', text: 'Reply' })
  assert.ok(view.find({ type: 'Input', label: 'Your answer' }))
  await view.press({ type: 'Button', text: 'Cancel' })
  assert.equal(view.find({ type: 'Input' }), null)
  assert.deepEqual(inputs, [])
  await clean(view)
})

test('a refused press shows why on its row', async () => {
  const view = await open(ONE_AGENT, input =>
    input.action === 'dismiss' ? { ok: false, refused: 'closed' } : { ok: false, refused: 'invalid' },
  )
  await view.press({ type: 'Button', text: 'No' })
  assert.ok(view.find({ text: 'Not sent' }))
  await view.press({ type: 'Button', text: 'Dismiss' })
  assert.ok(view.find({ text: 'Closed already' }))
  await clean(view)
})

test('a press that throws reads "Not sent: <message>", even when the view still says Sending…', async () => {
  const sending = { text: 'Sending…', tone: 'muted' as const, copy: null }
  const stuck: InboxView = { ...ONE_AGENT, sections: ONE_AGENT.sections.map(s => ({ ...s, questions: s.questions.map(q => ({ ...q, label: sending })) })) }
  const view = await open(stuck, () => {
    throw new Error('value exceeds 262144 bytes')
  })
  await view.press({ type: 'Button', text: 'Yes' })
  assert.ok(view.find({ text: 'Not sent: value exceeds 262144 bytes' }))
  assert.equal(view.find({ text: 'Sending…' }), null)
  await view.unmount()
})

/** ONE_AGENT whose rows the mock worker snoozes as the panel asks, at local time `now`, with Date and setTimeout faked. */
async function snoozable(now: Date) {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now.getTime() })
  const snoozes: { id: string; until: number }[] = []
  const host = mockHost({
    requests: {
      'inbox.view': () => ({ ...ONE_AGENT, sections: ONE_AGENT.sections.map(s => ({ ...s, snoozed: Object.fromEntries(snoozes.map(z => [z.id, z.until])) })) }),
      'inbox.snooze': (input: { sessionId: string; id: string; until: number }) => (snoozes.push(input), { ok: true as const }),
    },
  })
  return { view: await mount(panel, { host }), snoozes }
}

test('Snooze opens "1 hour" and "Tomorrow 9am"; 1 hour hides the row, and the row comes back when the hour ends', async () => {
  try {
    const { view, snoozes } = await snoozable(new Date(2026, 10, 9, 14, 0))
    await view.press({ type: 'Button', text: 'Snooze' })
    assert.deepEqual(buttons(view).slice(0, 8), ['Yes', 'No', 'Reply', 'Explain', 'Copy', 'Snooze', 'Dismiss', '1 hour'])
    assert.ok(view.find({ type: 'Button', text: 'Tomorrow 9am' }))
    await view.press({ type: 'Button', text: '1 hour' })
    assert.deepEqual(snoozes, [{ sessionId: 'session-1', id: 'q1', until: new Date(2026, 10, 9, 15, 0).getTime() }])
    assert.equal(view.find({ text: '1) Rename the folder to tools?' }), null, 'the snoozed row hides')
    assert.ok(view.find({ text: 'Run the migration on staging' }), 'the other row stays')
    assert.equal(texts(view, 'Text')[0], '1 task', 'the headline drops the snoozed question')
    mock.timers.tick(60 * 60 * 1000 - 1)
    await view.settled()
    assert.equal(view.find({ text: '1) Rename the folder to tools?' }), null, 'still hidden a moment before the end')
    mock.timers.tick(1)
    await view.settled()
    assert.ok(view.find({ text: '1) Rename the folder to tools?' }), 'back when the snooze ends')
    await clean(view)
  } finally {
    mock.timers.reset()
  }
})

test('"Tomorrow 9am" is 09:00 local on the next calendar day, at 23:30 and at 08:00 alike', async () => {
  for (const [now, until] of [
    [new Date(2026, 10, 9, 23, 30), new Date(2026, 10, 10, 9, 0)],
    [new Date(2026, 10, 9, 8, 0), new Date(2026, 10, 10, 9, 0)],
  ]) {
    try {
      const { view, snoozes } = await snoozable(now)
      await view.press({ type: 'Button', text: 'Snooze' })
      await view.press({ type: 'Button', text: 'Tomorrow 9am' })
      assert.equal(snoozes[0]?.until, until.getTime(), `at ${now.getHours()}:${now.getMinutes()}`)
      await clean(view)
    } finally {
      mock.timers.reset()
    }
  }
})

test('Hand off shows on findings and tasks, not on questions; it reads "Handing off…", then the worker label, and goes once the row has a receipt', async () => {
  const handed: { sessionId: string; id: string }[] = []
  let current: InboxView = { ...FINDINGS, sections: FINDINGS.sections.map(s => ({ ...s, questions: ONE_AGENT.sections[0].questions })) }
  let answer: (out: { ok: true; label: { text: string; tone: 'success'; copy: null } }) => void = () => {}
  const host = mockHost({
    requests: {
      'inbox.view': () => current,
      'inbox.handoff': (input: { sessionId: string; id: string }) => (handed.push(input), new Promise(r => (answer = r))),
    },
  })
  const view = await mount(panel, { host })
  // The question, the task, the issue and the opportunity: Hand off after Copy and before Snooze, never on the question.
  assert.equal(view.findAll({ type: 'Button', text: 'Hand off' }).length, 3)
  assert.deepEqual(buttons(view).slice(0, 7), ['Yes', 'No', 'Reply', 'Explain', 'Copy', 'Snooze', 'Dismiss'])
  const pressing = view.press({ type: 'Button', text: 'Hand off' })
  assert.ok(await drawn(view, { text: 'Handing off…' }))
  assert.deepEqual(handed, [{ sessionId: 'session-1', id: 't1' }])
  const label = { text: '✓ Handed off to run-the-migration-on-staging', tone: 'success' as const, copy: null }
  const s = current.sections[0]
  current = { ...current, sections: [{ ...s, tasks: s.tasks.map(r => ({ ...r, handedOff: true, label })) }] }
  answer({ ok: true, label })
  await pressing
  await view.settled()
  assert.ok(view.find({ text: '✓ Handed off to run-the-migration-on-staging' }))
  assert.equal(view.findAll({ type: 'Button', text: 'Hand off' }).length, 2, 'the task has no Hand off now')
  await clean(view)
})

test('a Hand off that Orca refuses shows the error in red, and the row keeps Hand off', async () => {
  const host = mockHost({ requests: { 'inbox.view': () => FINDINGS, 'inbox.handoff': () => ({ ok: false as const, error: 'No repo at path' }) } })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Hand off' })
  await view.settled()
  assert.equal(view.find({ text: 'No repo at path' })?.props.tone, 'danger')
  assert.equal(view.findAll({ type: 'Button', text: 'Hand off' }).length, 3)
  await clean(view)
})

test('inbox.changed asks for the view again', async () => {
  let current: InboxView = EMPTY_VIEW
  const host = mockHost({ requests: { 'inbox.view': () => current } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'EmptyState', label: 'No agents in this workspace' }))
  current = ONE_AGENT
  await view.post('inbox.changed', {})
  assert.ok(view.find({ text: '1) Rename the folder to tools?' }))
  await clean(view)
})

test('a slow view reply that lands after a newer one is dropped', async () => {
  const replies: ((v: InboxView) => void)[] = []
  const host = mockHost({
    requests: { 'inbox.view': () => (replies.length === 0 ? (replies.push(() => {}), EMPTY_VIEW) : new Promise<InboxView>(r => replies.push(r))) },
  })
  const view = await mount(panel, { host })
  const posts = [view.post('inbox.changed', {}), view.post('inbox.changed', {})]
  for (let i = 0; i < 10 && replies.length < 3; i++) await new Promise(r => setImmediate(r))
  replies[2](ONE_AGENT)
  replies[1](THREE_AGENTS)
  await Promise.all(posts)
  await view.settled()
  assert.deepEqual(texts(view, 'Heading'), ['Agent 1'])
  assert.ok(view.find({ text: '1) Rename the folder to tools?' }))
  await clean(view)
})

test('a workspace change, as on a focus change, asks for the view again', async () => {
  let current: InboxView = EMPTY_VIEW
  const host = mockHost({ requests: { 'inbox.view': () => current } })
  const view = await mount(panel, { host })
  current = ONE_AGENT
  await view.emit('workspace.changed', { context: { branch: 'main', displayName: 'two', terminals: [] } })
  assert.ok(view.find({ text: '1) Rename the folder to tools?' }))
  await clean(view)
})

test("a row's age never shrinks, so a narrow panel keeps it on one line", async () => {
  for (const v of [ONE_AGENT, FINDINGS, THREE_AGENTS]) {
    const view = await open(v)
    const ages = view.findAll({ type: 'Text' }).filter(t => /^(now|\d+[smhd])$/.test(t.text)).map(t => t.text)
    const kept = view.findAll({ type: 'Box' }).filter(b => b.props.shrink === false).map(b => b.text)
    assert.ok(ages.length > 0)
    assert.deepEqual(kept, ages)
    await clean(view)
  }
})

test('findings: Issues and Opportunities after Tasks, each row with its mark, detail, file and the inbox finding buttons', async () => {
  const view = await open(FINDINGS)
  const groups = texts(view, 'Text').filter(t => / · \d+$/.test(t))
  assert.deepEqual(groups, ['Tasks · 1', 'Issues · 1', 'Opportunities · 1'])
  assert.ok(view.find({ text: '▲' }))
  assert.ok(view.find({ text: 'The retry loop never backs off' }))
  assert.ok(view.find({ text: 'Each retry fires at once, so a down server gets a flood.' }))
  assert.ok(view.find({ text: 'Relevant file: fetch.ts' }))
  assert.ok(view.find({ text: '✦' }))
  // The inbox's actionsOf (hooks/view.ts) less Discuss: Fix or Do it, File issue, Reply, Explain, Dismiss. Open only on the row with a path.
  assert.deepEqual(buttons(view), [
    'Done', 'Reply', 'Explain', 'Copy', 'Hand off', 'Snooze',
    'Fix', 'File issue', 'Reply', 'Explain', 'Open', 'Copy', 'Hand off', 'Snooze', 'Dismiss',
    'Do it', 'File issue', 'Reply', 'Explain', 'Copy', 'Hand off', 'Snooze', 'Dismiss',
  ])
  assert.equal(view.find({ type: 'Button', text: 'Fix' })?.props.variant, 'solid')
  assert.deepEqual(view.findAll({ type: 'Collapsible' }).map(c => c.props.title), ['1 closed'])
  await clean(view)
})

test('Explain goes to the worker with the row\'s id, reads "Explaining…" while out, and reads "Explain again" on an explained row', async () => {
  const inputs: PressInput[] = []
  const view = await open(FINDINGS, input => {
    inputs.push(input)
    return { ok: true, label: { text: 'Explaining…', tone: 'muted', copy: null } }
  })
  for (const button of view.findAll({ type: 'Button', text: 'Explain' })) await view.press(button)
  assert.deepEqual(inputs.map(i => [i.id, i.action]), [['t1', 'explain'], ['i4', 'explain'], ['i5', 'explain']])
  assert.ok(view.find({ text: 'Explaining…' }))
  await clean(view)

  const [s] = FINDINGS.sections
  const explained: InboxView = {
    ...FINDINGS,
    sections: [{ ...s, tasks: s.tasks.map(r => ({ ...r, explained: true })), findings: { ...s.findings, issues: s.findings.issues.map(f => ({ ...f, explained: true })) } }],
  }
  const again = await open(explained)
  assert.deepEqual(texts(again, 'Button').filter(t => t.startsWith('Explain')), ['Explain again', 'Explain again', 'Explain'])
  await clean(again)
})

test('findings with only closed ones: both groups show their empty lines and "N closed"', async () => {
  const view = await open(CLOSED_FINDINGS)
  assert.ok(view.find({ text: 'Issues · 0' }))
  assert.ok(view.find({ text: 'No open issues' }))
  assert.ok(view.find({ text: 'Opportunities · 0' }))
  assert.ok(view.find({ text: 'No open opportunities' }))
  assert.deepEqual(view.findAll({ type: 'Collapsible' }).map(c => c.props.title), ['1 closed'])
  assert.equal(view.find({ text: 'No open questions or tasks.' }), null)
  await clean(view)
})

test("a finding's Fix, File issue, Reply and Dismiss go to the worker with the finding's id", async () => {
  const inputs: PressInput[] = []
  const view = await open(FINDINGS, input => {
    inputs.push(input)
    return { ok: true, label: input.action === 'dismiss' ? null : { text: 'Sending…', tone: 'muted', copy: null } }
  })
  await view.press({ type: 'Button', text: 'Fix' })
  await view.press({ type: 'Button', text: 'Do it' })
  const fileIssue = view.findAll({ type: 'Button', text: 'File issue' })[0]
  assert.ok(fileIssue)
  await view.press(fileIssue)
  const reply = view.findAll({ type: 'Button', text: 'Reply' })[1]
  assert.ok(reply)
  await view.press(reply)
  await view.type({ type: 'Input', label: 'Your reply to Claude' }, 'Use a jitter')
  await view.press({ type: 'Button', text: 'Send' })
  const dismiss = view.findAll({ type: 'Button', text: 'Dismiss' })[1]
  assert.ok(dismiss)
  await view.press(dismiss)
  assert.deepEqual(
    inputs.map(i => [i.id, i.action, i.answer]),
    [
      ['i4', 'fix', undefined],
      ['i5', 'fix', undefined],
      ['i4', 'issue', undefined],
      ['i4', 'reply', 'Use a jitter'],
      ['i5', 'dismiss', undefined],
    ],
  )
  await clean(view)
})

test('plan: "PLAN N of M steps", a progress bar, and one fold per task; a task with a step in progress starts open', async () => {
  const view = await open(PLAN)
  assert.ok(view.find({ text: 'PLAN  3 of 6 steps' }))
  assert.equal(view.find({ type: 'Progress' })?.props.value, 50)
  assert.deepEqual(
    view.findAll({ type: 'Collapsible' }).map(c => [c.props.title, c.props.open]),
    [
      ['Write the fix  1/3', true],
      ['Ship it  0/1', false],
      ['Completed (1)', false],
    ],
  )
  const current = view.find({ text: '◐ Change the parser' })
  assert.equal(current?.props.weight, 'semibold')
  assert.equal(current?.props.tone, 'accent')
  assert.equal(view.find({ text: '✓ Add a failing test' })?.props.tone, 'success')
  assert.ok(view.find({ text: '○ Run the suite' }))
  assert.equal(view.find({ text: '○ Open the PR' }), null, 'a closed task lists no steps')
  assert.equal(view.find({ text: 'No open questions or tasks.' }), null)
  await clean(view)
})

test('plan: groups keep source order across completion and reopening, with Completed collapsed per session', async () => {
  const source = '## A\n- [x] a\n## B\n- [ ] b\n## C\n- [x] c\n## D\n- [~] d\n- [ ] e'
  let current: InboxView = { sections: [section(1, { plan: parsePlan(source) })], others: [], untracked: 0, unread: 0, muted: false, bots: NO_BOTS }
  const host = mockHost({ requests: { 'inbox.view': () => current } })
  const view = await mount(panel, { host })
  const folds = () => view.findAll({ type: 'Collapsible' })
  const titles = () => folds().map(c => c.props.title)
  const fold = (title: string) => {
    const found = view.find({ type: 'Collapsible', label: title })
    assert.ok(found, title)
    return found
  }
  assert.deepEqual(titles(), ['B  0/1', 'D  0/2', 'Completed (2)'])
  assert.equal(fold('Completed (2)').props.open, false)
  await view.toggle(fold('B  0/1'))
  await view.toggle(fold('Completed (2)'))
  assert.deepEqual(titles(), ['B  0/1', 'D  0/2', '✓ A  1/1', '✓ C  1/1'])
  current.sections[0]!.plan = parsePlan(source.replace('[ ] b', '[x] b'))
  await view.post('inbox.changed', {})
  assert.deepEqual(titles(), ['D  0/2', '✓ A  1/1', 'B  1/1', '✓ C  1/1'])
  assert.equal(fold('B  1/1').props.open, true, 'grouping preserves the original task key and open choice')
  current.sections[0]!.plan = parsePlan(source)
  await view.post('inbox.changed', {})
  assert.deepEqual(titles(), ['B  0/1', 'D  0/2', '✓ A  1/1', '✓ C  1/1'])
  assert.equal(fold('B  0/1').props.open, true)
  await view.toggle(fold('Completed (2)'))
  assert.deepEqual(titles(), ['B  0/1', 'D  0/2', 'Completed (2)'])
  current = { sections: [section(2, { plan: parsePlan('## A\n- [x] a') })], others: [], untracked: 0, unread: 0, muted: false, bots: NO_BOTS }
  await view.post('inbox.changed', {})
  assert.deepEqual(titles(), ['Completed (1)'])
  assert.equal(fold('Completed (1)').props.open, false)
  assert.equal(view.find({ text: 'Active' }), null)
  await view.toggle(fold('Completed (1)'))
  assert.deepEqual(titles(), ['✓ A  1/1'])
  await clean(view)
})

test('goal line: one muted line that wraps, right under the title; none when the plan has no goal', async () => {
  const view = await open({ sections: [section(1, { goal: 'Fix the parser', plan: parsePlan('## Fix the parser\n- [~] a') }), section(2)], others: [], untracked: 0, unread: 0, muted: false, bots: NO_BOTS })
  const goal = view.find({ text: 'Fix the parser', type: 'Text' })
  assert.equal(goal?.props.muted, true)
  assert.equal(goal?.props.truncate, undefined, 'the goal wraps; no text is cut off')
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('"children":["Agent 1"]},{"type":"Text"'), 'the goal is the next element after the title')
  assert.ok(tree.indexOf('Fix the parser') < tree.indexOf('PLAN'), 'the goal is above the plan')
  assert.equal(view.findAll({ text: 'Fix the parser', type: 'Text' }).length, 1, 'only the section with a goal draws one')
  assert.ok(tree.includes('"children":["Agent 2"]},{"type":"Text","props":{"muted":true,"size":"sm"},"children":["No open questions or tasks."]'), 'no goal line and no gap under a title without one')
  assert.deepEqual(view.warnings, [])
  await clean(view)
})

test("plan: a plan file that cannot be read shows the skill's one error line, in the danger tone", async () => {
  const view = await open({ sections: [section(1, { planError: '/work/.claude/plans/s.md' })], others: [], untracked: 0, unread: 0, muted: false, bots: NO_BOTS })
  assert.equal(view.find({ text: 'Could not read the plan: /work/.claude/plans/s.md' })?.props.tone, 'danger')
  assert.equal(view.find({ type: 'Progress' }), null)
  assert.equal(view.find({ type: 'EmptyState', label: 'Nothing waits on you' }), null)
  await clean(view)
})

test('plan: a press toggles a task, and the choice stays across a new view', async () => {
  const host = mockHost({ requests: { 'inbox.view': () => PLAN } })
  const view = await mount(panel, { host })
  const fold = (title: string) => view.findAll({ type: 'Collapsible' }).find(c => c.props.title === title)
  const ship = fold('Ship it  0/1')
  assert.ok(ship)
  await view.toggle(ship)
  assert.ok(view.find({ text: '○ Open the PR' }))
  const fix = fold('Write the fix  1/3')
  assert.ok(fix)
  await view.toggle(fix)
  assert.equal(view.find({ text: '◐ Change the parser' }), null)
  await view.post('inbox.changed', {})
  assert.equal(fold('Ship it  0/1')?.props.open, true)
  assert.equal(fold('Write the fix  1/3')?.props.open, false)
  await clean(view)
})

test('a launch with no tools says so; an untracked Codex agent gets its own note', async () => {
  const view = await open(MIXED)
  assert.deepEqual(texts(view, 'Heading'), ['Agent 1', 'Codex'])
  assert.ok(view.find({ text: NO_TOOLS }))
  assert.ok(view.find({ text: UNTRACKED_CODEX }))
  await clean(view)
})

test('an untracked Codex agent has its title and the untracked note', async () => {
  const view = await open(CODEX_ONLY)
  assert.deepEqual(texts(view, 'Heading'), ['Codex'])
  assert.ok(view.find({ text: UNTRACKED_CODEX }))
  assert.equal(view.find({ type: 'EmptyState' }), null)
  assert.equal(view.find({ text: NO_TOOLS }), null)
  await clean(view)
})

test('a Codex pane awaiting its first prompt explains how to start tracking', async () => {
  const view = await open({ ...CODEX_ONLY, others: [{ key: 'codex-pane', terminalId: 'codex-pane', title: 'Codex', waiting: false, agent: 'codex', reason: 'launch-unmatched' }] })
  assert.ok(view.find({ text: 'Send a prompt in this Codex pane to start tracking it.' }))
  await clean(view)
})

test('a tracked Codex agent uses the same rows and buttons as Claude', async () => {
  const codex = { ...ONE_AGENT, sections: ONE_AGENT.sections.map(s => ({ ...s, agent: 'codex' as const, title: 'Codex' })) }
  const view = await open(codex)
  assert.deepEqual(texts(view, 'Heading'), ['Codex'])
  assert.ok(view.find({ text: '1) Rename the folder to tools?' }))
  assert.ok(view.find({ text: 'Run the migration on staging' }))
  assert.deepEqual(buttons(view), ['Yes', 'No', 'Reply', 'Explain', 'Copy', 'Snooze', 'Dismiss', 'Done', 'Reply', 'Explain', 'Copy', 'Hand off', 'Snooze'])
  assert.equal(view.find({ text: UNTRACKED_CODEX }), null)
  await clean(view)
})

test('an untrusted tracked Codex launch shows the hook instruction in its section', async () => {
  const section = { ...ONE_AGENT.sections[0], title: 'Codex', agent: 'codex' as const, trustHook: true }
  const view = await open({ sections: [section], others: [], untracked: 0, unread: 0, muted: false, bots: NO_BOTS })
  assert.ok(view.find({ text: 'Trust the Agent Inbox hook in Codex to send answers' }))
  assert.deepEqual(texts(view, 'Heading'), ['Codex'])
  assert.ok(view.find({ type: 'Button', text: 'Copy Yes' }))
  assert.ok(view.find({ type: 'Button', text: 'Copy No' }))
  await clean(view)
})

test('a section whose launch got tools has no "No tools" line', async () => {
  const view = await open(ONE_AGENT)
  assert.equal(view.find({ text: NO_TOOLS }), null)
  await clean(view)
})

const WAITS = 'Waiting for you in the terminal'

test('waiting agents: the headline is first, each shows the amber line, and only one with a terminal id has the button', async () => {
  const view = await open(WAITING)
  assert.equal(texts(view, 'Text')[0], '2 agents need you · 1 question')
  assert.deepEqual(view.findAll({ type: 'Text', text: /^Waiting for you/ }).map(l => [l.text, l.props.tone]), [
    [WAITS, 'warning'],
    ['Waiting for you in its chat', 'warning'], // no terminal id: the agent is a chat
  ])
  assert.equal(view.findAll({ type: 'Button', text: 'Go to terminal' }).length, 1)
  await clean(view)
})

test('agents that need the user come first, tracked or not; a quiet agent comes after, however new', async () => {
  const view = await open({ ...WAITING, others: [{ key: 'agent-3', terminalId: null, title: 'Gemini', waiting: false, agent: 'gemini' }, ...WAITING.others] })
  assert.deepEqual(texts(view, 'Heading'), ['Agent 2', 'Codex', 'Agent 1', 'Gemini'])
  await clean(view)
})

test('no headline when nothing waits', async () => {
  const view = await open({ ...EMPTY_VIEW, sections: [section(1, { goal: 'Fix the parser' })] })
  assert.deepEqual(texts(view, 'Text'), [])
  await clean(view)
})

test('"Nothing waits on you" never shows above a waiting agent', async () => {
  const waiting = await open({ ...EMPTY_VIEW, sections: [section(1, { waiting: true })] })
  assert.deepEqual(texts(waiting, 'Text'), ['1 agent needs you', WAITS])
  await clean(waiting)
  const other = await open({ ...EMPTY_VIEW, sections: [section(1)], others: WAITING.others })
  assert.equal(other.find({ type: 'EmptyState' }), null)
  assert.deepEqual(texts(other, 'Text').slice(0, 2), ['1 agent needs you', 'Waiting for you in its chat'])
  await clean(other)
})

test('Go to terminal sends the terminal id; an error shows under it, and goes when the next press works', async () => {
  const asked: string[] = []
  const outcomes: CopyOutcome[] = [{ ok: false, error: 'Orca did not move to the terminal' }, { ok: true }]
  const host = mockHost({
    requests: {
      'inbox.view': () => ({ ...EMPTY_VIEW, others: [{ key: 'terminal-9', terminalId: 'terminal-9', title: 'Codex', waiting: true, agent: 'codex' }] }),
      'inbox.focusTerminal': (input: { terminalId: string }) => (asked.push(input.terminalId), outcomes.shift()!),
    },
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Go to terminal' })
  assert.equal(view.find({ text: 'Orca did not move to the terminal' })?.props.tone, 'danger')
  await view.press({ type: 'Button', text: 'Go to terminal' })
  assert.equal(view.find({ text: 'Orca did not move to the terminal' }), null)
  assert.deepEqual(asked, ['terminal-9', 'terminal-9'])
  await clean(view)
})

test('the footer always has the mute button: it asks the worker, and its text follows the view', async () => {
  let muted = false
  const host = mockHost({
    requests: {
      'inbox.view': () => ({ ...EMPTY_VIEW, muted }),
      'inbox.mute': (input: { muted: boolean }) => ((muted = input.muted), { ok: true as const }),
    },
  })
  const view = await mount(panel, { host })
  assert.deepEqual(texts(view, 'Button'), [MUTE])
  await view.press({ type: 'Button', text: MUTE })
  assert.equal(muted, true)
  assert.deepEqual(texts(view, 'Button'), ['Turn on notifications'])
  await view.press({ type: 'Button', text: 'Turn on notifications' })
  assert.equal(muted, false)
  assert.deepEqual(texts(view, 'Button'), [MUTE])
  await clean(view)
})

test('a mute the worker cannot save shows why, and the button stays', async () => {
  const host = mockHost({ requests: { 'inbox.view': () => EMPTY_VIEW, 'inbox.mute': () => ({ ok: false as const, error: 'disk full' }) } })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: MUTE })
  assert.equal(view.find({ text: 'Not saved: disk full' })?.props.tone, 'danger')
  assert.deepEqual(texts(view, 'Button'), [MUTE])
  await clean(view)
})

const NOTHING = { type: 'EmptyState', label: 'Nothing waits on you' }

test('bots: one group after the agents, with each question, its options as text, and one "Open chat" per chat', async () => {
  const view = await open(BOTS)
  assert.deepEqual(texts(view, 'Heading'), ['Bots · 2'])
  for (const text of ['No open questions or tasks from 1 agent', 'Ranger', 'Merge the parser fix', 'Merge without the review?', '• Merge now', '• Wait for Monday (recommended)', 'Check the logs'])
    assert.ok(view.find({ text }), text)
  assert.equal(view.find({ text: 'Scout' }), null, 'a bot with nothing open is not named')
  assert.deepEqual(buttons(view), ['Open chat'], 'options are not buttons, and a gone chat has none')
  assert.equal(view.find(NOTHING), null)
  assert.equal(view.find({ text: /need you|1 question/ }), null, 'not in the headline')
  await clean(view)
})

test('bots: the group follows the agent sections, and shows with no agents', async () => {
  const both = await open({ ...BOTS, sections: ONE_AGENT.sections })
  assert.deepEqual(texts(both, 'Heading'), ['Agent 1', 'Bots · 2'])
  assert.ok(both.find({ text: '1 question · 1 task' }), 'the headline counts the agent only')
  await clean(both)
  const alone = await open({ ...BOTS, sections: [] })
  assert.ok(alone.find({ type: 'EmptyState', label: 'No agents in this workspace' }))
  assert.ok(alone.find({ text: 'Merge without the review?' }))
  await clean(alone)
})

test('bots: old rows, bots not read and servers not read are each said, beside the agents', async () => {
  const view = await open({ ...BOTS_FAILED, sections: ONE_AGENT.sections })
  assert.deepEqual(texts(view, 'Heading'), ['Agent 1', 'Bots · 1'])
  for (const text of ['Not updated since 14:05', 'Could not read: Scout, Piper', 'Not read: Studio', 'Merge without the review?']) assert.ok(view.find({ text }), text)
  await clean(view)
})

test('bots: "Nothing waits on you" needs a full good read, and each other state says why', async () => {
  const cases: [string, InboxView['bots'], string][] = [
    ['before the first read', null, 'Reading bot items…'],
    ['the list failed', { roster: { ok: false, at: null }, bots: [], missing: [] }, 'Bot items not available'],
    ['the list failed after a good read', { roster: { ok: false, at: 1 }, bots: [bot('b1', 'Ranger', [], { ok: false, at: 1 })], missing: [] }, 'Could not read: Ranger'],
    ['one bot failed', { ...NO_BOTS, bots: [bot('b1', 'Ranger'), bot('b2', 'Scout', [], { ok: false, at: 1 })] }, 'Could not read: Scout'],
  ]
  for (const [what, bots, line] of cases) {
    const view = await open({ ...EMPTY_VIEW, sections: [section(1), section(2), section(3)], bots })
    assert.equal(view.find(NOTHING), null, what)
    assert.ok(view.find({ text: 'No open questions or tasks from 3 agents' }), what)
    assert.ok(view.find({ text: line }), what)
    assert.deepEqual(texts(view, 'Heading'), ['Bots'], what)
    await clean(view)
  }
})

test('bots: after a full good read the empty state shows; an unread server keeps its line beside it', async () => {
  const quiet = { ...EMPTY_VIEW, sections: [section(1)] }
  const all = await open({ ...quiet, bots: { ...NO_BOTS, bots: [bot('b1', 'Ranger')] } })
  assert.ok(all.find(NOTHING))
  assert.deepEqual(texts(all, 'Heading'), [], 'no group')
  await clean(all)
  const missing = await open({ ...quiet, bots: { ...NO_BOTS, missing: ['Studio', 'Laptop'] } })
  assert.ok(missing.find(NOTHING))
  assert.ok(missing.find({ text: 'Not read: Studio, Laptop' }))
  await clean(missing)
})

test('bots: a full view stays within what Orca draws, beside the agents, and says how many more Orca has', async () => {
  const view = await open(BOTS_FULL)
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(texts(view, 'Heading'), ['Agent 1', 'Bots · 360'])
  assert.equal(view.findAll({ text: '115 more in Orca' }).length, 3)
  await clean(view)
})

test('bots: a bot with open rows but none in the view keeps its count, and "Nothing waits on you" away', async () => {
  const view = await open({ ...EMPTY_VIEW, sections: [section(1)], bots: { ...NO_BOTS, bots: [{ ...bot('b1', 'Ranger'), open: 7 }] } })
  assert.deepEqual(texts(view, 'Heading'), ['Bots · 7'])
  for (const text of ['Ranger', '7 more in Orca']) assert.ok(view.find({ text }), text)
  assert.equal(view.find(NOTHING), null)
  await clean(view)
})

test('Open chat sends the bot and the chat; a failed open shows its reason, which goes when the next press works', async () => {
  const asked: unknown[] = []
  const outcomes: CopyOutcome[] = [{ ok: false, error: 'Ranger has no chat' }, { ok: true }]
  const host = mockHost({ requests: { 'inbox.view': () => BOTS, 'inbox.openBotChat': (input: unknown) => (asked.push(input), outcomes.shift()!) } })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Open chat' })
  assert.equal(view.find({ text: 'Not opened: Ranger has no chat' })?.props.tone, 'danger')
  await view.press({ type: 'Button', text: 'Open chat' })
  assert.equal(view.find({ text: /^Not opened/ }), null)
  assert.deepEqual(asked, Array(2).fill({ botId: 'b1', chatId: 'chat-i1' }))
  await clean(view)
})

test('a chat row has the buttons of a terminal row, and a question has Done too', async () => {
  const inputs: PressInput[] = []
  const host = mockHost({ requests: {
    'inbox.view': () => CHATS,
    'inbox.press': (input: PressInput): PressOutcome => (inputs.push(input), { ok: true, label: null }),
  } })
  const view = await mount(panel, { host })
  assert.deepEqual(texts(view, 'Heading'), ['Codex chat · app', 'Claude chat · site'])
  assert.deepEqual(buttons(view), [
    'No (recommended)', 'Yes', 'Reply', 'Explain', 'Open', 'Copy', 'Snooze', 'Done', 'Dismiss',
    'Copy npm login', 'Open npm', 'Done', 'Reply', 'Explain', 'Copy', 'Hand off', 'Snooze',
    'Fix', 'File issue', 'Reply', 'Explain', 'Open', 'Copy', 'Hand off', 'Snooze', 'Dismiss',
  ])
  assert.ok(view.find({ text: '1 agent needs you · 1 question · 1 task' }))
  assert.ok(view.find({ text: 'Waiting for you in its chat' }))
  await view.press({ type: 'Button', text: 'Yes' })
  await view.press(view.findAll({ type: 'Button', text: 'Done' })[0]!)
  assert.deepEqual(inputs.map(i => [i.sessionId, i.id, i.action, i.answer]), [['session-1', 'i1', 'answer', 'Yes'], ['session-1', 'i1', 'done', undefined]])
  await clean(view)
})

test('a chat press whose request fails says that the answer may have arrived; Done says it failed', async () => {
  const host = mockHost({ requests: { 'inbox.view': () => CHATS, 'inbox.press': () => { throw new Error('worker stopped') } } })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Yes' })
  assert.ok(view.find({ text: 'May have arrived: worker stopped' }))
  await view.press(view.findAll({ type: 'Button', text: 'Done' })[0]!)
  assert.ok(view.find({ text: 'Not sent: worker stopped' }))
  await clean(view)
})

test('a chat reply keeps its draft and its field until Orca accepts it', async () => {
  const label = (text: string, tone: 'success' | 'danger'): PressOutcome => ({ ok: true, label: { text, tone, copy: null } })
  const outcomes: PressOutcome[] = [{ ok: false, refused: 'unsaved' }, label('Not sent: Busy.', 'danger'), label('May have arrived: check the chat', 'danger'), label('✓ Sent', 'success')]
  const inputs: PressInput[] = []
  const host = mockHost({ requests: { 'inbox.view': () => CHATS, 'inbox.press': (input: PressInput) => (inputs.push(input), outcomes.shift()!) } })
  const view = await mount(panel, { host })
  await view.press(view.findAll({ type: 'Button', text: 'Reply' })[0]!)
  await view.type({ type: 'Input', label: 'Your answer' }, 'Only for a week')
  for (const text of ['Not sent: the answer could not be saved. Press again.', 'Not sent: Busy.', 'May have arrived: check the chat']) {
    await view.press({ type: 'Button', text: 'Send' })
    assert.ok(view.find({ text }), text)
    assert.equal(view.find({ type: 'Input', label: 'Your answer' })?.props.value, 'Only for a week')
  }
  await view.press({ type: 'Button', text: 'Send' })
  assert.equal(view.find({ type: 'Input', label: 'Your answer' }), null)
  assert.deepEqual(inputs.map(i => i.answer), Array(4).fill('Only for a week'))
  await clean(view)
})

test('chats that are left out show as one line, and count in the first line', async () => {
  const view = await open(CHATS_FULL)
  assert.ok(view.find({ text: '491 more chats have open rows. They show here when you close some of these.' }))
  assert.ok(view.find({ text: '10 agents need you · 521 questions · 10 tasks' }))
  await clean(view)
  const none = await open({ ...CHATS, moreChats: { chats: 0, agents: 0, questions: 0, tasks: 0, wakeAt: null } })
  assert.equal(none.find({ text: /more chat/ }), null)
  await clean(none)
})
