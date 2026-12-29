# Plan: Orca features, bots and "needs you" signals

> **⚠️ ADVERSARIAL AUDIT (Codex, 2026-12-28) — HIGH. Do not ship this plan as written.**
>
> The notification design loses committed alerts on restart and can announce unsaved rows. The bot reader can silently omit work. Part 3 couples both feature releases to a host-wide MCP experiment whose likely payoff is removing one Claude flag. Codex could not reach GitHub, so it did not check PR 3.
>
> **Redesign required before build:**
> 1. **[high] Add a commit signal for notifications (1.5).** `changed` in `src/turns.ts:214-236` fires on success and on failure. Tie a separate signal to the exact saved snapshot. State what happens to a pending alert on restart, and do not retry on the `delivered` result, because the phone push is separate. **Resolved: 1.5.**
> 2. **[high] Make the bot sweep honest and bounded (2.2, 2.3).** An offline paired server appears in `unreachable` on a successful reply, which the failure rule misses. Follow `--cursor` pages. Allow one sweep at a time with an overall deadline. Keep the last good rows with a "stale" or "partial" mark. Codex also proposes one `bot item list` call without `--bot`: checked on 2026-12-28, Orca refuses it outside a bot chat, so the call per bot stays. **Resolved: 2.2, 2.3.**
> 3. **[high] Remove the MCP probe from visit A (3.1).** Orca syncs a probe's server into its host list, so live launches and chats can see it. Use a notification-only plugin for the phone check. **Resolved: there is no probe. The user checks the phone at Visit B.**
> 4. **[high] Drop part 3, or keep launch injection as the fallback (3.2, 3.3).** `agent.launch.before` has two seconds and proceeds without the hook's changes. Without `--mcp-config`, Claude has no server when the manifest entry, script or socket is missing. A probe beside the current injection does not prove the cutover. **Resolved: part 3 is now for chats only. Terminal launch injection does not change, so there is no cutover.**
> 5. **[high] Fix worker ownership before durable notices or a cutover.** `src/file-store.ts:43-71` reads the owner and renames in separate steps, and a displaced worker resolves its write without a commit. `src/socket.ts:245-255` publishes the socket separately. **Resolved in part: task 0 makes a displaced worker reject its write. Not taken: one atomic step for the owner read and the rename, and for the socket. Two workers overlap only for a moment at a reload, and 1.5 sends only after a confirmed write.**
> 6. **[medium] Use a pure read for the status bar (1.4).** `inbox.view` writes `statuses` at `src/worker.ts:612`, and the send guard reads that cache. Drop out-of-order refreshes. The `terminal.focus` citation at host API line 462 is wrong: use lines 47 and 314. **Resolved: 1.4, and the citation in "What each part needs".**
> 7. **[medium] Do not present a teammate's question as the user's (2.3).** Filter by assignee where the field allows it. Otherwise label the group and keep it out of the empty state. **Resolved: 2.2 drops an item that names a teammate.**
> 8. **Coupling with [chat-sessions-plan.md](chat-sessions-plan.md), [file-store-plan.md](file-store-plan.md), [review-fixes-plan.md](review-fixes-plan.md) and PR 3.** Keep the retired chat work out. Keep the UI refresh callback from the review fixes. Review PR 3 as its own change. **Resolved: 1.5 keeps `changed` as the panel callback. 3.3 names the overlap with PR 3. Part 3 does not apply the retired chat patch.**
>
> **Status:** BLOCKED on the user's decision on part 3 and on a revision of 1.4, 1.5, 2.2 and 2.3. **Revised 2026-12-28: each item above has its mark.**

## Refresh 2026-12-28

The second Codex audit. Verdict: **needs-attention**

> Hold Part 3. The gate uses a different launch path, the proposed identity checks can misclassify chats, and a stale row can send its answer into a replacement conversation. Parts 1 and 2 still have material gaps. This was a source-only review against Orca v1.4.322.

1. [high] Codex process ancestry cannot enforce the chat policy. **Resolved: 3.2.** Codex chats are in. Each call carries its own thread id, and Orca's own chat list decides. No process or folder check decides.
2. [high] Registration trusts an unverified session pair and can miss the turn. **Resolved: 3.2** checks the pair with Orca on each call. **Cut:** transcript reading, so there is no turn to miss.
3. [high] An answer can go to a replacement conversation. **Cut:** we send nothing to a chat. The user copies (3.4).
4. [high] The disposable gate does not isolate credentials or prove the release path. **Cut:** no second Orca and no sign-in. **Resolved: 3.1, 3.2, 3.5** use a fake client and fixtures, then one real Claude worker and one real Codex worker.
5. [high] A saved snapshot can still advertise a failed edit. **Resolved: 1.5.**
6. [medium] A closed worker's rows have no reliable panel projection. **Resolved: 3.4.**
7. [medium] A failed bot sweep can report a clean empty inbox. **Resolved: 2.2, 2.3.**
8. [medium] The workspace-local count is broadcast to every window. **Accepted: Orca keeps one item for all windows. With two windows, the item follows the focused one (1.4).**

Design: `docs/orca-features-spec.md`. Its decisions are settled. Base: 0.4.7 (`edccc3e`). Written 2026-12-28.

