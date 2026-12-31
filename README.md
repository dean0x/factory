# Factory: the most efficient way to run a team of agents

[![npm](https://img.shields.io/npm/v/@dean0x/factory.svg)](https://www.npmjs.com/package/@dean0x/factory)
[![CI](https://github.com/dean0x/factory/actions/workflows/ci.yml/badge.svg)](https://github.com/dean0x/factory/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/dean0x/factory/blob/main/LICENSE)

**You talk to one Claude. A whole team gets the work done.**

More agents used to mean more tabs, more questions and more of your day spent keeping track. Now one lead does that for you. It hands out the work, watches the team and brings you the decisions that need you. Your workers, each a full Claude Code session, build at the same time without touching each other's files.

Your machine restarts? One command brings the whole team back, in the middle of its conversations. And the status of three workers comes back in **about 42 tokens**.

```bash
npm install --global @dean0x/factory
```

Then run `factory init` in any git repo of yours, and `factory start` in the new factory folder.

## About 100 tool calls become five commands

Your coordinator is the session you can least afford to fill up. Factory turns these routine jobs into short commands, and a few words come back:

| The job | By hand (my estimate) | The answer from Factory (tokens, about) |
|---|---|---|
| Check on every worker | 20 to 30 calls, 40,000 to 80,000 tokens | `factory status`, three workers: **42 tokens** |
| Restart the whole team | About 50 calls, 60,000 to 100,000 tokens | `factory reboot`, three workers: **37 tokens** |
| Start a new worker | 15 to 20 calls, 20,000 to 30,000 tokens | `factory worker new`: **79 tokens** |
| Check a pull request and merge it | 12 to 18 calls, 25,000 to 60,000 tokens | `factory check`, `factory pr merge`: **24 tokens** |

Do each one once, and by hand that's 145,000 tokens at the low end. **The answers from Factory add up to about 182.** By my estimate, the whole job with Factory starts at 10,000.

[How I counted the work by hand](https://github.com/dean0x/factory/blob/main/docs/design.md#3-scripts-that-save-tokens) · [The size of these answers, each checked by a test](https://github.com/dean0x/factory/blob/main/docs/token-budget.md)

## Start your team

In any git repo of yours, build a factory next to it and open your coordinator:

```sh
cd ~/work/web
factory init
cd ~/work/web-factory
factory start
```

Factory runs on macOS, Linux and WSL, with Node.js 22, git 2.28, tmux 3.0 and [Claude Code](https://claude.ai/download) 2.1.224 or later, on a plan with auto mode. The pull request commands use [`gh`](https://cli.github.com/).

Your repo stays exactly as it was. The coordinator opens on the left of your terminal, with the live board on the right. Tell it what you want:

```text
Start a worker on "Fix the login page". Tell me when the pull request is open.
```

Copy the `board` block of the [sample setup](https://github.com/dean0x/factory/blob/main/examples/factory.board.yaml) into your `factory.yaml`, and your coordinator can track every task from ticket to merge. From there:

- **Every worker gets a real workplace.** Its own branch, its own work copy, and its own pane in the window `workers`, where you can watch it type. Want a worker in a folder you already have? `factory worker new alpha --in ~/work/notes` starts it there.
- **You get session updates.** Run `factory watch [ID...]` in the background. It reports when a session is done, needs an answer or ends. An `ended` report is normal after you dismiss a worker.
- **You can send a full task.** Use `factory send alpha --file - < task.md`. Use `factory send alpha --clear "text"` to clear the session before the next task.
- **You can look over any shoulder.** `factory worker summon alpha --for 30m` puts that worker next to your coordinator. After 30 minutes, the board comes back by itself.
- **You can wait for checks and merge in one call.** Run `factory pr merge PR --wait` in the background.

The [quick start](https://github.com/dean0x/factory/blob/main/docs/quick-start.md) takes you from the install to your first worker.

## The whole operation on one screen

`factory board` shows your workers, the open questions, your Claude and Codex limits, and the health of your machine. Two of its boxes:

```text
┌─ Requests ───────────────────────────────────────────────────────────────────────────────────────┐
│ 1 open request.                                                                                  │
│ ID   TITLE            OPTIONS                                                                    │
│ D-1  Choose the view  a                                                                          │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
┌─ Machine ────────────────────────────────────────────────────────────────────────────────────────┐
│ [ok] Machine: ok (4 ok, 0 fail, 0 unknown)                                                       │
│ [ok] memory  62% free, at least 20% needed                                                       │
│ [ok] disk    300 GB free, at least 20 GB needed                                                  │
│ [ok] load    2.2 in the last minute, at most 8 allowed                                           │
│ [ok] cpus    8                                                                                   │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

Want it beside your chat, refreshed every 10 seconds? The pane is built for Claude Code 2.1.326. Type this there, then run `/board`:

```text
/plugin install factory-board --marketplace dean0x/factory
```

Install [Tokenmeter](https://github.com/dean0x/tokenmeter) too, and your limits show up there by themselves.

## Your calls stay yours

Questions stop hiding in different sessions. Your coordinator puts them in one list, each with its options. Read one, then answer it:

```sh
factory decide read D-1
factory decide D-1 a --note "Tool A costs less."
```

Or tell your coordinator, and it records the answer for you. The question, the options, your choice and your reason stay on file, and every session can read them.

Want a stop before a merge? Set branch rules for your GitHub repo. GitHub decides if a pull request can merge, and Factory never asks it to skip your rules on its own.

When a pull request looks done, one command tells your coordinator if it really is:

```console
$ factory check 123
NOT READY
the PR has failed checks
Check the reasons. Run check again.
```

## Built to keep going

- **Your machine restarts, your team comes back.** Run `factory start`, and the coordinator and its workers resume their own conversations. A session that was busy or lost background work gets one line and goes on. A worker that you stopped stays stopped.
- **Updates land while the team runs.** `factory refresh` waits for each session to finish its turn, restarts it on the new version and keeps its conversation.
- **Heavy test runs take turns.** `factory lock run -- npm test` lets one run go at a time, across every worker and every factory on your machine.
- **It grows with you.** Put several repos in one factory. Then put a manager on top of several factories, and see them all with `factory node tree`.
- **A teammate gets the same factory.** Push its config to git. They clone it and run `factory init`.
- **It's all yours.** Plain files and git on your own machine, with no server and no runtime dependencies.

## Go deeper

[Quick start](https://github.com/dean0x/factory/blob/main/docs/quick-start.md) · [Commands](https://github.com/dean0x/factory/blob/main/docs/commands.md) · [What Factory writes, sends and deletes](https://github.com/dean0x/factory/blob/main/docs/data-and-costs.md) · [Board pane](https://github.com/dean0x/factory/blob/main/plugins/factory-board/README.md) · [Words](https://github.com/dean0x/factory/blob/main/docs/glossary.md) · [Contributing](https://github.com/dean0x/factory/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/dean0x/factory/blob/main/CHANGELOG.md)

Built by [Dean Sharon](https://github.com/dean0x). Add [Devflow](https://github.com/dean0x/devflow) as a Claude Code plugin, and each worker gets a whole engineering organization of its own.

MIT license.
