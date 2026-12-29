#!/usr/bin/env node
// The `orca-inbox` MCP server the launch hook gives each tracked Claude Code session: `record` and `close` over stdio
// (newline-delimited JSON-RPC 2.0). Each call goes to the worker's socket, and the worker's answer goes back as the
// tool's result. Plain Node with no dependencies, and no state.
//
// Args: --socket <path> --session <id> [--timeout <ms>]
// Or --chat: the `agent-inbox` server of the plugin's manifest, which Orca gives each chat. One process can serve several
// Codex threads, so it finds the caller again at each call, and the worker decides whether to accept it (src/chats.ts).
// The tool list is bin/tools.json: agentTools(ORCA) from src/core/tools.ts, word for word. src/socket.test.ts checks
// it, and `UPDATE_TOOLS=1 npm test` writes it again.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { MAYBE_SAVED, ask, readArgs } from './ask.mjs'

const { socket, session, timeout } = readArgs(process.argv.slice(2))
const tools = JSON.parse(readFileSync(new URL('./tools.json', import.meta.url), 'utf8'))
const names = new Set(tools.map(t => t.name))
const isChat = process.argv.includes('--chat')
/** A Claude terminal has the launch hook's `orca-inbox`, so `--chat` offers it nothing. */
const isClaudeTerminal = isChat && !!process.env.CLAUDE_CODE_SESSION_ID && process.env.ORCA_STRUCTURED_SESSION !== '1'

/** Used when the client names no version. A client's own version is echoed back: the methods used here are the same in each. */
const PROTOCOL_VERSION = '2025-06-18'
const NOT_AVAILABLE = 'The inbox is not available, so this was not saved.'
const NO_ANSWER = 'The inbox did not answer, so this may have been saved. Call again to check: a repeat is not saved twice.'

/** Without a prompt hook, this and the tool descriptions are all that a chat's agent is told. */
const INSTRUCTIONS = `Agent Inbox is a panel in Orca where the user sees what waits on them, across all their agents.
- Call record in the turn you raise it, once for each question only the user can answer, each step only the user can do, and each finding outside your task that deserves their attention. Still say it in your reply.
- Call close when the user answers an item, or when it no longer applies. Its id is in the last answer from these tools.
- When you also have the orca-inbox tools, use those and not these.
- When a call says "Not saved", do what its text says.`

/** The tools as a chat sees them: no prompt hook gives it the "inbox:" text. */
const chatTools = tools.map(t => ({ ...t, description: t.description.replace(`as listed in the latest "inbox:" text beside the user's prompt`, 'as given in the last answer from these tools') }))

/** Who makes this call, as Codex or Orca names them; null when neither does. */
function chatCaller(meta) {
  if (typeof meta?.threadId === 'string') return { agent: 'codex', id: meta.threadId, source: meta['x-codex-turn-metadata']?.thread_source }
  const { ORCA_STRUCTURED_SESSION, ORCA_AGENT_SESSION_ID } = process.env
  return ORCA_STRUCTURED_SESSION === '1' && ORCA_AGENT_SESSION_ID ? { agent: 'claude', id: ORCA_AGENT_SESSION_ID } : null
}

/** The worker's answer to a chat's call; null when it names no caller or no worker runs. */
async function askForChat(type, meta, args) {
  const caller = chatCaller(meta)
  if (!caller) return null
  try {
    // Read at each call: a chat can outlive the worker that wrote it.
    const path = readFileSync(join(homedir(), '.orca-agent-inbox', 'socket-path'), 'utf8').trim()
    return await ask(path, { type, caller, args }, timeout)
  } catch {
    return null
  }
}

const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)

function toolResult(answer) {
  if (typeof answer?.text === 'string') return { content: [{ type: 'text', text: answer.text }], ...(answer.refused ? { isError: true } : {}) }
  return { content: [{ type: 'text', text: answer === MAYBE_SAVED ? NO_ANSWER : NOT_AVAILABLE }], isError: true }
}

async function result(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: isChat ? 'agent-inbox' : 'orca-inbox', version: '0.1.0' },
        ...(isChat && !isClaudeTerminal ? { instructions: INSTRUCTIONS } : {}),
      }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: isClaudeTerminal ? [] : isChat ? chatTools : tools }
    case 'tools/call': {
      const name = params?.name
      if (!names.has(name)) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
      const args = typeof params.arguments === 'object' && params.arguments !== null ? params.arguments : {}
      const meta = params?._meta
      if (isChat) return toolResult(await askForChat(name, meta, args))
      const turn = meta?.['x-codex-turn-metadata']
      if (!session && turn?.thread_source && turn.thread_source !== 'user')
        return { content: [{ type: 'text', text: NOT_AVAILABLE }], isError: true }
      const paneKey = !session ? process.env.ORCA_PANE_KEY : undefined
      const threadId = !session && turn?.thread_source === 'user' && typeof meta?.threadId === 'string' ? meta.threadId : undefined
      const identity = paneKey ? {
        paneKey, codexHome: process.env.CODEX_HOME || '',
        codexTurnId: typeof turn?.turn_id === 'string' ? turn.turn_id : '',
        ...(threadId ? { sessionId: threadId } : {}),
      } : { sessionId: session }
      const answer = await ask(socket, { type: name, ...identity, args }, timeout)
      return toolResult(answer)
    }
    default:
      return undefined
  }
}

createInterface({ input: process.stdin }).on('line', async line => {
  if (line.trim() === '') return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return send({ id: null, error: { code: -32700, message: 'Parse error' } })
  }
  // A notification, such as notifications/initialized, has no id and gets no answer.
  if (message?.id === undefined || message.id === null) return
  const out = await result(message.method, message.params)
  send(out === undefined ? { id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } } : { id: message.id, result: out })
})
