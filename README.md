# Agent Inbox for Orca

An Orca plugin that adds an inbox icon to Orca's right sidebar. The panel shows what each agent in the focused workspace waits on you for. It mirrors the "Now" tab of the inbox skill for Claude Code:

- **Questions** the agent asked you, with its options and its recommendation. Press an option to type the answer into that agent's terminal.
- **Tasks** that only you can do, such as a sign-in or a review.
- **Findings**: Issues and Opportunities the agent noticed outside its task, with Fix (or Do it), File issue, Reply and Dismiss.
- **The session plan**: the agent's plan file, as "PLAN N of M steps" with active tasks first and completed tasks collapsed under Completed. Each group keeps the plan-file order, with one collapsible line per task.

Every question, task and finding also has Explain and Copy. Explain asks the agent to explain the row in its terminal. Copy puts the row on the clipboard as Markdown, with its file when the agent gave one. A task with commands to run copies only the commands. Copy uses `pbcopy` on macOS, `wl-copy`, `xclip` or `xsel` on Linux, and PowerShell on Windows.

A row with a file has Open, which opens the file in Orca's editor. Every task and finding has Hand off: it makes a child worktree with the `orca` CLI and starts the same kind of agent there, with the row as its prompt. The row then reads "✓ Handed off to <worktree>" and has no Hand off button. Every row has Snooze, with "1 hour" and "Tomorrow 9am": it hides the row in the panel until then. The agent still sees a snoozed row as open.

The panel has one section per tracked agent. Agents that need you come first, then the newest activity. Under each agent's title, the goal line shows the first `## ` heading of its plan file.

## What needs you

- **Summary line**: the top of the panel counts what waits on you, such as "2 agents need you · 3 questions · 1 task". An agent that waits in its terminal says so and has Go to terminal. Snoozed rows do not count.
- **Status bar**: Orca's status bar shows the same total for the focused workspace, and nothing when it is zero.
- **Notifications**: a new question or task sends one notification. More rows in the next minute come as one notification with a count. "Mute notifications" at the bottom of the panel turns them off.
- **Bots**: the last group shows the open questions of your Orca bots, for every workspace. Options are text only, because Orca takes the answer in the bot's chat: press Open chat. If you share a bot, a teammate's question can show too. Bot questions do not count in the summary line or the status bar, and the plugin sends no notification for them. Paused bots and bots on paired servers are not read; the panel names a server that it did not read.

## Claude Code and Codex

The plugin tracks Claude Code and Codex agents that Orca launches. The first time a Codex agent starts with the plugin, Codex shows "Hooks need review". Choose "Trust all and continue" once for each Codex account. Until you do, that agent's section says "Trust the Agent Inbox hook in Codex", and its answer buttons offer Copy instead of sending.

## Orca chats

Claude Code and Codex chats in Orca, such as the ones a bot starts, get the `agent-inbox` MCP server with the tools `record` and `close`. A chat shows in the panel when it records something, in every workspace, with its workspace name. Its rows stay after the chat closes, until you press Done or Dismiss, and they count in the summary line, the status bar and the notifications.

- A chat row has the same buttons as a terminal row, and a question has Done too. A press sends the question and your answer to the chat as your message. A busy chat takes it after its current turn.
- The row stays until the chat closes it, or you press Done or Dismiss. "May have arrived" means that Orca gave no clear answer: check the chat before you press again.
- The panel shows only what the chat records. The plugin does not read the chat's transcript.
- The panel shows the 10 newest chats, or fewer when they have many rows, and says how many more there are. The counts include them all.
- A bot's own chat and a subagent cannot record.
- To turn it off, open Settings → MCP servers in Orca and turn off `agent-inbox` under "From plugins". Terminals do not use it.

## Install and develop

The plugin needs Orca 1.4.287 or later.

The plugin is not in a catalog yet. Load it from a clone:

```sh
orca plugin dev load .        # load this folder as a development plugin
orca plugin dev watch .       # or load it, then stream its logs and reloads
orca plugin validate .
orca plugin check .           # renders the panel in each src/panel.check.ts scenario
npm test                      # runs orca plugin test .
npm run typecheck
```

Loading grants the plugin its access, so read the manifest and the sections below first. The plugin has a worker (`src/worker.ts`) and a panel (`src/panel.tsx`). `src/protocol.ts` types the requests between them. Orca transpiles both files when they load, so there is no build step.

## What the plugin asks for

