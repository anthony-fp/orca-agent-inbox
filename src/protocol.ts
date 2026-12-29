// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { NowGroups } from './core/now'
import type { PlanView } from './core/plan'
import type { BotsView } from './bots'
import type { MoreChats } from './needs'
import type { LabelledFindings, LabelledRow, PressInput, PressOutcome, RowLabel } from './presses'

/** One tracked agent in the focused workspace, or an Orca chat with an open row, in any workspace. */
export type InboxSection = {
  /** Null for a chat: its rows have only Copy, Snooze, Done and Dismiss. */
  terminalId: string | null
  sessionId: string
  title: string
  /** Codex shares the rows and presses; an absent value is Claude Code. */
  agent?: 'codex'
  /** A Codex launch has not yet delivered a trusted prompt hook. */
  trustHook?: boolean
  /** The agent waits for the user in its terminal or chat: `blocked` or `waiting` in `agents.list`. */
  waiting: boolean
  /** The row's token when drawn, passed back with each press. */
  drawn: string
  /** The last launch, `done` or press, in ms. Sections come newest first. */
  lastActivity: number
  questions: LabelledRow[]
  tasks: LabelledRow[]
  /** Each group's closed items, newest first, for its "N closed" fold. */
  closed: NowGroups['closed']
  /** Open issues and opportunities, newest first, each with its press label, and their closed lists. */
  findings: LabelledFindings
  /** False when the launch got no inbox tools (plan T11): the section says "No tools". */
  tools: boolean
  /** The session's plan file as parsePlan reads it, or null when there is none or it has no step. */
  plan: PlanView | null
  /** The plan file's path when it exists but cannot be read or has text but no step: the section says so in one line. */
  planError: string | null
  /** The text of the plan file's first `## ` heading, trimmed (docs/goal-line-spec.md), or null when there is none. */
  goal: string | null
  /** Snoozed rows by id, each with the time (ms) its snooze ends. The panel hides each row until then. */
  snoozed: Record<string, number>
}

/** An agent without a tracked section. */
export type OtherAgent = {
  key: string
  terminalId: string | null
  title: string
  /** As in `InboxSection`. */
  waiting: boolean
  agent?: string
  reason?: 'launch-skipped' | 'launch-unmatched'
}

/** What a Copy did: the worker wrote the clipboard, or why it could not, so the panel shows the text to select. */
export type CopyOutcome = { ok: true } | { ok: false; error: string }

/** What an Open did: the worker opened the file in Orca's editor, or why it could not. */
export type OpenOutcome = CopyOutcome

/** What a Go to terminal did: Orca shows the terminal, or why it does not. */
export type FocusOutcome = CopyOutcome

/** What a Snooze did: the worker saved it, or why it could not. */
export type SnoozeOutcome = CopyOutcome

/** What a mute press did: the worker saved it, or why it could not. */
export type MuteOutcome = CopyOutcome

/** What an Open chat did: Orca shows the bot's chat, or why it does not. */
export type OpenBotChatOutcome = CopyOutcome

/**
 * What a Hand off did: the row's new label, which is the saved receipt, or why Orca made nothing. After an error the
 * row keeps its Hand off button.
 */
export type HandoffOutcome = { ok: true; label: RowLabel } | { ok: false; error: string }

export type InboxView = {
  sections: InboxSection[]
  /** Orca chats that are not in `sections`, because all their rows are snoozed or the panel has no room. None: absent. */
  moreChats?: MoreChats
  /** Agents without a tracked section, drawn under their own titles. They count in no other field. */
  others: OtherAgent[]
  /** Claude Code agents in the focused workspace the plugin did not see launch. One that waits is in `others` instead. */
  untracked: number
  /** Turns dropped after 3 failed model runs, over the sections shown: "N turns not read". */
  unread: number
  /** The user turned the notifications off. */
  muted: boolean
  /** The bots' open questions, for every workspace. They count in no total. Null before the first read ends. */
  bots: BotsView | null
}

declare module 'orca' {
  interface PluginRequests {
    /** The focused workspace's tracked agents, each with its open rows and press labels. */
    'inbox.view': { output: InboxView }
    /** An option, a typed reply, a step, Fix, File issue, Done or Dismiss on one row. A sent press's label also arrives in the next view. */
    'inbox.press': { input: PressInput; output: PressOutcome }
    /** Writes the text to the clipboard (`pbcopy` on macOS). */
    'inbox.copy': { input: { text: string }; output: CopyOutcome }
    /** Opens a row's file in Orca's editor. The path is as the agent gave it, relative to the session's folder or absolute. */
    'inbox.openFile': { input: { sessionId: string; path: string }; output: OpenOutcome }
    /** Shows an agent's terminal in Orca. */
    'inbox.focusTerminal': { input: { terminalId: string }; output: FocusOutcome }
    /** Hides a row in the panel until `until` (ms). The agent still sees the row open. */
    'inbox.snooze': { input: { sessionId: string; id: string; until: number }; output: SnoozeOutcome }
    /** Turns the notifications for new questions and tasks off, or on again. */
    'inbox.mute': { input: { muted: boolean }; output: MuteOutcome }
    /** Shows a bot's chat in Orca. The chat must be one of the rows in `bots`. */
    'inbox.openBotChat': { input: { botId: string; chatId: string }; output: OpenBotChatOutcome }
    /** Gives a finding or task to a new agent of the same kind in a child worktree, through the `orca` CLI. Sends nothing to this agent. */
    'inbox.handoff': { input: { sessionId: string; id: string }; output: HandoffOutcome }
  }
  interface PluginPanelEvents {
    /** Posted after each saved change: ask for `inbox.view` again. */
    'inbox.changed': Record<string, never>
  }
}