`orca:` in a path means Orca's source at v1.4.322 (commit `c5ec58c36a9a914e56abd73b93273a5717efbe80`). Other paths are in this repo, with line numbers at `edccc3e`; task 0 moves some of them.

## Read first

- **Work only in a worktree.** The installed plugin is a development folder (`local.agent-inbox`, 0.4.7, running). Orca reloads such a folder on each save. A merge that adds a capability stops the live inbox until the user approves it. Merge only at a visit (below).
- Before each check in a new worktree, run `npm ci` and `orca plugin types .`. Both leave no tracked change (checked).
- **Full check**, run at the end of each task: `orca plugin test . && npm run typecheck && npm run typecheck:worker && orca plugin validate .`. The base passes all four (457 tests).
- Each task writes its test first and sees it fail.

## What each part needs

`orca plugin validate` accepts a copy of the manifest with every entry of the three parts (run on 2026-12-28).

| Part | Release | New capability | New manifest entries | Minimum Orca | `ORCA_REF` |
|---|---|---|---|---|---|
| 0 | 0.4.8 | none | none | `>=1.4.248` | no change |
| 1 | 0.5.0 | `notifications:show` | `statusBarItems`, event `workspace.changed` | `>=1.4.259` (now `>=1.4.248`) | Must move, see 1.1 |
| 2 | 0.6.0 | none | none | `>=1.4.259` | no change |
| 3 | 0.7.0 | none | `mcpServers` | `>=1.4.285` | no change |

- `terminal.focus` needs host API 1.7, first in Orca 1.4.259 (`orca:docs/reference/plugin-host-api.md:47`, `:314`; the version table is at `:462`). Its capability, `workspace:write`, is already in the manifest (`orca-plugin.json:33`).
- `contributes.mcpServers` exists since 1.4.276 (`orca:docs/reference/plugin-manifest.md:49`). The spec sets 1.4.285.

## The user's visits

An approval needs the user at the Mac. The builder MUST NOT run `--approve` for the user.

| Visit | When | What the user does |
|---|---|---|
| B | After 1.6 | Approve 0.5.0. Look at the panel and the status bar. Say if one notification reached the phone. Ask one bot: "Put a question on an item for me, with three options, one recommended." |
| C | After 2.4. No approval. | Press "Open chat" on the bot's row. Can be the same sitting as B if part 2 is ready. |
| D | After 3.4 | Approve 0.7.0. Ask a bot to start one Claude worker and one Codex worker that each record a question. Press Copy, then Done. |

---

# Task 0: A worker that lost the state rejects its writes

- Another agent builds this now, in `src/file-store.ts`, `src/turns.ts`, `src/socket.ts` and their tests. Do not edit those files until it is committed.
- What the later tasks use: `set` rejects when the store does not own the state, so the agent hears an error and not "Recorded" (now `src/file-store.ts:62-78` resolves and writes nothing).
- It ships first, as 0.4.8. No approval: the manifest gets only a new version.

---

# Part 1: "Needs you" signals

Order: task 0 first. Then 1.1 and 1.2 can run at once. Then 1.3. Then 1.4. Then 1.5, whose new file `src/notices.ts` can be written beside 1.3 and 1.4; only its wiring waits. Then 1.6. Tasks 1.3 to 1.5 all edit `src/worker.ts`, so their edits there run in order.

## 1.1 Manifest and CI

- Files: `orca-plugin.json`, `.github/workflows/validate.yml:14`.
- Change:
  - Add `{ "kind": "notifications:show" }` to `capabilities`.
  - Set `engines.orca` to `>=1.4.259`.
  - Set `ORCA_REF` to `c5ec58c36a9a914e56abd73b93273a5717efbe80` (v1.4.322). The current commit has no `terminal.focus` in its typings, so `typecheck:worker` fails in CI. It also still lists `mcpServers` as reserved, so part 3 would fail there too.
  - Keep the CI typings step. Every file it copies still exists at v1.4.322 (`orca:resources/plugins/types`, `orca:resources/plugins/declarative`), and so do `validate:plugin` and `build:packages`.
- Test: none. This is configuration.
- Check: the full check, then the CI run on the branch is green.

## 1.2 One count of what needs the user

- Files: new `src/needs.ts` and `src/needs.test.ts`; `src/protocol.ts`; `src/worker.ts`; `src/panel-views.ts`; `src/worker.test.ts`.
- Behaviour:
  - `InboxSection` and `OtherAgent` get `waiting: boolean`. `OtherAgent` also gets `terminalId: string | null`.
  - `waiting` is true when the `agents.list` entry has `state` `blocked` or `waiting`. Set it in all four places the worker makes a section or an `other` (`src/worker.ts:586`, `:596`, `:602`, `:616`).
  - Do not read the `statuses` cache for this. `agents.list` is Orca's current snapshot, newest first (`orca:src/main/plugins/workers/host-api/plugin-workspace-projection.ts:178-181`), and the worker keeps the first entry per terminal (`src/worker.ts:580-583`). So the newest status wins and no cached one can outlive it.
  - Leave `statuses` as it is. The send check needs the main agent's state (`src/presses.ts:325`), and `agents.list` gives only the combined state.
  - `src/needs.ts` is pure: `isAwake(section, id, now)`, `needsOf(view, now): { agents, questions, tasks }`, `total(needs)` (the sum) and `headline(needs)`.
  - `headline` gives "2 agents need you · 3 questions · 1 task". It leaves out a zero part, uses singular forms ("1 agent needs you"), and gives null when all are zero.
  - A snoozed row does not count. An `other` agent that waits counts.
