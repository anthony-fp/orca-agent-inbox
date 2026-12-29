# Orca features, bots and "needs you" signals

Status: design agreed, 2026-12-28. Not built. Orca facts come from its source at v1.4.322 and are not live-tested unless marked.

## Goal

The user sees everything that waits on them: from terminal agents and from bots, with the panel open, closed, or away from the desk.

## Part 1: "Needs you" signals

- A section whose agent status is `blocked` or `waiting` shows an amber line: "Waiting for you in the terminal", with a "Go to terminal" button (`terminal.focus`).
- The newest status wins, by `stateStartedAt`. A cached status must not outlive a newer one from `agents.list`.
- The panel starts with one line: "2 agents need you · 3 questions · 1 task". Sections that need the user sort first.
- A status bar item shows the same total for the focused workspace when it is above zero (`statusBar.update`, desktop only). Orca keeps one item for all windows, so with two windows it follows the focused one.
- A new question or task from a terminal agent sends one notification (`notifications.show`). Orca's code also pushes these to the phone.
  - Each new row sends its notification only after its own save succeeds. A row whose save fails sends none. A restart may lose an alert; the row stays in the panel.
  - Notifications group: at most one per minute, with a count.
  - Snoozed rows and bot items send none. Orca already pushes bot items.
  - The panel has a mute toggle.

## Part 2: Bots

- The worker reads each unpaused bot's open questions: `orca bot list --json`, then `orca bot item list --bot <id> --status needs-you --json`.
- The panel shows them in one "Bots" group: bot name, question, options and the recommended option. The worker drops snoozed items itself.
- Refresh when the panel opens and, debounced, on `agent.status.changed`. A slow poll covers the rest.
- One sweep runs at a time, with a deadline. A failed read keeps the last good rows and marks them old.
- Orca's CLI does not say whose question an item is. For a bot shared with teammates, the group can show a teammate's question. So bot questions do not count in the headline or the status bar.
- Nothing about bot items goes into our state file. Orca owns them.
- A plugin cannot answer or close a bot item: Orca accepts that only from the user, in Orca. So a bot row has one button, "Open chat" (`orca bot chats open <id> --focus`), and its options are read-only text.
- If a first read fails, or the output changes, the group says "Bot items not available". The rest of the panel works as before.

## Part 3: MCP for chats that bots create

- A session that a bot starts runs as an Orca chat, so `agent.launch.before` never reaches it (two live workers checked on 2026-12-28). Orca gives these chats the plugin's `contributes.mcpServers` by default.
- The manifest declares one inbox server, `agent-inbox`, for Claude and Codex chats. Terminals keep the current setup unchanged: `orca-inbox`, the instructions, the prompt hook and the session id.
- **Orca decides who calls, not the server.** On each call the server sends the caller's id: `ORCA_AGENT_SESSION_ID` for Claude, `_meta.threadId` for Codex. The worker accepts the call only when Orca lists exactly one chat with that id, in a workspace outside `~/.orca/bots`. It never uses the parent process or the folder to decide.
- Every other case is refused with one plain sentence, and nothing is saved. When Orca does not list the chat yet, the worker waits up to 3 s, then tells the agent to call again.
- A bot's own chat is refused, also when the user turns on "Your MCP servers" for that bot. Part 2 covers bots. A worker inside a bot's home folder counts as the bot.
- Codex shows the tools to callers we refuse, because the tool list carries no caller id. In a Codex terminal the refusal names `orca-inbox`.
- The tools carry truthful annotations, so Codex does not ask for approval on each call.
- Rows are keyed by the Orca chat, so they stay in one section after `/clear`. They stay visible after the chat closes, with the workspace name, until they are closed or dismissed.
- Only rows that the agent records or closes itself. The inbox model does not read chat transcripts.
- A chat row has the same answer buttons as a terminal row, plus Copy, Snooze, Done and Dismiss. A press sends the answer with `orca agent send orca_session_id:<chatId>`.
  - The message holds the question and the answer, so it makes sense in a newer conversation of the same chat, for example after `/clear`.
  - A busy chat queues the message. We never use `--now`.
  - One press sends once. When Orca's reply is lost, the row says that the answer may have arrived. The plugin does not send again by itself.
  - A send that Orca refuses leaves the row open and says so. Copy still works.
  - The row stays until the agent closes it, or the user presses Done or Dismiss.
- Test: a fake MCP client and fixtures first, then one real Claude worker and one real Codex worker that a bot starts, at the approval of the release. No second Orca and no second sign-in.
- Later, only with proof: transcript reading.
- Evidence (2026-12-28, Codex 0.180.0): each `tools/call` named its own thread in 6 of 6 cases, with two threads at once, a resume, a subagent, a new thread, a fork and a shared server process. That Orca shows a plugin the same id is read in its source, not yet seen live.
- The manifest cannot name a file in the plugin folder. Test a stable path that the worker writes, such as `~/.orca-agent-inbox/bin/`.
- `engines.orca` rises to `>=1.4.285`.

## Saves

- A worker that no longer owns the state must reject a write, so the agent sees an error and not "recorded" (`src/file-store.ts:64`). This ships first.

## Not in scope

- Our panel on the phone: Orca shows plugin panels on the desktop only.
- Inbox tools inside a bot's own chat.
- Several findings in one press. Consider it after this ships.
- Progress percentages, time estimates, mascots.

## Live checks before the build

1. One test notification reaches the user's phone.
2. The worker can run `orca bot item list`.
3. A test bot item shows with its options.
4. One Claude worker and one Codex worker that a bot starts each record a question.

## Order

Saves, part 1, part 2, part 3. Each ships alone.
