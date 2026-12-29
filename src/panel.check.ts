// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh host.
import { defineCheck } from 'orca/testing'
import { BOTS, BOTS_FAILED, BOTS_FULL, CHATS, CHATS_FULL, CLOSED_FINDINGS, CODEX_ONLY, EMPTY_VIEW, FINDINGS, MANY_OPTIONS, MIXED, ONE_AGENT, PLAN, ROW_BUTTONS, STEPS, THREE_AGENTS, WAITING } from './panel-views'

export default defineCheck({
  empty: { requests: { 'inbox.view': EMPTY_VIEW } },
  oneAgent: { requests: { 'inbox.view': ONE_AGENT } },
  threeAgents: { requests: { 'inbox.view': THREE_AGENTS } },
  manyOptions: { requests: { 'inbox.view': MANY_OPTIONS } },
  steps: { requests: { 'inbox.view': STEPS } },
  findings: { requests: { 'inbox.view': FINDINGS } },
  closedFindings: { requests: { 'inbox.view': CLOSED_FINDINGS } },
  plan: { requests: { 'inbox.view': PLAN } },
  noToolsAndCodex: { requests: { 'inbox.view': MIXED } },
  codexOnly: { requests: { 'inbox.view': CODEX_ONLY } },
  waiting: { requests: { 'inbox.view': WAITING } },
  chats: { requests: { 'inbox.view': CHATS } },
  chatsFull: { requests: { 'inbox.view': CHATS_FULL } },
  bots: { requests: { 'inbox.view': BOTS } },
  botsFailed: { requests: { 'inbox.view': BOTS_FAILED } },
  botsFull: { requests: { 'inbox.view': BOTS_FULL } },
  botsReading: { requests: { 'inbox.view': { ...BOTS, bots: null } } },
  rowButtons: { requests: { 'inbox.view': ROW_BUTTONS } },
})
