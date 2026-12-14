# Agent Collision Guard

Warns a coding agent when another agent session is working in the same Git repository, checkout or file, before it edits.

Running several Codex and Claude Code sessions in parallel is common. Two sessions in one checkout can overwrite each other's edits, commit each other's half-finished work or reset files the other one still needs. Agent Collision Guard is a small `PreToolUse` hook for both tools. Before an edit or a Git write, it checks which other sessions touched the same repository in the last 30 minutes and adds one short note to the agent's context:

| Situation | Note to the agent |
|---|---|
| Same file in the same checkout | Re-read the file and check the diff before editing. |
| Same checkout, different files | Check `git status` and preserve other edits. |
| Separate linked worktree of the same repository | Check for overlapping changes before merging. |
| Different repositories | Nothing. |

It never blocks a tool call and never changes approvals. If anything goes wrong (no Git, unreadable state, bad input), it stays silent and the agent continues.

## Install

Requires Node.js 22 or newer and Git on macOS or Linux. No npm dependencies.

```sh
git clone https://github.com/enricobachmann87/agent-collision-guard.git
cd agent-collision-guard
node guard.mjs install claude   # writes ~/.claude/settings.json (or $CLAUDE_CONFIG_DIR)
node guard.mjs install codex    # writes ~/.codex/hooks.json (or $CODEX_HOME)
```

`install` merges two hook entries (`PreToolUse` and `SessionEnd`) into the existing file, keeps every other hook and setting, is safe to run twice and leaves a backup at `<file>.acg-backup`. `node guard.mjs uninstall <claude|codex>` removes exactly these entries again.

Codex needs hooks enabled (`[features] hooks = true` in `config.toml`) and asks you to trust new hooks once (`/hooks`). To see the generated JSON without writing anything, run `node guard.mjs config <claude|codex>`.

## What it tracks

- `Edit`, `Write`, `MultiEdit`, `NotebookEdit` (Claude Code) and `apply_patch` (Codex): the file paths being changed.
- `Bash`: the working directory (including a leading `cd` or `git -C`). Read-only commands register presence silently; Git writes (`commit`, `checkout`, `reset`, `rebase`, …), redirects and file commands (`rm`, `mv`, `sed -i`, …) can trigger a note. Shell input is matched against a small pattern set, never evaluated.
- Repeated warnings for the same session pair and checkout are suppressed for 30 minutes. A same-file warning can still follow a checkout warning.
- `SessionEnd` removes the session's records. After 30 minutes the guard ignores inactive records. Later runs can remove stale files after 24 hours.

## Privacy

State lives in `~/.agent-collision-guard` (override with `ACG_STATE_DIR`), a directory with mode `0700`. Each record holds only SHA-256 hashes of the repository, checkout and file path, a timestamp and the host name (`codex` or `claude`). No file contents, commands, prompts or plain paths are stored, and the guard makes no network requests. The warning becomes part of the agent’s context and may reach its model provider.

## Limits

- Advisory only. The agent decides what to do with the note.
- Works per machine and per user. It does not see sessions on other computers or in containers with a separate home directory.
- Shell parsing is heuristic. A write hidden in a script or alias is registered as presence, not as a write.
- Relies on the hosts passing `hookSpecificOutput.additionalContext` from `PreToolUse` to the model. Claude Code supports this. Codex documents it on its [hooks page](https://developers.openai.com/codex/hooks); older Codex releases ignored it (see [openai/codex#19385](https://github.com/openai/codex/issues/19385)).

## Development

```sh
npm test       # 9 tests: real Git repositories, linked worktrees, concurrent hooks, both host formats
npm run demo   # prints the notes from the two-agent scenario
```

## License

MIT