| Access | What the plugin does with it |
|---|---|
| `agent.launch.before` hook | Tags each new `claude` launch and adds config flags to each `codex` launch, so the plugin knows its session (see below). It passes every other launch through unchanged. |
| `agent.status.changed` event | Learns when an agent's turn ends (`done`), so it reads the turn from the transcript (a Codex rollout, for Codex). It also gives the ids of each Orca chat, so a chat's rows go to the correct chat. |
| `agent-inbox` MCP server | Gives Orca's Claude Code and Codex chats the `record` and `close` tools. It runs a script in `~/.orca-agent-inbox/bin` on Orca's own runtime, so a chat needs no `node`. |
| `agent:read` | Lists the agents in the focused workspace, to draw a section for each one and to count the agents it does not track. When a chat records something, it also lists the agents in that chat's workspace. |
| `terminal:send` | Types your answer, reply or hand-off into the agent's terminal when you press a button, including while the agent is working. |
| `storage:own` | Keeps your snoozes and the notification mute in the plugin's own storage. It also reads the ledgers that a version before 0.4.7 kept there. |
| `notifications:show` | Shows a notification for a new question or task. |
| `workspace:read` | Lists the workspaces when you press Open, or Hand off on a chat's row, to find the one on this machine that holds the agent's folder, and when a chat records something, to find that chat's workspace. |
| `workspace:write` | Opens a row's file in Orca's editor when you press Open, and shows an agent's terminal when you press Go to terminal. |
| `workspace.changed` event | Counts again for the status bar when you go to another workspace. |

The plugin keeps one ledger (questions, tasks, findings, press labels) per agent session in `~/.orca-agent-inbox/state.json`, which only your user can read. It also runs the `orca` CLI, to hand off a row, list the open terminals, read your bots' questions, open a bot's chat and send your answers to chats. It does not save bot questions.

## What it adds to each tracked `claude` launch

The launch hook inserts these flags right after `claude` and changes nothing else in the command. Your own flags, and a prompt at the end, stay as they were.

- `--session-id <new uuid>`: gives the session a known id. A `--resume <uuid>` launch keeps its own id.
- `--mcp-config <json>`: adds one MCP server, `orca-inbox`, with the tools `record` and `close`. It adds to your own MCP servers and does not replace them.
- `--append-system-prompt <text>`: the inbox guidance, which tells the agent when to record a question, a task or a finding, and when to close one.
- `--settings <json>`: a `UserPromptSubmit` hook. Before each prompt, it prints the open items with their close ids and the plan-file note, so the agent sees the inbox state beside your message. Your own hooks still run.

If the launch already sets `--mcp-config`, `--strict-mcp-config`, `--append-system-prompt` or `--settings`, the plugin tracks the session but adds no tools, and the panel says "No tools" for that agent.

The MCP server (`bin/mcp-server.mjs`) and the prompt hook (`bin/prompt-hook.mjs`) are thin clients. They pass each call to the worker over a local Unix socket, `orca-agent-inbox-<uid>/worker.sock` in the system temp folder, with mode 0600 in a folder only your user can open. The worker is the only writer.
Launch scripts run from a fixed copy beside the socket, so running sessions survive plugin updates. The chats' server runs from a second copy in `~/.orca-agent-inbox/bin`, and finds the socket through `~/.orca-agent-inbox/socket-path`.

## What it adds to each tracked `codex` launch

The launch hook inserts `-c` flags right after `codex` and changes nothing else. It does not change `codex exec`, or a launch that already sets `notify`, `developer_instructions` or `mcp_servers.orca-inbox`.

- `notify`: runs `bin/codex-notify.mjs` at each turn end. It sends the worker only the pane, thread and turn ids, then runs the `notify` from your Codex `config.toml`, if you set one.
- `mcp_servers.orca-inbox`: the same `record` and `close` tools as for Claude, with `ORCA_PANE_KEY` and `CODEX_HOME` passed through.
- `developer_instructions`: the inbox guidance.
- `hooks.UserPromptSubmit`: the same prompt hook as for Claude. Codex asks you to trust it once.

## It runs `claude -p` or `codex exec` on your account

After each tracked turn ends, the worker reads the new part of the transcript and runs the inbox model on it, to catch a question or task the agent asked in its reply but did not record:

```
claude -p --model sonnet --effort low --no-session-persistence --strict-mcp-config --setting-sources "" --tools ""
```

For a Codex agent it runs `codex exec --ephemeral --ignore-user-config --ignore-rules -s read-only` instead, on that agent's Codex account, with a 120 s limit. This is one model call per turn, on your own account and its usage. The call loads none of your settings, tools or MCP servers, and saves no session. After three failed runs on one turn, the panel shows "N turns not read".

## What it does not track

- An Orca chat that has recorded nothing.
- A session started outside Orca's agent launcher, such as `claude` or `codex resume` typed into a plain shell. The panel shows how many such agents it sees as "N agents not tracked".
- A restored session, `--continue`, `--resume` with a name or no id, and `--fork-session`.
- Agents on SSH or WSL hosts.
- Files and PRs: Orca's sidebar has its own.

Inside a tracked Claude pane, the panel follows `/resume` and `/clear` to the new conversation.

## Credits

The ledger, the model text, the tools and the plan code are copied from [anthony-fp/inbox](https://github.com/anthony-fp/inbox), a fork of [petekp/inbox](https://github.com/petekp/inbox), the original inbox for Claude Code, under its MIT license. `NOTICE.md` lists each copied file and its changes.