- Tests:
  - `src/needs.test.ts`: singular and plural; zero parts; all zero is null; a snoozed row; a snooze that ended; an `other` that waits.
  - `src/worker.test.ts`: `a waiting agent in agents.list marks its section, after an older working event`; `two entries for one terminal: the first one decides`; `a waiting agent the plugin does not track is marked too`.

## 1.3 The panel shows who waits

- Files: `src/worker.ts`, `src/protocol.ts`, `src/panel.tsx`, `src/panel-views.ts`, `src/panel.check.ts`, `src/panel.test.tsx`, `src/worker.test.ts`.
- Worker: new request `inbox.focusTerminal { terminalId }`, output `CopyOutcome`. It calls `terminal.focus`. `focused: false` gives the error "Orca did not move to the terminal". A thrown error gives its message.
- Panel:
  - Under a waiting section's title (`src/panel.tsx:784`, `:839`): the line "Waiting for you in the terminal" with `tone="warning"`, and the button "Go to terminal". An agent with no terminal id gets the line and no button. An error shows under the button.
  - The first line of the panel is `headline(needsOf(view, now))`, when not null.
  - A section needs the user when it waits, or has an awake question or task. Those sections and `others` come first. Newest activity stays the order inside each half (`src/worker.ts:631`).
  - `isEmpty` (`src/panel.tsx:775`) is false for a waiting section, so "Nothing waits on you" never shows above one.
- Tests:
  - Panel: the line and button on a waiting section and on a waiting `other`; the button sends the terminal id; an error shows; the headline is the first text; a waiting older section sorts above a newer quiet one; no headline when nothing waits; snoozing the only question removes it from the headline.
  - Worker: `inbox.focusTerminal calls terminal.focus`; `focused false gives an error`.
  - `src/panel.check.ts`: a scenario `waiting`.
- Extra check: `orca plugin check .`.

## 1.4 Status bar item

- Files: `orca-plugin.json`, `src/worker.ts`, `src/worker.test.ts`.
- Manifest: `"statusBarItems": [{ "id": "needs-you" }]`, with no text and no icon, so nothing shows before the first update (`orca:src/renderer/src/components/status-bar/plugins/PluginStatusBarItems.tsx:56-61`). Add `{ "on": "workspace.changed" }` to `events`.
- Worker:
  - `updateBar()` is a pure read. It calls `agents.list`, then reads the tracker's state and the saved snoozes with a plain `storage.get` (`snoozes()` also writes). It does not call the `inbox.view` handler: that handler writes `statuses` (`src/worker.ts:612`), which the send check reads, and it reads plan files.
  - The step that pairs a list entry with its session (`src/worker.ts:576-595`) becomes one pure function, `sectionsOf(agents, state)`. The handler and `updateBar()` both use it, so the two counts agree.
  - `updateBar()` keeps a run number. A run that ends after a newer one started sends nothing.
  - Above zero it sends `{ id: 'needs-you', visible: true, icon: 'bell', tone: 'warning', text: String(total), tooltip: headline }`. At zero: `{ id: 'needs-you', visible: false }`. It sends nothing when the values did not change. An error only goes to the log.
  - Run it once at `ready`, in the `reloadSoon` timer (`src/worker.ts:216-223`), and in the 60 s terminal timer (`:350`). The 60 s run picks up a snooze that ended.
  - On `workspace.changed`, call `reloadSoon()` only when the focused workspace changed: compare `workspaceId`, or `displayName` and `branch` when an older Orca gives no id. Orca also sends this event for each terminal rename.
- **Accepted limit:** Orca keeps one value per item and sends it to all windows (`orca:src/main/ipc/plugins/plugin-status-bar-ipc.ts:24-29`). With two windows, the item follows the focused workspace, so it can differ from the panel in the other window.
- Tests: the total and headline show; zero hides the item; the same total twice sends one update; a workspace change updates the item; a rename does not; a failed update does not stop the panel post; `updateBar` leaves `statuses` and storage unchanged; a slow first run that ends after the second sends nothing; the bar's total equals the panel's headline for the same state.

## 1.5 One notification for new questions and tasks

- Files: new `src/notices.ts` and `src/notices.test.ts`; `src/turns.ts` and its test (after task 0); `src/worker.ts`; `src/protocol.ts`; `src/panel.tsx`; `src/panel-views.ts`; `src/worker.test.ts`; `src/panel.test.tsx`.
- **Each row waits for its own save.** Two places add rows. Each one compares the open question and task ids before and after its change, waits for the promise of its own save, and then calls `notices.add(sessionId, newIds)`:
  - The agent's `record` call: after `apply` resolves (`src/socket.ts:172-176`). `createAnswerer` gets the dependency `added?(sessionId, ids)`.
  - The inbox model's update after a turn: after `await save()` (`src/turns.ts:293-298`). `TrackerDeps` gets the same `added?`.
  - A save that rejects gives no notice, also when a later save then carries the row. The row shows in the panel. Task 0 makes a displaced worker's save reject. In read-only mode `save()` resolves with no write (`src/turns.ts:215`), so the tracker does not call `added` there.
  - An answer such as "Already open." adds no id, so it gives no notice. A start adds no row, so it needs no baseline. Findings do not count.
  - `changed` stays as it is, for the panel.
