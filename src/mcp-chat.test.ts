// bin/mcp-server.mjs --chat: the server Orca gives each chat (docs/orca-features-plan.md, 3.1). A fake MCP client starts
// the script, with a home folder of its own whose `socket-path` names a fake worker socket.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ORCA } from './core/model-text'
import { agentTools } from './core/tools'

const SCRIPT = fileURLToPath(new URL('../bin/mcp-server.mjs', import.meta.url))
const CLAUDE_CHAT = { CLAUDE_CODE_SESSION_ID: 'claude-1', ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'chat-1' }
const CLAUDE_TERMINAL = { CLAUDE_CODE_SESSION_ID: 'claude-1' }
const NOT_AVAILABLE = 'The inbox is not available, so this was not saved.'
/** Longer than a normal answer, short enough that a broken server fails fast. */
const ANSWER_MS = 3000

type Reply = { id: number; result: any }

/** A server process and the worker it talks to. `answer` is the worker's; without a worker there is no `socket-path`. */
async function setup(t: TestContext, env: Record<string, string>, opts: { answer?: object; worker?: boolean; args?: string[] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'oaic-'))
  const socket = join(home, 'w.sock')
  const requests: unknown[] = []
  const conns = new Set<Socket>()
  const worker = createServer(conn => {
    conns.add(conn)
    conn.on('error', () => undefined)
    conn.setEncoding('utf8').on('data', (line: string) => {
      requests.push(JSON.parse(line))
      conn.end(`${JSON.stringify(opts.answer ?? { text: 'Recorded.' })}\n`)
    })
  })
  await new Promise<void>(r => worker.listen(socket, r))
  t.after(() => new Promise<void>(r => {
    for (const c of conns) c.destroy()
    worker.close(() => r())
    rmSync(home, { recursive: true, force: true })
  }))
  if (opts.worker !== false) {
    mkdirSync(join(home, '.orca-agent-inbox'))
    writeFileSync(join(home, '.orca-agent-inbox', 'socket-path'), `${socket}\n`)
  }
  // Only what each case names: a test run inside Orca or Claude inherits their variables.
  const child = spawn(process.execPath, [SCRIPT, ...(opts.args ?? ['--chat'])], { stdio: ['pipe', 'pipe', 'inherit'], env: { HOME: home, ...env } })
  t.after(() => child.kill('SIGKILL'))
  const waiting = new Map<number, (reply: Reply) => void>()
  let out = ''
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    const lines = (out + d).split('\n')
    out = lines.pop()!
    for (const reply of lines.map(l => JSON.parse(l) as Reply)) waiting.get(reply.id)?.(reply)
  })
  let id = 0
  const send = (method: string, params: object = {}) =>
    new Promise<any>((resolve, reject) => {
      // A server that dies or stays silent fails the test. Without this, the whole run waits for it.
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), ANSWER_MS)
      child.once('exit', () => reject(new Error(`the server exited before it answered ${method}`)))
      waiting.set(++id, reply => {
        clearTimeout(timer)
        resolve(reply.result)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  const record = (_meta?: object) => send('tools/call', { name: 'record', arguments: { kind: 'task' }, ...(_meta ? { _meta } : {}) })
  const toolNames = async () => (await send('tools/list')).tools.map((tool: { name: string }) => tool.name)
  return { send, record, toolNames, requests }
}

const thread = (threadId: string, thread_source = 'user') => ({ threadId, 'x-codex-turn-metadata': { thread_source } })

test('a Claude chat names its Orca chat id', async t => {
  const s = await setup(t, CLAUDE_CHAT)
  assert.deepEqual(await s.record(), { content: [{ type: 'text', text: 'Recorded.' }] })
  assert.deepEqual(s.requests, [{ type: 'record', caller: { agent: 'claude', id: 'chat-1' }, args: { kind: 'task' } }])
  assert.deepEqual(await s.toolNames(), ['record', 'close'])
})

test('two Codex threads and a subagent on one process are three callers', async t => {
  const s = await setup(t, {})
  assert.deepEqual(await s.toolNames(), ['record', 'close'])
  await s.record(thread('thread-1'))
  await s.record(thread('thread-2'))
  await s.record(thread('sub-1', 'subagent'))
  assert.deepEqual(s.requests.map(r => (r as { caller: unknown }).caller), [
    { agent: 'codex', id: 'thread-1', source: 'user' },
    { agent: 'codex', id: 'thread-2', source: 'user' },
    { agent: 'codex', id: 'sub-1', source: 'subagent' },
  ])
})

test('a call that names no caller is refused and sends nothing', async t => {
  const s = await setup(t, {})
  assert.deepEqual(await s.record(), { content: [{ type: 'text', text: NOT_AVAILABLE }], isError: true })
  assert.deepEqual(s.requests, [])
})

test('a Claude terminal gets no tools and no instructions, and its call sends nothing', async t => {
  const s = await setup(t, CLAUDE_TERMINAL)
  assert.deepEqual(await s.toolNames(), [])
  assert.equal((await s.send('initialize')).instructions, undefined)
  assert.equal((await s.record()).isError, true)
  assert.deepEqual(s.requests, [])
})

test("the worker's refusal reaches the agent word for word", async t => {
  const s = await setup(t, CLAUDE_CHAT, { answer: { text: 'Not saved: Orca does not list this chat yet. Call again in a few seconds.', refused: true } })
  assert.deepEqual(await s.record(), { content: [{ type: 'text', text: 'Not saved: Orca does not list this chat yet. Call again in a few seconds.' }], isError: true })
})

test("an error code, as an older worker's \"bad request\", never reaches the agent", async t => {
  const s = await setup(t, CLAUDE_CHAT, { answer: { error: 'bad request' } })
  assert.deepEqual(await s.record(), { content: [{ type: 'text', text: 'The inbox is not available, so this was not saved.' }], isError: true })
})

test('without a socket-path file the inbox is not available', async t => {
  const s = await setup(t, CLAUDE_CHAT, { worker: false })
  assert.deepEqual(await s.record(), { content: [{ type: 'text', text: NOT_AVAILABLE }], isError: true })
})

test('a chat gets instructions, and a close description without the "inbox:" text it never sees', async t => {
  const s = await setup(t, CLAUDE_CHAT)
  const { instructions } = await s.send('initialize')
  assert.ok(instructions.length > 0 && instructions.length <= 2000)
  assert.match(instructions, /orca-inbox/)
  const [record, close] = (await s.send('tools/list')).tools
  assert.deepEqual(record, agentTools(ORCA)[0])
  assert.match(close.description, /in the last answer from these tools/)
  assert.doesNotMatch(close.description, /inbox:/)
})

test('without --chat, the list is agentTools(ORCA), with annotations, and there are no instructions', async t => {
  const s = await setup(t, CLAUDE_TERMINAL, { args: ['--socket', '/none', '--session', 's-1'] })
  const { tools } = await s.send('tools/list')
  assert.deepEqual(tools, agentTools(ORCA))
  for (const tool of tools) assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false })
  assert.equal((await s.send('initialize')).instructions, undefined)
})
