# What Factory writes, sends and deletes

This page tells you what Factory costs, what it writes, what it sends to other computers and what it deletes. The [commands page](commands.md) has the full rules of each command.

## What it costs

- The coordinator and each worker are Claude Code sessions. They use the limits of your own Claude plan.
- Your plan must allow auto mode. Factory starts every session in auto mode.
- Before a new coordinator starts, `factory start` can open one short Claude Code session in the factory folder. It gives you the question if you trust the folder. `factory init` can open it too. Your SessionStart hooks and MCP servers run once in that session.
- A worker that runs keeps its session open until you stop it, dismiss it or shut the factory down.
- The token numbers in the README are characters divided by 4, rounded up. They count the text that a command prints on a fixed sample. The [token budget](token-budget.md) has the rule and the numbers. The numbers for the work by hand are [estimates](design.md#3-scripts-that-save-tokens).

## What it writes

| Place | What Factory writes |
| --- | --- |
| The factory folder | The config files, the setup text, `coordinator/`, the clones, `work-copies/` and the state in `.factory/`. See [The factory folder](commands.md#the-factory-folder). |
| `.claude/settings.local.json` in `coordinator/`, in each work copy and in a folder of yours that runs a worker | The hooks of Factory, its status line and the idle compaction value. |
| `~/.local/state/factory/`, or `$XDG_STATE_HOME/factory/` | The factory list, the heavy test lock, caller marks for `watch`, and task files for sessions outside a bound worker pane. |

- `init`, `start`, `worker new` and `upgrade` write the Claude Code settings with no question. `init`, `start` and `worker new` print the change first. `upgrade` names each file that it changed. Your other settings stay.
- If you had another status line, the wrapper of Factory replaces it. Factory first saves the old settings file in `.factory/backups/`.
- Factory writes a file in `~/.claude` only when you give that folder to a worker with `worker new --in`.
- The repo that you give to `init` stays as it was. Factory clones it.
- `factory.local.yaml`, `.factory/` and `coordinator/` stay on your machine. The share list in `.gitignore` names them. `factory doctor` fails when git tracks one of them.
- At the end of each turn, the hook counts the background work of the session and writes `.factory/state/background/ID.json`. From the lists of Claude Code it reads only the `type` and `status` of each task, and `recurring` and `loop` of each schedule. Beside the session id and a time, the file holds kinds and numbers only. It holds no command, description, prompt or schedule.
- `worker stop` writes a stop mark, `.factory/workers/ID/stopped`, with the session id and two times. `start` and `reboot` then leave that worker stopped.

## What it sends

Factory has no server. Data leaves your machine to these places only:

- **Anthropic.** Claude Code sends the work of each session to its API, as in each other Claude Code session.
- **Your git hosts.** `init` clones your repos.
- **GitHub.** The pull request commands, `item record` and the login question of `init` use `gh` with your own login. `pr merge` merges a pull request. `pr watch --retry` can start a job again.
- **A proxy, only if your own config names one.** The proxy host receives the API traffic of the sessions. Use only a proxy that you control.

**Tokenmeter, on your own machine.** If you installed it, Factory gives it the task keys, stages, projects, times and work folders of the board. It gives no titles.

When you push the config repo, only `factory.yaml`, `.gitignore` and `setup/` go out.

## What a session can do

- An agent can merge a pull request with `factory pr merge` and make a release. If you want a stop there, set branch rules on GitHub. With `--admin`, `pr merge` asks GitHub to skip the branch rules. Factory never adds this flag itself.
- `factory decide` records an answer in a terminal window and in a session. It asks no question. `--made-by NAME` stores the name that the caller gives.
- Factory does not look for keys and tokens in your files.
- Factory does not check the Claude Code settings of a project. Read them before you add a project that is not yours.
- Two workers can use one folder of yours with `worker new --in`. They then work on the same files. Workers that you make with `--project` each have their own work copy.

## What it deletes

- `factory dismiss ID` is a dry run. It shows what a free deletes.
- `factory dismiss ID --yes` removes the work copy, with the files that git ignores there. It also deletes the record of the worker, its stop mark and its background counts. Its inbox, notes and other worker files move to a reviews folder. The output names the destination and any files that stay in the worker folder. Copy each ignored file that you want to keep first.
- A changed or untracked file stops the free. So does a separate git repo in a folder with tracked files, and a detached HEAD that no branch holds. The free does not look for work that is not pushed. An open item gives a warning.
- Before the free removes the work copy, it gives a name under `refs/factory/kept/` to each older commit that only the work copy names. The names stay in the clone until you delete them. See [Dismiss a worker](commands.md#dismiss-a-worker).
- The branch always stays.
- For a worker in a folder of yours, `dismiss` never deletes, moves or empties the folder. The last `dismiss` of the folder takes the entries of Factory out of its settings file.
- `upgrade` keeps the last 5 full backups, and the last 10 backups of each other kind. It removes the older ones and names them.
- `factory send` clears the input line of the pane before it types. It names a typed draft of one line that it deletes.

## When sessions restart

- `restart`, `reboot`, `refresh` and `shutdown` end sessions. The background tasks, crons and watches of each ended session end too.
- `shutdown`, and `reboot` outside the factory session, also end each other pane of the tmux session. They name those panes.
- `shutdown` first lists what ends: the background work of each session, and the work that is not on a remote. `shutdown --dry-run` shows the list and stops nothing.
- `refresh` cannot see a draft that you did not send, or a menu that sends no hook event. Save your drafts first. Do not type in the panes until it ends.
- After a restart, Claude Code can ask again if it may use a folder. The session waits until you answer in its pane. `start` and `reboot` name the pane.
- A session that never got a prompt starts a new conversation.

## The board mod

The optional [board mod](../plugins/factory-board/README.md) uses the early-access mod API of Claude Code 2.1.326. Later builds can change this API. The limits and the token counts come from [Tokenmeter](https://github.com/dean0x/tokenmeter), which you install yourself.