- `createNotices({ clock, isWaiting, isMuted, send, log })`, with one method `add`. `isWaiting(sessionId, id)` is true for a row that is open and not snoozed:
  - The first new row sends at once. Then nothing goes out for 60 s. Rows that come in that time wait, and go out as one notice with a count. The 60 s only group rows. They do not decide if a row is saved.
  - At a send, drop each row that is closed or snoozed. No row left: send nothing. While muted, drop all.
  - It never sends again. `delivered: false` only goes to the log: the phone push is separate, so a second try could give two alerts.
  - **A restart loses a notice that waits**, for 60 s at most. The row stays in the panel. The spec allows this.
- Text:
  - Title: "1 new question", or "3 new questions, 1 new task".
  - Body: the row's text for one row, cut to 200 characters. No body for more rows.
  - Orca allows 120 characters in a title and 1000 in a body (`orca:src/shared/plugins/workers/plugin-host-api.ts:57-60`).
- Mute:
  - Storage key `muted`, a boolean, beside `snoozes` (`src/worker.ts:107`). New request `inbox.mute { muted }`, output `CopyOutcome`. `InboxView` gets `muted`.
  - The footer always shows one button: "Mute notifications" or "Turn on notifications".
  - While muted, rows are dropped, not kept for later. Mute does not change the panel or the status bar.
- Tests:
  - `src/notices.test.ts`: the first row sends at once; three rows in the next 60 s send one notice with a count; a row that closes in the wait is not counted; a snoozed row; no row left sends nothing; muted rows do not come back after unmute; a failed send does not throw; `delivered: false` sends nothing more.
  - `src/turns.test.ts`: `added` runs after the model's save resolves, and not before; a save that rejects does not call it; **a failed edit, then a save of another session that succeeds, gives no notice for the failed row**, also when the undo's save is slow or fails; read-only mode does not call it.
  - `src/worker.test.ts`: `a record call sends one notice`; `a row from the inbox model sends one notice`; `the model repeating a recorded row sends no second notice`; `a record whose save fails sends none`; `a worker that lost the state sends none`; `a restart with open rows sends none`; `mute is saved`.
  - `src/panel.test.tsx`: the button and its two texts.

## 1.6 Release 0.5.0 (Visit B)

- Files: `README.md`, `orca-plugin.json`, `package.json`, `package-lock.json`, `docs/live-check.md`.
- README: the signals, the notification and its mute, the new capability, and what goes to the phone: the row's text, through Orca's push service.
- Merge only when the user is at the Mac. The merge stops the live inbox until the user approves.
- Live checks:
  - An agent at a permission prompt shows the amber line, and "Go to terminal" goes to it.
  - The status bar shows the panel's total, and hides at zero.
  - One `record` gives one notification on the Mac and on the phone. If the phone gets none, part 1 still ships, and the README says that notices show on the Mac only.
  - `orca bot item list --bot <id> --status needs-you --json` shows the test question. Save its JSON, without private text, as a fixture for 2.2.
  - Three quick rows give one notification at once, and one more within a minute: "2 new questions".
  - Mute stops them. A plugin restart sends none.
- Rollback: merge 0.4.7 again. Part 1 does not change the state file. Only the storage key `muted` is new.

---

# Part 2: Bots

Order: 2.1, then 2.2, then 2.3, then 2.4. The panel half of 2.3 can start once 2.2 fixes the types. 2.1 can run beside part 1.

## 2.1 A timeout per CLI call

- Files: `src/orca-cli.ts`, `src/orca-cli.test.ts`, `src/worker.ts:46`, `:804`.
- Change: `runOrca` takes an optional `timeoutMs`, default `ORCA_TIMEOUT_MS`. The text "no answer in 60 s" (`src/orca-cli.ts:88`) uses the real number. `WorkerDeps.orca` becomes `(args, timeoutMs?)`.
- Tests: a given timeout reaches `execFile`, and the error names it. The present default test stays.

## 2.2 The bot reader

- Files: new `src/bots.ts` and `src/bots.test.ts`.
- Types:
  ```ts
  type BotAsk = { question: string; options: { label: string; recommended: boolean }[] }
  type BotRow = { key: string; chatId: string | null; title: string; asks: BotAsk[] }
  /** ok: the last read worked. at: the last good read, null when there was none. */
  type ReadHealth = { ok: boolean; at: number | null }
  type BotState = { id: string; name: string; read: ReadHealth; rows: BotRow[] }
  type BotsView = { roster: ReadHealth; bots: BotState[]; missing: string[] }
  ```
- `createBots({ clock, orca, changed, log })` gives `view(): BotsView | null` (null before the first read ends) and `refresh(delayMs)`.
- One sweep:
  1. `bot list`. Drop a paused bot. A bot with a `server` field lives on a paired server, and the item command here does not read it: put the server's name in `missing`. Put each name in the reply's `unreachable` there too. A reply with `unreachable` is a success, so without this line the panel would look complete when it is not.
  2. `bot item list --bot <id> --status needs-you --limit 100` for each bot. While the reply has `nextCursor`, ask again with `--cursor`.
  3. Drop an item whose `people` is not empty: it is for a teammate (`orca:src/shared/bots/bot-items.ts:295-296`).
  4. `decisions` gives one ask each. With no decisions, `question.text` is the one ask. With `question: null`, the row shows the item's title and no ask.
  5. `chat.gone` gives `chatId: null`.
