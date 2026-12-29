# Notice

Parts of this plugin are copied from the inbox repo, `github.com/anthony-fp/inbox`, at commit `272b367`, under its MIT license (see `LICENSE`). That repo is a fork of [petekp/inbox](https://github.com/petekp/inbox), the original inbox for Claude Code. The copied code was written in that project.

| File here | Copied from | Changes |
|---|---|---|
| `src/core/ledger.ts` | `hooks/ledger.ts` | Import paths only |
| `src/core/model-text.ts` | `hooks/model-text.ts` | Import paths, a new `ORCA` host, and `listsInAnswers` on `Host` for Orca chats |
| `src/core/text.ts` | `hooks/text.ts` | None |
| `src/core/tools.ts` | `hooks/tools.ts` | Import paths, tool annotations, and a shorter "Not closed" text for Orca chats |
| `src/core/plan.ts` | `hooks/plan.ts` | Import paths only |
| `src/core/tones.ts` | `hooks/tones.ts` | Only the `ToneName` type, which `plan.ts` uses |
| `src/core/types.ts` | `types/index.d.ts` | Only the types the files above use |
| `src/core/ledger.test.ts` | `tests/ledger.test.ts` | The `applyUpdate` and `buildPrompt` tests, run on `node:test` |
| `src/core/tools.test.ts` | `tests/ledger.test.ts` | The tests that call `recordItem`, `recordClose` and `agentTools`, run on `node:test`, and a new test for the `ORCA` host |
| `src/core/plan.test.ts` | `tests/plan.test.ts` | Run on `node:test` |

`src/core/now.ts` is new.

Codex transcript code was copied from `github.com/anthony-fp/inbox` at commit `aed5f528752ab9fe7417d063a317c4163eb75469`:

| File here | Copied from | Changes |
|---|---|---|
| `src/core/codex-transcript.ts` | `codex/src/transcript.ts` | Import paths and the new `readCodexTurn` adapter |
| `src/core/codex-conversation.ts` | `hooks/conversation.ts` | The `Turn` type and `flattenConversation` only |
| `src/core/codex-activity.ts` | `codex/src/core.ts` | The `activityOf` and `patchFiles` helpers only |
| `src/core/model-text.ts` | `codex/src/texts.ts` | Added the `ORCA_CODEX` host with Orca tool names |

`src/clipboard.ts` adapts the clipboard table, `pipeTo` and `copyText` from `src/worker.ts` in [felix-lj-ct/orca-agent-inbox](https://github.com/felix-lj-ct/orca-agent-inbox), under its MIT license, Copyright (c) 2026 Felix Li.