- **One sweep at a time.** A refresh during a sweep makes one more sweep after it, never two.
- **Deadline.** A sweep has 30 s in total. Each call gets the smaller of its own timeout and the time left. At the deadline no new call starts.
- **Health is apart from the rows.** `roster` is the health of `bot list`. Each bot has its own `read`, also with no rows. A good read replaces the rows and sets `{ ok: true, at: now }`. A read that failed, timed out, had a new shape, or did not start before the deadline sets `ok: false` and keeps the last good rows and `at`. When `bot list` fails, no bot is read, so `roster` and every known bot get `ok: false`. The log names the bot id and the error, never the question.
- **All read.** `allRead(view)` is true when `roster.ok` is true and every bot's `read.ok` is true. The scope is the unpaused bots of this Mac. A bot on a paired server is out of scope: `missing` names its server, and the panel always says so.
- `view()` drops a row while its `snoozedUntil` is in the future, so the row returns by itself.
- `changed()` runs only when rows, `missing`, the list of bots or an `ok` differ. A new `at` alone does not count. Without this rule, a refresh reloads the panel, and the reload asks for a refresh.
- Numbers, from read-only runs on this Mac on 2026-12-28 (20 bots):

  | What | Value | Why |
  |---|---|---|
  | Sweep deadline | 30 s | Seven times the normal 4.2 s, and no longer than the least time between sweeps. |
  | `bot list` timeout | 10 s | It took 4.0 s in 4 of 4 runs: Orca waits 4 s for an offline paired server (`orca:src/main/bots/paired-bot-rosters.ts:11`). |
  | Item call timeout | 5 s | 20 calls in a row took 0.75 s, so about 40 ms each. |
  | Calls at once | 4 | All 20 end in about 0.2 s, with no burst of 20 processes. |
  | Debounce after a status change | 2 s | A turn's end sends several events. |
  | Least time between sweep starts | 30 s | Caps a busy Mac at 42 processes a minute. |
  | Slow poll | 5 min | 21 short processes each time. Orca already pushes a new bot question at once. |

- Tests: one ask; two decisions in one item; free text with no options; `question: null`; a snoozed item, then the same item after its time; a paused bot; a paired server's bot and an `unreachable` server both give `missing`; a second page; a teammate's item; never more than 4 calls at once; three refreshes during a sweep give one more sweep; one bot's failure keeps its old rows and the others' new ones; a changed shape does the same; a first `bot list` that fails; a first item read that fails, with no rows; **an empty good read, then a failed one: `ok` turns false and `changed` runs**; the deadline before a bot's first page: that bot has `ok: false` and `at: null`; an equal result does not call `changed`.

## 2.3 Worker and panel

- Files: `src/worker.ts`, `src/protocol.ts`, `src/panel.tsx`, `src/panel-views.ts`, `src/panel.check.ts`, `src/worker.test.ts`, `src/panel.test.tsx`.
- Worker:
  - `InboxView` gets `bots: BotsView | null`.
  - The `inbox.view` handler calls `bots.refresh(0)` and does not wait for it. `agent.status.changed` calls `bots.refresh(2000)`. A 5 min interval calls `bots.refresh(0)`; `close()` clears it.
  - New request `inbox.openBotChat { botId, chatId }`, output `CopyOutcome`. It refuses a pair that is not in the current rows. It runs `orca bot chats open <chatId> --bot <botId> --focus`, with a 10 s timeout. `uncertain` is an error.
  - Nothing goes into the state file or Orca storage.
- Panel: one group "Bots · N" after the agent sections, for every workspace.
  - Each row: bot name, item title, each question, its options as text with "(recommended)" on the recommended one, and one button "Open chat". A row with no `chatId` has no button.
  - A bot with `ok: false` and rows gets the line "Not updated since 14:05". Bots with `ok: false` and no rows share one line: "Could not read: <bot names>". `roster.ok` false with no known bots gives "Bot items not available". `missing` gives "Not read: <server name>".
  - No rows, all read and nothing missing: no group. Else the group shows, also with only one of these lines.
  - **"Nothing waits on you" shows only when no row shows and `allRead` is true.** Before the first sweep ends, `bots` is null, so it does not show either. Instead the panel says "No open questions or tasks from 3 agents", then "Reading bot items…" or the failure line. A `missing` server does not stop the empty state, but its line stays beside it.
  - A workspace with no agents still shows the group.
  - Bot rows are not in the headline, the status bar total or our notifications (the user's decision).
- Tests:
  - Worker: the view comes back before the first bot read ends; the open command's arguments; an unknown chat is refused; no bot text in saved state or storage; a bot row sends no notice.
  - Panel: the row with a recommended option; options are not buttons; each of the four lines, with the agent sections still drawn; no "Nothing waits on you" before the first sweep, after a failed roster, or after one bot's failed read, also when no row is open; the empty state after a full good sweep, with and without `missing`; the group with no agents; no button for a gone chat.

## 2.4 Release 0.6.0 (Visit C)

- Files: README, versions, `docs/live-check.md`.
- No new approval: the manifest gets only a new version.
- Live checks: the bot question from Visit B shows with its options; "Open chat" opens it; the row leaves after the user answers in Orca, at the next read; `state.json` holds no bot text.

---

# Part 3: MCP for chats that bots create

Order: 3.1 and 3.2 at once, then 3.3, 3.4, 3.5. Both 3.1 and 3.2 can also run beside parts 1 and 2. Tasks 3.3 and 3.4 edit `src/worker.ts`, so they wait for parts 1 and 2. Terminals keep their setup: nobody edits `src/launch.ts`.

**Scope.** Claude and Codex chats. A chat's rows come only from its own `record` and `close` calls. We read no transcript and send nothing to a chat.

**Two servers, two names.** The manifest server is `agent-inbox`. The launch-added one in terminals stays `orca-inbox`.

**Orca decides who calls.** The server sends the caller's id with each call. It keeps no identity, because one Codex server can serve many threads. The worker then checks:

| Step | Check | Why |
|---|---|---|
| 1 | The id is in the worker's map of chats. | The map comes only from `agent.status.changed` events whose `paneKey` is `structured-agent-session-<chat id>:<leaf>` (`orca:src/shared/agent-session/view/chat-pane-address.ts:5-7`). This proves "chat". A terminal has another `paneKey`. |
| 2 | `agents.list({ workspaceId })` has exactly one row with the chat's current agent session id, and its `terminalId` is null. | This proves "listed now". Null alone proves nothing: when Orca cannot list terminals, every row has null (`orca:src/main/plugins/workers/host-api/plugin-host-method-bindings.ts:188`). |
| 3 | `workspace.list` has that workspace, and its path is not in `~/.orca/bots`. | A bot's own chat runs there. A worker inside a bot's home counts as the bot. |

The environment, the parent process and the folder never decide.

**The key.** `chat:<Orca chat id>` is one session in our state. It has no entry in `state.terminals`, so nothing polls it. The pruning keeps it while a row is open (`src/turns.ts:102-119`).

**After `/clear`.** Orca keeps the chat id: the clear writes to the same session and names no new one (`orca:src/main/native-chat/agent-session-wire/operations/structured-conversation-command.ts:140-168`). Only the agent's own session id changes (`orca:src/main/runtime/agent-session/environment/structured-session-child-env.ts:1`). So the rows stay in one section. The new conversation gets their ids with its first `record` answer, and can close them.

## 3.1 The chat mode of the server

- Files: `bin/mcp-server.mjs`, `bin/tools.json`, `src/core/tools.ts`, new `src/mcp-chat.test.ts`.
- **Annotations.** `agentTools` adds `annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }` to both tools. This is true: they only change the user's own list. Codex then asks for no approval on each call (seen on 2026-12-28; `codex-rs/core/src/mcp_tool_call.rs:3188-3201` in Codex 0.180.0).
  - Write `bin/tools.json` again with `UPDATE_TOOLS=1 npm test`. The test that ties the file to `agentTools(ORCA)` (`src/socket.test.ts:424-430`) still holds, because the annotations are in the function and not only in the file.
  - Terminals get the annotations too. A Codex terminal already approves these tools at launch (`src/launch.ts:128`).
- **New flag `--chat`.** Without it, nothing else changes. With it:
  - Read the live socket's path from `~/.orca-agent-inbox/socket-path` at each call. No file: "not available", as today.
  - Find the caller again at each call. With `_meta.threadId`: `{ agent: 'codex', id: threadId, source: thread_source }`. Else, with `ORCA_STRUCTURED_SESSION=1` and `ORCA_AGENT_SESSION_ID`: `{ agent: 'claude', id: ORCA_AGENT_SESSION_ID }`. Else refuse, and send nothing.
  - Send `{ type, caller, args }`. Show the worker's `error` text to the agent as it is.
  - List both tools for Codex and for an unknown caller: `tools/list` carries no id. **A Claude terminal is known, so it gets none:** `CLAUDE_CODE_SESSION_ID` is set and `ORCA_STRUCTURED_SESSION` is not. A Codex terminal shows both servers.
  - Replace the description of `close` when listing: the ids come from the last tool answer, not from the "inbox:" text.
  - Give `instructions`, at most 2,000 characters: record each question, task and finding, still say it in the reply, close what is done, and use `orca-inbox` instead where it exists.
- Tests, with a fake MCP client that starts the script and a fake socket:
  - The caller of a Claude chat and of a Codex chat. **Two threads in turn on one process give two callers.** A subagent call keeps its own id and source.
  - A call with no id sends nothing. A Claude terminal lists no tools. Codex and an unknown caller list both.
  - The worker's refusal text reaches the agent. A missing `socket-path`. The length of `instructions`. Without `--chat`, the list is `agentTools(ORCA)`.

## 3.2 Who calls

- Files: new `src/chats.ts` and `src/chats.test.ts`. Nothing else, so it can run beside every other task.
- `createChats({ clock, agents, workspaces, botsRoot, saved, isTerminalThread })` gives:
  - `seen(event)`: for a chat `paneKey` with a `sessionId` and a `workspaceListId`, keep `chat id → { agent session id, workspace id, receivedAt }`. The newest `receivedAt` wins for each chat. For another `paneKey`, remember only that this session id is a terminal's.
  - `of(sessionId)`: the chat id, for the panel.
  - `identify(caller)`: the chat id, agent session id, workspace id and workspace name, or one refusal.
- A Claude caller is found by chat id. A Codex caller is found by agent session id, and only as the current id of its chat.
- **Wait.** When step 1 or 2 finds nothing, or a host call fails, try again every 500 ms and at each new event, for 3 s in total. That leaves 2 s of the client's 5 s (`bin/ask.mjs:6`) for the save.
- **After a worker restart the map is empty.** It fills in two ways: from each new event, and from `saved()`, the chats in our state with their last session and workspace ids. Saved ids get the same checks 2 and 3, so an old one cannot pass. Orca sends no event for an agent it only restored (`orca:src/main/plugins/events/plugin-agent-status-event.ts:23-25`). So a chat that never recorded is refused with the retry text until its status changes.
- The refusals. Nothing is saved in any of them:

  | Case | Text |
  |---|---|
  | `source` is not `user` | "Not saved: only the main agent can use this. Put it in your reply to that agent." |
  | A terminal's thread | "Not saved: in this terminal, use the orca-inbox tools." |
  | In `~/.orca/bots` | "Not saved: a bot's chat cannot use Agent Inbox. Ask the user in your reply." |
  | Not in `workspace.list` | "Not saved: Orca does not list this chat's workspace. Ask the user in your reply." |
  | Not found, more than one row, or a row with a terminal, after 3 s | "Not saved: Orca does not list this chat yet. Call again in a few seconds." |

- Tests, one for each refusal: a subagent; a terminal's thread, also while every row has `terminalId: null`; a bot's home; a folder below it; a missing workspace; an unknown id; two rows with one id; a row with a terminal; a host call that fails for 3 s.
- Tests, one for each race:
  - The call comes before the first event, and the event comes after 1 s: accepted.
  - `/clear`: the call comes while the map has the old session id, then the new event comes: accepted under the same chat id.
  - An older event arrives after a newer one: the newer one stays.
  - A Codex thread id from before `/clear`: refused.
  - An empty map and a saved chat: accepted. A saved chat with an old session id: refused until the event comes.
  - Two chats call at once: each gets its own chat id.
  - A chat moves to another workspace: the new workspace is used.

## 3.3 The worker takes chat calls

- Files: `src/socket.ts`, `src/state.ts`, `src/worker.ts`, their tests.
- **Stable path.** At start, call `stableBinPaths` once more, with `~/.orca-agent-inbox/socket-path`: it copies the scripts to `bin` beside that path (`src/socket.ts:39-60`). Then write that file, mode 0600, with the live socket's path. Write nothing under `ORCA_PLUGIN_TEST_ROOT`. Pull request 3 moves the terminals' copy to the same folder: the one that merges second drops its own copy step.
- The status handler calls `chats.seen(event)` before its `terminalId` test (`src/worker.ts:228-229`).
- **A request with `caller`** goes to `chats.identify` first. A refusal is the answer.
  - A `record` for an unknown key calls `tracker.track(null, key)` (`src/turns.ts:448-476`), then uses the present path (`src/socket.ts:168-178`).
  - The same edit saves `chat: { sessionId, workspaceId, workspace }`, a new optional field of `SessionState`. `workspace` is the name. The state version stays 3.
  - A `close` for an unknown key answers "Not closed: this chat has no open items."
- The answer ends with the open rows and their ids: `Open here: i3 "Merge PR 12?"`.
- Notices need no new code: they start in the record path (1.5).
- Tests: a Claude and a Codex `record` each make one session with one row; a refusal leaves the state as it was; two first calls at once make one session with two rows; a retry after a refusal makes one row; a failed save answers with an error and leaves no row; a row stays after a restart; after `/clear`, a `record` goes to the same session, and `close` closes an older row; one notice per new row; an old state without `chat` loads; the files are written, and not under the test root.

## 3.4 The panel shows chat rows

- Files: `src/worker.ts`, `src/presses.ts`, `src/protocol.ts`, `src/panel.tsx`, `src/panel-views.ts`, their tests, `src/panel.check.ts`.
- **Rows come from our state first.** `sectionsOf` (1.4) adds one section for each `chat:` session with an open row, in every workspace, with `chat: true` and no terminal id. The title is "Claude chat · <workspace>" or "Codex chat · <workspace>". A closed chat, or a removed workspace, still shows.
- **`agents.list` only adds to it.** An entry whose `sessionId` is a chat's (`chats.of`, else the saved id) sets `waiting`: "Waiting for you in the chat", with no button. That entry never counts as "not tracked" and makes no "not tracked" note, for Codex too. A waiting chat with no rows keeps the note it gets from 1.2.
- The headline and the status bar count these rows, because both use `sectionsOf`.
- **Buttons: Copy, Done, Dismiss.** Options show as text, with the recommended one marked. Copy gives the row's text and options, through `inbox.copy`. A finding has Copy and Dismiss. A chat row has no other button.
- `press` refuses each action other than `done` and `dismiss` for a `chat:` session. Those two close the row and send nothing (`src/presses.ts:350-355`).
- Replace the text at `src/panel.tsx:857` with: "Chats show here when they record something."
- Tests: a Claude and a Codex chat section with an empty `agents.list`, from another workspace, and after a restart; a matching entry sets `waiting`; a listed Codex chat gives no "not tracked" note; Done and Dismiss close the row and call no `terminal.sendText`; an `answer` press is refused; the section goes when its last row closes; the bar's total equals the headline; terminal rows keep their buttons.

## 3.5 Release 0.7.0 (Visit D)

- Files: `orca-plugin.json`, versions, README, `docs/live-check.md`.
- Manifest, with `engines.orca` `>=1.4.285`. Orca does not expand `$HOME` in arguments, so a shell does:
  ```json
  "mcpServers": [{ "name": "agent-inbox", "command": "/bin/sh", "args": ["-c", "exec node \"$HOME/.orca-agent-inbox/bin/mcp-server.mjs\" --chat"] }]
  ```
- From here each change to `mcpServers` needs a new approval (`orca:docs/reference/plugin-authoring.md:484-485`).
- **Before the merge:** a chat whose server list changed restarts its agent at its next turn (`orca:src/main/mcp-servers/session-mcp-launch.ts:178-184`). Ask the user to choose a time when no important chat works.
- Live checks, with one real Claude worker and one real Codex worker that a bot starts:
  1. Each `record` gives one row, one notification and one section with its workspace name. Codex shows no approval prompt. The rows stay after the workers close. Copy, then Done, work.
  2. A new Claude terminal has `orca-inbox` with its tools, and `agent-inbox` with none. In a new Codex terminal, `orca-inbox` records, and `agent-inbox` refuses and names `orca-inbox`.
  3. A chat that ran before the approval still answers.
- **Rollback, if live chats are disturbed:**
  1. The user opens Settings → MCP servers → From plugins, and turns `agent-inbox` off for every agent. Chats lose the server at their next turn. Terminals and the panel keep working.
  2. Merge a commit that removes only `contributes.mcpServers` from `orca-plugin.json` and sets version 0.7.1. The user approves it if Orca asks. Rows that chats recorded stay in the panel, with Done and Dismiss.
  3. Only if step 1 does not help: `orca plugin disable local.agent-inbox`. This also stops the inbox for terminals, until step 2 is merged and the plugin is enabled again.
  - Each step changes the server list, so a chat that had the server can restart its agent once more at its next turn.
  - Going back to 0.6.0 is safe for the state file: it keeps the chat rows and does not show them.

---

# Where the code or Orca contradicts the spec

1. **Orca already notifies when a terminal agent waits.** "Agent needs input" and "agent finished" are both on by default (`orca:src/shared/notifications/notification-settings-defaults.ts:6-7`), and both go to the phone (`orca:src/main/notifications/notification-delivery-service.ts:199-206`). So this plan sends nothing for `blocked` or `waiting`. An agent that records a question and then ends its turn gives two alerts. The user accepts this.
2. **Orca keeps agents that a bot started quiet** (`orca:src/shared/bots/bot-spawned-agent-mute.ts:1-2`). Our notice does not. Part 3 makes this more common.
3. **The total is not only "for the focused workspace".** `agents.list` covers that workspace (`orca:docs/reference/plugin-host-api.md:31`), so terminal agents of other workspaces do not count. Open chat rows count in every workspace, because the chat may be closed.
4. **"By `stateStartedAt`" cannot be compared as written.** The status event has it only for `mainAgent` (`orca:src/shared/plugins/events/plugin-events.ts:72-84`). Task 1.2 reads the list, which is always current.
5. **Part 1 also raises the minimum Orca**, to 1.4.259.
6. **Live check 1 cannot run before the build.** It needs a capability the user has not approved. The user checks the phone at Visit B.
7. **A plugin notification cannot open a row.** It takes only a title and a body, and Orca puts the plugin's id before the title (`orca:src/main/runtime/push/notifications/runtime-mobile-notification-controller.ts:298`).
8. **`orca bot chats open <id>` takes a chat id**, not a bot or item id. The plan adds `--bot`.
9. **"Orca lists exactly one chat with that id" needs two sources.** `agents.list` does not say if a row is a chat. The event's `paneKey` does. Task 3.2 uses both.

# Decided by the user

- Bot questions do not count in the headline or the status bar.
- Two alerts for one "ask, then finish" turn are fine.
- Pull request 3 stays a separate change.

# Not verified

- That a plugin's notice reaches the phone. A phone can also be set to get alerts only when the user is away from the Mac.
- No bot has an open question now: all 20 item lists were empty. `question`, `decisions` and `people` come from the source.
- That a bot's worker chat gets the manifest server and calls `record` without being told, and that Orca shows the plugin the same id as the Codex call. Visit D is the first live run.
- How often a chat's status changes in one long turn. After a worker restart, a chat that never recorded can be refused until the next change.
- That the chat id stays the same at `/clear`. It comes from the source.
- A workspace with more than 50 agents: `agents.list` gives only the 50 with the newest state (`orca:src/shared/plugins/workers/plugin-host-api-panel-methods.ts:35`), so an older chat is refused with the retry text.
- That turning `agent-inbox` off in Settings stops it for running chats at their next turn. It comes from the source and the Orca docs.
- Which folder the live development plugin loads from. Check Settings → Plugins → Development folders before the merge at Visit B.
