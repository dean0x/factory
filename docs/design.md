# factory: design

Status: v3, decided (§9) · Date: 2026-11-02
Roadmap: `docs/roadmap-v2.md` (proposal).

## Summary for Dean (one page)

**What factory is.** `factory` is a program that you run in a terminal window. It creates and runs the orchestration setup of this workspace on any machine, for any person. `factory init` makes a factory folder: the config, the coordinator text, the role texts and your decision notes. `factory start` starts the screen layout and the coordinator session. Other commands do the multi-step jobs that the Orchestrator does by hand today. The program never contains a name, an account or a path. It reads them from the person who runs `init`.

**One core, many kinds of factory.** The core knows nodes, layers, roles, sessions, the assignments that go down, the reports that go up, the decisions of the owner, the board, capacity and the saved state. A **recipe** gives the rest: the role text of each layer, the work cycle, the kind of output and the board mapping. A recipe for a marketing factory can be the work cycle "write a post, check it, publish it". The first recipe is `software`. Other recipes, for example research or content, come later.

Software recipe: projects are git repos, and the output is a pull request. It has two setups: plain Claude Code (the default) and devflow.

**Plain words.** A session that works on one track is a **worker**. A worker does all the steps, from the plan to the finished work, for one track of one project. Items that wait for the owner are **requests**. A written task is an **assignment**. `docs/glossary.md` has the table of plain words.

**The team's board, not our own desk.** The work items, the requests and the decisions live in the board tool of the team. GitHub comes first. Jira and Linear come later, as plugins that a user installs. Yes, GitHub Projects can hold issues from many repos. Not verified yet: FAC-M3 proves it with two repos. Jira and Linear are a separate question. Not checked yet: FAC-M9. The owner can answer a decision with a comment such as `/choose B`. A script reads the comment, so the read costs no model use. The comment wakes the coordinator and shows the answer, and it records nothing. `factory decide` records the decision. The place that holds the decisions is private by default.

**The board contract.**
- One contract for every board connector, and board plugins that a user installs (§4.10, §4.15). FAC-M11 builds the loader after FAC-M7 and before FAC-M5b and FAC-M3. FAC-M3 is the GitHub plugin, and FAC-M9 holds Jira and Linear.
- A plugin is an npm package that runs inside factory. The owner installs it (§4.15).
- The board holds the truth, and the local board is the cache. A write goes to the board first. Offline work only reads, no failed write is kept for later, and `factory decide` works offline (§4.10).
- Only `factory decide <D-n> <option>` and `factory request close --decision` record an answer. A page or board answer shows and wakes, and records nothing (§4.10).

**Where things run.** One factory is one folder, and the folder is a shared repo, the config repo. The coordinator runs in `coordinator/` inside it. Workers run in work copies of the projects, under `work-copies/`. So a worker never loads the coordinator text. The config travels as a shared repo: clone the config repo on another machine and run `factory init`. Personal values and credentials stay in a local file that the share list leaves out.

**Layers.** Every node has the same mechanics: the config, the report that goes up, the assignments that come down, and the program. Each layer has its own role. Layer 0 is the workers. Layer 1 is the coordinator. Layer 2 manages coordinators. Each layer above 2 gets its own role when it becomes real. A new top layer changes no node below it.

**Scripts save model use.** The largest costs today are the check of finished work (25–60k tokens of model use each time), the status round (40–80k), a restart of all workers (60–100k) and worker creation (20–30k). Each becomes one command with a short verdict as output, about 1–4k tokens. A rough total: 50–70% less coordinator cost on routine work.

**What factory always does.** factory starts a session only in auto mode, so Claude Code keeps its own permission checks. The program has no flag that skips permission checks. A proxy (a server that passes the model calls on) is an explicit config option, and factory checks if it answers before each start. Each command does its work for a person and for an agent, in a terminal window and in a session. A decision answer is a `factory decide` record: it keeps the answer, the time, the note and the name that the caller gave. A board comment or label only wakes the coordinator and shows the answer (§4.10).

Software recipe: `factory pr merge` shows the state of a pull request and merges it. The branch rules of the project on GitHub decide if the merge is possible (§6.1).

Engineering note: the program is written in TypeScript on Node 22+, the npm package is `@dean0x/factory`, and the licence is MIT. The private state folder is `.factory/` and the config is `factory.yaml`. Claude Code writes a "last seen" note for each session through a hook. The screen layout is a tmux session.

**Decided.** §9 lists the decisions of the current design.

---

## 1. Inventory of the current setup

factory packages a setup that runs today by hand: one coordinator session and many worker sessions in tmux, on one machine, for one owner. This section lists the parts of that setup by their job, and tells why a multi-session setup needs each part.

The example path `~/work/<workspace>` stands for the folder of the workspace.
Classes: **G** generic, **D** devflow-specific, **P** person-specific (names, accounts, paths), **M** machine-specific.

### 1.1 Parts

| Part | Job | Class | Why a multi-session setup needs it |
|---|---|---|---|
| Coordinator rules (`~/work/<workspace>/CLAUDE.md`) | The rules of the coordinator: who has authority, how a worker gets work, when a PR merges, the writing style | G, D, P, M | One session must keep the plan and be the one path to the owner. The text holds the owner's name and account, the paths and the machine limits, so a package must make them config. |
| Worker protocol | The rules of each worker: questions, escalation, the test lock, disk, context, PRs, style | G, D, P, M | Workers share one machine and one owner. Without shared rules, they block each other and ask the owner directly. |
| Status layout | The shape of the status report | G, P | The owner reads one short status, not each worker. |
| Restart map | The worker, pane, folder and session id of each worker, plus the restart steps | G (steps), P, M (data) | A reboot or a crash must not lose the workers or their conversations. |
| Coordinator resume file | The resume block of the coordinator | instance data | The coordinator must continue after a clear or a compact. |
| Track roadmaps | The arc of each track, and a template | G (template); instance data | A long piece of work needs a plan that outlives one session. |
| Board files and their render | The source of truth of the board, the schema check, the sort and the render | G (schema), P (links) | The coordinator and the owner need one list of the work. |
| Worker table | Facts about each worker, written by hand | G | The coordinator must know what each worker does. |
| Owner queue and decision log | The items that wait on the owner, and the owner's decisions | G (schema), P (names) | A question for the owner must not stay on one worker's screen. |
| Item detail, log and done list | The detail of each item, a log and a list of removals that only grows | G | A removed item must leave a record. |
| Assignments | The written task of each worker | G (shape) | A worker needs a written scope. |
| Owner view page | A page with the board, the items and the decision forms | G (template), P | The owner answers in one place. |
| Board writer | The one writer of the board file; it takes a lock and fails closed | G, M | Two sessions must not write the board at the same time. |
| Worker table writer and tmux helpers | The one writer of the worker table; tmux helpers | G, M | The same reason as the board writer. |
| Commit helper and pre-commit hook | Commits of the state; a check for deleted IDs; the done list only grows | G | A wrong edit must not delete an item. |
| Layout and summon scripts | The view and worker windows; a pinned summon of one worker | G, M | The owner sees each worker on request. |
| Live worker table | A worker table every 30 s, and a box with the machine facts | G, M | The coordinator sees a stalled worker and a full machine. Today the table reads Claude Code's private session files and the text of the status line. |
| tmux save and restore hooks | Save the pane map and resume the workers | G, M | The same reason as the restart map. |
| tmux config | Mouse, worker names on the pane borders, save and restore plugins | P, M | It holds absolute paths in the user folder. |
| Tests | Tests with fixtures and a separate tmux server | G | The scripts change often. |
| Decision profile | The owner's principles and decision records | G (format), P (content) | A worker can predict a decision and ask less. |
| State and locks | Locks, caches and logs | M, not tracked | The scripts need a place for run data. |
| Global rules from devflow | Engineering, quality and writing rules | D | devflow installs them, not the setup. |

### 1.2 Dependencies on tools

Required: `tmux` (with TPM, resurrect, continuum), `git`, `gh`, `jq`, `python3` (stdlib only), Bash 3.2+, `glow`, Claude Code.
macOS only: `/usr/bin/lockf`, `memory_pressure`, `pmset`, `pbcopy`, `sysctl`.
Private Claude Code layout: `~/.claude/projects/<cwd>/*.jsonl` (worker activity), `~/.claude/sessions/<pid>.json` (session ids), and the text of the owner's status line (context percent).

### 1.3 Conflicts to fix before packaging

I checked each of these in the files of the setup. factory takes one answer for each.
1. **Merge rules.** In this workspace, assigned work merges when the checks pass. In factory, `factory pr merge` shows the state and merges, and the branch rules of GitHub decide what can merge (§6.1).
2. **How to stop a session.** The restart map said "press Ctrl+C twice". The coordinator rules say that Ctrl+C quits only the client, and use `kill -TERM`. factory tests the ways first (§4.11).
3. **Where workers live.** The restart map put workers in the view window. The coordinator rules put them in a separate tmux window. factory uses the worker window `workers` (§4.11). The restart map is fixed.
4. **Context budget.** Factory uses the share of the model window, not a fixed token count. New nodes have a 25 percent trigger and a 40 percent cap. On a one-million-token model, 25 percent is 250,000 tokens.
5. **Sources of session state.** Worker control uses the last-seen hook. `look` and `send` use the Claude Code session list and the end of session files (§4.6).
6. **The coordinator instructions reach every worker.** Claude Code loads every CLAUDE.md from the session folder up to the top of the file system. The coordinator instructions are in `~/work/<workspace>/CLAUDE.md`, and every worker folder is under `~/work/<workspace>`. So each worker also loads them. factory keeps the coordinator text in the coordinator folder, and the top of the factory folder holds no instruction file (§4.3).

## 2. The devflow connection

### 2.1 Ties

devflow (npm `devflow-kit`, MIT) installs commands, agents, skills, hooks and rules into `~/.claude`, and uses `.devflow/` in each project and `~/.devflow/` in HOME. In factory, devflow is one setup of the `software` recipe (§4.9). The core knows nothing of devflow.

| Tie | Where | Default in factory |
|---|---|---|
| Cycle plan → implement → code-review → resolve | Coordinator rules; worker protocol | Stage ids `plan`, `build`, `review`, `fix`. The plain setup uses plain Claude Code: plan mode, edits, a review subagent, fixes. |
| "code-review is for software; else a multi-lens audit" | Coordinator rules | Keep the rule. Each stage declares `applies_to: code | prose | any`. |
| Review and resolution summaries posted on the PR | Coordinator rules | An evidence contract: one PR comment per stage, found by a marker. The plain markers are `<!-- factory:review -->` and `<!-- factory:fix -->`. |
| One evidence comment per head | Coordinator rules | Optional. The plain setup needs CI plus the review comment. |
| `/devflow:release` | Coordinator rules | A `release` stage. The plain setup uses the repo's own release script, named in `factory.yaml`. |
| Triage words (FIX_NOW, ESCALATED, CHANGES REQUESTED) | Item detail | Neutral words `blocker`, `fix`, `defer`, `ask`, `ready`. A setup maps its words to them. |
| Agent types Code, Validate, Test | Worker protocol | Agent kinds: implementer, verifier, tester, reviewer. A setup maps them to its agent types. ("Role" now means the role of a layer, §5.) |
| State folder named `.devflow` | Coordinator rules; restart map | `.factory/`. Proof of the clash: devflow already wrote `~/work/<workspace>/.devflow/.devflow/{curation,docs,features,memory}`. |
| `--add-dir ~/work/<workspace>/.devflow` | Coordinator rules; tmux restore hook | `--add-dir <node home>/.factory`, from the config. |
| Worker name examples `devflow-*` | Coordinator rules | Keep the `<project>-<track>` form for workers; use neutral examples. |
| Default repo `dean0x/devflow` | Board writer; board render | `recipe.projects[].repo` in `factory.yaml`. A bare issue number is refused when the node has more than one project. |
| Rules in `~/.claude/rules/devflow/` (STE, read economy, quality) | Home CLAUDE.md | factory writes its own short rules into the role templates. It never writes to `~/.claude/rules/`. |
| Profile seeded from devflow `preference-profile.md` | Decision profile format | factory comes with an empty profile and its format. A setup may give a seed command. |
| devflow memory and curation hooks | Worker protocol | Resume files plus Claude Code auto-memory. No ledger by default. |
| devflow-repo rules inside the generic protocol | Worker protocol (Node 24, timeouts, standalone) | Move them to the worker addendum of the devflow setup or the devflow repo's CLAUDE.md. |
| Repo checks in the gate routine (Independent audit, ceiling diff) | Coordinator resume file | A per-project `gate.checks` list in `factory.yaml`. |

The gate-level words `full`, `standard` and `lean` are not in the setup itself. They appear only in devflow product work, so there is no tie to replace.

### 2.2 devflow as a setup of the recipe

The devflow setup is data plus prompt text in the `software` recipe (§4.9). It has no code that factory runs, except its `install` and `detect` commands, and the user must confirm those.

```yaml
# recipes/software/variants/devflow.yaml
variant: devflow
version: 1
install: npx devflow-kit init --recommended   # shown to the user; runs only after a yes
detect: devflow --version
stages:
  plan:    { run: /devflow:plan,        applies_to: any }
  build:   { run: /devflow:implement,   applies_to: any }
  review:  { run: /devflow:code-review, applies_to: code }
  fix:     { run: /devflow:resolve,     applies_to: code }
  release: { run: /devflow:release }
evidence:                 # markers for a separate review of the work
  review:  "<!-- devflow:review-summary"
  fix:     "<!-- devflow:resolution-summary"
  release: "<!-- devflow:shipped"
verdicts: { FIX_NOW: fix, ESCALATED: ask, "CHANGES REQUESTED": blocker, READY: ready }
agents: { implementer: Code, verifier: Validate, tester: Test, reviewer: Review }
state_dirs: [".devflow/", "~/.devflow/"]   # factory refuses to use these and never deletes them
worker_addendum: addendum.md               # extra worker rules for repos that use devflow
profile_seed: /devflow:dynamic-profile
proxy_presets:                             # optional; copied into `proxies` on request (§4.6)
  subswitch: { base_url: "http://127.0.0.1:4141", health: /__subswitch/health }   # port 4141 is the default of `subswitch serve`
```

`factory recipe variant devflow --project P` checks `detect`, offers `install`, and writes the setup into the project entry in `factory.yaml`. The setup is per project, so one node can mix projects with and without devflow.

The triage words `FIX_NOW`, `ESCALATED` and `CHANGES REQUESTED` are devflow ties (§2.1). They appear only in this setup file. The deny list of the tests finds them in any other template or generated file.

The dependency goes one way: factory knows devflow's public surface (commands, markers, paths). devflow never knows factory. This keeps the owner's rule "devflow stays standalone".

## 3. Scripts that save tokens

Costs are rough, per use, for the new tokens that enter the coordinator context. They come from the step counts in CLAUDE.md and the inventory. "After" assumes one call with a short verdict as output.

| Job today | Steps today | Today | Command | After |
|---|---|---|---|---|
| Plain merge check and merge (§6.1) | CI at the head, merge state, review decision, board item, merge at one head, and record | 12–18 calls, 25–60k | `factory check <pr>` then `factory pr merge <pr>` | 2 calls, 3–6k |
| Status round (§2, §3) | ListAgents, panes, worktrees, PRs and milestones per repo, board, roadmaps, message each worker, capture idle panes | 20–30 calls, 40–80k | `factory status` | 1–2 calls, 3–5k (worker replies still cost their own tokens) |
| Restart of all workers (§12) | Per worker: capture, push check, CronList, stop, respawn, rename, new assignment | ~50 calls, 60–100k | `factory reboot` | 2 calls, 3–5k |
| Worker creation (§12) | Resource check, worktree, pane, launch, wait, rename, protocol line, assignment, board, workers table, respawn map, commit | 15–20 calls, 20–30k | `factory worker new <name> --project <p> --assignment <file>` | 1 call, 1–2k |
| Board and owner-item updates (§11) | Edit JSON, render, commit, republish, label sync | 5–8 calls, 8–15k | `factory item …`, `factory request …`, `factory track …` (board writes, labels built in; the board gets each write first) | 1–2 calls, 1–3k; no render step, because the board tool shows the board |
| Read a recorded answer (§4.10) | Find the request, its options and its answer in the board files | 3–6 calls, 5–10k | `factory decide read <D-n>` shows one request and its answer. It records nothing. | 1 call, <1k |
| Worker clear, then a new task | Clear, then send text | - | `factory send ID --clear "text"` | 1 call |
| Release pre-check and post-check (§7) | Version, changelog, package contents, registry; after: registry, clean install, smoke | 6–10 calls, 10–20k | `factory release check <project>` / `factory release verify <project> <version>` | 1 call each, 2–3k |
| Issue audit and labels (§8) | List issues, classify, apply labels | 5–10 calls, 30–100k | `factory issues audit` (finds unlabeled or conflicting issues; the model classifies only those) | 1 call plus the classification of new issues only |
| Decision record and profile update (§1) | Record file, log line, principle, decision-log row, commit | 4–6 calls, 8–15k | `factory decide <D-n> <option>` records it | 1 call, 1–2k (the principle wording stays a model job) |
| Work copy cleanup (§4) | List, check tip on remote, search board and resume files, remove | 5–8 calls, 5–10k | `factory copies clean` (dry run by default) | 1 call, 1k |
| Pointer to a decision for a worker (§4.12) | Map, capture, Escape/C-u, type, Enter, verify | 4–6 calls, 4–6k | `factory send <worker> "TEXT"` | 1 call, <1k |
| CI watch (§10) | Monitor or loop on `gh pr checks`, then read | 2–4 calls, 3–8k | `factory pr watch <pr> [--head SHA] [--project P] [--retry]` (bounded watch for a background task; §4.9) | 1 call, <1k |
| Session watch | Check each session for a change | - | `factory watch [ID...]` | 1 call |
| Moving an outside session into tmux (§12) | ListAgents, session file, stop, resume, rename, protocol line | ~6 calls, ~6k | `factory worker adopt <name>` | 1 call, <1k |
| Resource check (§8) | 4 commands | 1–4 calls, 1–2k | built into `worker new`; `factory machine` | 0–1 call |
| Compact in this pane | Queue `/compact` | - | `factory send "$TMUX_PANE" --compact` | 1 call |

The merge check reads the PR and its board item. It does not check review threads, fix evidence, the impact inventory, public text or the diff stat. These still need a separate review.

The merge row measures the plain forms. `factory pr merge PR --wait` waits and merges in one call. It has no token measurement.

A job command gives a short verdict. `--json` gives structured facts. `look` lists sessions instead of giving a verdict. It shows a short answer preview by default. Give an ID and `--full` to see up to 4,000 characters of the last answer.

The board tool removes most of the render scripts of today (`render-board.py`, `render-dean.py`, the page data block). Its UI shows the board and the requests. The `artifact` connector is the one exception: factory renders the review page by script, and the page text never goes into model tokens (§4.10, FAC-M11).

## 4. CLI shape

### 4.1 Concepts

- **Node**: one session with a layer and an owner. It has an optional parent and children. A node on layer 1 or above has a factory folder. A worker (layer 0) has none: its state lives in the factory folder of its parent. The coordinator is a node on layer 1. The word *node* stays because it fits a session on any layer.
- **Factory folder**: the folder of a node on layer 1 or above. It is a repo of its own, the config repo, so a person can share it. It holds the config, the setup text, the clones of the projects and the work copies (§4.3). In code and flags it is `home` or `root` (`--home`, `FACTORY_HOME`).
- **Layer**: the level of a node, counted from the bottom. Layer 0 is the workers. The layer sets the role (§5).
- **Role**: the instructions, the commands and the reports of one layer. A role text from the recipe gives them.
- **Owner**: the person whose decisions the node carries. Each team member is the owner of their own nodes.
- **Worker**: a session (layer 0) in one work copy, or in one folder of the user. It does all the steps of the work cycle for one track of one project. The record of a worker in a folder names no project.
- **Work copy**: a separate copy of a project folder for one worker. It is under `work-copies/` in the factory folder, and the share list leaves that folder out. A command that runs in a work copy still finds its factory (§4.3).
- **Project**: a unit of work that the node manages, with its own settings and setup.
- **Recipe**: the kind of factory: role texts, work cycle, output kind and board mapping (§4.9).
- **Board**: the system that holds the work items, the requests and the decisions (§4.10). The config key is `tracker`.
- **Track**: a named stream of work with its own roadmap. A worker is not a track. A track groups work items, and the board shows one line for each track (§4.10).
- **Stage**: where a work item is on the board. It is not a step of the work cycle. `factory item move` and `factory item update` set each stage. The recipe gives the list of stages (§4.10).

Software recipe: a project is a git repo. A work copy is a git work tree of that repo. The output of a project is a pull request.

Factory words, used where they are clearer than the generic word:
- **request**: an item that waits for the owner (a decision or an action);
- **assignment**: a written task that goes down to a worker or a child node;
- **check**: a check of one piece of finished work. It says `READY` or `NOT READY`, with the reasons.

Software recipe: `factory check <pr>` checks a pull request before a merge. The release check is the check before a release, and the check after it.

`docs/glossary.md` teaches these words, with one plain sentence for each of them, and `factory help words` prints them. The same file holds the plain-words table: for each jargon term, the plain word that user text uses. The glossary shows an old word only as a "was" note. The glossary test compares the program text with `docs/glossary.md`. A test fails when a name has no entry or the entry has more than 25 words. §7.1 shows which of Dean's shop-floor words factory uses.

A factory with one project is a node with one project. A factory with many projects is a node with many. There is one code path for both.

### 4.2 Commands

**Core commands** (the same for every recipe; they speak of work items only)

```
factory init [--home DIR] [--name N] [--project PATH|URL]... [--recipe NAME] [--layer N]
             [--tracker ID] [--items X] [--decisions X] [--state-from SRC]
                                            # makes a factory, or registers a received or moved one
factory start [--home DIR] [--dry-run] [--no-continue]  # start the factory, or open it when it runs: the screen session, its windows and the coordinator (§4.11); after a machine restart it resumes each recorded worker, and sends a session that was busy or lost background work one line; works from a project folder (§4.3)
factory shutdown [--dry-run]                # list what ends, then stop every session of this factory, with each pane of its terminal session (§4.11)
factory restart <worker>                    # restart one worker, and keep its conversation (§4.11)
factory reboot [--no-continue]              # shut down the whole factory and start it again; each recorded worker resumes, and a stopped one stays stopped (§4.11)
factory refresh [--home DIR] [--dry-run | --result | --cancel]  # restart live workers, then the coordinator, at their idle prompts (§4.11)
factory status [--home DIR] [--json]        # each worker with its state, its work item and its unused state; the digest for the owner (§4.11); it writes only the report file (§5.4); the code names the unused column `IDLE` until FAC-M5b
factory status --usage [--tokenmeter PROGRAM] [--usage-data-dir DIR] [--json]  # show token use and limits from tokenmeter (§4.11, "The usage panel"); read only
factory look [ID] [--full]                  # list live sessions or show one last answer (§4.12)
factory send ID ("TEXT" | --file FILE | --file -) [--clear]   # send text or a file path (§4.12)
factory note ["text"]                      # save one note or show the last ten lines (§4.12)
factory dismiss <worker> [--yes] | --unused   # end a worker and free its work copy; its branch and a folder of the user stay (§4.11)
                                            # a dry run until --yes; work that is not pushed and an open item stop nothing
                                            # --unused lists unused workers with no open work; the code uses --idle
factory doctor [--fix]                      # check the tools, their versions, the platform, the proxy settings, the last-seen notes and the board; FAC-M11 adds the check of each board CLI: present, configured, authorized (§4.15)
factory upgrade [--dry-run]                 # update the saved state and the parts of the text files that factory writes (§4.5)
factory machine                             # the use of the processors, the memory and the disk against the limits
factory lock run [--priority] -- <command>  # run one heavy command after the other heavy runs of this user have ended; the double dash is required (§4.7)
factory help words                          # the plain description of each factory word (docs/glossary.md)

factory project add|remove|list
factory recipe show                         # the project table of the coordinator, from the config
factory tracker set <id> [--project P] [--items X] [--decisions X]   # change the board of the node, or of one project (§4.10)
factory tracker status                      # the board of each project, and the check of its decision store
factory plugin test <package>               # run the contract suite of the board against a board plugin (§4.15, FAC-M11)
factory track add|list|update|remove ...    # the tracks of the roadmap, kept on the local board (§4.10)
factory state remote <url|path> | push | pull   # set the private backup place of the saved state, and copy the state to it or from it (§4.3, FAC-M3)
factory state repair [--undo]               # list the uncommitted changes of the board files; --undo restores them from the last state commit and keeps a copy (§4.10)

factory worker new <id> (--project P [--copy PATH] | --in FOLDER) [--assignment FILE]
factory worker list [--json] [--follow]     # the live workers table: pane, state, context percent and PREPARE or MAX mark (§4.6); --follow keeps the table live, with the columns of the live board (§4.11, FAC-M5b)
factory worker mark <worker> parked|on-hold|none   # set the hold word of a worker, Parked or On hold, or clear it (§4.11, FAC-M5b)
factory send ID --clear "text"               # clear the session, then send the text
factory send ID --compact                    # send a compact to an idle session
factory worker stop <worker>                # end the program of the pane with TERM, and close the pane (§4.6, §4.11)
factory worker resume <worker>              # start a stopped worker again, with its own earlier conversation (§4.6)
factory worker summon <worker> [--for 15m]  # show the pane of the worker in the slot of the window view; the board comes back after the time (§4.6, §4.11)
factory watch [ID...]                         # wait for a session change in the background
factory layout                              # make the window workers if it is missing, tile it, and put the board back in the slot (§4.6, §4.11)

factory item add|update|move|rank|close|list|record|unassign|note|doc ...   # local work items; list filters by track, epic and parent (§4.10)
factory epic add|update|list|remove ...     # optional epic records on the local board (§4.10)
factory request add|list|close|log|doc|update|rank ...   # items that wait for the owner; add --option KEY=TEXT... asks a decision, as a decision item in the decision store; close ends one with no answer, or with a decision; --made-by NAME stores who made it; log writes a decision that no request asked for; doc links a doc to an open request; update corrects an open request; rank changes the order (§4.10)
factory decide read <D-n> [--json] [--home DIR]   # show one request of the local board and its answer; it records nothing (§4.10)
factory decide <D-n> <option> [--made-by NAME] [--note T] [--since TIME]   # record the answer to an open request on the local board; the decision log and the profile keep it (§4.10)
factory item estimate <id>                  # the token range of one work item, as the token meter package estimates it; NO BASIS when the package has no basis (§4.11, FAC-M5b)

factory node tree | children | add-child | remove-child | send ID --file FILE   # send puts a task file in the inbox of a child node (§4.12, §5.5)
factory send "$TMUX_PANE" --compact            # queue a compact in this pane
factory adopt <path> [--dry-run]            # bring the setup of today into a node (§8)
factory hook <event> | statusline           # Claude Code calls it; not for people (§4.6)
```

Engineering note: `start` attaches to the tmux session when it runs, and `restart` resumes the worker with its session id. `doctor` checks the hooks that write the last-seen notes. `upgrade` migrates the state and updates the managed blocks and the template files. `machine` reads CPU, memory, disk and load. `state remote` sets the private git remote of the state folder. `send` can type `/clear` or `/compact` through `src/comms/` (§4.12). `decide read <D-n>` shows one request on the local board, and records nothing. `decide <D-n> <option>` records the answer on the local board. `watch` reads live sessions. `request add --option KEY=TEXT` asks a decision. `plugin test` runs the contract suite of the board against a board plugin (§4.15). `track` keeps the tracks on the board, and `worker mark` sets the hold word of a worker (§4.11). `--json` prints JSON, `--dry-run` changes nothing, and `--state-from` takes the work state from another machine (§4.3).

**Software recipe commands** (the commands that the `software` recipe adds)

```
factory init --variant plain|devflow        # the setup of a project (the key `variant` stays until FAC-M6, §2.2); all other `init` forms are in the core table
factory recipe variant <plain|devflow> [--project P]   # change the setup of one project (§2.2)
factory check <pr> [--head SHA] [--project P] [--home DIR]   # readiness at one head (§4.9)
factory pr merge PR [--wait [--retry]] [--repo OWNER/NAME] [--head SHA] [--admin] [--project P] [--home DIR]   # merge one head (§6.1)
factory pr watch <pr> [--head SHA] [--project P] [--home DIR] [--retry]   # the checks of one PR at one head; retry jobs with no runner (§4.9)
factory issues audit [--project P]
factory release check|verify <project> [<version>]   # the release check before a release, and the check after it
factory copies list | status | sync <pr|branch> | clean [--apply]   # git across work copies
```

A recipe adds its commands to the command table through the hook `commands` of its entry (§4.9, §4.14). The software recipe adds `check` as a top-level command and `pr` with the subcommands `watch` and `merge`. Another recipe can add its own check and output commands. The core commands stay the same for every recipe, and a docs check fails when a core part of the design or of the glossary holds a word of the software recipe. §7.1 maps Dean's shop-floor words to the words of factory.

The lifecycle verbs of the core table:
- `start` starts the factory. After a machine restart it resumes the recorded workers. A worker that was stopped with `worker stop` stays stopped. A session that was busy or lost background work gets one line (§4.11).
- `shutdown` stops every session of this factory. Each other pane of its terminal session ends too. It lists what ends before the first stop, and `--dry-run` only lists.
- `restart <worker>` restarts one worker with its session id.
- `reboot` shuts down the whole factory and starts it again. Each recorded worker resumes, and a stopped one stays stopped.
- `refresh` restarts the live workers, then the coordinator. It waits for each session to return to its prompt.
- `status` lists each worker with its state, its work item and its unused state. It writes only the report file (§5.4).
- `dismiss <worker>` and `dismiss --idle` end a worker and free its work copy. A folder of the user (`worker new --in`) stays, and `--idle` does not list its worker. `--idle` lists the idle workers that have no open work first, and the owner picks. `dismiss <worker>` is a dry run until `--yes`. The branch of the worker always stays.

§4.11 defines "unused", "pushed" and "free", the stop scope, the recovery after a machine restart and the worker states of the live board. The names `--unused`, `UNUSED`, `limits.unused_after` and the words of the live board are the target of FAC-M5b. Until then the code has `--idle`, `IDLE`, `limits.idle_after` and the old state words.

Global flags: `--home PATH`, `--json`, `--quiet`, `--no-color`. In `--json` output, a string value is as it is stored. A command finds the factory folder in this order: `--home`; else `FACTORY_HOME`, which factory sets in every session that it starts; else a walk up from the current folder to `factory.yaml`; else the factory list, which matches the current folder to a project path, to the git folder of a project, or to the repo that a project is a clone of (§4.3).
The default output of a job command in §3 has at most 20 lines, with the verdict first. The default `look` list has at most 20 lines of session data and has no verdict. `send` gives one answer line. See `docs/token-budget.md` for output sizes.
Exit codes: `0` success, `1` failure, `2` usage error, `3` "not ready" (a check verdict, or a session that does not run or belongs to another factory folder). A check verdict is not an error, so scripts can tell them apart.

**Exit codes and the stderr line of `lock run`.** The exit codes of `lock run` come from the inner command and from the factory program.
- The exit code of the inner command passes through. A death by signal gives 128 plus the signal number.
- The factory program uses `1` for NOT STARTED and NOT FOUND, and `2` for USAGE.
- It uses `3` for PRIORITY HELD.
- A stop of the wait by INT, TERM or HUP gives 128 plus the signal number, with the word STOPPED.
- The exit codes of the inner command and of the factory program overlap. The inner command can exit with `3`.
- Each outcome that factory decides writes one line on stderr. The line starts with `error: factory lock run:` and holds one fixed word: USAGE, NOT STARTED, NOT FOUND, PRIORITY HELD or STOPPED. A usage error of the flag parser has the same line form.
- This line can come after the wait line or after output of the inner command, so it is not always the first line. The inner command shares stderr and can print a line of the same form. The line is a factory outcome only when the inner command did not print it.
- stdout holds only the output of the inner command. `lock run --json` exits with `2` and writes nothing to stdout.

### 4.3 Factory folder layout

> **Receiving a factory.** You get the config repo of a factory from another person, or from another machine of yours.
> You need the `factory` program first. Install it with `npm install --global @dean0x/factory`. See `docs/quick-start.md`.
> 1. Clone the config repo into a new folder: `git clone <url> <folder>`.
> 2. In a terminal window, run `factory init` in that folder. `init` clones each project and registers the factory on this machine.
> 3. `init` asks no question. Your name comes from Git and your GitHub login from `gh`. To set another value, use `--owner-name` and `--owner-github`.
> 4. Run `factory start`.

The factory folder is a git repo of its own, the config repo. It holds the config of the factory and every file that a person needs to make the same factory on another machine. The clones of the projects, the coordinator folder and the work copies are inside it. It has no instruction file at its top.

Factory commands always use the repository of their own folder.

```
~/work/acme/                        # the factory folder: a git repo, the config repo
  factory.yaml                      # shared config; tracked (§4.4)
  factory.local.yaml                # personal and one-machine config; ignored; mode 600
  .gitignore                        # the share list; tracked
  setup/
    coordinator.md                  # tracked: the coordinator text of the owner
    roles/worker.md                 # tracked: the worker role text of the owner
  coordinator/
    CLAUDE.md                       # generated on each machine; ignored; the coordinator runs here
  web/  api/                        # clones of the project repos; ignored
  work-copies/
    web/web-search/                 # a work copy for one worker; ignored
  .factory/                         # private state repo; ignored.
    node.json                       # the factory marker: schema_version, created_with, versions of blocks and template files
    roles/worker.md                 # a copy of the worker role text for people; rendered on each machine from the package and from setup/roles/worker.md; no session and no hook reads it; every node from layer 1 up has it
    decision-log.json               # one row for each settled request: an answer from `factory decide` or `factory request close --decision`, a decision that `request log` wrote, or a close with no answer; the key `given_by` holds a name when the caller gave one
    board.json  waiting.json        # the items, the tracks and the open requests; the local files of the board (§4.10)
    decision-profile/               # format, index, principles, decisions
    roadmaps/  orders/  resume/
    workers/<id>/worker.json        # worker record: work copy and branch for a project, or a folder of the user; ignored
    workers/<id>/last-session       # the id of the newest session of the worker, written by its hook (§4.6); ignored
    workers/<id>/stopped            # the stop mark: `worker stop` writes it; `restart`, `worker new`, `worker resume` or `dismiss` removes it (§4.6); ignored
    workers/<id>/inbox/             # the assignment folder of each worker: assignment files and resume notes; ignored (§4.12)
    reviews/                        # the review results, and the files of each dismissed worker; mode 700, made by `factory start`; ignored by the state repo (§4.11)
    inbox/                          # task files from the parent node, written by `factory node send` of the parent; ignored by the state repo (§4.12, §5.5)
    outbox/report.json              # the report of this node for its parent node, written by `factory status` (mode 600, in a folder of mode 700); fresh only after it runs; ignored by the state repo (§5.4)
    merge/                          # the merge bases; mode 700; ignored by the state repo (§4.5)
    state/coordinator-last-session  # the id of the newest session of the coordinator, written by its hook (§4.6); ignored with state/
    state/background/<id>.json      # the counts of the background work of one session, written by its hook (§4.6); ignored with state/
    state/recovery-run.json         # the record of the last recovery, written by `start` and `reboot` (§4.11); ignored with state/
    state/  locks/                  # ignored: last-seen files, background counts, board cache, pane map, locks; locks/state.lock covers saves in the installed state repo (§6)
    .gitignore                      # ignores state/, locks/, backups/, workers/, inbox/, outbox/, reviews/ and merge/
```

Why this layout: Claude Code loads every instruction file from the session folder up to the top of the file system. A worker runs in a work copy, or in a folder of the user (§4.6). The coordinator text is in `coordinator/`, and that folder is not above a work copy. The top of the factory folder holds no instruction file. So a worker loads the project instructions and the worker role text, and never the coordinator text. The coordinator reads the projects through `--add-dir`.

A person can run more than one factory on one machine, each in its own folder. A person can run one factory on more than one machine, from the same config repo. Nothing stops a second machine. FAC-M8 allows use from several machines at once.

The `.gitignore` is the share list. It ignores everything, and it allows `.gitignore`, `factory.yaml` and `setup/`. factory writes its part of the file between two marker lines. A person can add lines outside that part, and `upgrade` keeps them. The coordinator folder is not tracked: each machine renders `coordinator/CLAUDE.md` from the package and from `setup/coordinator.md`. In the same way, each machine renders `.factory/roles/worker.md` from the package and from `setup/roles/worker.md`. So the rendered text can hold values of each machine. The two files in `setup/` are the text that a person changes and shares. The code PR builds both files, in the same step (roadmap, Point 2).

The coordinator writes in the coordinator folder, in the state folder and in the clones. It does not edit the config. The launch adds `--add-dir` for the state folder and for each project, and not for the top of the factory folder. A project path is one folder name. It never names the top of the factory folder, and it never names a reserved folder. The reserved names are `coordinator`, `work-copies`, `setup`, `factory.yaml`, `factory.local.yaml`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and `GEMINI.md`, in any letter case. A name with a leading dot is also not allowed.

`factory init`:
- Inside a project work tree, with no `--home`: it makes a new factory folder next to the project folder (`../<repo>-factory`). It clones the repo into `<factory folder>/<repo>` from its origin, and it warns that the old folder keeps the work that is not pushed. With no origin, it clones from the local folder, keeps the local source in `sources` of the local file, and warns that the factory cannot be shared with this repo. It asks no question and prints what it made.
- In a folder that is not a git work tree and holds git repos one level down (a workspace folder), with no `--home`: it makes `./<folder>-factory`, next to those repos. It lists each repo as a project, and it clones each one into the new folder. When two folders are work trees of one repo, it lists the repo once and names the extra folder as skipped.
- In an empty folder, or with `--home DIR`: that folder becomes the factory folder.
- It makes the folder a git repo and commits only the allowed files. It writes `factory.yaml` and `factory.local.yaml` (mode 600), writes `setup/coordinator.md` and `setup/roles/worker.md`, each with a short comment when the file is absent, renders `coordinator/CLAUDE.md` and `.factory/roles/worker.md`, and registers the factory in the factory list. A child node folder sits in its own folder, never inside the folder of its parent.
- `--project URL` clones the repo into the factory folder: `<factory folder>/<repo name>`. The repo name is the last part of the URL, without `.git`. It must be one folder name that is not reserved. The clone runs `git clone` with an argument list and `--` before the URL, never through a shell, and with no submodule recursion. It refuses a target that exists and is not a clone of the same URL (error, exit 1). `init` makes every check that needs no cloned project, and counts all projects, before the first clone. If the folder step fails, `init` removes the clones it made. If it already installed `.factory/`, it keeps the factory folder and moves the state to `.factory.kept-<n>/state`. It deletes nothing in the state folder. If the move fails, the message tells you how to move `.factory/` before another run.
- A clone URL is `https`, `ssh` (also the scp form) or `file`. `init` writes the URL into `factory.yaml` with no user part and no password. An SSH URL keeps its user name.
- A project with no shareable URL (no origin, a `file` URL, or a local path that the user types) works on this machine. `factory.yaml` never holds a local path or a `file` URL that `init` writes. `init` warns that the factory cannot be shared with that repo, and names the fix: add an origin and set `url`.
- `--tracker`, `--items` and `--decisions` choose the board at setup (§4.10). With no flag, the board is `local`.
- The hook settings of the coordinator (§4.6): on a new, a received and a registered factory, `init` makes sure that `coordinator/.claude/settings.local.json` holds the hook for each event, the status line wrapper and the idle compaction value. Its checks and its stops come before the first write, like every other check of `init`. The write comes after the last write of the factory, because the coordinator folder exists then. `init` prints the exact change and the file, and asks no question. When the entries are in place, it writes nothing.
- `--state-from SRC` clones a state repo (a git URL or a path) into `.factory/` instead of an empty one, and runs `doctor`. This is how a second machine gets the work state (FAC-M3).
- If a step fails, or if `init` cannot write the factory list, it exits 1. Before `.factory/` is in place, it removes only what this run made. After that, it keeps the state folder under a new name (see `--project` above) and removes the other items that this run made. A file that changed after the write stays, and the message names it. A second `init` in the same folder then works, unless the move failed. A file or folder that was there before the run stays as it was.
- `factory start` then starts the session. The user never has to know the folder.

**How a command finds the factory folder.** The order is: `--home`; else `FACTORY_HOME`, which factory sets in every session that it starts; else a walk up from the current folder to `factory.yaml` (at most 64 levels). When `FACTORY_HOME` is set and the deepest folder of the factory list that holds the current folder is another folder, the command stops with exit 1 and names both folders and the `--home` remedy. A hook uses `FACTORY_HOME` with no walk. The projects are inside the factory folder, so the walk finds it from a clone, from the coordinator folder and from a work copy. Work copies of workers live in one fixed folder under the factory folder, `work-copies/`, and the share list leaves it out. A work copy that sits outside the factory folder has no `factory.yaml` above it. For that case FAC-M4 adds a fallback, after the factory list finds no project folder that holds the current folder: the lookup asks git for the common git folder of the current folder (one `git rev-parse --git-common-dir` call). When that folder is the `.git` folder of a project that an entry of the factory list names, the folder of that entry is the factory folder. This holds for a separate git work tree of a listed project, outside the factory folder. If no listed project has that git folder, the lookup compares the repo with the clones of the factory list (at most 100 reads and 5 seconds). A clone fits if both origins name the same repo (the protocol, the default port and the end `.git` do not count), or if its origin is the path of the repo. `init` clones each project, so this finds the factory from the folder that the project came from. The command then names the factory in one line on standard error, before it acts. Two factories that fit are exit 2, and so is one that fits when a clone of another factory cannot be read. This holds also for a command that can work with no factory, because it could merge with the wrong method or type into the wrong session. If none fits, the command gives exit 2, and the hint names up to three factory folders. A folder that holds `factory.yaml` is a factory folder, also if the factory list does not hold it. `init` and `upgrade` put the folder in the factory list. For a clone that holds its own `factory.yaml`, the nearest file counts: name the factory with `--home`.

The factory list is a per-user file: `$XDG_STATE_HOME/factory/homes.json`, or `~/.local/state/factory/homes.json` when the variable is not set. It is outside `~/.claude`. A new folder has mode 700 and a new file has mode 600. Each entry holds the folder path, the node id and the absolute path of each project. A folder that no longer exists is ignored, and `doctor` warns. A work copy does not enter the factory list. Several factories on one machine each have their own entry, and each resolves its own folder.

The same folder holds two more per-user files for the heavy-test lock: `heavy-test.lock` and `heavy-test.priority` (§4.7). New files have mode 600. No config value sets a path. Only `XDG_STATE_HOME` and `HOME` set the folder. When neither names a folder, the command exits with code 1 and runs nothing.

**The instruction-file rule.** Claude Code loads `CLAUDE.md` and `CLAUDE.local.md` from the session folder and from every folder above it (the memory page of the Claude Code documentation, https://code.claude.com/docs/en/memory). So factory writes no such file at the top of the factory folder. A tracked instruction file or Claude Code settings file goes to every receiver of the factory, so the check `root-repo` of `doctor` gives a warning for it. The list of the file names is in `src/names.ts`: it also holds the names of other common agents, because a person may start another agent in the same folder.

#### Share a factory

A factory can travel from one machine or person to another through git.

- **What travels in git.** `factory.yaml` (the node, the board config, the recipe name and the projects, `session`, `limits`) and the `setup/` folder (the coordinator text `setup/coordinator.md` and the worker role text `setup/roles/worker.md` now; more setup files in FAC-M6).
- **What does not travel.** `factory.local.yaml` (personal values, credentials and values of one machine), `coordinator/` (each machine renders it from the package and from `setup/coordinator.md`), `.factory/roles/worker.md` (each machine renders it from the package and from `setup/roles/worker.md`), the clones and the work copies (each machine clones them), and the work state in `.factory/` (items, decisions, workers) until FAC-M3 moves it with `init --state-from`.
- **The one command.** Clone the config repo, then run `factory init` in it. `init` clones each repo and registers the factory on this machine. It asks no question: your name comes from Git and your GitHub login from `gh`, or from `--owner-name` and `--owner-github`. Then `factory start` works. Until FAC-M10, a developer with read access installs the `factory` program from a private early-access tag, so the one command needs a machine that already has the program.
- **Publish the config repo.** Add a remote to the factory folder and push: `git remote add origin <url>`, then `git push -u origin main`. Only the files of the share list go out.
- **A project with no origin.** A project with no origin, or with a local source that the user types, works on this machine, but the factory cannot be shared with it. Its local source stays in `factory.local.yaml` (key `sources`), never in `factory.yaml`. `init` says so.
- **A received project with no shareable URL.** On a received factory, `init` clones a project with a `file` URL only when its source is on this machine. It skips each other project that has no shareable `url`, warns, and names the folder to fill. This is a warning, so the command goes on, and `start --dry-run` still exits 0. `start` warns about the missing folder and adds no `--add-dir` for it.
- **The checks of a received or moved factory.** `init` checks the tracked paths and the ignore rules, shows its findings as warnings, and registers the folder. The findings are: a tracked private file, a tracked path in a clone folder, a tracked instruction or settings file, a line that the `.gitignore` lacks, and a folder with no git repo. A state folder in a received factory is an error (exit 1), because `init` never replaces the history of a node.
- **The setup text.** The setup text is `setup/coordinator.md` and `setup/roles/worker.md`. `init`, `start` and `upgrade` put it in its block. An absent or empty file removes its block, unless somebody edited the block. A file that is larger than 65536 bytes, that is not UTF-8 text, or that holds a marker line of a managed block is an error (exit 1), and the command changes nothing.
- **Your own coordinator text.** Write it in `setup/coordinator.md`, not in `coordinator/CLAUDE.md`. `init`, `start` and `upgrade` render the first file into the second. A hand edit inside the `setup` block does not stay: `doctor` warns and names the setup file, and `upgrade` puts back the text of the setup file and keeps the edited text in a backup file.
- **Your own worker text.** Write it in `setup/roles/worker.md`, not in `.factory/roles/worker.md`. `init`, `start` and `upgrade` render the first file into the second. The rendered file is a copy for people. A worker session gets its role text from the hook of §4.6, which reads the package and `setup/roles/worker.md` and never reads the rendered file. The hook prints the text for the event `SessionStart` of a worker session only. So an edit of `.factory/roles/worker.md` never reaches a worker, and an edit of `setup/roles/worker.md` reaches a worker at its next start, clear or compact. If the file has a fault, the worker gets the package text and one line that names the fault. `upgrade` and `start` warn when the role text is above the cap, with the size, the cap and the room that the setup text has.

#### Errors and warnings

Factory gets in the way as little as possible. Each check is in one of three classes:
- **An error (exit 1, or exit 2 for a usage error).** The command cannot do its job, for example on a platform that factory does not support.
- **Not ready (exit 3).** The command needs something that is not there now, for example a tmux session that runs.
- **A warning (exit 0).** Every other check warns. The command goes on.

The table lists the errors and the warnings with the command that fixes each one. The first column says the kind of each row. A command that stops names the same remedy command in the table and in its own section; a section that defines a stop points to this table.

| Case | When | Remedy command |
|---|---|---|
| Error (exit 1): a tool is missing (`tmux`, `git`, `claude`, or the board tool such as `gh`) | Any new machine. `doctor` names each missing tool (§4.7). | Install the tool, then run `factory doctor`. |
| Error (exit 1): native Windows | Any command (§4.7) | Use WSL, then run `factory <command>` there. The command is the one that you typed, or `factory help` when the line names no command. |
| Warning (exit 0): Factory cannot complete the folder step | `init` of your own factory or a new `start` has no terminal, or the step fails. | Run `claude` once in the factory folder and answer yes there if you trust the folder. Claude Code can still ask for other folders (§4.6). |
| Notice: Claude Code asks its own login question | The first `start`. Factory does not answer. | Run `claude` in the factory folder and answer the login question. Then run `factory start`. |
| Notice (exit 0): Claude Code can show a folder question | `worker new`. Factory does not answer. The output names the pane. | The owner can answer in the pane. Then run `factory watch %PANE`. The folder step above is for the factory folder only, so this question can still come. The output also names where to run the agent once by hand: the project clone and the factory folder, or the folder of the user. |
| Error (exit 1): a clone of a project fails, for example with no access | `init` on a received factory. `init` removes only what this run made. A new clone stays if `init` cannot confirm that it did not change. It also stays if a remote tag points to a commit on no remote branch. The message names each clone that stays. | Get access to the repo or fix its `url` in `factory.yaml`, then run `factory init` again in the factory folder. |
| Usage error (exit 2): a project folder or work tree path whose name holds a control character. The command writes nothing. | `init` | Rename the folder, or name another folder. Then run `factory init` again. |
| Usage error (exit 2): a project folder name that is reserved | `init`, `project add` | Use one folder name that is not reserved. Then run the command again. |
| Warning (exit 0): Git tracks a local file, a state path or a path under `coordinator/`, or Git does not ignore a private file | `init`, `start` and each launch. `doctor` fails the check `root-repo`. `start` adds the missing lines of the share list. | Stop tracking the path (`git rm --cached <path>`), commit, then run `factory doctor`. |
| Warning (exit 0): the list of tracked files is over its cap, or git can not give the list in full. The check reads the first part of the list. | `init`, `start`, `doctor` | Stop tracking the files that the factory folder does not need (`git rm --cached <path>`), commit, then run `factory doctor`. |
| Error (exit 1): the role text of a worker fails a check: a setup file that is not plain UTF-8 text, that is too large or that holds a marker line, or a text above the cap | `worker new` (before the work copy exists), `worker resume` (before a pane starts), `restart` and `reboot` (after the worker stops and before its pane starts). `doctor` fails the check `role-delivery`. | The remedy line names the fix and the command to run again. |
| Not ready (exit 3): the hook settings of a session lack the hook of factory for an event | `refresh`. `doctor` warns for a work copy that lacks the hook of any event, and names the events. | `factory upgrade`, then `factory restart ID` for a worker or `factory reboot` for the coordinator. |
| Notice (exit 0): `disableAllHooks` is `true` in the settings of a work copy or of a folder of the user, so the worker gets no role text and its state is not known | Each start of a worker | Remove the setting from the file that the message names. When the worker waits at its prompt, end its pane. Then run `factory worker resume ID`. |
| Error (exit 1): a managed block of `coordinator/CLAUDE.md` or of the worker file can not be read, for example because a marker line is missing | `start` | Correct the marker lines as the message directs, then run `factory doctor`. |
| Warning (exit 0): a proxy does not answer, so the session starts without it. It is an error (exit 1) when the config sets `on_fail: stop` for the proxy. | Before each start of a session; `doctor`; `status` (§4.6) | Start the proxy, or set `proxy: none` for the worker. |
| Not ready (exit 3): the tmux session of that name belongs to another factory folder | `start`, `shutdown`, `restart`, `reboot` (§4.11) | Run `factory shutdown` in the factory folder that owns the session, or end that session by hand. Then run `factory <command>` again, with the command that stopped. |
| Error (exit 1): a session did not come back, or a recorded worker has no usable id. Not ready (exit 3): each of these sessions waits at a question or a dialog | `start` with no attach, `reboot` (§4.11) | Follow the warning of each session, or answer in the pane that it names. `factory status` names the sessions that are still open. |
| Error (exit 1): another recovery of this factory is at work, so nothing starts | `start` for a session that does not run, `reboot` (§4.11) | Wait until it ends, then run the command again. |
| Error (exit 1): `dismiss` of a work copy with changed or untracked files or with a detached HEAD that no branch holds (`STUCK:`) | `dismiss`, `dismiss --idle` (§4.11) | Commit the changed files, or delete them. Put the commit on a branch. Then run `factory dismiss <worker>` again. |
| Error (exit 1): the work copy path does not name the root of a Git work tree | `dismiss`, `dismiss --idle` (§4.11) | Move the folder to keep its files. Then run `factory dismiss <worker>` again. |
| Error (exit 1): the path of a folder of the user is not a folder | `worker new --in`, `worker resume`, `restart`, `reboot` (§4.6) | Restore the folder, then run the command again. |


| Error (exit 1): the decision store is public | `init`, `tracker set` (§4.10). `doctor` fails on it. | `factory tracker set <id> --decisions <private repo>`, then `factory tracker status`. |
| Error (exit 1): the package of a board plugin is not installed. Factory loads no code. | `tracker set`, `doctor` and every command that uses the board (§4.15, FAC-M11) | `npm install -g <package>`, then run `factory doctor`. The plugin runs inside factory with your rights (§4.15). |
| Error (exit 1): the real path of a board plugin is outside the folder that `npm root -g` prints, or the package name is not a valid npm package name. Factory loads no code. | `tracker set`, `doctor` and every command that uses the board (§4.15, FAC-M11) | Check the name in `factory.local.yaml`. Install the package in the global npm folder with `npm install -g <package>`. The plugin runs inside factory with your rights (§4.15). Then run `factory doctor`. |
| Error (exit 1): a board plugin speaks another major version of the contract `factory.board-connector/v1`, or returns a result that fails the schema check. The command writes nothing. | Every command that uses the board. `plugin test` reports it. | Install a version of the plugin that speaks `factory.board-connector/v1`, then run `factory plugin test <package>`. |
| Error (exit 1): a board plugin has a reserved name. The reserved names are `local`, `artifact` and `github`. Factory loads no code. | `tracker set`, `doctor` and every command that uses the board (§4.15, FAC-M11) | Install a plugin with another name, then run `factory tracker set plugin:<package>`. |
| Error (exit 1): `factory.yaml` names a board plugin as the kind of the board. The shared file takes only `local`, `artifact` or `github`. Factory loads nothing. | Every command that loads the config. `doctor` reports it. | Remove the plugin kind from `factory.yaml`, then run `factory tracker set plugin:<package>`. It writes `factory.local.yaml` (§4.4). |
| Error (exit 1): a write to the board fails, because the board does not answer or refuses the write. The cache stays as it was, and the write is not kept for later. | `item`, `request` and `track` commands that write (§4.10) | Run `factory doctor`, fix the cause that it names, then run the command again. |
| Error (exit 1): a write to the board gets no answer before the time cap. The result is "unknown": the board may hold the write. The cache stays as it was. | `item`, `request` and `track` commands that write (§4.10) | Check the result on the board. If the change is absent, run the command again. |
| Warning (exit 0): the CLI of a board is not configured, is not authorized, or lacks a scope that the plugin declares. The line names the check and the scope, and never prints output of the CLI. | `doctor` (FAC-M11, §4.15) | Configure or authorize the CLI with its own login command, or give the scope that the line names. Then run `factory doctor`. |
| Warning (exit 0): a read of the board passes the time cap, the output byte cap or the result cap. The result is "unknown", and the line names the cap. | the refresh of the cache, `tracker status`, `doctor` (§4.10) | Run the command again. If the line repeats, run `factory tracker status` to see which board it is. |
| Warning (exit 0): an item, a track or a note in the cache differs from the board (drift). The output names each item id up to the cap, and then says "more than <cap>". | The planned board watcher, the refresh of the cache, `tracker status`, `doctor` (§4.10) | Read the item, track or note on the board. Use the value from the board. |
| Warning (exit 0): a decision record on the board differs from the decision log of the node. The refresh never changes the log. | the refresh of the cache, `tracker status`, `doctor` (§4.10) | Run `factory decide read <D-n>` to see the recorded answer. To change the decision, add a new request that names the old id, and answer it with `factory decide <new id> <option>`. |
| Warning (exit 0): a board plugin does not list an operation in its `describe` result (for example `note`). The cache keeps the change with a mark. | The command that needs the operation. `tracker status` shows one line for it. | Use a plugin that supports the operation, or keep the mark on purpose. |
| Error (exit 1): the `artifact` board has no confirmation on this node that the page is private. Factory prints no `PUBLISH:` line. | Every command that changes the page (§4.10, FAC-M11) | Run `factory tracker set artifact` in a terminal window, and answer the question. |
| Warning (exit 0): the page of the `artifact` board is private only by the answer of the owner. Factory cannot check it, so it prints "page privacy not checked" and never passes the check. | `doctor` (FAC-M11) | Check in the settings of the page tool that the page is private, or keep the warning on purpose. |
| Usage error (exit 2): `tracker set artifact` with no terminal window | `tracker set` | Run `factory tracker set artifact` in a terminal window. |
| Usage error (exit 2): a doc path that is not a file, a doc folder that is not set or is missing, or a name with two sources | `item doc`, `request doc` (§4.10) | Use a plain factory path, an unambiguous path into a doc folder, or a web address. |
| Error (exit 1): the request is open, or the board files can not be read | `decide read` (§4.10) | Answer the request with `factory decide <D-n> <option>`, or run `factory doctor`. |
| Usage error (exit 2): no id, a bad id, an unknown id, an extra argument or a flag of the answer form such as `--note`. | `decide read` (§4.10) | Run `factory decide read <D-n>` with one valid request id. |
| Warning (exit 0): a tracked instruction file, a tracked Claude Code settings file, or a tracked path in a clone folder or in `work-copies/` | `doctor`, `init`; `start` prints it | Stop tracking the file (`git rm --cached <path>`), or keep it on purpose. |
| Warning (exit 0): a project with no shareable URL (no origin, a `file` URL or a bare local path) | `init` | Add an origin to the repo and set `url` for the project in `factory.yaml`. |
| Error (exit 1): Git reports a filter, an unfinished merge or a conflict on a path of the save. | State saves | Remove the filter attribute or finish the merge as the message directs. |
| Error (exit 1): Git itself refuses the state folder. The message gives the error of Git. | State saves and the marker repair at `init`. `doctor` warns. | Check the folder with `git -C .factory status`. Then run the command again. |
| Error (exit 1): another writer holds the state lock `.factory/locks/state.lock` for the whole wait (20 tries, 250 ms apart). The message names the lock file. | `upgrade`, the board commands, `dismiss` (the second check and the removal) and other saves in the installed state repo | Wait until the other `factory` command ends, then run the command again. The next writer takes over a lock file that is older than 300 seconds. |
| Warning (exit 0): `board.json`, `waiting.json` or `decision-log.json` is at 80 percent of the size cap of 1048576 bytes, or above it. The message names each file. | `doctor` (the check `board-size`) | Close items you do not need and shorten long texts, then run `factory doctor`. An archive file for the board comes in FAC-M5b. |
| Error (exit 1): the new text of a board file would be larger than the size cap of 1048576 bytes, or a board file is larger than the cap when a command reads it. The message names the file and the cap. A write changes no file. | `item`, `track` and `request` (writes); every command that reads the board | Shorten the text of the file, or restore a smaller version of it from an earlier commit of `.factory/`. Then run the command again. |
| Error (exit 1): `board.json`, `waiting.json` or `decision-log.json` is not valid UTF-8, is not valid JSON of the right shape, or holds a repeated item id or request number. The message names the file, and the id when there is one. A write changes no file. | Every command that reads the board files | Restore the file from the last good commit of `.factory/` (`git -C .factory restore --source=<commit> --staged --worktree -- <file>`), then run the command again. |
| Error (exit 1): `board.json` still has the old queue key `queue`. | Every command that reads the board | `factory upgrade` |
| Warning (exit 0): the tracker kind is not `local`. The commands use the local board files, and hosted boards come in FAC-M3. | `doctor` | Set the tracker kind to `local` in `factory.yaml`. |

**Caps.** Each cap in these checks is a named number in the code (`src/names.ts`). The scan of the tracked text files (for `file` URLs and paths of a user folder) stops at its cap of files and at its cap of bytes for each file, and it names what it did not scan. The time cap, the output byte cap and the result cap of a board call are named numbers in `src/names.ts` too. A call past one of them has the result "unknown", never "no answer". The drift check has a cap as well. Past it, the output says "more than <cap>" (§4.15, FAC-M11).

#### Work state on a second machine

`.factory/` is a git repo. The owner can name a private remote for it: `factory state remote <url|path>` (FAC-M3) records it. `factory state push` pushes. `factory state pull` merges by fast-forward only, and reports a dirty state repo without changing it. `doctor` fails when the remote is a public GitHub repo, and warns when it cannot check the remote. The remote holds the profile, the roadmaps, the decision log and the items of the `local` board. It holds no secret. Until FAC-M3, the work state stays on its machine.

The CLI code, templates, recipes and scripts live in the installed package, never in the factory folder. An upgrade of the package does not touch state (an idea from firstmate's code-root and home split).

### 4.4 Config: a shared file and a local file

The factory folder holds two config files. `factory.yaml` is shared: git tracks it, and it travels to every machine. `factory.local.yaml` is local: git ignores it, it has mode 600, and it holds only what is personal, a credential, or true for one machine. Each file has its own `schema` key and its own version. Schema 2 splits the core keys from the recipe keys. The core parses everything except `recipe`. The recipe parses its own block with its own schema.

The shared file, `factory.yaml`:

```yaml
schema: 2
node:
  id: acme                   # unique among siblings; also the tmux session name
  layer: 1                   # set by factory; the role comes from the layer (§5)
session:
  permission_mode: auto      # no effect: each session starts in auto mode (§6)
  agent: claude              # the agent program of every session; one plain name (§4.6)
  effort: high
  model: default
  idle_compaction: false     # keep the full context after a long wait (§4.6)
limits:
  memory_free_min_pct: 20
  disk_free_min_gb: 20
  load_max: cpu_count        # adapts to each machine
  context_prepare_pct: 25
  context_max_pct: 40
  idle_after: 2h             # <n>m or <n>h, 1m to 24h; a worker at its prompt with no event for this time is unused (§4.11); named unused_after from FAC-M5b
tracker:                     # the default board of the node; a project can override it (§4.10)
  kind: github               # local | artifact | github (artifact from FAC-M11); a board plugin is named in factory.local.yaml, never here
  items: acme/web            # where work items live (a repo)
  decisions: acme/decisions  # the decision store; private by default (§4.10)
  watch_interval: 5m         # board change interval for the planned board watcher
board:                       # optional: what an item, a queue row and a request can hold (§4.10); every key in it is optional
  states: [open, doing, blocked, done]   # 1 to 20 states of an item
  in_progress: doing         # a declared state
  closed: done               # a declared state
  worker_field: worker       # a declared item field that holds the id of a worker
  fields:                    # the owner fields, at most 20
    - { name: priority, target: item, kind: values, values: [P0, P1, P2], required: true }
    - { name: worker, target: item, kind: token }
    - { name: release, target: row, kind: flag }   # a flag on a queue row
    - { name: remark, target: request, kind: text }   # one line of text in the field list of a request
recipe:
  id: software               # the kind of factory (§4.9)
  variant: plain             # default setup for every project
  projects:
    - id: web
      url: https://github.com/acme/web.git   # the clone URL; optional (a project with no URL stays on one machine)
      repo: acme/web         # optional: the GitHub owner and name, for the board
      path: web              # one folder name inside the factory folder
      default_branch: main
      merge_method: squash
      # variant: devflow     # FAC-M6: optional per-project override
      # tracker: { kind: github, items: acme/api }   # FAC-M3: optional override; the kind is local, artifact or github (§4.10)
      gate: { checks: [] }   # `factory check` does not read this list
      heavy_test: "npm test" # optional; no command reads it; `factory lock run` takes its command only after the double dash
```

The local file, `factory.local.yaml`:

```yaml
schema: 1                    # the local file has its own version
owner:
  display: "{{from git config user.name}}"   # written by init, never by the template
  github: "{{from gh api user}}"
session:
  proxy: none                # none, or the id of an entry in `proxies` (§4.6)
  statusline: null           # the owner's own status line command; the hook calls it (§4.6)
proxies:                     # optional; no keys or tokens here (§6)
  - id: local
    base_url: http://127.0.0.1:8787   # becomes ANTHROPIC_BASE_URL for the session
    health: /health                   # path that must answer before a launch
    on_fail: direct                   # direct (default): a warning, and a start without the proxy | stop
workers:                     # optional per-worker overrides
  web-search: { proxy: none }
sources:                     # the local source of a project with no shareable URL
  web: /srv/code/web         # the key is a listed project path (one folder name); the value is an absolute path or a file URL
doc_folders:                 # optional; the paths stay on this machine
  guides: /srv/guides
# tracker:                   # FAC-M11: a board plugin for this node; it overrides the kind of the shared file
#   kind: plugin:<package>   # the npm package that the user installed (§4.15)
#   options: {}              # the options of the plugin; the plugin checks them with its own schema
# state:                     # FAC-M3
#   remote: null             # the private place of the work state of one owner
parent: null                 # or { id, address }; the address is file:// only (§5.3)
children: []                 # nodes this node manages, each { id, address } (§5)
```

**The rule.** A key stays local only if it is personal, a credential, or true for one machine only. Everything else is shared. The shared schema reports a local key as an unknown key. A change that adds a proxy entry to `factory.yaml` fails the load, and `start` makes no tmux call. The reason for each key:

| Key | File | Reason |
|---|---|---|
| `schema` | each file | Each file has its own version key. It is not a value that a person shares. |
| `node`, `tracker` (`kind` with `local`, `artifact` (FAC-M11) or `github`, `items`, `decisions`, `watch_interval`) | shared | They describe the factory and its board. |
| `board` (states, `in_progress`, `closed`, `worker_field`, fields) | shared | It says what an item and a request can hold. It is the same for every board kind. |
| `recipe` with the projects | shared | The recipe name and the project list make the same factory on every machine. |
| `session`: `agent`, `permission_mode`, `effort`, `model`, `idle_compaction` | shared | They set the session policy for every machine. |
| `limits` | shared | The context percents are a way of working. The memory, disk and load values are a policy, and `load_max: cpu_count` adapts to each machine. |
| `owner` (display name, GitHub login) | local | Personal. A receiver is the owner on the receiver's machine. |
| `session.proxy`, `session.statusline` | local | True for one machine only; each names a proxy or a command of this machine. |
| `proxies` | local | True for one machine only (a local host and port). A shared entry could send the model traffic of the receiver to a host that the receiver did not choose. |
| `workers` | local | True for one machine only; each entry picks a proxy of this machine for one worker. |
| `parent`, `children` | local | True for one machine only; each holds an absolute `file://` address. |
| the board account and its credentials (FAC-M3) | local | A credential. |
| `tracker` with a board plugin as `kind`, and its `options` (FAC-M11) | local | True for one machine only. The user installs the plugin on this machine and names it here. A name in the shared file would ask each receiver to load a package that the receiver did not choose. |
| `sources` | local | Each key is a project path. The value is a local path or a file URL for this machine only. A key can name a project that is not on the list. |
| `state.remote` (FAC-M3) | local | It names the private place of the work state of one owner. |

**The project entry.** `url` is optional: the clone URL (§4.3). `repo` is optional: the GitHub owner and name, for the board. `path` is one folder name, and it is not a reserved name (§4.3). The recipe parses these keys. The core parses the file around them.

**Mode 600.** `init` writes the local file with mode 600. No command changes the mode of a file that is there. With `factory.yaml` and no `factory.local.yaml`, `start`, `doctor` and `node` exit 2 and name `init`.

- `tracker.kind: local` takes no other tracker key: the items and the decisions stay in `.factory/` (§4.10). The schema refuses `items`, `decisions` or `watch_interval` with `local`. The change feed of `local` has a fixed default interval, so it has no new key. From FAC-M11, `tracker.kind: artifact` takes no other tracker key either: its items stay in the local files, and its page is a view (§4.10). `github` needs `items` and `decisions`.
- **The kind of the board in each file (FAC-M11).** In the shared file, `tracker.kind` takes only `local`, `artifact` or `github`. A board plugin is an npm package that the user installed (§4.15). The user names it only in `factory.local.yaml`, in a `tracker` block with `kind` and `options`. On this node, that block overrides the kind of the shared file. `factory tracker set plugin:<package>` writes the local file. `items` and `decisions` stay in the shared file. A shared file that names a plugin kind stops the command with exit 1, and the message names `factory.local.yaml` (§4.3, "Errors and warnings"). The plugin checks its `options` with its own schema, and an unknown key under `options` fails and names the key. A plugin such as `jira` or `linear` has the options `site` and `key` (FAC-M9).
- **Page privacy and the records stay out of the shared file (FAC-M11).** The answer of the owner about the privacy of the `artifact` page is kept for each node, outside the shared file (§4.10). The decision log is never a cache of the board. It stays in the state folder for every kind.
- A project can name its own `tracker` with `kind` and `items`. The kind is `local`, `artifact` or `github`. A project that uses a board plugin names it in `factory.local.yaml` too, never in the shared file. The decision store stays the one of the node, so the owner answers in one place. A project with no `tracker` uses the one of the node. The `tracker.decisions` key names a place, not the records, so it stays shared. FAC-M8 decides again if each owner needs a separate place for decisions. With the `local` board the records stay in the private `.factory/`.
- `session.agent` is the program that Factory starts for a session. It defaults to `claude`. Use one name with letters, digits, `-` and `_`. Start it with a letter, digit or `_`.
- `session.idle_compaction` accepts only a boolean and defaults to `false`, for new and existing nodes. It controls the idle compaction of Claude Code, not `limits.idle_after`, which marks an unused worker. The schema version stays 2, so an older factory binary refuses a config that holds this key. A config with no key loads with no upgrade. factory writes the value into the settings of each session (§4.6).
- The keys `guards`, `approval` and `owner.prefix` of the local file and the key `shared_guards` of the shared file have no effect. A file of an older version can hold them. `start`, `doctor` and `upgrade` name them in one line.
- `board` (FAC-M5) is the block of the owner fields (§4.10). The block is strict: an unknown key stops the load and names the key. The local file refuses a `board` key. A state, a field name and a field value are tokens of at most 40 characters. A field name cannot be a key that the board files use (for example `id`, `title`, `status`, `track` or `stage`). `in_progress` and `closed` name declared states. `worker_field` names a declared field with the target `item`. Without a `board` block, the factory has no item states and no owner fields, and `item add`, `item close` and `item move --state` stop with exit 2 and point to the sample setup in `examples/`. The schema version stays 2, so an older program refuses a config that has a `board` block.
- The shared file holds no secret and no local path. The schema is checked at load with a fixed schema (Zod). An unknown key or a bad value stops the command and names the key. It never falls back to a looser default (from firstmate's fail-closed parse).
- `factory check` does not read the list `gate.checks`. No code runs a command that a shared project entry names.
- A FAC-M2 config (the key `cells`) is refused with a message to make the factory again with `init`.

### 4.5 Upgrades without loss of state

- **State has a version.** `node.json` holds `schema_version`, and `factory.yaml` holds `schema`. Each migration is one pure function from version N to N+1, with a test.
- **The upgrade order.** A dry run shows the plan and checks the new text without a write. It also checks the state repo for uncommitted edits that would stop the real run. If an edit would stop the run, it names the edit after the plan and says "A real run stops here." One message names every template file with an uncommitted edit. The exit code is the same as for the real run. This also applies in tree mode. In a real upgrade, Factory backs up the files before it makes the state and config changes. Then it writes or moves the files, makes the config repo if absent, and commits the named state changes. If `core.hooksPath` of the state repo names the old hook folder of factory, `upgrade` removes that setting. The files in that folder stay.
- **Backups.** A full backup in `.factory/backups/<ts>/` includes the old config files, root `.gitignore` and saved copies of rendered block text (merge bases). The root `.gitignore` copy keeps the exact bytes. It also includes the old instruction files and state files, apart from the `state/`, `locks/` and `backups/` folders of `.factory/`. If the save fails, files, merge bases and a new config repo can stay. The message names the backup and what to check. If the command loses the state lock, it does not update the factory list.
- **Replaced owner text.** Before Factory replaces the owner text of the next two cases, it saves the text in `.factory/backups/` and names the copy. `<ts>-block-<name>.md` holds an edited block. `<ts>-claude-settings-coordinator.json` and `<ts>-claude-settings-worker-<id>.json` hold a Claude settings file whose status line or non-boolean idle value `upgrade` replaces. An entry at the path stops the command with exit code 1. `upgrade` keeps the 10 newest of each of these two kinds. It also keeps each copy that the record of a worker with a folder of the user names. For copies from `state repair --undo`, `upgrade` and undo keep all copies from the 10 newest undo runs. They also keep all copies of the present run. They remove no entry with another name or of another type. `upgrade` and `state repair --undo` name the backups that they delete, at most 20 on the line. The JSON field `removedBackups` holds their paths, and it is there only if a backup was removed.
- **Config rewrites.** `upgrade` warns if it writes an existing `factory.yaml` or `factory.local.yaml` from parsed values. Comments and key order do not stay. The warning names the full backup after a write, but not in a dry run. Text migrations and a new local file give no such warning.
- **Ignore files.** The package supplies the share list. `init` and `upgrade` move the owner's own lines between the markers below the list. If the root `.gitignore` differs at the check under the lock, `upgrade` stops before the backup. `upgrade` adds any missing `workers/`, `inbox/`, `outbox/`, `reviews/` and `merge/` lines to the state `.gitignore`. It keeps the other lines. Before Factory writes bases, it checks the ignore rule on disk.
- **Ignore file update at render.** If a role render needs a base and the state ignore file lacks `merge/`, `start` and existing-node `init` use the upgrade plan. Under the state lock, they write and commit only `.factory/.gitignore` before they write bases or blocks. A later write failure does not undo this commit. A dry run and a render with no merge target do not change the ignore file. A rule that includes the merge folder and a file that is not plain text or is too large stop the render. When the rule is missing, an unusable repo, a held lock and a failed save also stop the render. When the rule is there, the render does not check the ignore file for owner edits. If the save fails, its message can report that the ignore file stays.
- **Share list backup at init.** Before `init` changes a root `.gitignore`, it saves the file in `.factory/backups/`. Git does not track the backup. If the undo cannot restore `.gitignore`, the backup stays.
- **Settings.** `upgrade` adds missing hook events and sets the idle compaction value in files that have a Factory hook. It also removes the `Edit` rules that an older version of factory wrote in the deny list. It asks no question and names each file that it changed (§4.6). If a settings write fails, the error names the files that changed. The JSON field `hookSettings` lists the changes. It does this also in a folder of the user, and it removes no `Edit` rule there. A folder that it cannot use gets one warning, and `upgrade` goes on. Run `factory reboot` after the settings change.
- **The board queue.** The queue rows stay in `board.json`. No command changes them. When `upgrade` changes state files, it prints the open rows. The JSON field `queueRows` has them. `upgrade` renames `queue` in `board.json` to the queue key of the recipe. Nothing else in the board changes. The state commit includes the renamed file. A dry run shows the rename. The JSON field `boardQueueKey` has value `rename` or `current`. An unreadable board stops the upgrade with exit code 1.
- **Managed blocks.** `CLAUDE.md` and the role file mark each block with `<!-- factory:begin <name> v<n> sha256=<hash> -->` and `<!-- factory:end <name> -->`. An upgrade changes only the blocks. Owner text outside them stays. A file above the size limit or with invalid UTF-8 stops a block write. The block write also stops if the new file would exceed the size limit. `upgrade` also removes the blocks `safety` and `work-rules` of an older version. If somebody edited such a block, it first saves the text in a block backup.
- **Missing blocks.** The factory marker records the blocks. If a role block has no record, `upgrade` adds it to its file if that file exists. An absent role block with a record needs `--overwrite <name>`. A marker with no list counts every block as recorded. `upgrade` puts new blocks before `setup` or `setup-worker`. If that setup block is absent, `upgrade` puts the new blocks at the end. See §4.13 for setup blocks.
- **Merge bases.** When Factory writes a coordinator role block that can merge, it saves the rendered body as a merge base. The base name is the hash in the marker. Each machine keeps its bases in `.factory/merge/bases/`, outside state commits. An intact block gets a base only at its next write. Before it uses a base, `upgrade` checks that its text matches the hash. A corrupt or unreadable base counts as absent for a merge. When `init` or `upgrade` writes a block, it repairs the base for the rendered text if necessary. The full backup leaves out bases that this run repairs. If the coordinator file is absent, cleanup keeps all bases.
- **Clean merges.** `upgrade` combines owner edits with the change of the rendered text. It takes the same change at the same place once. Other changes conflict if no unchanged line separates them. The same nonblank line added at different places also causes a conflict. The merge must stay within its size and work limits. A clean merge asks no question. A dry run lists the merge and makes no write. A real merge saves the old body in a block backup and gives the block the hash of the rendered text. The state lock covers the check of the plan and the writes. Before each write, Factory compares the whole file with the text it read under the lock.
- **Owner text with no update.** If an edited role block has the current rendered hash in its marker, `upgrade` keeps the text and marker without a warning. It does not rewrite the block for an older marker version alone. `start` gives no note, and `doctor` treats the block as current. A newer version still stops `upgrade`, even with `--overwrite`. A named overwrite of a supported version still replaces the block.
- **Kept edits.** A conflict or a missing base keeps the edit. The output names `factory upgrade --overwrite <block>`, which writes the package text and keeps the old text in a block backup. Tree mode does not try the merge. It names `factory upgrade --home <child>` for a local merge check. Files of an older version in `.factory/merge/packets/` and `.factory/merge/closing/` stay. `upgrade` names them in one warning, and the JSON field `packetFiles` lists them.
- **The clay rule.** `upgrade` never writes `setup/` or merges the worker file or the share list. Setup files still supply the text of their blocks. `upgrade` updates `.factory/decision-profile/README-format.md` and `.factory/roadmaps/README.md`. It keeps owner edits and reports once the new package lines that it skipped. It saves the file and its version in one state commit. An uncommitted edit stops an update to that file or its version. A dry run reports the same fault. `start` and `doctor` give no update note for either file.
- **Block versions.** The software blocks are `coordinator` 16, `manager` 8 and `worker` 12. The others are `context` 5, `worker-context` 5, `setup` 1 and `setup-worker` 1. The block text says how the commands work.
- **Context rules on existing nodes.** To use the new defaults, set `limits.context_prepare_pct` to 25 and `limits.context_max_pct` to 40 in `factory.yaml`. `upgrade` does not change these limits. Run `factory upgrade` to add the blocks and update the role files. Restart the coordinator or manager to apply the text. Workers get the new text at the next launch or reset after the package update.
- **No downgrade of state.** An older CLI refuses a newer `schema_version`, with a message.
- **Parents and children can run different versions.** The report schema has its own version, and a parent reads every report version back to the oldest supported one.

**The schema 1 → 2 migration** (the first real migration; a FAC-M1 node has schema 1):

| Schema 1 | Schema 2 |
|---|---|
| `node.role: coordinator` | `node.layer: 1` |
| `lanes.<id>` | `workers.<id>` |
| `projects[]` | `recipe.projects[]`, with `recipe.id: software` |
| `projects[].pack: plain` | `recipe.variant: plain` (a per-project `variant` only when it differs) |
| (none) | `tracker.kind: local`. The owner moves to a team board later with `factory item import` |
| (none) | `parent: null` |
| `children[]` with entries | The migration stops and changes nothing, because the children of layer 1 are workers. A child whose address is not a valid `file://` address is named. The owner removes the entries, or sets `node.layer: 2` after the upgrade and adds the nodes with `factory node add-child` |
| `.factory/protocol.md` (block `protocol`) | `.factory/roles/worker.md` (block `worker`) |
| `.factory/briefs/` | `.factory/orders/` (the folder of the assignments) |
| `.factory/board.json`, `waiting.json` | kept in place: they are the files of the `local` board |

### 4.6 Claude Code integration

- **The main session.** The config names one agent command for each node (`session.agent`). The default is `claude`.
- factory starts a worker with `/bin/sh -c <strip text> factory-launch env -u ANTHROPIC_BASE_URL [ANTHROPIC_BASE_URL=<proxy base_url>] FACTORY_HOME=<home> FACTORY_SESSION=<id> FACTORY_INBOX=<home>/.factory/workers/<id>/inbox <session.agent> --permission-mode auto --effort <e> [--model <m>] [--resume <session id>] --name <node id>_<id> --add-dir <home>/.factory/workers/<id>/inbox`, in the work copy of the worker or in its folder of the user. `<session.agent>` defaults to `claude`. The config key `session.agent` is the only source of the program name: no other code names a program to start. The worker gets one `--add-dir`, its assignment folder (the folder `inbox/`), and no project folder. The session name `<node id>_<id>` comes from `sessionNames` in `src/names.ts` (§4.12). The name is not a word of the pane binding (the pane rule, below), so a pane that an older version started without a name still binds. `--resume` is present only for a resume, and its id must be a UUID with lower case letters: the launch refuses any other text.
- factory starts the coordinator the same way in the coordinator folder, with `FACTORY_HOME` and `FACTORY_SESSION` and no `FACTORY_INBOX`. It gets `--name <node id>` (after `--effort`, `--model` and `--resume`, before the first `--add-dir`), the state folder, `<home>/.factory`, and one `--add-dir` for each project path. A resume of the coordinator takes the same `--resume` rule.
- **Factory folder question.** Factory can open the folder question after a successful `init` of your own factory. For a received factory, the first `start` can open it before the coordinator starts. Factory runs `<session.agent> /exit` in the factory folder without the parent session variables or an inherited proxy. It uses the owner's terminal and sets no time limit. It never answers the question. The short session runs the owner's SessionStart hooks and MCP servers once. With exit code 0, Factory saves `.factory/state/home-trust-done` with mode 600. Git ignores this file. It records only the exit code, not the answer. The step skips a factory with a record, a dry run, JSON output or an attach to an existing session. With no terminal or if the step fails, the command warns and continues. One answer there is not enough for all folders: Claude Code can ask one time for each repository and for the state folder `.factory/`.
- **Variables of a parent session.** Both starts remove every variable whose name starts with `CLAUDE` before the program starts, so the new session does not start as a child of the session that ran `factory`. This covers `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, the session id, the messaging socket and token, and any name that a later Claude Code adds. Five names stay, because they are settings of the user: `CLAUDE_CONFIG_DIR` (the folder of the settings and of the login) and the provider switches `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` and `CLAUDE_CODE_USE_MANTLE`. One list in `src/names.ts` holds them. The removal runs in the pane, in a shell that starts the pane and then runs `env`, because a new pane gets its environment from the tmux server and not from the process that runs `factory`. The shell text is fixed: it holds no value of the config or of the command line. It reads the names of the environment with `awk` and never a value, it prints nothing, and it runs `unset` only for a name of letters, digits and underscores. Every other word of the start reaches `env` as one word that no shell reads again. If the shell text fails, the session does not start. Only `CLAUDE_CODE_CHILD_SESSION` is proven to matter: a session that starts with it saves no transcript, so `--resume` fails later (`docs/session-stop.md`). The identity of the parent session and its messaging socket and token must not pass to a worker.
- **Proxy.** A session uses a proxy only when the config names one: the override of the worker in `workers.<id>.proxy`, else `session.proxy` of the node. The launch always clears a stray `ANTHROPIC_BASE_URL` from the shell, then sets it only from the config. So a proxy is always a choice that the config shows, never an accident of the shell.
- **Proxy check.** Before each launch, factory sends one bounded request to the proxy's `health` path. If the proxy does not answer, `on_fail` decides:
  - `direct` (the default): factory starts the session with no proxy and prints a warning.
  - `stop`: factory does not start the session (exit 1). It prints the proxy id, the failed check and the fix, for example "start the proxy, or set `proxy: none` for this worker".
  The check comes before the start, so a session never waits for a proxy that does not answer.
- **Proxy presets.** The devflow setup has the preset for Subswitch. The health path is `/__subswitch/health`, and the default port is 4141 (`subswitch serve --port N` changes it). The preset gives `base_url: http://127.0.0.1:<port>` with that port. So the owner changes one number. FAC-M6 tests the preset against a stub server. FAC-M7 runs one worker of this workspace through the real Subswitch.
- `factory doctor` and each launch run the same check for each proxy in use. The proxy host receives the API traffic of the sessions. `doctor` prints `Config: <path>` first, to show which config it uses. `factory worker list` and the workers view show a Proxy column for each worker: `direct`, the proxy id, or `<id> (down)`.
- **Restore and restart.** `worker resume`, `restart`, `reboot` and the restore after a machine restart (§4.11) use the same launch code, so they apply the same proxy rules and the same check.
- **Last-seen hook (decided).** `factory worker new` writes a hook into the `.claude/settings.local.json` of the work copy or of the folder of the user. `factory start` writes the same hook for the coordinator in the factory folder. Claude Code calls the hook on SessionStart, UserPromptSubmit (the start of each turn), Stop (the end of each turn), PreCompact, PreToolUse (before each tool call) and Notification (only for a permission prompt or an input dialog: the group has the matcher `permission_prompt|elicitation_dialog`), and the status line command calls it too. These six events are the events of the code. The target is the list of §4.11: FAC-M5b adds the events PostToolUse (after each tool call), StopFailure (a turn that ends on an API error), SubagentStart and SubagentStop, and adds `idle_prompt` to the matcher of `Notification`. The hook writes the event `Notification` only when the field `notification_type` of its input is on the matcher list; for any other type, or none, it writes nothing. The hook exits 0 for every event. It prints to stdout for one event of one session kind only: the `SessionStart` of a worker session, which a start, a resume, a clear and a compact all raise. The coordinator session and the other five events of a worker print nothing to stdout. For that event the hook prints one JSON object that holds `hookEventName` and `additionalContext` and nothing else. The context starts with a fixed source line. It holds the package text and the text of `setup/roles/worker.md`, and the hook never reads the rendered `.factory/roles/worker.md`. The hook takes the factory folder only from the checked identity of the session, and it loads the config inside the worker branch. The checks cover the size (the whole text is at most 9000 characters and is never cut), the encoding, a marker line of a managed block and a read fault. When the setup file has a fault, the context is the package text and one line that names the fault. When the config or the input of the hook cannot be used, there is no context. Each fault is one line on stderr. The reasons of the role text hold no text of a file. The stderr line for a failed write of the last-seen line is the message of that failure, and it can name a path. The write of the last-seen line and the read of the role text do not depend on each other: a failure of one does not stop the other. The hook writes one line to the last-seen file, `<home>/.factory/state/heartbeat/<session>`: the session id, the event and its time, the last finish time (`finished_at`), the context percent and the session marker (`session_marker`, the `FACTORY_SESSION` of the writer: the id of the node or the id of a worker). A `Stop` sets the finish time from the writer clock. Other events and percent updates keep the saved finish time. If no `Stop` has occurred, the line has no finish time. A `SessionStart` records `start_source` if its source is `startup`, `resume`, `clear` or `compact`. Percent updates keep that source. The next event replaces it. The schema stays `factory.last-seen/v1`, and lines without `start_source` still parse. An older reader can reject keys that it does not know. A writer whose marker differs from the marker of the stored line writes nothing, and a stored line with no marker never gets one. The context percent comes from the status line JSON that Claude Code passes, not from the screen text. The hook and the status line wrapper write at the same moments, so each write holds a lock file in the same folder, `<session>.lock`. Inside the lock the writer reads the line again, sets its own part and its own time, and writes the whole line. So a write never puts back older data. A writer waits at most 300 ms for the lock. If it does not get the lock, it writes nothing. That update is skipped, and the next event or refresh sets it again. A lock file older than 2 seconds is taken over. A last-seen line is a hint, not a proof. A process that has the session variables can write a line for any session id: the hook checks `FACTORY_HOME`, `FACTORY_SESSION` and that the id in its input is a UUID, and no more. `FACTORY_SESSION` passes when it is the id of the node (the coordinator), or the id of a worker that has a valid record in the registry (`.factory/workers/<id>/worker.json`, §4.6). A missing or invalid record, and an id that is not a slug, give no write. The id of the node never reads the registry. So a reader must not use a line as proof of which session it belongs to or of which session wrote it. A resume uses the id of a line only under the id rule of §4.11. The file is named by the session id, and a worker gets a new session id after a clear. So the hook of a worker also writes a pointer after the line: `<home>/.factory/workers/<id>/last-session` holds the id of the newest session of that worker, and nothing else. It is replaced as a whole, and a failed write of the line writes no pointer. A reader finds the line of a worker from the worker id in two steps: it reads the pointer, then the line of that session. A missing or invalid pointer, a missing line, or a line that is not valid gives no state: the reader reports unknown. The pointer is a hint under the same limit as the line. The hook of the coordinator writes the same kind of pointer, `<home>/.factory/state/coordinator-last-session`, with the same code, after it writes the line. The hook writes a pointer only when the stored id is not the new id, and that write has a flush to the disk (temporary file, sync, rename, folder sync). The write of the last-seen line has no flush, and its schema does not change. Only `worker stop` flushes a line: the one that its stop mark names. When the folder flush of a pointer fails, the hook reports it. The pointer holds the new id then, so the next event does not write or flush it again.
- **Hook input.** The hook reads only these fields: `session_id`, `hook_event_name`, `notification_type`, `source`, and at a `Stop` the lists `background_tasks` and `session_crons`. Of a task it reads only `type` and `status`. Of a schedule it reads only `recurring` and `loop`. It drops every other key unread.
- **Background counts.** At each `Stop`, after the last-seen line and the pointer, the hook counts the background work of the session. It writes `<home>/.factory/state/background/<id>.json`, where the id is that of the node or of a worker (`src/workers/background.ts`). The file has the schema `factory.background/v1` with `session_id`, `written_at` and `counts` for the kinds `command`, `monitor`, `agent`, `wakeup` and `other`. Beside the session id and the time of the write, it holds kinds and numbers only, never a command, a description, a prompt or a schedule. A task of type `shell` counts as `command`, `subagent` as `agent` and `monitor` as `monitor`. Another type, a status other than `running` and an entry that cannot be read count as `other`. A schedule counts as `wakeup` when `recurring` is false and `loop` is true. A cron is not counted, because a resume restores it. When a list is missing or is not a list, its kinds are `null` (not known), which is not the same as 0. A count stops at 999. The write has a flush. The hook writes the file at each `Stop`, except when the session and each count are those of the file and no count is above 0. So the time of the write shows that a count above 0 is from the last full turn. The file has mode 600 in a folder of mode 700. A worker with no folder is dismissed, so the hook writes nothing for it. A fault of this file is one line on stderr, and it changes nothing else. A pointer that cannot be written does not stop the counts. When the last-seen line cannot be written, the hook writes no counts, and the older ones stay until the next `Stop`. A reader gets `null` for every kind from a missing, linked, invalid or too large file, and from the file of another session. The counts are those of the end of the last full turn. After a resume they stay the same until the next turn ends. `dismiss` removes the file.
- **The stop mark.** `worker stop` writes `<home>/.factory/workers/<id>/stopped` (`src/workers/stop-mark.ts`), with mode 600 and a flush. The schema `factory.stopped/v1` has `at`, `session_id` and `event_at`: the newest session of the worker and the time of its last event at the stop, or `null`. A later event or another session cancels the mark. Clock times are never compared, because the clock can change at a restart. A mark that is a link or a folder, is not valid or cannot be read counts as stopped. A worker that a mark holds does not start at `start` or `reboot`, and `refresh` does not start it again. A launch by `start`, `reboot` or `refresh` removes no mark: a mark that later work cancelled stays and has no effect. `restart`, `worker new` and `worker resume` remove the mark, and so does `dismiss`.
- **The status line is a user setting.** An entry in `settings.local.json` replaces the status line of the owner in that work copy or folder. Factory writes a wrapper, `factory hook statusline`. The owner names the command in `session.statusline`. Factory does not read the user settings of Claude Code to find it.

  The wrapper uses one config load to get the command, node id and layer. It loads the config only for a checked session. `FACTORY_SESSION` must match the node id or a worker id in that node's registry. The first line starts with the node id, `layer N` and two spaces. A worker session shows the node id, not the worker id. If the config does not load, the prefix is absent and the note stays. Outside a factory session the wrapper prints the fallback without a prefix and touches no file.

  The wrapper passes the same stdin text to the owner command with `/bin/sh -c`. The command has 30 seconds to finish. Programs it starts can run on. The wrapper adds the prefix to the first line only and keeps the other output bytes as they are.

  If the config names no command, or the command fails, the wrapper shows the prefix and `context N%`. N is the percent, rounded to a whole number. If the input gives no percent, the wrapper uses `context ?%`. If stdin cannot be read, such as when an open pipe sends nothing for 2 seconds, it prints `context ?%` without a prefix. For a checked session with a UUID in the input, the wrapper records the percent in the last-seen file. A failed write does not change the output. The wrapper exits with code 0 and prints at most one line on stderr. A pipe that Claude Code closes early does not change the exit code.
- **Idle compaction.** factory writes `idleCompaction` from `session.idle_compaction` in the coordinator settings and each work-copy settings file. With `false`, Claude Code keeps the full context after a long wait. The first turn after the prompt cache expires rebuilds that cache at a higher cost. With `true`, Claude Code can compact a large context after about one hour with no turn. An explicit `true` overrides a user-level `idleCompaction: false`. The key needs Claude Code 2.1.290 or later and does not stop auto-compact at the context limit.

  To let Claude Code compact after an unplanned wait, set `session.idle_compaction` to `true`.

  A changed value applies at the next session start, not at a clear or compact. Run `factory upgrade` to write the value into existing files. Then run `factory restart ID` for a worker, or `factory reboot` outside the session for the coordinator. A file with no hook of factory keeps the rule of Claude Code at upgrade. `factory doctor` skips such a file, but warns for an absent or different value in a file with a hook. A file that the check cannot read also warns.

  After a compact, Claude Code loads the project instructions and memory again. It also reads again up to five recent files. Each shows as a `Read` line, and a large file shows as `Referenced file`. These lines are not reads by the session.
- **The settings write.** factory never edits user-level Claude Code settings. The commands `init`, `start`, `worker new`, each other start of a worker, `reboot` and `upgrade` write the hook, the status line wrapper and the idle value. The target is local scope only: `.claude/settings.local.json` in the coordinator folder, the work copy or the folder of the user. The command prints the exact change and the file, asks no question, and keeps every other key. The flag `--yes` has no effect on this write. When the entries are in place, the command writes nothing. A dry run shows the change.

  If a settings link resolves inside the work copy, Factory uses and names the target file. If it resolves outside the work copy or has no target, Factory writes nothing. A worker starts without Factory hooks and the output says how to add them. `upgrade` skips such a file. In the coordinator folder and a folder of the user, a link with a target stays. Factory names a link with no target and replaces it if it must write the file.

  Before a write or removal, Factory reads the file again. If it changed, Factory applies its change to the new text. After three changes, Factory uses the latest text and gives a warning. A very small gap remains between the last check of the file and its path and the write. A change in this gap can go unseen.

  If the write replaces a status line, or an idle value that is not true or false, factory first saves the old file in `.factory/backups/` and names the copy. To keep that status line, the owner names its command in `session.statusline`, and the wrapper passes its output through. The write also removes the `Edit` rules that an older version of factory wrote in the deny list. It removes none in a folder of the user, because factory wrote none there.

  In a folder of the user, the settings file is the one file that factory writes. A write there keeps the mode of the file. The record of one worker of the folder, the holder, keeps the facts that the last `dismiss` needs. The first facts are what the file was before factory: the name of a backup with the whole old text, or `settings_made` when there was no file, with `folder` if factory also made `.claude`. The other two are the SHA-256 of the text that factory wrote last and the idle value in that text. The first write of a folder makes its worker the holder and keeps the old text, also when it replaces no value. If the text of the file has the recorded hash, the old text stays and only the hash and the idle value change. If somebody changed the file, the old text is the present text with no entry of factory (`withoutOwnEntries` in `src/core/claude-settings.ts`), so a later value of the user is kept. A true or false idle value that differs from the written one is a value of the user. The message about a replaced value comes only when a write replaces one. A write of such a worker runs under the state lock, with the records read again there (`src/state/session-settings.ts`), for a launch and for `upgrade`. So a `dismiss` of another worker of the folder runs before the write or after it. The order is the backup, then the record of the holder, then the file. If the record cannot change, the settings file stays as it is. A cleanup never removes a backup that a record names, and when a record cannot be read, it removes no settings backup of a worker.

  A file that is not a JSON object is exit 1 and stays as it is. If `disableAllHooks` is `true` in the file of a worker, Claude Code runs no hook, so the start prints one line: the worker gets no role text.
- **Status line fields.** The hook payloads hold no percent. The status line JSON holds these fields:
  - The wrapper reads the fields below, `session_id` and `model.id`. It does not read `transcript_path`.
  - The context percent is the share of the model window. The wrapper adds `input_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens` from `context_window.current_usage`. It uses a 1,000,000-token window if `model.id` includes `[1m]` or the sum exceeds 200,000 tokens. Otherwise it uses a 200,000-token window. If the ID lacks the mark on a one-million-token model, the percent reads high until the sum exceeds 200,000 tokens.
  - If all three counts are absent, the wrapper uses `context_window.used_percentage`. If only some counts are present, it records no percent. The wrapper rounds a known percent to a whole number. It also records a percent above 100.
  - Both sources can be null early in a session. `current_usage` is null again after a compact, until the next API call.
  - The quota fields are `rate_limits.five_hour.used_percentage` and `rate_limits.seven_day.used_percentage`. They exist only for claude.ai subscribers, and only after the first API response. Each window can be absent. Absent means unknown.
  - The cost field is `cost.total_cost_usd`. It is an estimate at list price.
- **The record rule.** A record has one of two strict forms with one schema id. The form for a folder of the user names `folder`. The record of the holder of a folder also names `settings_sha256`, `settings_idle` and one of `settings_backup` and `settings_made`. `settings_backup` is a file name with the pattern of the settings backups of this worker. It has no `project`, `work_copy` or `branch`, and a record with keys of both forms is not valid. The form for a work copy names its project, its work copy and its branch. `worker list` names a worker with a record that is not valid in a warning and in `invalid` of the JSON, and lists the other workers. The hook writes nothing for it. A command that needs the record exits 2. A new record is written with a flush, and then the folder of the worker and the workers folder are flushed. The entry of a new `workers/` folder in `.factory/` has no flush, so this concerns the first worker of a new factory.
- **The pane rule.** The pane option `@worker` marks the pane of a worker. A command that sends a signal or closes a pane (`worker stop`, `worker summon`, `worker resume` and the later commands that call `stopWorker`) finds the pane by this mark. It reads the pane again by its id before it acts. A pane that lost the mark of the worker is exit 1, and the command does nothing to it. One `display-message -p -t <pane>` call prints the pane id, the pid, the end flag, the flags of the pane and the start command (`paneBindArgs` and `parsePaneBind` in `src/launch/tmux.ts`).

  `refresh` checks the launch words of each worker and the coordinator before a stop. Its separate runner can restart the caller pane after the caller exits. The caller pane does not select a target.
- **Settings in work copies.** The settings file of a work copy can come from the project, because git puts tracked files into the work copy. factory adds its own entries to that file and keeps the others. It does not judge the other settings.
- **`worker new <id> --project P`.** The command makes one worker. It runs the same checks as `start` first (the tools and the project folders), and it prints the same warnings about the factory folder, and it needs the tmux session of the node. With no session it exits 3 and names `factory start`. Before it writes anything, it checks that the project is listed and that the id is a slug and is not the node id (exit 2). Git refuses an existing work copy folder or branch (exit 1). The command checks for an existing record after Git makes the work copy and branch. If the record exists, the new work copy and branch stay (exit 1). A managed block that is out of date gives a warning, and the next `start` renders it: `worker new` and `worker resume` never render it. Then it checks the role text of the worker (exit 1 for a fault). It also reads the `.claude/settings.local.json` that the last commit of the clone tracks, because the new branch starts at that commit and git puts that file into the work copy. These checks come before the work copy exists, so a stop leaves no work copy, no branch and no record: a tracked settings file that is not a file, is too large or is not a JSON object (exit 1). Then it does these steps in order:
  1. `git worktree add -b worker/<id> work-copies/<project>/<id>` in the clone of the project. The new branch starts at the head of the clone.
  2. It writes the record of the worker, before the launch, so the hook of the session can write its last-seen line (§4.6, "Last-seen hook").
  3. It adds the entry `/.claude/settings.local.json` to `info/exclude` in the common git folder of the clone, once. The file is shared by all work copies of the clone, so a work copy that holds only the hook settings counts as clean (§4.11, "Pushed"). It appends the entry under a lock and keeps all existing bytes.
  4. It prints the warning about the machine, the same check as `factory machine`. The warning never stops the command.
  5. It writes the hook settings file of the work copy (above, "The settings write").
  6. It launches the worker (above), in a new pane of the `workers` window, and it marks the pane `@worker`. Directly before the pane, `launchWorker` reads the panes again: a live pane of the worker, known by its mark or its launch words, stops the launch. Then it removes the stop mark, and when it cannot, no pane starts. `start`, `reboot` and `refresh` read the mark there instead: a mark that holds stops the launch and stays. Then it tiles the window (`select-layout tiled`, the call of `layout`). Every launch of a worker does this, in `launchWorker` (`worker new`, `worker resume` and the later commands that start a worker): a split halves one pane, and a window that is never tiled has no room for the sixth to eighth pane (`no space for new pane`). A tile that fails is a warning that names `factory layout`, and the worker runs. A split that fails is exit 1, and its remedy names `factory layout` first and then `factory worker resume <id>`. After the tile, the launch checks the pane (`confirmLaunch` in `src/workers/confirm.ts`): it waits `launchConfirm.intervalMs` (1 s) and reads the pane by its id (`readPaneLife` in `src/workers/panes.ts`, one `display-message` call and `startsWorker`). A new worker needs this one check only. A pane that is gone (tmux removes the pane of a program that ends in the window `workers`), that ended, or that no longer holds the launch words of the worker is exit 1 and names the pane. The wait for a launch with a session to resume is longer (see `worker resume`, step 6).

  A failure after step 1 keeps what exists and undoes nothing. The message names the steps that remove the worker by hand, with the paths shell-quoted: `git -C <clone> worktree remove <work copy>`, then `git -C <clone> branch -D worker/<id>`, then the removal of the folder `.factory/workers/<id>`. For a failure of step 3 or 4, it also says that `factory worker resume <id>` starts the worker, but does not make the exclude entry or the hook settings. A failed `git worktree add` can leave the branch, and after a failed `post-checkout` hook also the work copy: the message names the two git commands, so that `worker new` with the same id can run again. A failed record write leaves the work copy and the branch with no record. If only the inbox folder fails, the record stays, and the message is the one for a kept worker. The message also names `factory dismiss <id>` (§4.11), which frees the worker and keeps its branch. The output is two short lines (three with `--assignment`), or the object `factory.worker-new/v1` with `--json`, which has the field `assignment` (the path of the copy, or `null`).
- **`worker new <id> --project P --assignment FILE`.** The flag copies one task file to `assignment.md` in the assignment folder of the new worker, before the launch. `readAssignment` in `src/workers/assignment.ts` checks the file and writes nothing, and every check comes before the first write of `worker new`:
  - The file can be in any folder that the user can read. A relative path that starts with `.factory/orders/` and has no `..` part names that folder of the factory folder, from any folder.
  - The file is a regular file (a FIFO or a device is exit 2), at most 1 MiB, valid UTF-8, and holds no NUL byte (exit 2).
  - The command reads the text once. It copies that same text and never reads the file again.
  - The copy goes in with `writeInFolder`, after the record exists. A failed copy is exit 1. The worker is kept and not launched. The remedy names the copy by hand to `<assignment folder>/assignment.md`, then `factory worker resume <id>`.
  - Every other `worker` command refuses `--assignment` with exit 2.
- **`worker new <id> --in FOLDER`.** The command starts a worker in a folder of the user that exists. It takes exactly one of `--project` and `--in` (else exit 2). The checks of `worker new` for the tools, the session, the id and the record apply. Then come the check that the path is a folder (`requireWorkerFolder` in `src/workers/folder.ts`), the check of the settings file and the check of the role text, all before the first write. Each later start of the worker makes this check again.
  - The path can be relative, and it can be a link: the record holds the real path. A path that is not a folder is exit 1. A path with `##[` is exit 1, because the session would start in another folder.
  - The command makes no work copy, no branch and no exclude entry, and the folder needs no git repo. It writes the record, copies the `--assignment` file, prints the warning about the machine and launches the worker in the folder. A failure after the record keeps the record, and the message names `worker resume` and `dismiss`. The output names the settings file, and the backup when the write replaced a value of the user, and `--json` adds `project: null`, `folder`, `settingsFile` and `settingsBackup`.
  - Two workers can use one folder. Workers of two Factory folders in one folder do not know about each other.
- **`worker list [--home DIR]`.** The command reads and changes nothing. It reads the registry, makes one `list-panes` call for the tmux session of the node, and reads the last-seen line of each worker through its pointer (above). The output is one line for each worker, with the columns `ID`, `PROJECT`, `PANE`, `STATE`, `CONTEXT` and `MARK`, or the object `factory.worker-list/v1` with `--json`. The table comes from the same builder as `status` (§4.11). `worker list` shows no work item and asks no board. For a worker with a folder of the user, `PROJECT` is `-`, and the JSON of `worker list`, `status` and `board` gives `project: null` and `folder`.
  - `PANE` is the id of the pane that carries the mark `@worker` of the worker, `dead` for a pane whose program has ended, and `none` for a worker with no pane. A pane with a mark that is not a worker id counts as a pane with no worker, so one strange mark never fails the list. If more than one pane has the mark of one worker, the list shows the first live pane and warns with every pane id. When no tmux session of this node runs, every pane is `none` and the exit code is 0. A session of the same name that belongs to another factory folder is exit 3, as for `worker new`.
  - `STATE` comes from the last hook event. The target is one word of the live board (§4.11): Working, Idle, Stopped, Stalled, Parked or On hold. `worker list` asks no board, so it shows the word alone. A hold word replaces the word of the event. A worker with no valid line that belongs to it, or a line with no event, shows its hold word, else `—`.
  - The code shows other words until FAC-M5b changes them: `Stop` gives `at prompt`. A `SessionStart` from `startup`, `resume`, `clear` or with no recorded source also gives `at prompt`. `UserPromptSubmit`, `PreCompact`, `PreToolUse` and a `SessionStart` from `compact` give `busy`. `Notification` gives `waits` (a dialog waits for an answer). No valid line or no event gives `unknown`. FAC-M5b makes `at prompt` the word Idle, and `busy` and `waits` the word Working. The checks below (`worker stop` and `dismiss`) keep the names `at prompt`, `busy` and `waits` for what the last event says. `worker stop` and `dismiss <worker> --yes` end the session in each state.
  - `CONTEXT` is the model window percent from the last-seen line, or `?` for none. `MARK` is `PREPARE` from `limits.context_prepare_pct` through `limits.context_max_pct`. It is `MAX` above `limits.context_max_pct`. With the default limits, 24 has no mark, 25 and 40 give `PREPARE`, and 41 gives `MAX`. An unknown percent gives no mark.
  - A folder of the workers folder that holds no valid record is named in a warning (and in `invalid` of the JSON), and the other workers are listed. The Proxy column of the proxy checks (above) is not part of the list yet.
  - `worker list` reads the state of a worker from the pointer and the line that it names (`readOwnLastSeen`). With no valid line, the state is `unknown`, with no percent. A fault of the file system gives `unknown` and a warning.
- **`worker stop <id> [--home DIR]`.** The command ends the program of the pane of one worker and closes the pane. The id must have a valid record (exit 2). `stopWorker` in `src/workers/stop.ts` is the code that `shutdown`, `restart`, `reboot` and `dismiss` call for each worker. A caller that stops more than one worker gives it the list of the panes that it read once (`panes`). Then step 1 makes no session check and no list call of its own. A folder of the user that is gone does not keep its session: `worker stop`, `shutdown` and `dismiss` still end it. In order:
  1. One `list-panes` call finds the panes with the mark `@worker` of the worker. Two live panes of the worker are exit 2. A worker with no pane gives exit 0 and says that nothing runs, and only the stop mark is written. A pane whose program ended is closed by its id, and no signal is sent.
  2. The command can run in the pane of the worker itself. It ends the session in each state, also when the state is not known.
  3. The command reads that one pane again by its id (`display-message -p -t <pane>`), right before the signal. The pane id and the pid come from this read. A pane that lost the mark of the worker is exit 1, and the command sends nothing.
  4. The way of the case ends the process. The ways are named constants in `src/names.ts` (`stopWays`, with `stopFallback` for a case that has no safe way), and a test checks that they equal the safe way of the table in `docs/session-stop.md`. Both cases use `kill -TERM`. The command never sends `KILL`. It polls for the end of the process, at most `stopPoll.attempts` times at the interval `stopPoll.intervalMs`. A process that is still there is exit 1 that names the pid.
  5. The command closes the pane by its id. tmux never reuses a pane id, so the id names this pane and no other. A pane that tmux removed when the process ended counts as closed. When a summon put the pane in the slot of the window `view` (the summon mark of the board pane names it), the pane goes back to the window `workers` and the board comes back into the slot before the close (`closeWorkerPane` in `src/workers/slot.ts`). A pane closed in the slot would leave the window `view` with no slot, and no command could bring the board back. Slot marks that factory did not write change nothing here: the stop goes on, and `layout` names the fault.
  6. It writes the stop mark ("The stop mark", above). A stop that did not end the program writes no mark, with one case: a worker that stops itself gets the mark before the signal. A program that ended in a pane that cannot be closed gets the mark, and the command then gives the error. A dead pane that cannot be closed gives an error and no mark. A mark that cannot be written is a warning, and the command reads the mark again for its text. A valid mark can be lost at a power loss, and a damaged mark counts as stopped. With no mark, `reboot`, or `start` after the tmux session ended, starts the worker again.
- **`worker resume <id> [--home DIR]`.** The command starts a stopped worker again, in a new pane, in its work copy or its folder of the user. It checks that folder before it closes a pane. In order:
  1. It runs the root checks of `worker new` (the tools and the role text). A stop changes nothing. A tmux session of the node that does not run is exit 3 and names `factory start`.
  2. The id must have a valid record (exit 2). A live pane of the worker is exit 2: the worker runs already, and the remedy names `worker stop`.
  3. It chooses the session to resume: the session of the last-seen line that the pointer names, when that line is valid. When the line is lost, the pointer alone can give the id (§4.11, "After a machine restart"). Else, with no valid line, the launch starts a new conversation and prints one warning, and a warning first names an id of the pointer that is not used.
  4. If there is a session to resume and its conversation is on disk, the launch has `--resume <id>`. If the conversation is not on disk and the last-seen line proves that the session never got a prompt (`neverPrompted`), the launch has no `--resume`, and one line names the session id and the folder. In each other case the launch keeps `--resume <id>` and names the cause (`chooseConversation`, `src/workers/conversation.ts`). The disk alone is no proof, because the command and the pane can use different Claude Code folders. `start`, `restart`, `reboot` and `refresh` apply the same rule to each session that they start again. `restart` and `refresh` search after the stop, because a session can save its conversation until it ends. Else the launch has no `--resume`, and the command prints one warning that says that the earlier conversation is NOT resumed, why (no valid last-seen line, or a line that does not belong to this worker), and that a new conversation starts.
  5. A pane of the worker whose program ended is closed by its id, after the board comes back into the slot when a summon left that pane there (as in step 5 of `worker stop`). Then the launch runs the same path as `worker new` (`launchWorker`), which writes the missing hook settings of the work copy or folder, checks the proxy, reads the panes again and removes the stop mark.
  6. When the launch has `--resume`, the command says "Resumed" only after the new session proves itself (`confirmLaunch`). It waits `launchConfirm.intervalMs` (1 s) before each check and checks at most `launchConfirm.attempts` (10) times, so the wait is at most 10 s. A check passes when both hold:
     - the pane, read by its id, is alive and its start command still holds the launch words of the worker (`readPaneLife`, which reuses `startsWorker`);
     - the last-seen line of the worker (`readOwnLastSeen`) has the event `SessionStart` and a time after the moment before the pane was made. A line that is not valid, an older time or another event counts as not confirmed.

     A check that passes prints "Resumed". If the pane is gone, ended or changed, the command exits with code 1. The message starts with "resume failed" and names the pane id. A usual cause is a pointer to a session with no transcript. To start a new conversation, delete `.factory/workers/<id>/last-session` (the message gives the full path). Then run `factory worker resume <id>`.

     If the pane runs but the line does not come within the wait, the command exits with code 3. The message starts with "resume not confirmed" and names the pane. Run `factory worker summon <id>` to look at the pane. If the earlier conversation did not load, run `factory worker stop <id>`. Delete the same pointer file. Then run `factory worker resume <id>`.

     Claude Code holds back its hooks until the owner answers the question for the launch folder or an added folder. After the last check for the hook, the command reads the pane once with `capture-pane -p`. It types nothing. `readScreenState` in `src/comms/typing.ts` identifies the dialog (§4.12). The folder check looks for known question words or the trust choice in that dialog. The question words can wrap across lines. Claude Code has no public specification for the screen text.

     A match changes the message and remedy but does not confirm the resume. The message names the question and keeps the reason from the last check. The owner can answer in the pane. Then run `factory watch %PANE`. The remedy also names the step by hand for later starts. Claude Code asks one time for each repository, so for a worker of a project the step names the project clone and the factory folder. For a worker in a folder of the user, it names that folder. If the owner sees no question and the earlier conversation did not load, use the recovery steps above. A dialog that is not the folder question gives exit code 3 too, with its own message and remedy and the error code `dialog-wait`. A failed read or a screen that shows no dialog keeps the usual remedy.

     A false match changes the remedy but not the exit code for `worker resume` or `restart`. For `start` and `reboot`, a false match can give exit code 3 in place of 1, when each session that did not come back waits. The coordinator counts too (§4.11).

     The pane stays, and no command deletes the pointer. A launch with no `--resume` (a worker with no valid pointer) checks the pane once, as `worker new` does. Neither check names a setting or a value of the environment.
- **`worker summon <id> [--for TIME] [--home DIR]`.** The command shows the pane of one worker in the slot of the window `view`. `TIME` is `<n>m` or `<n>h`. The default is 15m, the least is 1m and the most is 2h, as named constants (`summonLimits` in `src/names.ts`), and the reader is the one that the config uses for its durations. A time outside the bounds is exit 2. `summonWorker` in `src/workers/slot.ts` does the work. In order:
  1. The id must have a valid record (exit 2). The tmux session of the node must run (exit 3, names `factory start`) and belong to this factory folder (exit 3).
  2. The worker must have one live pane: none is exit 3 and names `worker resume`, two are exit 2.
  3. One `list-panes` call reads the slot marks of the session (`#{pane_id}|#{@slot}|#{@slot_summon}|#{window_name}`). A session with no board pane is exit 1. So is a board pane that is not in the window `view` when no worker holds the slot. A summon mark that does not parse counts as no mark.
  4. The pane that holds the slot is the board pane, or the pane that the summon mark names when an earlier summon is still active. The pane of the worker is swapped with the holder (`swap-pane -d -s <worker> -t <holder>`), so a second summon puts the first worker back in its own place. The flag `-d` keeps the focus: every swap of the slot (this one, the timer, `layout` and the release before `worker stop`) leaves the active pane of the window `view` as it was. Without `-d`, tmux gives the focus to the pane that came into the window, and the keys of the person would go to a worker, or to the board, at a time that the person did not choose. A worker that holds the slot already is not swapped: the command only gives a new token and a new timer.
  5. A new token (`deps.randomHex`, 16 random bytes, 32 lower-case hex characters) goes into the pane option `@slot_summon` of the board pane, as `<worker pane>:<token>`. The option travels with the board pane when it moves to the window `workers`. If tmux does not set the option, the swap is undone.
  6. One `run-shell -b` timer starts: `sleep N; tmux if-shell -F -t <board> '##{==:##{@slot_summon},<worker pane>:<token>}' 'swap-pane -d -s <worker pane> -t <board> ; set-option -p -u -t <board> @slot_summon'; true`. The text ends with `; true`: a tmux call that fails at the end of the wait (the worker pane or the board pane is gone) would make the shell exit with 1, and `run-shell` shows such an exit code as an error screen in the current pane, which can be a pane that the person uses. With `; true` the shell exits with 0 and the failed call changes nothing: the summon mark stays, and `layout` clears it. `run-shell` expands the formats of its text when it starts, so each `#` of the condition is written as `##`: the shell gets `#{==:...}`, and `if-shell` compares the mark of the board pane at the end of the wait. The builder checks that the wait is a whole number from 1 to 7200, that the ids are pane ids and that the token is hex, and then checks the whole text against a list of allowed characters. So the text holds only fixed words, digits, the token and pane ids. A newer summon replaces the token, so the timer of an older summon finds another token and does nothing. If the timer does not start, the worker stays in the slot, and the message names `factory layout`.
  - The output is two short lines, or the object `factory.worker-summon/v1` with `--json` (`id`, `pane`, `board`, `minutes`, `until`, `swapped`).
- **`layout [--home DIR]`.** The command makes the windows of the tmux session of the node again, as far as it can, and writes no file. The session must run (exit 3) and belong to this folder (exit 3). In order: a missing window `workers` is made, in the folder of the coordinator. Its panes are tiled (`select-layout tiled`). A summoned pane is swapped back with the board pane, and the summon mark is unset (`restoreSlot`: swap first, then unset, so a failed swap keeps the mark). A mark that names a pane that is gone, or a pane that is not in the window `view`, is only cleared, with a warning, and no pane moves. A board pane that is still outside the window `view` after that step (the cleared mark case, and the case of no mark at all, for example after a move by hand) gets a second warning that names the command that joins it back, with the real pane ids: `tmux join-pane -d -h -s <board pane> -t <first pane of the window view>`. `layout` never runs this command itself, because a person can have moved the board on purpose. A session with no pane in the window `view` gets no such hint, because the command has no pane to join to. The window `view` holds the coordinator, so `start` makes it and `layout` never does: a session with no window `view` gets a warning that names `factory start`. The output is three short lines at most, or the object `factory.layout/v1` with `--json`.
- **Clear and compact.** `factory send ID --clear "text"` clears a session, then sends the text. `factory send ID --compact` sends a compact to an idle session. `factory send "$TMUX_PANE" --compact` queues a compact in this pane.
- **Watch.** Run `factory watch [ID...]` in the background. See [Watch live sessions](commands.md#watch-live-sessions) for reports, caller marks and exit codes.
- **Fixtures from the real program.** FAC-M4 captures one payload for each hook event from the installed Claude Code. It commits them as test fixtures. The hook tests parse these fixtures. The payloads of `SessionStart`, `UserPromptSubmit` and `PreCompact` come from Claude Code 2.1.318 in print mode (`test/fixtures/claude/payloads.json`). The payloads of `Stop`, `Notification` and `PreToolUse` come from an interactive capture with Claude Code 2.1.358. That capture kept only field names, kinds, fixed words and counts, so the other values are made up. Print mode draws no status line, so the status line payload is built from the field names of the devflow HUD, which reads the live payload; checked against the Claude Code status line docs. The fixture marks it as not captured. The tests of the wrapper (`test/unit/statusline.test.ts`) parse it. An interactive capture replaces it.
- **Session reads.** The last-seen hook records worker activity, the session ID and the context percent. For `look`, `send` and `watch`, `src/sessions/live.ts` reads the interactive session list from `claude agents --json`. For `watch`, it also reads the time of the last status change from `sessions/<pid>.json` in the Claude Code config folder. `src/sessions/transcript.ts` reads session files, including open tool calls for `watch`. It reads the last 256 KiB and can read again up to the last 1 MiB. Factory does not write to either file. If a worker uses your home folder, Factory writes its hooks in your Claude Code settings folder.

### 4.7 Language, platforms, install and distribution

- **TypeScript on Node 22+**, built to one bundled file (from mars: dev mode from source, one bundled file for a release). Zod for config and state schemas, Result types and no throws in the logic (Dean's engineering rules). Commands come from one command table, not from three hand lists (a mars gap).
- **Platforms: macOS and Linux only.** factory needs tmux, git and a POSIX shell. On native Windows, `factory doctor` refuses with the remedy line `Use WSL, then run "factory doctor" there`. Every other command refuses with a line of the same form that names that command.
- **External tools:** `tmux`, `git`, `claude`, and the CLI of the board tool (`gh` for GitHub). factory replaces `jq`, `python3` and `glow` with its own code, so a new machine needs fewer tools. The minimum `git` version is 2.28, because `init` names the first branch of the config repo with `git init -b`. The check `tools` of `doctor` fails for Node.js older than 22. It warns about a missing tool and about tmux older than 3.0.
- **Portable parts:** the heavy-test lock is a token lock in a file of the per-user state folder. It has one platform branch: the start time of the holder. On Linux it comes from field 22 of `/proc/<pid>/stat`. On macOS it comes from `ps -o lstart=`. `factory machine` reads memory and load on both systems. The owner's clipboard command is a config value with a platform default. CI runs the full suite on an Ubuntu and a macOS runner. Tests of `machine` run both system paths with fixtures.
- **The heavy-test lock (`factory lock run`).** Only one heavy run of a user goes at a time. The command waits for its turn, runs one inner command, and frees the lock. §4.2 gives its exit codes and its stderr line.
  - **Line.** The double dash is required. The words after it are the inner command and its arguments. No shell reads them. No double dash, no command after it, and the flag `--json` each exit with `2` and run nothing. Any word before the double dash other than `run` exits with `2`. So does `--help` together with a double dash. `lock run --help` alone prints help and exits with `0`.
  - **Files.** The lock file `heavy-test.lock` and the priority file `heavy-test.priority` are per-user files (§4.3). The lock is per user on one machine. All nodes of that user on the machine share it.
  - **Lock rule.** The lock file holds a token: `<pid>-<start time>-<16 hex characters>`. A lock is stale only when the pid of the holder does not run, or when it runs with a start time that differs from the recorded one by more than 3 seconds. The age of a lock never makes it stale while its holder runs. These count as a live holder: an error from the check that the pid runs, a failed read of the start time, and a lock file that does not parse and is younger than 60 seconds. A lock file that does not parse and is older than 60 seconds is stale, with one warning. factory removes only a file. A folder at the lock path stays with all that it holds, and after 60 seconds the run exits with `1` (NOT STARTED). On macOS, `ps -o lstart=` gives the start time in UTC under the C locale. On Linux, it comes from field 22 of `/proc/<pid>/stat`, in clock ticks since boot, so a step of the wall clock does not move it. factory reads it again at each try, and it does not use the clock for it. Before it removes a stale lock, factory checks that the file still holds the token that it judged.
  - **Wait.** A held lock makes the run wait 5 seconds and try again until its turn comes. The wait has no time limit. The first held try writes one wait line on stderr: `warning: factory lock run: WAITING. ...`. When the take fails or gives an error, it exits with `1` (NOT STARTED) and runs nothing. Waiters have no fair order.
  - **Inner command.** It gets the environment of the caller and the variable `FACTORY_HEAVY_LOCK_TOKEN`, and nothing else. It runs in a new process group, and its stdin is ignored. factory forwards INT, TERM and HUP to that group only. A final step frees the lock by its token when the run ends. Two short windows have no stop handler (see the limits). A program that is not found exits with `1` (NOT FOUND).
  - **Hold.** The inner command has no time limit. A command that hangs keeps the lock until somebody ends it.
  - **Stop during the wait.** INT, TERM or HUP ends the wait. The run frees its own priority file, starts no inner command and exits with 128 plus the signal number (STOPPED).
  - **Priority.** Only `--priority` writes the priority file, with the same token rule as the lock. A second live priority run exits with `3` (PRIORITY HELD) and runs nothing. A normal waiter takes no free lock while a live priority file of another run exists. A priority file that does not parse, is over 256 bytes or cannot be read counts as no priority, with one warning. The run waits as before. A priority file of a process that ended also counts as no priority, with one warning. The priority run frees its file when it takes the lock, and in the final step. factory never signals a pid from the priority file.
  - **Nested runs.** A `lock run` is nested when its `FACTORY_HEAVY_LOCK_TOKEN` equals the content of the lock file now. It runs its command at once, takes no second lock and writes no priority file. The command stays in the current process group, with no forward handlers. Any other token value waits as usual.
  - **Limits.**
    - Other OS users on the machine are not covered. The lock is per user.
    - Any program of the same user can write or remove the lock file and the priority file. The lock keeps heavy runs apart. It does not keep other programs out.
    - A KILL of `lock run` can leave the process group of its inner command alive after the lock is free. Then a second run can start.
    - Two short windows have no stop handler: after the wait ends and before the inner command starts, and after the inner command ends and before the lock is freed. A stop signal in a window leaves the lock file, and the priority file of a `--priority` run. The next waiter removes them, because their holder has ended.
    - The start time has 1 second resolution on macOS and 10 ms resolution on Linux, with a tolerance of 3 seconds. A pid reuse inside the tolerance is not detected.
    - Two sessions with different state folders use two lock files and can run at the same time.
    - A stop of the wait exits with 128 plus the signal number, as a shell reports a signal.
    - The config key `heavy_test` stays in the schema, and no command reads it. The schema is strict, so a removed key would fail each config file that holds it.
    - There is no `lock status` command.
- **Install:** `npm i -g @dean0x/factory` (from 0.2.0), or `npx @dean0x/factory init`. FAC-M10 adds a Homebrew formula in `dean0x/homebrew-tap` and an `install.sh` for curl, with a SHA256 check (mars has none).
- **Release:** one `vX.Y.Z` tag on a commit of `main` starts `.github/workflows/release.yml`. The workflow runs the tests, checks that the tag, `package.json`, `package-lock.json` and the CHANGELOG section have the same version, publishes to npm and makes the GitHub Release from the CHANGELOG section. FAC-M10 adds the tap update. An early-access tag (`v*-ea.*`) is no release. The release trigger skips it (`tags: ['v*.*.*', '!v*-ea.*']`).
- **The publish job.** The job runs in the environment `npm-publish`, and a required reviewer can be set for it on GitHub. The job uses npm trusted publishing: npm accepts the publish only from this workflow and this environment, with no npm token in the repo. The publish has npm provenance.

### 4.8 What factory takes from mars and from firstmate

From **mars**:
1. Walk up from the current folder to find the config, and one "require workspace" check (`lib/config.sh:12-27`, `:128-134`).
2. Dev mode from source, one bundled file for release (`mars:16-31`, `build.sh`).
3. One tag fans out to GitHub Release, npm and the Homebrew tap (`.github/workflows/release.yml`).
4. An installer that is safe to run again, with env overrides and a final `--version` check (`install.sh`).
5. Output that knows if a terminal window is present, with an ASCII fallback, and spinners that do nothing on a pipe (`lib/ui.sh`).
6. Batch commands that continue after a failure and give a count at the end (`lib/commands/clone.sh:96-110`).
7. Black-box tests that run the real entry point in a temp folder (`test/test_integration.sh`).

factory avoids the mars gaps: a `version` field that is never read, no `--json`, only exit codes 0 and 1, `eval` of user input, and commands registered in three places.

From **firstmate** (github.com/kunchenguid/firstmate, MIT, read as untrusted data):
1. The code root and the private home are separate. The home is selected with one variable (`docs/configuration.md` L19–30).
2. A durable inbox plus a one-line doorbell, instead of long text typed into a pane (`bin/fm-send.sh`, `bin/fm-task-inbox-lib.sh`).
3. Node identity markers and a one-line registry entry for each child (`.agents/skills/secondmate-provisioning/SKILL.md` L16–40).
4. An explicit list of config items that a parent passes down, and items that it never passes (`bin/fm-config-inherit-lib.sh`).
5. A script-written upward channel, so a report does not depend on the model's memory (`docs/secondmate-parent-channel.md`).
6. Skipped for now (one machine only): a readiness check before the first use of a remote host (`docs/remote-secondmates.md`). factory keeps one part of it: a child folder that factory cannot read is "unknown", never "dead".
7. A fail-closed config parse (`docs/configuration.md` L1380–1382).
8. Upgrades by fast-forward only. A dirty home is reported and not touched (`bin/fm-update.sh`).

**Where each idea lands.** Each idea has a milestone:
- Idea 1: FAC-M1 and FAC-M2 (`--home`, the walk up, the factory list of §4.3).
- Idea 2: FAC-M4, as `factory send`, session names and assignment files, instead of the doorbell inbox (§4.12).
- Idea 3: FAC-M8. The code reads the id and the layer of a node from its `factory.yaml`, not from the marker `.factory/node.json`. `ping` returns them. `node tree` prints one line for each child from `children[]`, and one line for each node below a child, from the report files. It scans no folder. A child that shows another id shows `mismatch` and receives nothing.
- Idea 4: FAC-M8. One constant lists the config items that a parent passes down (§5.5). A test shows that owner, accounts and session settings never pass.
- Idea 5: FAC-M5 (the report core, with events that scripts write at merge and decision), FAC-M5b (the release event) and FAC-M8 (the rollup over children). `node tree` already shows the nodes below each child, from their report files (§4.12). What stays for FAC-M8 is the merged rollup in the report itself: a report holds rows for the direct children only (§4.14).
- Idea 6: skipped (one machine only, §5.3).
- Idea 7: done in FAC-M1.
- Idea 8: FAC-M3. `state pull` and `upgrade` move the state repo by fast-forward only. A dirty `.factory/` is reported with the file names and not touched.

factory avoids these firstmate choices:
- Its workers skip permissions by default when no config file exists (`docs/configuration.md` L1370).
- Its config is scattered over many one-token files.
- It installs by `git clone`, with no versioned release and no migrations.
- It supports one person only, and it caps the hierarchy at two levels (`VISION.md` L7, L38).
- It supports many backends, and each one adds test and maintenance work.

### 4.9 Recipes: one core, the kind of factory comes from the recipe

The core is general. It knows nodes, layers and roles, sessions, the inbox and reports, the owner's decisions, the board, capacity and the state store. It uses git only to keep its own state (the `.factory/` repo) and the config repo of the factory folder. It knows nothing of PRs, CI or the git repos of projects (§4.13). A test recipe with no git and a document as output runs `init`, `start --dry-run`, `doctor` and `status`, and no core, config or comms file imports a recipe (FAC-M6).

A recipe gives the parts that depend on the kind of work:
- the role template of each layer (§5.2);
- the work cycle: the steps, their order, and the proof that each step ran;
- the checks before an output is final;
- the kind of output (a PR, a document, a data set);
- the board mapping: which item kinds, labels and states the recipe uses;
- the board data: the queue key of `board.json` and the list of stages of an item (§4.10). The core holds no stage word;
- the request points: the steps that the link of a request can name (§4.10);
- its own config block and commands.

```yaml
# recipes/software/recipe.yaml
id: software
version: 1
output: pull-request
roles:                       # one role template per layer, counted from the bottom
  0: roles/worker.md
  1: roles/coordinator.md
  2: roles/manager.md
  3: roles/director.md       # FAC-M8; a layer with no template gets a `doctor` warning (§5.2)
stages:
  plan:    { applies_to: any }
  build:   { applies_to: any }
  review:  { applies_to: code }
  fix:     { applies_to: code }
  release: {}
gate: [ci-green, base-merged, threads-resolved, evidence, head-pinned]
tracker:
  kinds:  { work: issue, decision: "issue+label:decision", request: "issue+label:request" }
  states: { next: Todo, progress: In Progress, done: Done }
variants: [plain, devflow]   # variants/plain.yaml (default), variants/devflow.yaml (§2.2)
```

**An example with no software: publish a post.** A marketing factory uses the same core. Its recipe names the work cycle "draft, check, publish". The output is a post, not a pull request. Its one request point is `publish`. A worker drafts one post for one track. The check of the recipe says `READY` when the post has its review notes. The post waits on the board. The coordinator can ask the owner with a request that links to the post. Then it publishes the post. The commands `start`, `status`, `request`, `decide` and `dismiss`, and the board, work as they do for the software recipe. The core needs no word of the software recipe for this.

- A recipe is data plus prompt text. It runs no code, except the `install` and `detect` commands of a setup, and only after the user confirms them.
- factory comes with one recipe first: `software`. Its parts are the projects as git repos, the work copies, PRs, the merge check, CI and releases. The plain setup uses plain Claude Code. The devflow setup maps the steps of the work cycle to the devflow commands (§2.2).
- Other recipes, for example research or content, come later. They need no change to the core.
- Cost: medium now, high later. The split is mostly in this design and in the config schema. The FAC-M1 code already keeps the software parts in a few modules.

**Commands of a recipe**

A recipe adds commands to the command table through the hook `commands` of its entry (§4.14). The host supplies the recipe registry, node lookup and project selection. Its `openWork` method supplies the board and record operations. A recipe therefore imports no config loader, no command file and no command table at run time, and a test scans for such an import. The command table is the rows of the core, then the rows that each recipe adds, in the order of the registry. A name has one row, the first one, so a recipe can not replace a command of the core. A test fails when a recipe of the package names a command that the core or another recipe names.

- **`check <pr> [--head SHA] [--project P] [--home DIR]`.** The recipe adds this top-level command. It checks the PR identity, its head, its CI checks, the review decision and the merge state. It uses the merge state from GitHub and does not compare the head with the base branch. It names the board item of the PR, or the reason that a merge will change no item. It writes nothing. GitHub decides if the pull request can merge.
- **`pr merge PR [--wait [--retry]] [--repo OWNER/NAME]`.** The merge subcommand merges one head. With `--wait`, it waits for the checks to pass first. See §6.1.
- **`pr watch <pr> [--head SHA] [--project P] [--home DIR] [--retry]`.** The watch reads the checks of one PR at one head. Without `--retry`, it only reads. It never merges or approves a PR. A pass is a fact about the checks at the pinned head.
- **Retry.** With `--retry`, the watch can start a cancelled job again if GitHub confirms that it got no runner at the pinned head. GitHub also starts jobs that depend on it. A failure that does not qualify for retry ends the watch. This can include a failed summary check when the cause is not clear. A pass also requires each run affected by a rerun attempt to be complete.
- **The order of the steps is fixed.** First the command line: `<pr>` is one to nine digits with no leading zero (the rule of `item record`), and `--head` is a full commit id of 40 lowercase hex digits. A fault is exit 2 before any call of `gh`. Then the node and the project are found through the host object; `--project` is needed when the config lists more than one project (exit 2). The repo comes from the URL of the project, as for `item record`. A project with no GitHub URL is exit 2, and only repos on github.com are read. Then `gh` must be on the path; if it is not, the result is `UNREADABLE` at once. Then the watch starts.
- **A read.** Each read is one call of `gh pr view` with a fixed list of arguments: the repo as `github.com/<owner>/<name>`, the fields `headRefOid`, `state`, `statusCheckRollup` and `reviewDecision`, and the PR number after `--`. The head, the state, the review decision and the checks come from that one answer. No PR read passes `--admin`, `--auto`, `--rebase` or the merge subcommand. A test scans the read arguments for them. A read fails when `gh` exits with a code other than 0, when it does not answer in time, when the answer is over 262,144 characters, when it is not JSON, or when it does not fit the schema (an unknown value, or more than 500 checks). A read that fails is never a pass. A good read resets the count of failures in a row. The first good read pins the head, unless `--head` gives it, and pins the review decision. With `--head`, GitHub can show the old head for some seconds after a push, so a read of another head is ignored until the pinned head has shown once, for `prWatchPoll.headLagReads` reads at most: it counts toward no verdict and it sets no baseline. The next read of another head is `HEAD MOVED`. These reads are part of the 60. After the pinned head has shown once, another head is `HEAD MOVED` at once.
- **The bound.** The watch makes at most 60 PR reads, 60 seconds apart. A rerun attempt starts a new set of up to 60 reads. With `--retry`, the watch makes at most 3 rerun attempts and 240 PR reads. The watch can make extra reads of job and run details. If more jobs need a rerun than there are attempts left, the watch ends with `FAILED` before it reads job details. A retry proof reads each run at most once. The watch tests for a stop before each PR read, each proof read and each run read after a rerun. A stop ends a wait at once.
- **The checks of one read.** A check run counts when it is completed: `SUCCESS`, `NEUTRAL` and `SKIPPED` are passed, `FAILURE`, `CANCELLED`, `TIMED_OUT`, `ACTION_REQUIRED`, `STARTUP_FAILURE` and `STALE` are failed, and any other state is pending. A status is passed with `SUCCESS`, failed with `FAILURE` or `ERROR`, and pending with `PENDING` or `EXPECTED`. After each good read, the first event that applies ends the watch, in the order of the table below. If none applies, the watch waits for the next read.
- **The output.** The first line gives the result, the PR number and the pinned head, if known. The next lines give the check counts, if available, and the read count. `UNREADABLE` adds a line that tells you what to do. `--retry` adds `Reruns: n of 3`, for at most 5 lines instead of 4. If `gh` does not confirm all attempts, that line also gives the count, for example `Reruns: 3 of 3 (2 not confirmed)`. The output includes no text from `gh`. `--json` gives `factory.pr-watch/v1` with `schema`, `result`, `pr`, `head`, `counts` and `reads`. With `--retry`, it adds `reruns` and `rerunsNotConfirmed`. These are the total attempt count and the count that `gh` did not confirm.

| Word | Exit | The watch ends when |
|---|---|---|
| `HEAD MOVED` | 3 | the head of the PR is not the pinned head. With `--head`, only after the pinned head has shown once, or after `headLagReads` (3) reads that show another head. |
| `MERGED` | 3 | the PR is merged |
| `CLOSED` | 3 | the PR is closed |
| `REVIEW CHANGED` | 3 | the review decision is not the one that the first good read gave |
| `NO CHECKS` | 3 | the first 2 reads are good, show the pinned head and show no check (the first 60 s). No check on read 1 alone never ends the watch. |
| `FAILED` | 3 | a check failed and the watch cannot retry it |
| `PASSED` | 0 | at least one check exists, every check passed at the pinned head, and each affected run is complete |
| `NO CHANGE` | 3 | the last set of reads ended with no verdict or rerun |
| `STOPPED` | 3 | the parent process changed, or INT or TERM came. HUP does not end the watch, so a lost terminal does not end it. |
| `UNREADABLE` | 1 | 3 reads failed in a row, or `gh` is not on the path |

A usage fault is exit 2. A stop is exit 3 for `pr watch`; a stop of `lock run` is exit 128 plus the signal number. Known limits: `gh` gives at most 100 check contexts a page, so a pass covers the contexts that `gh` gives. `SKIPPED` and `NEUTRAL` count as passed, as GitHub counts them for a required check. A printed verdict can be up to 60 s old. A KILL ends the watch with no verdict line, because no program can catch it.

### 4.10 Board connector

factory does not build its own review desk. The board, the requests and the decisions live in the team's board tool. The owner chooses the tool in `tracker.kind`. The config key `tracker` stays.

**Two words, one part.** This design says **board connector** for the part of factory that talks to one board tool. Dean says "provider" for the same part.

**Owner view.** The review desk page of today is a supported owner view, and the owner can choose it. It is not part of the core. Until FAC-M11, it reads the local files. The page only reads. A page answer is a board event. It shows and wakes, and records nothing. From FAC-M11, the owner chooses the `artifact` connector, and factory renders and publishes the page (see "Board connectors"). factory always keeps the local board, with any board kind and any owner view. The local files are the source for the views. Every string in the files is untrusted text.
- **The format promise.** The format of the local files is a promise to the page: the file names `board.json`, `waiting.json` and `decision-log.json`, their top keys, and their item keys. `board.json` can hold `epics`. An item can hold `issues`, `result`, and a parent ID in the field that the setup declares. See [the format promise on the commands page](commands.md#use-the-local-board) for defaults and JSON forms. A rename of a key needs an upgrade note (§4.5). The unit tests of the `local` connector read a fixture board of this format.
- **The limit.** The page of this workspace reads a factory board only after FAC-M7. Until then it cannot read the files that factory writes.

**One board for many repos.** Can one board show the work of many repos? Yes, GitHub Projects can hold issues from many repos. Not verified yet: FAC-M3 proves it with two repos. Factory uses one project for all the repos of a factory. FAC-M3 runs the real commands on two repos before the board connector is built. Jira and Linear are a separate question. Not checked yet: FAC-M9.
- **The bound.** One list call reads one board. It uses `--limit <cap+1>`. If the board holds more than the cap, the output has a line "more than <cap>" and does not print the rest.
- **The filter.** The server filters the list (`--query`), also by repo. The reader does not filter the full list.
- **The owner rule.** The owner of the project must reach every repo that the factory lists. The board shows only the items of the listed repos.
- **The token scopes.** A read needs `read:project`. A write needs `project`.
- **The items of the factory itself.** With `local` they are in `.factory`. With `github` they are issues of the config repo.

**The choice of the board.** The user picks the board tool at setup, as in devflow. `init` takes `--tracker <id>` (`local`, `artifact`, `github`), `--items` and `--decisions`. `artifact` comes in FAC-M11 and `github` in FAC-M3. A board plugin is not an answer of `init`. The user installs the plugin, then runs `factory tracker set plugin:<package>` (§4.15). Jira and Linear are board plugins (FAC-M9). Later, `factory tracker set <id> [--project P]` changes it, and `factory tracker status` prints the board of each project and the result of the privacy check. `init` and `tracker set` check the decision store before they write anything. They exit 1 when the store is public, and the remedy is `factory tracker set <id> --decisions <private repo>` (§4.3, "Errors and warnings"). A node has one default board, and a project can override it (as devflow does: one machine can work on a Jira repo and a GitHub repo side by side). `item add --project P` goes to the board of P. The decision store is always the one of the node.

**One connector contract.** Every board connector speaks the contract `factory.board-connector/v1` (§4.15). The contract has 18 operations, and `describe` and `check`:
- item: add, update, move (change the state or the stage), close, list, note;
- track: add, list, update;
- epic: add, update, list, remove (see "Epics");
- decision: ask (an item with the options, made by `request add --option KEY=TEXT`), read (the answers);
- doc: link (attach a file, or link a repo file), unlink;
- changes: read comments, label changes, assignee changes and open or close changes since a cursor, each with its author;
- `describe`: the connector gives its contract version and the operations that it supports (§4.15);
- `check`: the connector tells `doctor` if its CLI is present, configured and authorized, and which scopes it needs. The output has check names and scope names only (FAC-M11).

The intro of §8.2 lists the 18 operations. Each command of that table calls one of them, or none, as its column "Board operation" shows. A connector calls its vendor CLI with an argument list, never with a shell. It sends item text on stdin or in a file (§4.15, "Limits").

**The one rule.** The board holds the truth. The local board is the cache. This is the only place that states the rule, and other sections point here.
- **Reads.** A read may come from the cache. The planned board watcher refreshes the cache. Offline work only reads, except `factory decide`.
- **Writes (board-first).** A write goes to the board first. The cache changes after the board answers. A board that does not answer fails the write (exit 1), and the cache stays as it was. A write with no answer before the time cap has the result "unknown", because the board may hold it. Each item carries its factory id, so a refresh finds the item and a retry makes no second item.
- **Refresh.** For items, tracks and notes, the board wins. The refresh copies the state of the board into the cache. A difference is a drift line that names the item id. The drift check has a cap, and past the cap the line says "more than <cap>".
- **Records.** The decision log is never a cache. A refresh never changes it. A difference between the board and the decision log is one drift line.
- **The one write with no board.** `factory decide` writes the decision log and the profile record first, and it works offline. With a hosted board, the comment on the item comes second. A failed comment is a warning, and the record stays.
- **Cache-only data.** An operation that `describe` does not list stays cache-only, with a mark. `tracker status` shows one line for it. This data is outside the drift check.
- **Two named kinds.** With `local`, the local files are the truth, because there is no other board. With `artifact`, the items also live in the local files (see "Board connectors").

**Owner fields (FAC-M5).** The setup names the owner's own item fields and the allowed values of each, for example a priority, a type, and the worker. The core has no default field and no default value. The values of this workspace (the priorities `P0`, `P1`, `P2` and its type names) come from the sample setup in `examples/`. The board part of that sample setup, `examples/factory.board.yaml`, is in the package from the local board of FAC-M5. It is a `factory.yaml` with a `board` block (§4.4), and a test loads it through the real config schema. The other parts of the sample setup come with FAC-M6. The item operations of the contract carry these fields. `item` sets and shows them, and it refuses a field that the setup does not name. The keys `values` and `required` of a field are help text. A field with the target `row` loads and has no use. `local` keeps the fields in its files. FAC-M3 maps each field to a GitHub label or a Projects field, and FAC-M9 maps them for the Jira and Linear plugins. A script can read the fields, so an owner rule such as a priority gate needs no model read of the item text. A field with the target `request` checks the text of the label with its name in the field list of a request. It adds no key to the request. The kind `text` holds any text that is not empty.

**Tracks and stages.** A track is a named stream of work with its own roadmap. A worker is not a track. A stage is where a work item is on the board. It is not a step of the work cycle (§4.9), although the word review is in both lists.
- **Tracks.** `board.json` has an optional top key `tracks`. Each entry has an `id`, a `name` and a `roadmap` flag. The flag is a boolean. An id is lowercase, starts with a letter and has at most 32 characters. A name is a text that is not empty. An absent key reads as an empty list. `init` writes an empty list, and the first `track add` makes the key when it is absent. A value that is not a list, or an entry with a bad id, name or flag, stops the read (exit 1) and names `board.json`. An item names its track in the key `track`. `item add --track` and `item update --track` take a listed id only. Another id is exit 2, and the message lists the ids. `track update ID --name TEXT` renames a track. `track remove ID` refuses with exit 1 while an open item names the track. Both refuse an unknown ID with exit 2.
- **Stages.** The recipe gives the list of stages, as it gives the queue key. The software recipe lists `ticket`, `planning`, `plan-review`, `plan-approved`, `building`, `review`, `fixes`, `merged` and `released`. A recipe with no list leaves the stage unknown. A new item gets the first stage. `item move ID --stage STAGE` sets the stage, keeps the status, and prints the id with the old and the new stage. An item can skip stages and go back. For example, an item can move from `ticket` to `building`. A move to the stage that the item has is exit 0 with no commit. An unknown stage is exit 2, and the message lists the stages. The command takes `--state` or `--stage`, and not both. A stored stage that is not in the list shows with a mark. The list comes from the recipe, so the command works in a factory with no `board` block.
- **The stage of a record.** The record check of the recipe gives the stage that it sets. In the software recipe, `item record` sets `merged` (see "The record check of a recipe" below). The release flow (FAC-M5b) sets `released` later. A person or a session can also set each stage with `item move`. The core source holds no stage word.
- **A stage is display data.** The status of an item alone decides open, closed and idle. A stage move keeps the status, and a close keeps the stage. The coordinator moves the stage at milestone events.

**Epics.** The local board holds optional epic records in `board.json`. See [the commands page](commands.md#use-the-local-board) for the forms, limits and legacy labels.
- **Writes.** `epic add --title` creates a new record on each call. `epic add --from-label` creates a record and changes every exact match in one commit. `epic update` changes supplied record values. `epic remove` refuses while an open or closed item names the ID. Removing the last record removes the `epics` key.
- **The record.** An epic has an ID and a title. Its project and priority are optional. No rule derives the priority from the items.
- **The items.** An item can have an epic and a track, but neither is required. Epic IDs are display data.
- **Planned view.** FAC-M5b describes an epic view. In that view, the items of an epic give its column. Any item in progress gives In progress. Else any next item gives Next. Else any open item gives Later. Else an epic with items is Done. An epic with no items is in Later. The `board` block (§4.4) has the keys `in_progress` and `closed`, and it has no key for next or later. So the state `in_progress` gives In progress, the state `closed` gives Done, and each other state gives Later. A key that names the state for Next is a FAC-M11 decision.
- **The progress.** The progress of an epic is the count of its items at each stage of the recipe (see "Tracks and stages") and "done/total". The number done is the count of closed items.
- **Hosted connectors.** How `github` holds an epic is an open point for FAC-M3.
- **The contract.** The local connector implements `epic add`, `epic update`, `epic list` and `epic remove`.

**The local board (FAC-M5).** The commands `item`, `track`, `epic` and `request` write the files `board.json`, `waiting.json` and `decision-log.json` of the state folder.
- **Items.** `item add` writes a new item with the first state and stage unless `--state` selects another state. Use `--id B-n` to choose a number above the highest item number. A repeat without that flag adds another item. `item update` applies field, state and stage changes in one commit or makes no change. It checks cross-record rules under the board lock. `item close` accepts result flags as well as an optional reason. A close keeps the item and its id. `item add` and `item update` can set the worker field, also when it holds another worker (see "Take a worker off an item"). The order of `items` in board.json is the order of the items. `item rank` changes it. Every other write keeps it, and `item add` puts a new item last. The order is one list for each board. `item rank ID --after ID | --first | --last` takes exactly one place flag. `--after` puts the item directly after the target, `--first` at the start and `--last` at the end. The item and the target must be open items of the board, and the target can have any state. A closed item, an id that is not on the board or the same id for the item and the target gives exit 2. A rank changes only the order of the stored items: only the item moves, and no stored item changes. A check under the lock compares the count, the ids and each stored item of the old and the new list, and a difference is exit 1 with no write. The text is `B-5 rank: after B-3`, `B-5 rank: first` or `B-5 rank: last`. A rank that changes nothing adds ` (no change)`, exits 0 and makes no commit. A change makes one commit of `board.json` only, with the subject `chore: rank item B-5`. The JSON is `{schema: factory.item/v1, action: "rank", id, after, place, changed}`, with `after` null for `--first` and `--last`.
- **Optional item data.** A reader uses a default for an absent key. A read or a no-op leaves the old board bytes unchanged. On a board file that factory wrote, a change to one item keeps the bytes of the other items.
  - **Fields.** One optional field of `kind: item` and `target: item` can hold the parent ID. `--parent` needs this field and cannot name the item itself. The board permits cycles. `--clear` removes an epic, track or optional item field. A clear of the worker field does the same as `item unassign`.
  - **The stage copy.** `item add` stores the key `stages`, a copy of the stage list of the recipe at the add. A recipe with no list stores no key, and an item from before this key has none. Only `item add` writes it, and `item move` still checks a stage against the list of the recipe. The copy makes a view independent of the recipe code. With the stage list of the software recipe, it costs 182 bytes for each new item, and the cap of 1 MiB for the board file stays.
  - **Docs.** `item doc` stores the factory path, named folder reference or web address. For a file, it checks that the file is there, and does not open it. It does not open a web page. `--remove` matches the exact stored entry and needs no file. `doc_folders` is local only. `upgrade` preserves it. A view resolves a folder doc only from the config of this machine.
  - **Issues and results.** Issue references compare without regard to letter case. They do not cause a GitHub call. A result records a kind and optional reference, version, time and text. The close command only changes the parts it gets. The first result needs a kind. Issues and results are display data.
  - **The notes.** `item note ID TEXT` adds an entry to an open or closed item. `item close ID --reason TEXT` closes an open item and adds the reason as a note in the same commit. A plain close does not check or change `notes`. If the item is closed, a close with a reason exits with code 2. Use `item note` to add a note to a closed item. Each write makes one commit of `board.json` only.
    - The `notes` key holds a list of `{text, at}`. `text` has no spaces at either end, and `at` is the UTC time of the write under the state lock. A reader treats an absent key or a value that is not a list as no notes. The command refuses to add a note if the stored list or an entry has the wrong form. It exits with code 1, names `board.json` and leaves the board unchanged. It keeps any extra keys of valid entries.
    - The CLI checks the item id, then the text form. The text must be one line that is not empty after removal of spaces at its ends. A line break anywhere or an empty reason gives exit code 2. If the text starts with a dash, use `item note ID -- TEXT` or `item close ID --reason=-TEXT`.
    - A note uses `chore: note item ID: TEXT`. A close with only `--reason` uses `chore: close item ID: REASON`. A close with result flags uses `chore: close item ID`.
    - A note is text from its writer. It is not a decision record. Read the notes in `board.json` or the `.factory` git history.
    - Each note rewrites the full board and adds a copy of the file to git. The 1 MiB board file cap still applies. No command removes or edits a note. To make space, remove an old note from `board.json` by hand. The history retains the old text.
    - If a write fails after the commit or the result is unknown, check `git log` in `.factory` before you try again. A repeat of `item note` can add a second copy of the text.
  - **The JSON.** The item object keeps its eight original keys and adds `issues`, `result` and `unreadable`. A list row keeps its eight original keys and adds `docs` before those three keys. Invalid stored issue or result values stay in the file. They give the same default as an absent key and add the key to `unreadable`. A write to a bad key fails. The item object has no `notes` key. `item note --json` adds only the new `{text, at}` as a top-level `note`.
- **The list.** `item list` prints a header and one line for each track, with the counts by stage. A track with one item shows that item and its stage on its line. Items with no track show under a no-track label. `item list` with a track, epic or parent filter uses a detail table with a stage column. Items must match each supplied filter. Matches stay in board order. `listItems` and the items of `board --json` give the same order. Without `--all`, the list hides only items in the closed state that the setup specifies. If the setup has no closed state, the list does not filter by status. The text output has at most 20 lines, with at most 17 track lines. When there are more tracks, the last line names the track flag and gives the count of tracks not shown.
  - `item list --json` gives one `factory.item-list/v1` document. Its keys are `schema`, `all`, `track`, `items`, `epic` and `parent`. Omitted filters are null. The list has no row cap. It does not open docs. The format and 500-item cap of `board --json` do not change.
  - The list reads the board without a lock. If the selected track disappears between reads, the command exits with an error. The output is display data. In JSON, a string value is as it is stored. `--follow` takes no `--json`.
- **The follow loop.** `item list --follow` draws the list again at each change of the board file. It polls every 2 seconds. A signal (SIGHUP or SIGTERM), a failed write, a change of the parent process, or a stdout that is not a terminal ends it, and each of these is checked at every tick. It is the one loop with no count bound. The view slot of the window `view` runs it (§4.11).
- **Requests.** `request add --title TEXT --question TEXT [--option KEY=TEXT]... [--recommend KEY]` puts a request in `waiting.json`. It gets the next number `D-n` above the highest number in the waiting file and in the decision log. `request list` shows the open requests. `request close ID` takes a request out of the waiting file and writes a log row "closed with no answer". The number is never given again. `request close ID --decision TEXT` closes the request with an answer in free words. `--made-by NAME` says who gave the answer, and the row keeps the name in the key `given_by`. Without the flag, the row has no such key and the output says "not stated". `--made-by` and `--since` need `--decision`. The connector operation is `closeRequest(id, settlement?)`. `request update` corrects an open request, and `request rank` changes the order.
- **Request context.** `request add` accepts these keys. A bad flag value is exit 2 with no commit.
  - `--kind decision|command|information` stores `kind`, with `decision` as the default on every add. It is a label of the asker. Use 1 or more options. Only an information request can have no options.
  - `--field LABEL=TEXT` stores the ordered list `fields: [{label, text}]`. Repeated labels are refused.
  - `--why KEY=TEXT` stores `why` on the named option. An unknown or repeated key is refused. Fields and reasons split at the first `=` only.
  - `--doc DOC` stores `docs` in flag order. A repeated entry is exit 2. It accepts the same forms and checks as a new link from `request doc`.
- **Information without options.** An information request can store `options: []`. It can close without an answer, but `decide` refuses it.
- **Decision text.** `--decision` can have more than one line. `decide read` shows the full text, with a mark on every row, at the width of stdout or 120 columns. The owner note is one line.
- **Linked requests.** `request add` takes `--item`, `--ref` and `--head` together. The item must be open. The record check sets the point and checks the reference and head. For the software recipe, the point is `merge`, the reference is the PR number, and the head is a full commit id of 40 lowercase hex digits. The link uses four fields. The link is information: `decide read` shows it, and `check` and `pr merge` use it to find the board item. When a linked request closes, the log row keeps `point`, `board_item`, `ref` and `head`.
- **Request doc links.** `request doc ID TEXT` adds a doc to an open request. It takes the three forms of `item doc`, with the same checks of a new link. `--remove` matches the exact stored entry and needs no file and no folder. An unknown id is exit 2. One commit makes the change, and the message holds only the id. A repeat makes no commit. The request title, question, options and group do not change. A file can change after the link, so a view must look for the file again.
- **Correct a request.** `request update ID` changes the title, question, kind, group, options or fields of an open request. Use the flags of `request add`, with `--now` or `--later` for the group. A given part replaces the stored part. `--option` replaces the whole option list, with its recommendation and reasons. `--field` replaces the whole field list. The other keys keep their values. The command takes no docs. The whole new entry must pass the rules of a new request. It refuses an unknown id with exit 2. A linked request keeps its four link fields. An update with the stored values makes no commit. Any session can run `request update` and `request rank`.
- **Change time.** Each change by `request update` or `request doc` stores `changed_at`, an exact UTC time of the same form as `opened_at`. The new time is always later than the stored time, also when the clock goes back. If a request changes while `decide` runs, `decide` stops and records nothing.
- **Answer the text that you read.** `decide` and `request close --decision` take `--since STAMP`. `STAMP` is the `changedAt` of the text that you read, or its `openedAt` if the request never changed. If the request has another time, the command exits 1 and closes nothing. The message gives the command with the new time.
- **Order of the requests.** `request rank ID --first|--last|--after ID` moves one open request in the file order. `request list` shows that order. No entry changes, so the change time stays. A rank to the same place makes no commit.
- **The strict read of a request.** Missing kind and fields read as null, and missing docs read as an empty list. An unknown kind or a value in a wrong form is exit 1. The log row keeps the full text of the request. The profile record shows the kind, the fields and each reason of the asker, with text escapes. It shows no doc paths. The full request text makes the decision log fill faster, and its 1 MiB cap stays.
- **Request readers.** `request list --json` adds `kind`, `question` and `changedAt`. Each request row of `board --json` also has `changedAt`. Missing or unknown kind reads as `decision`; question is text or null. The older keys and the option key list stay, and the text table does not change. Full item and decision cards use only the texts of `.factory/board.json` and `.factory/waiting.json`. A view reads missing context lists as empty and a missing option reason as no reason. No view code lives in the core.
- **Use the same version.** Update your terminal and all sessions together.
- **The record check of a recipe.** `item record ID --ref REF [--project PROJECT]` runs the record check that the recipe of the node gives: the hook `recordCheck` of the recipe entry (§4.14). The hook holds the stage that it sets, its help words, a parser of REF and the check. A recipe with no hook makes the command exit 2 with no write.
  - **The software recipe.** REF is the number of a PR (one to nine digits, no leading zero). A bad REF is exit 2 before any call of `gh`. The check reads the PR with `gh pr view`. It passes for a merged PR of the GitHub project. A fault of `gh`, a PR that is not merged and a project URL that is not on GitHub are exit 1 with no write. The project is the project of the worker that the item names, else the one of `--project`. The command never merges.
  - **The write.** When the check passes, one commit sets the stage and the closed state, sets `merged_pr_head` to the head commit of the PR (never the merge commit). If the item lacks `result`, the same commit adds `kind`, `ref` and `at`. An item keeps the first head that it records: a PR with another head is exit 1. Two items can record the same PR. A second run with the same result makes no commit.
  - **The output.** The text is `Recorded ID: SUMMARY`, and for a second run `ID: SUMMARY already recorded`. With `--json` it has the keys `action`, `id`, `stage`, `ref`, `head`, `summary` and `changed`.
- **Take a worker off an item.** `item unassign ID` deletes the worker field of the item, keeps the stage, the state and every other key, and adds the id of the former worker to the item key `unassigned_from`, once. `item update ID --clear FIELD` on the worker field does the same, and an update that sets another worker also keeps the id of the former one. Core field names, such as `merged_pr_head`, `unassigned_from`, `stage_at`, `epic`, `stages`, `release_group`, `notes`, `docs`, `issues` and `result`, are reserved. No owner field can shadow them. A `board` block with an owner field of one of these names fails the config check, and the error names the remedy: rename the owner field. A stored key of such a name on an item or a row stays, and the owner moves or removes the value by hand.
- **The decision log.** `request log --title TEXT --decision TEXT [--made-by NAME]` writes one row of `decision-log.json` for a decision that no request asked for, for example a decision of a plan. The `item` text of the row starts with the next decision number, as for `request add`. One locked commit writes the row, and no request enters the waiting file. Each repeat adds a new row. The row holds the keys `item`, `decision`, `date` and, with `--made-by`, `given_by`. `decide read` reports this row as `closed`.
- **Writes.** Each write command takes the state lock once. A save commits only the files of the change. If a board file has an earlier edit that is not in a commit, the save commits that edit too and prints one warning. A command that changes no text compares its file with the last commit. If they differ, it commits the file with a warning that says so. The save checks each new text against the cap of 1 MiB before it writes a file. A text over the cap is exit 1, and nothing is written. With a hosted kind, the board holds the truth and the local board is the cache (the one rule above). Board-first writes come in FAC-M11 and FAC-M3. Until then, the commands use the local files with every kind, and `doctor` warns.
- **Reads.** `item list`, `track list`, `request list` and the work item port read the board with no lock. A read can show a mix of two commits until the next redraw corrects the view. A file that is corrupt, is not valid UTF-8, or holds a repeated id is exit 1 and the message names the file. A read of any other file keeps the lenient decode.
- **Text.** A command that prints a stored title, track name, stage, question or field value shows it as one line of at most 120 characters. A line break or a tab becomes one space, and each other control character shows as an escape.

**Board connectors.** The package holds three connectors: `local`, `artifact` and `github`. They use the same interface as a board plugin (§4.15, FAC-M11).
- `local`: files in `.factory/` (`board.json` and `waiting.json`, as in the setup of today), for a node with no network or no board account. It is the truth for the `local` kind, and the cache of every other kind (the one rule). `factory item list` and `factory request list` show the items; factory has no other view of its own. The owner answers a decision in the CLI with `factory decide <D-n> <option>`. `local` is also the test double of the connector: the contract tests run against `local` and against each real connector. In this workspace, the review page and the scripts of today stay as the owner view until FAC-M11. They read the `local` files (the format is a promise, see "Owner view"). The page only reads.
- **The change feed of `local` (FAC-M11).** `local` has a change feed, so `changes read` has events and the planned board watcher works with it. An event of the feed is a board event: it only wakes the coordinator. Its author is `session` or `terminal`. The feed has a size bound, and a cursor that is not valid gives "unknown". The board watcher skips the writes of factory itself.
- `artifact` (FAC-M11): the review page as a board connector. A script renders the page from the local files.
  - **Items.** The items, tracks and requests of `artifact` live in the local files. This is the one named exception to board-first writes. The page is a view that factory renders, and a page records no decision. A failed publish never fails a write.
  - **Render.** The render escapes HTML, and the data block escapes `</script>`. The page data holds no password, no token and no machine path. The page text never goes into model tokens.
  - **Board layout.** The page shows one board. Waiting on you comes first, when it has items, with a fixed width of 322px. The story columns follow, each at least 294px wide. The last story column is Merged. It shows the done items that are merged and not released. A released item leaves the story columns. One Releases column comes after Merged. It has one card for each project with a release. A card shows the project, and the version and the date of the last release of that project. A release is a tag `vX.Y.Z` with no suffix that is published: it has a GitHub release, or the registry of the project (npm, crates.io or PyPI) has that version. A tag with only a changelog section is not a release, and an early-access tag gives no card. The notes of the card come from the GitHub release, else from the section of that version in the changelog. The notes are text from outside, so the page shows them only as plain text and cuts them at 4000 characters. The board scrolls sideways at every width, and the page itself never scrolls sideways. The board adds no scrollbar of its own. While columns are hidden at the right, a soft fade and a small "More" arrow show at the right edge. They go away at the end of the scroll. The cue takes no clicks, and it has no motion when the user asks for reduced motion. On a phone each column is about the width of the screen. The review page of today uses the same layout, so the two stay aligned.
  - **Publish.** Factory prints one `PUBLISH:` line with a file path, only when the page changed, at most once for each set interval. A session reads the line and publishes the file with private visibility.
  - **Read.** A read of page answers is planned. `factory decide read` uses the local board only. Page answers are board events.
  - **Privacy.** The page counts as the decision store. `factory tracker set artifact` asks the owner, in a terminal window, to confirm that the page is private. Factory keeps the answer for the node, outside the shared file. With no answer on record, factory prints no `PUBLISH:` line and exits 1 (§4.3, "Errors and warnings"). `doctor` warns "page privacy not checked", names the manual step, and never passes the check.
  - **The exception to the CLI rule.** `artifact` calls no vendor CLI, because the `claude` CLI has no command that publishes a page. This is the one named exception to the rule of "One connector contract".
- `github` (the default, FAC-M3): issues plus a Projects board, through `gh`. factory already needs `gh` for the `software` recipe. It is an internal board plugin.
- **Board plugins.** A user adds a board connector as an npm package. FAC-M11 builds the loader. The plugin runs in the process of factory, and the install is the trust decision (§4.15). Jira and Linear are board plugins (FAC-M9): the same contract, through their CLI. A plugin takes its options, for example a site and a key, in `options` of the `tracker` block of `factory.local.yaml` (§4.4). `factory plugin test <package>` runs the contract suite against it.
- No review desk of its own. factory builds no review desk of its own. The review page stays a supported owner view that the owner can choose, and from FAC-M11 it is the `artifact` connector. No board kind is named `desk`. The extension points let a person add a reader (§4.14).

**Decisions.**
- A decision is an item with the `decision` label. Its body has the question, the options and a recommendation.
- The owner can write the answer on the item as a comment `/choose <option>`, or as a label `choose:<option>`. A comment or a label only shows the answer and wakes the coordinator. It records nothing. A page answer is a board event. It shows and wakes, and records nothing.
- `factory decide <D-n> <option> [--made-by NAME] [--note TEXT] [--since TIME]` records the answer at once and asks no question. It runs in a terminal window and in a session. It takes the request out of `waiting.json`. It writes one row in `decision-log.json`, one profile record in `decision-profile/decisions/` and one line in `decision-profile/log.md`, all in one commit. The row holds the option, the time in `at`, the full text of the request in `request`, and `given_by` when `--made-by` names a person or a session. An unknown option is exit 2, and the message lists the keys. A request has one answer: `decide` on a closed request is exit 2 and changes nothing. A change of a decision is a new request. With a hosted board, `decide` then adds a comment to the item (FAC-M3). A failed comment is a warning, and the record stays.
- Until FAC-M11 and FAC-M3, `decide` with a hosted kind uses the local files, as every board command does.
- An *ask* is a request that links to one PR and one board item (see "Linked requests"). The owner answers it with `factory decide`.

**Read a decision.**

`factory decide read <D-n> [--json] [--home DIR]` shows one request of the local board and its answer. It runs in any session, takes no lock and writes nothing.

The first text line says that the request is open or closed. The next lines show the title, the kind, the question and the options. For a closed request, the output also shows the answer, who gave it, the time and the note. For a linked request, it shows the point, the board item, the reference and the head. A part that the board files do not hold does not show.

| Exit code | Meaning |
| --- | --- |
| 0 | The request is closed. This includes a request that closed with no answer. |
| 1 | The request is open, or the board files cannot be read. |
| 2 | No id, a bad id, an unknown id, an extra argument or a flag of the answer form. |

The request id has the form `D-1`: one to nine digits, with a first digit from 1 to 9. The `--json` object has the schema `factory.decide-read/v1` and these fixed keys:

- `schema`, `id` and `state` (`open` or `closed`).
- `title`, `request_kind`, `question` and `options`.
- `option`, `option_text`, `decision`, `given_by`, `date`, `at` and `note`. `decision` is the stored answer: the key of an option, or free text. `option` and `option_text` are null when the answer names no option.
- `point`, `board_item`, `ref` and `head`, the four parts of the link.

A value that is not there is `null`. The display texts hold escapes for control characters.

**Board accounts.** factory does not look at which account anyone uses on the board. The owner, the coordinator and the workers can share one account, or use more than one. A separate account for the agents is optional, and it is the owner's own GitHub choice. factory has no setting for it and no check of it.
- A board event records nothing, with any account setup. A comment, a label, an assignee change and a review can wake the coordinator and show an answer.
- `factory decide` and `factory request close --decision` record a decision.
- Designs and plans: the `doc` operation links the repo file (GitHub shows Markdown), or attaches it.

**Changes and wake-up.** There is no live push to a local session without a webhook server. So the planned board watcher calls `changes read` at a fixed interval (`tracker.watch_interval`), with a bound on the number of reads per run. With a hosted board, it calls the board CLI. With `local` and `artifact`, it reads the local change feed at a fixed default interval, and it calls no CLI. The board watcher also refreshes the cache. The coordinator reads these board events:
- a comment `/choose <option>`, and a mention of the coordinator;
- a label added or removed, for example `choose:<option>` or `ready` (a work item is ready);
- an issue or item opened or closed.

Every new event wakes the coordinator, whatever account wrote it. An event only wakes the coordinator and shows what was written. It records nothing (see "Board accounts"). An assignee change is read, but it assigns nothing. A card moved on a Projects board is not read for now; the owner uses a label for that signal. The board watcher calls no model. For each new event, it writes one record (FAC-M11 sets its format) and types one constant wake line through `src/comms/` (§4.12). From FAC-M11, `factory start` starts the board watcher in the window `ops` for every kind of board (§4.11).

**Privacy.** An issue in a public repo is public. Decision items can hold private facts. So the default decision store is a private repo, or private draft items in a private Project. `factory doctor` fails when the decision store is public, and warns when it is not set. The `local` store is private: it is the node's own state repo, with no remote. The `artifact` page counts as the decision store, so factory asks the owner to confirm that it is private (see "Board connectors").

### 4.11 Sessions in tmux: workers, view and the lifecycle

**Layout.** `factory start` makes one tmux session per node, named with the node id. It has these windows:
- **workers**: one pane for each worker. The workers keep running there.
- **view**: the coordinator, plus one slot. The slot shows the board pane (see "The live board" below), or a worker on request (`factory worker summon <worker> [--for 15m]`). When the time ends, the slot shows the board pane again.
- **ops**: the planned board watcher (§4.10). From FAC-M11 the window exists for every kind of board, because `local` and `artifact` have a local change feed. `start --dry-run` lists it.

`factory start` attaches when the session runs already. It never starts a second coordinator for the same factory folder. Before it attaches, it finishes the open sessions of the recovery record (below). Then it prints one warning that names each other recorded worker with no live pane (a pane whose program ended is not live) and no stop mark, and the command that starts it: `factory worker resume <id>`, or `factory reboot` to start them with the other workers. It names each worker that a stop mark holds on a line of its own. It resumes no other worker, because a worker that was stopped on purpose stays stopped. With `--json`, the object has `workersWithoutPane`, the ids of every recorded worker with no live pane that this run did not start, the stopped ones too, and the key is absent when there are none. A fault of these steps is a warning. The pane options are `@factory_home`, `@node`, `@slot`, `@slot_summon` and `@worker` (the worker id, on a pane of the window `workers`). `@slot_summon` is on the board pane. It holds the summoned pane and a random token while a summon is active, and it is unset when the board is in the slot (`worker summon` and `layout`, §4.6).

**After a machine restart.** A machine restart kills the tmux server. `factory start` on a dead server starts the coordinator, and then resumes each recorded worker from the last-seen files. Each worker resumes with the session id that its last-seen file holds. So a machine restart needs no tmux-resurrect scripts. The id rule: a session id enters a command line only in UUID form, and only for a worker that the config or the state knows. For a last-seen file with any other value, factory names the file, starts nothing for it and goes on with the other workers. `restart` and `reboot` use the same path, so they apply the same rule.

A worker that a stop mark holds stays stopped (§4.6), and the JSON report lists it under `stopped`. The recovery reads the mark at the turn of the worker and again directly before its pane, so a worker that a person stops during the run stays stopped. A power loss can leave the last-seen line of a session gone, empty (also only NUL bytes) or cut. That session resumes by the id of its own pointer only, when the disk holds the conversation and no other pointer names the id. A list of the workers, or a pointer, that cannot be read proves nothing, so then nothing is resumed by the pointer. No text goes to the session, and no folder is searched for another id. `start` keeps the former pointer id of the coordinator for the run, so no worker resumes that conversation after the new coordinator replaced the pointer. `reboot` and `worker resume` use the same rule, and `restart` and `refresh` do not.

If `start` cannot confirm a worker, it gives the worker's error and remedy. It still tries the next worker. If the coordinator or a worker that `start` tries to resume waits at a folder question or at another dialog, `start` names the session and pane. The owner answers in that pane. For a worker, the warning gives the remedy of `worker resume` (§4.6). Factory never answers the question.

**The recovery record.** `start` and `reboot` share one record, `<home>/.factory/state/recovery-run.json` (`src/workers/recovery-record.ts`), with mode 600 and a flush. The schema `factory.recovery-run/v1` has `command`, `started_at_ms`, `state` (`running` or `done`), `runner` (the process id and its start time) and one row for each session. A row holds `role`, `id`, `session_id`, `unused_id`, `before`, `event_at`, `finished_at`, `lost`, `line`, `launched_at` and `result`. It holds ids, times, counts and fixed words, and no text of a session. Only `start` and `reboot` write it. `status` reads it. A new run takes it under a folder lock, and only while no earlier run is alive. It keeps the rows of the sessions that it has no part in. Each later write checks under the lock that the run still holds the record. A run that lost it launches nothing more.

**Which session gets a line** (`src/workers/recovery-plan.ts`). The first of these decides. A stop mark, a conversation that is new or not usable or resumed by the pointer alone, a dialog, a hold word (also one that cannot be read), a compact and a state that is not known each give no line. Else a session that was busy gets one, and so does a session whose restart ends counted background work. The counts hold only when they were written at or after the last finished turn and after the newest launch of the record. A line of the same last event is never given twice, also when a later record replaces the first one. A session whose line is `sent`, and that then has no event or only a start, gets no second line. Its row keeps what it did before: `before`, the times and the counts. The line is fixed text (`recoveryText.continueLine` in `src/names.ts`): its only variable part is numbers and fixed words. `--no-continue` sends none.

**The order of a run.** The claim comes first, then the launches. An owed line becomes `sent` on the disk directly before the pane that carries it, so a fault after that point loses the line and never gives a second one. When that write fails, the pane starts with no line. Each launch of a worker reads the panes again as its last check, so a worker with a live pane is never launched again. Between the write of `sent` and the pane, it reads the panes and the stop mark again, and they can stop the launch. A line that is `sent` is then spent. Two limits: a stop that comes while tmux makes the pane can be lost. After a failed write of `sent`, a session that then only started reads as idle to the next run. After the last launch, one look for all launches that are not confirmed takes at most 30 seconds. It types nothing and launches nothing a second time. The row gets its result, and `start` or `reboot` prints one line for each session.

**No record.** When Git tracks a path of `.factory/state/`, when Git cannot check that (also when the factory folder is not the top of a work tree, or the list of tracked files is over its cap), when the workers cannot be listed, or when the record cannot be written, the run still launches each session, with no line and one warning. After a list that failed, the run lists the workers again after the coordinator, and when that works, each worker starts. A damaged record is replaced, and that run sends no line. A run that cannot check an earlier run while no session runs sends no line too. A run with no record takes the same path as a run with a record: it looks at the coordinator before it attaches, prints one line for each session and uses the same exit codes. It reads no background count.

**Open sessions: one rule.** A session of the record is open when it is not back, or when a person must look at it. `openSessionsOf` (`src/workers/recovery-open.ts`) decides this from the row, the live pane of the session and its last event. `status` and a second `start` both use it through `openSessionsNow` (`src/workers/recovery-now.ts`), which also applies the stop mark and the look at a pane. The two functions only read. The warnings of `status` do not change the exit code, the JSON or the report file.

The words of the rule:
- **New.** An event or a finished turn is new when it is later than the `launched_at` and the `event_at` of the row. A row with neither uses `started_at_ms` of the record.
- **Worked.** The session has a new finished turn, or a new event that is not the start of a launch. The `Notification` hook records dialogs only, so a dialog is work.
- **Only a start.** The session has a new event, and it did not work.
- **Doubt.** `unproven` when the line of the row is `sent`. Else `id-only` when the session resumed from its id and what it did before is not known. A row with no `session_id` has no doubt.
- **This run launched it.** The `launched_at` of the row is not before `started_at_ms`.
- **Older.** A `pending` row that this run did not launch, with no `launched_at` or of a `reboot`. Its live pane can be from before the run.

A stop mark, also a damaged one, closes the row of a worker. A row with the result `stopped` is closed.

A session with no live pane:

| Result of the row | And | Kind | A second `start` launches the worker |
| --- | --- | --- | --- |
| `pending` | the run works, and this run did not launch it | `not-started` | No |
| `pending` | the run works, and this run launched it | `not-back` | No |
| `pending` of a `reboot` that did not launch it | the run ended | `not-back` | Yes |
| other `pending` | the run ended, not worked | `not-back` | Yes |
| other `pending` | the run ended, worked | closed | No |
| `not-back`, `waits` | not worked | `not-back` | Yes |
| `no-id` | not worked | `no-id` | Yes. It reads the id again |
| `not-back`, `waits`, `no-id` | worked | closed | No |
| `back`, `new` | not worked, and the tmux session runs | `ended-early` | No. `status` names `worker resume` |
| `back`, `new` | worked, or no tmux session | closed | No |

A run that cannot be checked gives the kinds of a run that ended. While the run works, or when it cannot be checked, a second `start` launches nothing.

A session with a live pane, which a second `start` never launches:

| Result of the row | Last event | Kind |
| --- | --- | --- |
| older `pending` | any | closed |
| other `pending` | none that is new | `starting` while the run works, else `unconfirmed` |
| other `pending` | only a start | the doubt, else closed. While the run works, a doubt shows as `starting` |
| `not-back` | none that is new | `unconfirmed` |
| `not-back` | only a start | the doubt, else closed |
| `no-id`, `new` | none that is new | `unconfirmed` |
| `no-id`, `new` | a new one | closed |
| `waits` | not worked, or a dialog | `waits` |
| `back` | not worked | the doubt, else closed |
| `pending`, `not-back`, `back` | worked | closed |
| `waits` | worked, and not a dialog | closed |

A `waits` row can have a new `SessionStart` as its last event, as after an answered question. The read then looks once at the pane, and types nothing. When the pane shows the input box, the session no longer waits: the kind is the doubt, else closed. When the pane shows a dialog, or cannot be read, the kind stays `waits`.

The coordinator has the same kinds. No stop mark applies to it, and `start` never launches it.

A second `start` launches each worker of the kind `not-started`, `not-back` or `no-id` that has no live pane and no stop mark. In a session that runs, the exit code of a `start` without an attach counts these sessions:
- A session of one of these three kinds that does not come back, also an ended coordinator. `ended-early` never counts.
- A session with a live pane of the kind `waits` or `unconfirmed`. The kinds `starting`, `id-only` and `unproven` do not count.
- While another run works, its workers and its live panes do not count. That run reports them.
- When the panes of the workers cannot be read, the stored result of each worker row decides: `pending`, `not-back`, `waits` and `no-id` count.
- When the Git check of `.factory/state/` does not pass, `start` reads no record, so no session counts.

Two limits of the rule:
- A session that is not back, and whose pane a person closes before it worked, looks like a crash. So a second `start` launches such a worker again. `factory worker stop` is the sure way to keep it stopped. The same holds for a `pending` row of a `reboot` that ended before its launch: its events can be from before the stop.
- A dialog counts as work when the pane is gone. So a second `start` does not launch such a session. It only names it, with the other sessions that have no live pane.

**A second `start`.** While the session runs, `start` claims the record only for the workers that it launches by this rule. It starts no worker while another run holds the record, when it cannot check that, when it cannot read the panes of the workers, or when it has no record that it can trust or write. It names each session of the kind `waits` or `unconfirmed` that has a live pane, with its pane, but not while another run works.

**Exit code and children.** After an attach, `start` exits 0. Without an attach, `start`, and always `reboot`, exit 1 when a session did not come back or a recorded worker has no usable id, and 3 when each of these waits at a question or a dialog (`src/commands/recovery-exit.ts`). The coordinator counts too, when the run started it. For a session that runs, only sessions of the record count, as the rule for an open session says (above). `start` also names each child node that answers and does not run, with the command that starts it (`src/commands/start-children.ts`). It starts none, and this check has a limit of 5 seconds.

**The look at the coordinator.** `start` waits for a new coordinator before it attaches, for at most about 10 seconds. The wait ends at once at a question or a dialog. For a session that runs already, `start` checks the coordinator pane for a folder question once.

**The lifecycle verbs.** `shutdown`, `restart` and `reboot` share the steps in `src/workers/lifecycle.ts`. Each command finds the factory folder and reads the pane list. It gives that list to `stopWorker` for each worker. `shutdown` reads the list again after its list of what ends, and the stop uses the new list. Before the first stop, it checks that a worker that starts again has a session id (exit 3), and that it does not stop the pane of the caller (exit 2). For `reboot`, a stopped worker needs no id, and the pointer alone can be enough for a lost line. `restart` does not resume by the pointer alone. For a lost line whose conversation is on disk, it exits 3, and the remedy names `factory worker stop <worker>`, then `factory worker resume <worker>`. `restart` and `reboot` check the tools of `start` once, before any stop. The role text, the settings file, the folder and the proxy of a launch are checked after the stop. A fault there leaves the worker stopped, and the message names `factory worker resume <worker>`, or for `reboot` the command that starts the rest. The stop reads the panes again right before the signal. A process that does not end is exit 1, and so is a pane that lost its mark. The message names the workers that stopped before the fault. `refresh` skips a worker that it cannot restart, with a warning, and goes on with the others. For a lost line whose conversation is on disk, the warning gives the same remedy as `restart`.
- `start` starts or attaches the factory, as above. Its recovery checks a folder of the user before it resumes the worker. For a folder that fails, it warns and goes on with the other workers.
- `shutdown` ends this factory: its sessions and its tmux session. With no tmux session it says that nothing runs and exits 0. Else it stops each worker that has a pane, in each state, stops the coordinator, and ends the tmux session by its exact name. The coordinator stops as a worker stops (`kill -TERM`, a wait of at most 30 seconds for the end of the process, and never KILL), so the end of the session does not hang up a program that was never told to stop. The pane is read again right before the signal. A coordinator pane that is gone, whose program has ended, or that does not carry the `@node` mark of the session gets no signal, and the session ends as before. A coordinator that does not end within the wait is exit 1: the message names the pane, the process and the workers that stopped, the session stays, and the remedy is to run `factory shutdown` again. When `shutdown` runs in a pane of its own session, the end of the session ends the command. So it prints its report as warning lines on stderr before it ends the session. In the coordinator pane itself the command sends no signal to its own pane: the report comes first, and the end of the session ends the pane. In another pane of the session (for example the board pane), the coordinator stops first, then the report is printed, then the session ends. The exit code stays as it is without this step. The report names a coordinator that got the signal while it was busy or while its state was unknown. A state that cannot be read does not stop the end. Right before the end, the report also lists each live pane that is not a pane of factory, with its program. The panes of factory are the stopped workers, the coordinator, the board, a refresh runner, and the empty pane of a new workers window while only its first shell or the caller runs in it. factory marks that pane with `@factory_spare`. A worker that started after the last read of the panes and a coordinator pane that is not in its usual place get no signal, so the list names them. These other panes end with the session, and nothing stops for them. If tmux cannot list them, the report says so. The report also names the draft in the input box of each session that it ends. `restart`, `worker stop` and `dismiss` do the same. Each box is read right before the signal, for at most 1 second. A real `shutdown` also reads each box for its list, so it reads a box two times; with `--quiet` it reads no list. A failed read, or a screen that shows text but no input box, gives a warning and does not change the stop. If the end is not confirmed after the signal, a warning says that the draft may be deleted. `refresh` reads no box: it warns about drafts before it starts. The JSON field `otherPanes` holds them as `pane` and `program`, or `null` if the read fails. `workerStates` and `coordinatorState` hold the state of each stopped session before the stop. If the coordinator got the signal and the session then does not end, the error names that state.

  **The list of what ends** (`src/commands/end-list.ts`). `shutdown` works in this order: the checks before the first stop, the list, a new read of the panes with the same checks, then the first stop. The list takes time, so the stop acts on the new read. A worker that started in this time stops too. A session that ended in this time is a session that does not run. The list has a row for the coordinator and one for each worker with a pane, with the columns `SESSION`, `STATE`, `BRANCH`, `CHANGED`, `NOT ON A REMOTE`, `DRAFT` and `ENDS` ([the commands page](commands.md#shut-down-restart-and-reboot)). It only reads: it sends no signal, takes no lock and writes no file of the factory. A read that fails gives `not known`, never none or 0, and it never stops the list. The Git reads turn off only the file monitor. Git can still start other programs that the config of a repo names, for example a filter. The reads run for 4 work copies at a time and share one limit of 20 seconds. Each runs in a process group of its own, and after the limit no Git program starts. The coordinator and a worker in a folder of the user get no Git read. The counts of background work are those of the last full turn (§4.6), so the list can name work that ended. It does not name the panes that a person opened: the report after the stop names them. `--dry-run` prints the same list and stops nothing. When the checks of a real run fail, it adds the refusal of a real run and exits 0. With no session, neither form writes a file.
- `restart <worker>` stops one worker and starts it again with its session id (`resumeWorker`). The other workers keep their panes. A worker with no pane starts with no stop. If no tmux session runs, it exits 3 and names `factory start`. If the new session writes no line, the message says that the worker stopped and did not start again, and the remedy names `factory worker resume <worker>`. If the new pane waits on a folder trust question, the exit code is 3, and the remedy names the pane and `factory watch %PANE`.
- `reboot` stops every worker and starts each recorded worker again with its session id. A worker that a stop mark holds does not start again and is no failure. A worker that is made during a `reboot` from outside the session does not start: the output names it, and the exit code is 1. Outside the session, `reboot` first makes the steps of `start` that change a file: the managed blocks are rendered again when they are out of date, and the missing hook settings of the coordinator are written (§4.6). A stop in these steps comes before the first stop of a worker. Then it is `shutdown` (the coordinator stops with `kill -TERM` before the session ends), then the start path with its recovery, and it prints the command that attaches. Outside the session, the result names the coordinator state and the other panes as `shutdown` does. If the new start fails, these lines are warnings. Inside the session, `otherPanes` is empty. One run asks each proxy once (one set of answers for the run). Inside the session (the pane of the caller, `TMUX_PANE`, is a pane of the session), only the workers stop and start again, and the session and the coordinator pane stay. With no tmux session, nothing stops, and the start path recovers the coordinator and the workers. `reboot` claims the recovery record before the first stop (above). After the stops, it decides each session again, so a session gets a line for what it did up to its stop. A row that cannot be written then gives no line. While another run holds the record, or when an earlier run cannot be checked and the session runs, `reboot` stops nothing and starts nothing, with exit code 1. `--no-continue` sends no line. Its exit code is the rule above: inside the session, the coordinator stays and does not count. Like `start`, `reboot` names the session and pane of a question or a dialog and tells the owner to answer there. With `--json`, `coordinatorEnded` is `true` when the new coordinator has ended, also when its pane is gone, and else the key is absent. The JSON worker report lists worker ids under `resumed`, `started` (a new conversation), `skipped` and `failed`, and `stopped` when a stop mark holds a worker. It has no `error.code` field. A fault after the first stop names the workers that stopped, and it gives one remedy. While the session runs (a stop that fails, a coordinator that does not end, a session that does not end, or the recovery inside the session), the remedy is `factory reboot` again: it starts the stopped workers again. After the session ended, the remedy is `factory start`: it starts the session and resumes the workers.
- `refresh` restarts live workers first, then the coordinator. It resumes each with its own session id. It passes one continue line as a launch argument and types no keys. It sends TERM to the coordinator, checks that the pane is dead, and starts the coordinator again in that pane. The tmux session stays. The start of a worker includes the check of the folder of its pane (§4.6). After the coordinator starts again, `refresh` does not check the folder of its pane.

  The command checks for idle prompts every 10 seconds. The worker phase and the coordinator phase each have a 60-minute cap. The total idle wait is at most 2 hours. Stop and start checks take extra time. Before each stop, the command checks the pane and requires an idle report from its current process. Before each resume, it checks that the session still owns the conversation. If the state of a worker or the coordinator is not known, the runner leaves that session open and names it. The other sessions can restart. A skip gives exit code 1 on a completed run.

  The idle check reads the last hook event, not the screen. Refresh cannot see unsent drafts or menus that send no hook event. Save drafts before refresh. Do not type in the panes until it ends. The dry run and the real run tell you to save drafts and not to type in the panes.

  Outside the session, the command runs in the foreground and reports the result. From a pane of the session, it starts a separate runner window and reports that the run is scheduled. The runner can restart the caller pane after the caller exits. A run from the coordinator pane needs a `Stop` event after the run starts before the coordinator can restart.

  Only one run can be active for each factory. The runner claims a token once and checks it before each restart. A restart uses the `PATH` from the pane's start command. If the command has no `PATH` value, the runner leaves the pane open. `refresh --result` shows the latest run, its outcomes and its session notices. `status` shows the notice count in the refresh line. `refresh --cancel` prevents new restarts, but a worker restart in progress can finish. It cannot cancel after the coordinator restart starts. `refresh --dry-run` shows the sessions, their state, the order, the caller mode, the wait limits and any warnings. It changes nothing. `refresh --result` includes skips that occur after the run starts. It counts a worker that starts without Factory hooks because of its settings link as restarted and gives the launch advice. For each session that waited at a folder question, it reads the last hook event of its live pane again. A later event shows that the question is answered. The result then says that the session runs again, and the outcome has `answered: true`. The record keeps what the run saw.

  A folder question at a session start holds that resume. The run never answers the question. If a worker waits at a folder question, the run leaves the coordinator as it is, and the result names `factory refresh` for it. To prevent a repeat of the question for the factory folder, run `claude` once there and answer yes if you trust the folder. For a worker of a project, do the same in the project clone. The remedy of that worker names both folders. Claude Code can still ask for other folders (§4.6). The background tasks, crons and watches of each restarted session end.
- `status [--home DIR]` lists each worker with its state, its work item and its unused state. The work item column shows the current work, so a worker with an old name shows it. The command changes one file only: the report file (§5.4). Its warnings also name the open sessions of the last recovery (above). `status` and `worker list` use one builder (`buildStatus` in `src/workers/status.ts`), which makes no call: the command reads the registry, one `list-panes` call, the last-seen line of each worker, the hook settings of each worker with a live pane, one `ps` call for the start of all these panes, and the work items, and gives them to the builder. A live worker with every hook off, or with an event from before its process, has the state `unknown`. `status` also reads the board and asks each child node once. It uses the one builder of the report (`readNodeFacts` and `reportDocOf` in `src/report/build.ts`). A fault of the write is one warning line, `the report file was not written: REASON`, and the exit code stays as it is. A board that cannot be read gives that warning too, because the report would show a wrong picture. With no `.factory/` folder the command writes no file. The output is one line for each worker, with the columns `ID`, `PROJECT`, `STATE`, `WORK ITEM` and `UNUSED`, or the object `factory.status/v1` with `--json`. This is the target. Until FAC-M5b, the code has the column `IDLE` in place of `UNUSED`, and `STATE` shows `stopped` for a worker with no live pane, and `at prompt`, `busy`, `waits` or `unknown` for the others.
  - `STATE` has the words of the live board (below). A worker with no live pane (no pane, or a pane whose program has ended), no work copy folder or no last-seen line shows its hold word, Parked or On hold, when it has one, else `—`. It never shows Stopped for that case. With no tmux session of this factory, every worker shows its hold word or `—`, and the exit code is 0.
  - `WORK ITEM` comes from the work item port: the work item that the board gives for the worker, `none` for a worker with no open work, and `unknown` when the port does not give a work item. A port that fails gives one warning and `unknown` for every worker. The reader of the local board is the port. It reads the board file once, with no lock, and gives a worker the first open item in progress whose worker field holds the worker id, else the first other open item. With no `board` block, or with a block that names no worker field, `status` shows `unknown` for every worker and `dismiss --idle` lists no worker. The same holds for a board file that is missing or corrupt, with one warning that names the file. `status`, `dismiss --idle` and `worker list` take the port as a required parameter. `worker list` shows no work item, and it reports a fault of the port as a warning.
  - `UNUSED` is `yes` or `no`, by the rule below.
- `dismiss <worker> [--yes]` ends a worker and frees its work copy. A folder of the user stays. It is a dry run until `--yes`. `dismiss --idle` lists the idle workers that have no open work first, and the owner picks which to dismiss (see "Dismiss").

**The stop scope rule.** `shutdown`, `restart`, `reboot`, `refresh`, `dismiss` and `worker stop` stop only sessions, panes and processes that factory started for that factory or worker. factory uses the pane options of its own tmux session and the ids that it recorded at launch. `shutdown`, and `reboot` outside the session, end the whole tmux session of this factory, so each other pane in it ends too. The report names those panes. A session of another factory and a `claude` process outside the tmux session keep running. `shutdown`, `restart`, `reboot` and `refresh` check the `@factory_home` option of the named session. If the option names another folder, they stop nothing and exit 3. Run `factory shutdown` in the folder that owns the session, or end that session by hand (§4.3, "Errors and warnings").

**Unused.** A worker is unused when three things are true: its pane lives, its session waits at its prompt, and the time of its last event is older than the setting `limits.unused_after`. The setting is shared, and its default is 2h. It uses the interval parser of the config schema, with a bound of 1m to 24h. The event time counts. The percent time does not, because a percent line alone does not show that the session works. An unknown fact is never unused: a worker with no live pane, a worker with no last-seen line that belongs to it, a worker with every hook off, a worker whose last event is older than its process, a session that works or waits for an answer, and a worker whose last time is after the time now are not unused. The work item is no part of this rule. `status` shows the unused state. A value outside the bound fails the load, and the message names `limits.unused_after`. The list of `dismiss --idle` adds the work: it lists only an unused worker whose work item the board knows and names no open item. A work item that is not known never lists a worker. The word "idle" has two meanings. The live state Idle means that the turn of a worker ended and it waits at its prompt. The state unused (the code word `IDLE`) needs the time rule above, so a worker that is Idle for a short time is not unused. "Unused" is not a word of the live board. The column `STATE` never shows it, and the column `UNUSED` of `status` does. The code keeps the old names until the FAC-M5b code: the flag `--idle`, the column `IDLE`, the setting `limits.idle_after` (with its load message), the word `stopped` of `status`, and the states `at prompt`, `busy`, `waits` and `unknown` of `status`. The JSON field `idle` of `status` follows the rule of the column. The names in this design are the target.

**The live board (FAC-M5b).** The live board shows what each worker does now. It reads the last-seen lines, the work items and the board cache. It calls no model.
- **The workers table.** `worker list --follow` has the columns `WORKER`, `WORK ITEM`, `STATE`, `IN STAGE` and `CONTEXT`, in this order. A row is one line. The columns have the meaning, and the order, of the columns `Lane`, `Ticket`, `State`, `In phase for` and `Context` of the live board of this workspace, with a worker in each row.
- **The work item.** `WORK ITEM` is the title of the current work item of the worker. A title that does not fit is cut at a word end and ends with `…`, so that the row stays one line. A worker with no work item shows `—`.
- **The state text.** `STATE` is `<Stage> · <word>`, for example `Building · Working`. The stage is the stage of the work item of the worker (see "Stage" below). The word is one word of the closed list below, and it can be a hold word, as in `Building · Parked`. A worker with no stage shows the word alone.
- **The words.** The list is closed: Working, Idle, Stopped, Stalled, Parked and On hold. A worker shows one word:

| Word | Source |
|---|---|
| Working | The last event is `UserPromptSubmit`, `PreCompact`, `PreToolUse`, `PostToolUse` or `Notification` for a dialog (the types `permission_prompt` and `elicitation_dialog`), and no `Stop` or `StopFailure` came after it. |
| Idle | The event `Stop`, `SessionStart` from `startup`, `resume` or `clear`, or `Notification` with type `idle_prompt`. |
| Stopped | The event `StopFailure`. Claude Code sends it in place of `Stop` when a turn ends on an API error. The field `error` gives the cause. A usage limit is the cause `rate_limit` or `billing_error`. The cause is in the stopped-workers file, never in `STATE`. |
| Stalled | The events `SubagentStart` and `SubagentStop`, and a fixed time bound. The worker would show Working, and no event came for the bound. A start or a stop of a background agent counts as an event. The bound is the one used by `worker list` (§4.6). |
| Parked, On hold | `factory worker mark <worker> parked`, `on-hold` or `none`. The owner or the coordinator sets it. No hook sets it. |

- **Stopped has one meaning.** Stopped means an API error. `STATE` shows the one word Stopped, and never the cause. A worker with no live pane, no work copy folder or no last-seen line shows its hold word, Parked or On hold, when it has one, else `—`. It never shows Stopped for that case. `status` and the live board use the same words.
- **The stopped-workers file.** The file lists each worker that is Stopped or Stalled. It has one line for each worker, with the worker id, the word, the cause, the time and the remedy. The cause of Stopped is the value of the field `error`. The cause of Stalled is `stalled`. The time is the time of the event for Stopped, and the time of the last event for Stalled. The cause and the time show nowhere else. The file is empty when no worker is Stopped or Stalled, and it changes only when the list changes. FAC-M5b names the file in `src/names.ts`. The remedy depends on the cause:
  - `rate_limit` or `billing_error`: wait until the limit ends, then run `factory worker recover <worker>` (FAC-M5).
  - Any other cause, and Stalled: run `factory worker summon <worker>` and read the pane.
- **A hold word** shows when the worker is not Working, Stopped or Stalled. The order is Working, then Stopped or Stalled, then the hold word, then Idle, as in the live board of this workspace. So Stopped and Stalled stay visible for a held worker.
- **A permission prompt** is not a word of this list: a worker that waits in a dialog shows Working, and Stalled after the bound. `factory status` shows the stalled state. `worker stop` and `dismiss` treat the dialog as a case of its own.
- **Stage.** The stage in `STATE` is the stage of the open work item of the worker, from the work item port of `status`. The recipe gives the list of stages. A stage is where a work item is on the board. It is not a step of the work cycle (§4.9). The item holds the time of its last stage change, and `IN STAGE` is the time since that change, as `N min`, `H h`, `H h M min`, `D d`, `D d H h` or `99+ d`. Both times are UTC, so the time zone of the machine changes nothing. A value that is missing or not valid shows `—` for that row only. A worker with no open work item, or with an item that has no known stage, shows the word alone in `STATE` and `—` in `IN STAGE`. A board that can not be read gives `—` for the work item, the stage and `IN STAGE` of every row.

Software recipe: the stages are `ticket`, `planning`, `plan-review`, `plan-approved`, `building`, `review`, `fixes`, `merged` and `released`. The stages `merged` and `released` belong to a done item. The live board shows a stage name with a capital first letter, for example `Plan-approved`.

- **Context.** `CONTEXT` is the share of the model window as a percent from the last-seen record (§4.6). It shows `?` when unknown.
- **Two gaps.** First, Claude Code documents no end event for a background shell command, so factory can not tell a long background shell command from a stall. Second, Working between a prompt and the first tool call is inferred: `UserPromptSubmit` came and no `Stop` followed. No event marks the model turn itself.
- **The hook.** The hook of §4.6 gets the events `PostToolUse`, `StopFailure`, `SubagentStart` and `SubagentStop`, and it adds `idle_prompt` to the `Notification` types that it writes. The last-seen line holds the event name, the time and the few fields that the table names. Factory never reads `transcript_path`. Before the build, FAC-M5b checks the field lists of `Stop`, `StopFailure` and the status line against the Claude Code pages, and it captures one payload of each new event (§4.6).
- **The tracks view.** The tracks view is `track list`. Each value is a name, a number or a word from a closed list, with no free text. It prints one line for each track: the name, the current milestone, the workers of the track, the number of open work items for each stage, and the number of merged and of released work items since a set date. The milestone comes from the roadmap of the track, and it is a fixed text when the roadmap is missing or can not be read. A worker shows as `worker (stage)`, or as `worker (stage, Parked)` or `worker (stage, On hold)` for a held worker. A worker with no stage shows `—` in place of the stage, and a track with no worker shows `No worker`. The view shows no word of the live list and no time, so it needs no hook event.
- **The other views.** The board pane is `item list --follow`. The boxes are `request list` and `machine`. `--follow` checks for changes every 2 seconds, with no redraw limit. It ends on SIGHUP or SIGTERM, a failed write, a changed parent process, or stdout that is not a terminal window. Each section view has a line cap and a final line that gives the count past the cap. The interval and line caps are named numbers in `src/names.ts`.
- **The board command.** `factory board` reads one factory folder. It shows the Limits box, the open request count, the Workers box and the source queue line. The Requests, Machine and Board boxes follow in that order. `--home DIR` selects the factory folder. `--width N` sets the text width from 40 to 120 characters, with 120 as the default. Each section keeps its own line cap. The command writes no file and takes no lock.
  - `--json` prints one `factory.board/v1` document and ignores `--width`. Its keys are `schema`, `home`, `requests`, `workers`, `workerEstimates`, `items`, `itemsMore`, `machine`, `usage` and `faults`. Requests, worker rows and machine facts match the JSON of their own commands. The `usage` object matches the `status --usage --json` document without its `schema`. The document adds no derived state word and no display text.
  - `workerEstimates` has one entry per worker in the same order as `workers`. Each entry is `null` or holds `key`, `subscription`, `basis`, `low_pct` and `high_pct`. If `workers` is `null`, `workerEstimates` is also `null`.
  - A reader of `factory.board/v1` or `factory.usage/v1` ignores unknown keys. A v1 writer can add a key but cannot remove a key or change its type.
  - Usage has its own 3 s deadline. One tokenmeter status call gets at most the time left in that deadline. `not_installed` and `not_collected` show a line with no fault. Each other no-answer state makes `usage` null and adds one usage fault. The other sections keep their facts.
  - `items` holds at most 500 open items. Each row has `id`, `title`, `status`, `stage`, `stageAt` and `epic`. `itemsMore` gives the count past the cap. The document has no time field for the read.
  - A section that cannot be read is `null`. Its fault has `section` and `error`. The text shows its heading and one fault line. Other sections remain visible. The command exits 0 when at least one section reads, and 1 when none reads. A fault before the sections, such as a missing factory folder, uses the usual command error document.
- **The board mod.** The optional Claude Code mod in `plugins/factory-board/` draws `factory board --width N` in the Pulse pane. Factory owns all section text. The mod has no second renderer and reads no shared board file. The repo marketplace supplies the mod. The npm package does not.
  - The pane shows Limits, the open request count, Workers and the source queue line. The Requests, Machine and Board boxes follow. The Workers box shows item titles, time in phase and the Tokens column when space permits.
  - `/board` opens its pane. The `open` option defaults to `asked`; `auto` asks for a pane at session start. An unrequested pane waits below the terminal width that Claude Code requires. `/board` opens it at any width.
  - While the pane is visible, one timer runs the command every 10 seconds by default. `refreshSeconds` stays from 5 to 300 seconds. Each run has a timeout of the interval, at most 30 seconds. At most one run stays open. The timer stops when the session ends.
  - The next run uses the last body width, held from 40 to 120 columns. The mod keeps at most 400 plain text lines. A failed run shows one fault line and keeps the last good text with its UTC time.
  - The header shows the session context percent, five-hour and seven-day limits, and the UTC time of the last good read. A missing header value shows `?`. The desktop widget shows the header, the Limits lines and the open request count. It reads the `┌─ Limits ` start, the `└…┘` end of that box and the next `── Requests open: <n>` line. A missing marker gives a widget fault. The markers come before the worker rows, within the 400-line cap. The Limits box and the header can show different limits.
  - Tokenmeter 0.7.0 or newer supplies Limits. Source sync needs tokenmeter 0.11.0 or newer. Factory sends only this home's source after a task or worker change. A send does not replace data from other clients.
  - While the pane is visible, the mod runs `factory usage refresh` in a separate process. That command sends the source and asks the meter to collect only if a collect is due. The mod runs collect at most once in 5 minutes.
  - For a custom target, pass `--tokenmeter` and `--usage-data-dir` to the commands that send the source. The mod uses the same target for its refresh and board read. Standalone commands use only their own options.
  - The task key is `factory:<home tag>:<item id>`. The queue source is `factory-<home tag>`, for example `factory-0a1b2c3d`. In Tokens, `-` means no estimate, `?` means unreadable, and `open` means no upper bound. A queue line with `?` has a count but no readable range.
  - The source queue line uses `item` for one and `items` for a larger count. For example, `Queue: 1 item, likely 9-17% of 7d`.
  - `command` selects the factory program, without arguments. `home` selects the factory folder. If it is empty, factory looks up the folder. The mod does not start a shell.
  - The `tokenmeter` option takes `tokenmeter` or an absolute program path. `usageDataDir` takes an absolute data folder path. The mod omits each empty option. It passes each flag and its value as separate arguments. An invalid option shows a hint and starts no program. See the [desktop guide](../plugins/factory-board/DESKTOP.md) for user options.
- **The epic view.** The board pane groups the epics under the columns In progress, Next, Later and Done (§4.10, "Epics"). Each epic is one line: the title, the project, the priority, a text progress bar of its items by stage, and "done/total". Epics sort by priority, then title.
  - `item list --epic <E-n>` shows the items of one epic with the title, priority, type and stage. They sort by priority, then by the most advanced stage. Done items come last.
  - On the `artifact` page (FAC-M11), the epics are cards. A click on an epic shows the same item list. A click on an item shows the current item panel: documents, type, priority, status, stage, and the issue and PR links.
- **The estimate (planned).** `factory item estimate <id>` will show the token range from tokenmeter or `NO BASIS`. The estimate mark for each open item is also planned.

**The usage panel.** `factory status --usage` prints the panel on its own. The Limits box puts the same panel first in `factory board`. The mod shows its text in the Pulse pane and in the desktop widget.

- **Data source.** The usage panel makes one `tokenmeter status` call, with no shell and empty standard input. It does not run collect or source sync. Factory reads no token logs and stores no usage history. `status --usage` needs no factory folder, loads no config, takes no lock and writes no file. Plain `factory status` does not change.
- **Program.** The default is the bare name `tokenmeter`, which the runner finds on `PATH`. Only `--tokenmeter PROGRAM` or the mod option can select a different program, not a config file or environment variable. Factory checks that an absolute path names a regular file with an execute bit before it starts the program. The whole path is one value, with no arguments. If `HOME` names an absolute path to an existing folder, the child starts there. Otherwise, it starts in `/`. Factory uses the usual runner environment and does not set UTC for the child.
- **Data folder.** `--usage-data-dir DIR` must give an absolute path. Factory passes `--data-dir` and the path as two arguments after `status`. If the option is absent, factory passes neither argument. Factory does not check, list or create the data folder. On `status`, `--home` with `--usage`, either usage option without `--usage`, or an invalid option value gives exit 2 before any call.
- **Read limits.** `status --usage` has a 10 s time limit. The board returns a section fault at its 3 s deadline and cancels the run. The output cap is 1 MiB in total for standard output and standard error. If the run reaches its time limit, exceeds the cap or gets a cancel signal, the runner sends `SIGKILL` to the process group. It closes the output pipes and waits at most 200 ms more for the child. File and process faults use fixed text and never show the program path.

**Panel parts, in order.** Token counts cover the last 7 and 30 days from tokenmeter, not a calendar week or month. Subscription limits use their own reset times.

| Part | What it shows |
|---|---|
| Count time | `counted HH:MM UTC`. If the data is more than 15 minutes old, the panel adds `data N min old`. |
| Limits | Each row shows the `7d` percent, time to reset and hourly burn rate. The `7d` bar fill stays within 0 to 100 percent. The time left appears if the meter gives a forecast end time. The `5h` percent and reset time appear only when the meter gives a five-hour limit. Devin gives no percent, so its row shows `Devin 30d prompts: N (gives no percent)`, or `Devin no data yet (gives no percent)` with no use data. If the meter has an older Devin record, `no data now` replaces `no data yet`. `no limit data:` lists only reported providers with no limit, in provider order. |
| Highlights | `7d in`, `7d out`, `30d in` and `30d out` use the totals from tokenmeter. Each shows a bar under the current total. The bar spans the lowest and highest totals of the earlier full windows and the current window. The mark shows the current window. |
| Tokens by model | The `7d` and `30d` columns show input plus output. Factory joins rows by model id. It sorts models with a `7d` count from largest to smallest. It then lists `30d`-only models from largest to smallest by `30d` count. Ties keep tokenmeter order. `Total` uses the window totals, not a sum of the displayed rows. If some models have no row, `Others` shows the total less the displayed rows. |
| Cache | The `7d` hit rates from tokenmeter for Claude and Codex. If a provider has no tokens in the window, its row says `no use in 7d`. |

- **Marks.** An incomplete window adds `+` to its token counts. If the count is in progress, rolling values show `?` and the time line has a `counting, N% done` note. The Devin line then shows the prompts counted so far. A null hit rate shows `-`. Absent or invalid values show `?`. Token counts use `k`, `M` and `B`. Percents use whole numbers, or `<1%` for a positive value below 0.5 percent.
- **Text checks.** Valid model ids match `^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,63}$`. Each invalid id gets one `?` row and adds to the skipped model count. Factory uses fixed provider labels. It skips and counts unknown provider ids and never prints them. Factory accepts at most 16 models and eight providers per window, and eight limit rows. The model join uses a map and has at most 32 rows. A duplicate id or a list over its cap makes the affected part unknown.
- **Number checks.** Numbers must be finite. Only burn rates can be negative. Token fields cannot exceed `1e15`. Percent fields and hourly burn rates cannot exceed `1e6`. Hit rates must be from 0 to 1. Times are safe integers in milliseconds. A bad rolling value gives `?` for rolling values. A bad limits list gives `limits ?`. Factory skips a bad limit row but still checks its id for duplicates. The token counts of Devin can be null. A bad Devin count does not change the rolling values or the other limits. A bad forecast affects only its own window. A negative rate shows as zero. An absent or invalid rate shows `burn ?`.
- **History.** Factory checks at most 210 day rows, from 209 days before the rolling end date through that date. It counts up to 12 earlier 7-day windows and six earlier 30-day windows. It stops at the first window with a missing or incomplete day. No full window shows `needs full 7d` or `needs full 30d`. Unavailable history shows `?`. If the current total is unknown or incomplete, the bar covers only the earlier windows and has no mark. If all totals are equal, the mark is in the middle.
- **Text limits.** The panel uses up to 20 lines, with no blank line. Model names have at most 24 characters. At narrow widths, factory shortens model names and bars. If four highlights do not fit on one line, factory uses one group per window. If a group does not fit, factory puts each highlight on a separate line. If the time, limits and highlights exceed the cap, factory drops history rows from the last group up. If necessary, it replaces the last provider rows with a count. Claude, Codex and the current totals stay. Factory cuts the smallest `7d` model rows first and puts their use in `Others`. With no space for a model row, only `Total` stays. Cache rows use the lines left after the model table.

**Answer checks.** Factory reads only standard output. It accepts the exact schema `tokenmeter.v1` and a Boolean `ok`. `ok: true` requires exit 0. `ok: false` requires exit 1 or 2 and a known error code. For a success answer, a missing `rolling` or `limits` key gives `too_old`; invalid `collect` data gives `bad_answer`. `rolling: null` requires a known `rolling_error`. Factory uses its own text, not tokenmeter's hint or standard error.

| `state` | Panel result | `status --usage` exit |
|---|---|---|
| `ok` | Usage panel with checked values and marks. | 0 |
| `bad_answer` | `No usable answer from tokenmeter.` Covers empty, cut or invalid JSON and invalid envelopes, except the process exit case below. | 1 |
| `too_old` | `Use tokenmeter 0.7.0 or newer.` | 1 |
| `not_installed` | `Tokenmeter is not installed or cannot start. Check the program path.` Also covers a failed file check. | 1 |
| `not_collected` | `No usage data. Run factory usage refresh.` | 1 |
| `node_too_old` | `Use Node 22 or newer for tokenmeter.` | 1 |
| `usage_error` | `Tokenmeter refused the call. Check the usage options.` | 1 |
| `internal_error` | `Tokenmeter could not read usage. Check tokenmeter status.` | 1 |
| `store_corrupt` | `Tokenmeter could not read its store. Check the usage data.` | 1 |
| `store_newer` | `The usage store needs a newer tokenmeter. Update tokenmeter.` | 1 |
| `store_too_large` | `The tokenmeter store is too large. Check the usage data.` | 1 |
| `data_dir_unsafe` | `Tokenmeter refused the data folder. Check the usage data path.` | 1 |
| `root_missing` | `Tokenmeter could not find its source folder. Check tokenmeter setup.` | 1 |
| `lock_held` | `Tokenmeter is busy. Try again after collect ends.` | 1 |
| `cannot_run` | `Cannot run tokenmeter.` May add a short process error code or an exit code above 2 when there is no valid envelope. | 1 |
| `too_large` | `The tokenmeter answer is too large.` | 1 |
| `timed_out` | `Tokenmeter did not answer in time.` | 1 |

**JSON.** `status --usage --json` prints one `factory.usage/v1` document. Its keys after `schema` are `state`, `reason`, `collect`, `limits`, `noLimit`, `noPercent`, `skippedProviders`, `d7`, `d30` and `cache`. Each `noPercent` row has `id` and `prompts30d`, a count or null. Each limit row has a `forecast` with `fiveHour` and `sevenDay`. Each forecast window is null or holds `burnPctPerHour`, `runsOutAt` and `at`. The document holds only checked facts. It has no calendar periods or estimates. For a no-answer state, `reason` matches `state` and the other usage fields are null.

**Dismiss.** `dismiss` is a dry run by default: it prints what it would end and what it would free, and it changes nothing until `--yes`. Each caller can run it. The logic is in `src/workers/dismiss.ts`, and the command is in `src/commands/dismiss.ts`. For a worker with a work copy, the checks come in this order, and each one comes before any change:
1. **Path.** The path must name the root of a Git work tree (exit 1). If the path is a link to a work tree of the clone, Git can remove the linked folder. Git can refuse the removal after the pane ends. If the work copy is gone, `dismiss` names its path and says that it did not look for commits there. The reads of the work copy turn off the file monitor. The stash and the commit tests run in the clone.
2. **Stops.** These facts stop the free with exit 1: the work copy has a changed or an untracked file, it holds a separate git repo in a folder with tracked files, or no branch holds the current commit of its detached HEAD. `git status` does not show such a repo, so the command looks for it in the folders of the tracked files, up to 100,000 files. Above that count it does not look, and the output says so. Each one prints a line that starts with `STUCK:` and names the step that clears it. Older commits do not stop the free: the command keeps them under a name (see **Older commits**). If it cannot finish the look for them, the free stops. The state of the session stops nothing. The dry run says when the session does not wait at its prompt. Edits to tracked files count even if Git marks the files `skip-worktree` or `assume-unchanged`. The result gives the command to remove each mark.
3. **What does not stop.** The command makes no fetch and does not look for work that is not pushed. An open item that names the worker gives a warning. An entry in the stash of the repo gives a warning too, because the stash stays in the clone.
- **Free.** The pane ends first. Under the state lock, the command checks again if a branch holds the current commit of a detached HEAD. If no branch holds it, the work copy and record stay (exit 1). It gives the older commits their names in the clone. If that fails, the work copy and record stay. It moves the worker files, reads the ignored files again, and runs `git worktree remove` without force. If the last read or removal fails, it tries to move the files back and names any that could not go back. Git deletes the files that it ignores in the work copy. The dry run and the free give their count and up to 20 paths. They also name the patches of an open `git am`, which the removal deletes. For a locked work copy, the remedy names `git worktree unlock`. For a work copy with submodules, it says to move the folder to another place. The free removes the last-seen line, the background counts of the worker and the worker record last. If removal fails part way, the error names the ignored files that are gone and the ignored folders that can lack files. It says where the files that are left are, and how to finish the free. It reports a file as gone only if the disk confirms it.
- **Older commits.** The removal of a work copy deletes the log of its `HEAD`. A commit that only that log, an own ref of the work copy, its `ORIG_HEAD`, or an open rebase or merge with `--autostash` names gets the name `refs/factory/kept/<worker>/<first 12 characters of the id>` in the clone. The newest commit of each line of work gets the name. All names are made in one `git update-ref` call, or none. A commit that a ref or a log of the clone names gets no new name. The names are not branches. factory does not delete them.
- **The branch stays.** `dismiss` never deletes the branch `worker/<id>`: the remote may hold it, and a delete is a second, separate loss. The output names the branch with its commit. A person must delete the branch before `worker new` can use the same id again.
- **An open item** keeps the name of the worker, and the output names the `item unassign` command. The free writes no decision row. `--json` prints `factory.dismiss/v1` with the keys `home`, `idle`, `yes`, `freed` and `workers`. The row of a worker has `id`, `project`, `branch`, `head`, `openItems` and `stuck`. It also has `keptCommits`, a list with `commit` and `ref`. A dry run and a free add the lists `ignored`, `patches` and `inbox`, and the list `notes` when the worker has a `notes.md` file. A free also adds `ended` and `movedTo`.
- **The files of the worker.** The inbox, notes and other entries of `.factory/workers/<id>/` move to `.factory/reviews/<id>/` (`<id>-2` and so on). If the first move must cross disks, the files go to `.factory/state/reviews/` instead. A link moves as a link. The command checks up to 256 entries for other files and shows at most 20 names. The only entries it deletes are `worker.json`, `last-session`, `hold-word` and `stopped`. The folder goes only if it is empty. A file that cannot move or that arrives late stays. The output names the folder and the entries it can read. `status` and `worker list` warn that such a folder has no `worker.json`. The folder does not reserve the id. The JSON lists `otherFiles.paths` and `otherFiles.reachedCap`. If the folder stays, `otherFiles.remaining` has `folder`, `paths` and `reachedCap`.
- `dismiss --idle` first lists the unused workers that have no open work, with the columns `ID`, `PROJECT`, `STATE` and `IGNORED`, and changes nothing. `IGNORED` is the count of the ignored files that the free of the worker deletes, or `more than 20` at the cap. The table goes to the screen before the question, so the owner sees the count before the pick. The JSON entries have `ignoredCount` and `ignoredMore`. Then the command asks which workers to dismiss, and the owner types the ids. With no terminal window, it reads the ids from the first line of its standard input. An empty answer ends nothing. After the answer, the command looks at each picked work copy again before the first change. An id that is not listed is exit 1. A picked worker that began to work or whose state became unknown after the list gets no signal, and the command exits 1. Each other picked worker is freed as `dismiss <worker> --yes` frees it. A picked worker with a changed file or a detached HEAD that no branch holds keeps its pane and prints `STUCK:`. `--unused` takes no `--yes`. A tmux session of the same name that belongs to another factory folder is exit 3, and no pane ends. A worker is listed only when it is unused and the board knows its work item and names no open item for it. With no `board` block, or with a board file that is missing or corrupt, no work item is known, so the list is empty. Each freed row has `ended`, `movedTo`, `inbox`, `branch` and `head`. It also has `notes` if there was a notes file. A row that Factory could not read has no `otherFiles` and no `keptCommits`. If a later worker has a fault, the output names the destination and ignored files for each worker already free.
- **A worker with a folder of the user.** The logic is in `src/workers/dismiss-folder.ts`. It removes nothing there that factory did not make, it moves and empties nothing, and it runs no git command there. No fact of the folder stops the free. An open item gives a warning. `dismiss --idle` does not list such a worker. The free ends the pane. Then, under the state lock, it takes factory out of the settings file. It moves the worker files as above. It deletes the record, the last-seen line and the background counts, and then a backup that is not needed.
  - The goal is that the folder has the same bytes, list and modes after the last `dismiss` as before the first start, if nobody else changed the settings file. If the file has the recorded hash, the command writes the old bytes back with the mode of the file. If there was no file, it removes the file. It then removes `.claude` only if factory made it, with a call that fails for a folder with content.
  - If somebody changed the file, only the entries of factory go: each hook group that is equal to the group of factory, but as many stay as the old text held, and the status line and the idle value while they have the value of factory. A replaced value comes back. Every other key stays. If the result is the old settings, the command writes the old bytes. If it removes nothing, it writes nothing. A file that factory made and that holds no key goes. A file that the user removed is not made again.
  - Before a write or removal, Factory reads the file again and applies the same checks as a settings write (§4.6).
  - If the folder, the settings file or the backup has another kind or cannot be read, the command writes nothing there. It says why, keeps the backup and removes the record all the same.
  - While another record names the same folder, the command changes nothing in the folder. If this worker is the holder, another worker of the folder becomes the holder, with a copy of the backup under its own name. So the last `dismiss` gives the file back. While a record cannot be read, the command changes nothing in the folder.
  - The backup goes after the record in three cases: its text is in the file again, a write gives back each replaced value and no value of the user stands in its place, or another holder has a copy. In each other case it stays, and a later cleanup can remove it.
  - `--json` gives `id`, `project` (null), `folder`, `openItems`, `stuck` (an empty list), `settingsFile`, `settingsBackup`, `backupNamedBy`, `backupCopy`, `settingsState`, `givenBack`, `stays`, `notGivenBack`, `inbox`, `notes` (only when the worker has a `notes.md` file) and, after a free, `ended` and `movedTo`. `settingsState` is `as-before`, `removed`, `changed`, `deleted`, or null when the command changes nothing in the folder.
**Stop.** The safe way to stop a session is not known yet. The rule for the word "safe" comes first, in `docs/session-stop.md`, before any test. A way is **safe** when all four facts hold:
1. The process ends, and the background daemon does not keep the session.
2. The transcript is complete.
3. `--resume` works after it.
4. No cron and no background agent is lost without a record.

Then a test runs in a throw-away session. It tries each way: `/exit`, `/quit` (if it exists), `/restart`, `kill -TERM`, `kill -INT`, and the delete in the agent view. A busy session is the hard case, so it tries each way twice: once on an idle session, and once on a busy session (a tool runs and a background agent runs). The table has one row for each way and each case, with the four facts and the verdict "safe" or "not safe".

Then `factory worker stop` uses the way that is safe for the case of the worker. The test ran, and `kill -TERM` is safe for an idle and for a busy session (`docs/session-stop.md`), so `worker stop` sends `kill -TERM` in both cases. A case with no safe way would use `kill -TERM` as the prompt fallback. Fact 4 was tested with background shell tasks only: a cron or a background subagent can be lost without a record, and the stop code cannot see either. `worker stop` exits 3 ("not ready") only when the state of the session is not known, and it names what runs (§4.6).

### 4.12 Communication module

Use `factory send` to give a live session a task. The parts are:
- **Session names.** factory starts each session with `--name`. The coordinator gets the node id. A worker gets `<node id>_<worker id>`. A slug can not hold an underscore, so two nodes with different ids never give the same name. One function in `src/names.ts` (`sessionNames`) makes the names. A name is an address, not a proof: any session can take any name.
- **Task files.** `send` puts an automatic task file in `.factory/workers/ID/inbox/` for a worker bound to this factory. `FACTORY_INBOX` names this folder in the worker. For another target, the file goes in the user state folder under `factory/tasks/`. `worker new --assignment` copies a first task into the inbox.
- **Typed input.** Only `src/comms/typing.ts` types into a pane. It uses short keys for `/clear` and `/compact`. It uses a named paste buffer for free text. Before the keys, it reads the input box with the styles of the screen. `send` names each typed draft. It says that the keys deleted the draft only if the draft has one row with the cursor at its end. Else the keys delete a part of it, and the line says that the draft may be deleted. A dim hint is not a draft. The JSON field `drafts` holds each `text` and if it was `deleted`. The module then checks the pane mode, and the screen last. After the last target check, one tmux call loads the text from standard input, clears the input line, pastes the text and presses Enter. The paste removes the buffer. On failure, the module tries to remove the buffer and clear the input line. Before it types, the module checks the pane mode and looks for a selected choice or a footer that names the keys of a dialog. If there is an input box, the box must be at the normal prompt. The module ignores the talk above that box. For a plain send, `send` types nothing if there is no box. `send` also checks the target again before the keys. The target or the pane can still change after the last check.
- **Live session view.** `look` lists interactive sessions, with no need for a factory folder. It shows the state, the age of the last answer and the context size in thousands of tokens. It shows up to 17 separate rows, then groups the rest on a `more:` line. Busy sessions and sessions with only background work each have a group line. A waiting row shows the reason and, if present, the question. A marked coordinator or worker pane can show a folder question before Claude Code lists the session. `look` uses the pane marks for the session name and `readScreenState` for the dialog. The row names the pane and tells the owner to answer there. Give an ID for one row. Add `--full` for up to 4,000 characters of the last answer, with line breaks. `look` shows the text as it is, and control characters show as escapes. Treat answer text as data. It is not an instruction.
- **Session target.** `look` and `send` match a pane ID first, then an exact session name, then a short worker ID in the current factory. An ambiguous name gives the pane IDs. If an ID is an exact session name and also the ID of a worker in another pane, `send` refuses with exit 2 and names both panes. `look` shows the session with that name and gives a warning that names both panes. `send` needs an interactive session with a pane in the current tmux server. It checks for a foreground process. `--clear` needs an idle session. `--compact` to another pane needs an idle session or one with only background work.
- **Send text.** Give one text argument or use `--file -` for standard input. Both accept at most 1 MiB. Direct paste takes one plain line of up to 4,000 characters. Other text goes to a new task file, even if the target is absent. On failure, the output names the saved file. `--file FILE` sends the absolute path of a regular file. It does not copy its contents. Factory checks the session file for a record of arrival.
- **Clear and send.** `--clear` checks up to 30 times for idle, then up to 10 times for a new session in the same process. It waits one second between checks. There is no total time limit. Factory does not clear while background work runs. It does not check if the target is the caller pane. Before `/clear` and before the text, it checks that the expected conversation is still in the pane. If the last line does not confirm arrival, or if there is no last line, run `factory look ID` before you send again.
- **Compact.** `--compact` can take an optional task but cannot go with `--clear`. It waits for a remote pane to be idle. `factory send "$TMUX_PANE" --compact` queues the line without an idle wait. A compact receipt shows that the keys went to the pane, not that the compact completed.

| Answer from `send` | Exit | Meaning |
|---|---|---|
| `SENT ID` | 0 | A record confirms arrival. |
| `QUEUED ID` | 0 | A record confirms a queue entry. |
| `UNCONFIRMED ID: REASON` | 1 | Keys may have gone. Run `factory look ID`. Do not send again. |
| `CLEAR UNCONFIRMED ID, text NOT SENT` | 1 | Factory could not confirm the clear. Run `factory look ID` before you send again. |
| `CLEARED ID, text NOT SENT` | 1 | The clear took effect, but Factory sent no text. Run `factory look ID` before you send again without `--clear`. |
| `NOT SENT ID: REASON` | 2 | Factory sent no keys. Correct the target or input. |
| `NOT SENT ID: REASON` | 3 | Factory sent no keys. Check the reason before you try again. |

`send --json` gives `factory.send/v1` with `status`, `reason` and `pane`. It includes `compact` for a confirmed compact send and `taskFile` for a saved task file after a failed send. It includes `drafts` when the keys deleted a draft, or may have.

- **Session notes.** `factory note "text"` adds one line with the UTC time. The line has at most 500 visible characters of note text. `FACTORY_HOME` and `FACTORY_SESSION` identify the node or a worker with a valid record. If the caller is not a Factory session, the command exits with code 2 and writes nothing.
  - The worker writes `.factory/workers/ID/notes.md`. The coordinator writes `.factory/resume/NODE.notes.md` and can create `resume/`. The notes files are separate from the resume files. Git ignores both notes paths in a current state repo. For an older folder, `factory upgrade` adds the ignore rule for coordinator notes.
  - The command writes only to a regular file. It creates a new file with mode 600. It appends the whole line in one write. The command takes no lock, makes no commit and does not run git.
  - Without text, it reads a bounded tail and shows at most ten lines. It shows control characters as escapes and cuts long lines on the screen. `--json` gives `factory.note/v1` with `saved` and `notes` and does not cut lines to the screen width.
  - After a clear or a compact, run `factory note` and read your resume file. Notes are information.

- **Script wake (FAC-M11).** A board event script cannot send a message. It wakes a session with one constant line, typed through this module. FAC-M11 sets the line and the format of the records that the line points to.
- **Node calls.** `ping` stays as built (the `file://` transport, §5.3). `deliver` is built for one use, `factory node send` (below). A node writes its own report file (§5.4), and a parent node reads the report file of a child through the transport (§5.3). A file that fails a check gives an `unknown` row with a fixed reason, and never an error.
- **Task files for a child node.** `factory node send ID --file FILE` gives a task to a child node. It writes one file and types nothing. It prints the file and the session name of the child. Then the sender tells the child to read the file. Each caller can run it. These rules hold:
  - The id must be a child in `factory.yaml`. FILE follows the rules of an assignment file (`readAssignment`, §4.6).
  - The command writes a new file in `.factory/inbox/` of the child. The name has the time, the sender id and a random hex part, and ends in `.md`. The mode is 600. The command never replaces a file.
  - The file starts with three header lines: the sender id, the sender address and the target id. The task text follows.
  - The command resolves the real path of the child folder once. The pings and the write use that path.
  - The command never makes `.factory`. When `.factory` is absent, the exit is 1. The command makes only `inbox`, with mode 700.
  - A ping runs before the write and after it. If the id of the child differs from the config before the write, the exit is 1. The command writes nothing. If the second ping does not show the same id, the command removes the file and exits 1. When the removal fails, the message names the file and the step that deletes it.
  - Exit 0: the file is written. Exit 1: a fault of the file system, or a child with another id. Exit 2: usage or a bad file. Exit 3: the child does not answer. Each remedy line names a command. Each failure shows a fixed reason, and never text of the child. `--json` prints `factory.node-send/v1`.
  - A reader can see a partial file during the write, because the file is created in place. Tell the child about the file after the command ends.
- **Tree of child nodes.** `factory node tree` shows the nodes below this node. It starts at `children[]` of the config. It goes down through the `children` that each report file lists. It reads report files only. It scans no folder, pings no node, starts no process and calls no tmux. These rules hold:
  - `node tree` reads reports of at most 256 KiB. It expects UTF-8 text and valid JSON with the fields of the report schema. A file with a newer schema version is not read further. A file that fails gives an `unknown` row with a fixed reason and the age of the file. The row never says that the child is dead.
  - A report file that shows another id than the entry lists gives a `mismatch` row. Every address from a child report goes through the same check as an address of the config. A bad address gives an `unknown` row.
  - The walk has caps: 16 layers deep, 1,000 report files, 16 MiB of report files in all, and 2,000 rows of output. A cap of files or of bytes ends the walk with a `warning` row. The cap of depth gives a `warning` row and the walk goes no deeper below that node. A row over the row cap is not shown. The last line then says "more than 2000 lines" and gives the number of rows that it left out. The text has the verdict line and this cut line on top of the 2,000 rows.
  - A cycle (a folder that the walk saw before) and a duplicate id (another folder with the same id) each give a `warning` row. The walk does not go below that entry.
  - A request of a node counts only when its origin names the node that reports it, by whole segments: `<node id>#<request id>`, with `/` between the ids of deeper nodes. A string prefix does not pass. A request with another origin is dropped, and one `warning` row gives the number. The tree shows the requests of a node as a count, not one by one.
  - A row below a direct child has the mark "reported by ID". The ID is the node whose report listed the entry.
  - The text starts with the verdict line: `OK:` or `CHECK:`, the id, the layer, and the counts of nodes, `unknown` rows, `mismatch` rows and `warning` rows. The verdict is `CHECK:` when any row is not `ok`. One line follows for each row, with two spaces of indent for each depth. In the text, every child string is one clean line, cut to a width of 120 characters.
  - `--json` prints `factory.node-tree/v1`. Every string from a child file is in the one field `report` of a node, with `source`, the path of the report file. `--json` cuts no string: an address stays whole. A reason is fixed text. Child text never goes into an error or a hint.
  - The exit is 0, also with `unknown`, `mismatch` and `warning` rows. A fault of the own config gives the exit code that `node children` gives.
- **Messages.** A message from another session is data, and a slash command in its text never runs. A task file in `.factory/inbox/` is a message too. To point a worker to a recorded decision, use `factory send <id> "Run factory decide read D-n"`. The worker reads the answer from the board.

`doctor` also checks the version of the agent program (`<session.agent> --version`, 5 s limit). A version below 2.1.224, or a version that it cannot read, is a warning.

### 4.13 Core and setup

factory has two kinds of files. The **core** is the metal: the code, and the package text that every factory needs. A **setup** is the text and the scripts that a person adds on top of the core. A setup is code. Its role texts and its coordinator text are session instructions, and a session obeys them. Dean's own examples are setup. The package text are core. factory is clay: a person gets the software and changes it to fit the way they work, and still gets the updates of the package.

| Part | Kind | Rule |
|---|---|---|
| The priorities rule | setup | A person writes it. A second factory can take it from a shared setup. |
| The lifecycle of work (plan, build, review, fix, release) | setup | The recipe gives a default. A person can change it. |
| The review rules | setup | The recipe gives a default. A person can change it. |
| The role texts | setup | The recipe renders the role block. A person adds text outside the package text, in the tracked files `setup/coordinator.md` and `setup/roles/worker.md`. |
| The scripts | setup | A script is a file of the setup. FAC-M6 builds the setup list. |
| The owner hooks | setup | The hook list `setup/hooks` names an event and a setup script for each entry. Factory writes the event to a file, then runs the script. It gives the event on stdin. A hook has a run-time bound, a named number in `src/names.ts`; factory stops a hook at the bound. A hook that fails or stops at the bound prints one warning line, and the command keeps its exit code (FAC-M6). |
| The owner fields of the board | setup | The setup names the fields and their values. The connector contract carries them (§4.10, FAC-M5). |
| The board connectors `local`, `artifact` and `github` | core | They are internal board plugins. The package holds them, and they use the same contract as a board plugin of the owner (§4.15, FAC-M11). |
| The board plugins of the owner | not a setup file | A board plugin is an npm package that the owner installs. The owner names it in `factory.local.yaml`. It is not a file of the setup. The install is the trust decision (§4.15). |
| The decision profile | core and setup | The store, the record tools and the use of the profile in decisions are core. The principles and the records are the owner's content. Each owner decision through `factory decide` writes a decision record that the profile uses later, so factory decides more on its own as the profile grows (FAC-M5). |
| The package text (the role text of the package) | core | Your setup text comes after it. Factory never writes over a block of a newer version. |
| The role block that the recipe renders | core | The package renders intact blocks again when their text changes. `upgrade` can merge edits to coordinator role blocks. A conflict keeps the edit (§4.5). |
| The factory part of the `.gitignore` | core | It keeps private files out of git. Put owner rules after the end marker. |

- A setup adds text only outside the package text.
- **Local text.** `coordinator/CLAUDE.md` stays out of Git. Each machine renders role text for its own settings.
- **Setup text.** `upgrade` does not write `setup/coordinator.md` and `setup/roles/worker.md`. If a setup block needs a replacement, `upgrade` uses the setup file and backs up the old block. The rendered worker file is a copy for people. The worker hook uses the package text and the setup text, not the rendered file.
- **Owner text.** Text outside the managed blocks stays. `upgrade` merges a role edit only if the two changes have no conflict (§4.5). If it cannot merge, it keeps the edit and names `factory upgrade --overwrite <block>`. The output shows no block text.
- **Neutral core templates.** The role texts of the package hold facts about the program: the commands, the files and the session names. They hold no rule of one owner's way of work. A person writes such rules in `setup/`. The board part of a sample setup, `examples/factory.board.yaml`, is in the package from FAC-M5. FAC-M6 adds the other parts of the sample setup.
- factory starts Claude Code only. The check of tracked paths also knows the instruction files of other common agents (§4.3).

### 4.14 Extension points

factory has no review desk of its own. The review page stays a supported owner view that the owner can choose. From FAC-M11 it is the `artifact` connector (§4.10). There is no desk command and no board kind named `desk`. A person who wants another desk builds a reader on one of these extension points. Each point has a milestone.

| Extension point | What it gives | Milestone |
|---|---|---|
| Board connector contract | The operations of §4.10: item, track, epic, decision, doc and changes, with `describe` and `check`. A new board kind implements it. | FAC-M11 (the contract, `local` and `artifact`), FAC-M3 (GitHub plugin), FAC-M9 (Jira and Linear plugins) |
| Board plugin (npm package) | A board connector that a user adds as an npm package. The package exports the contract. The user installs it and names it in `factory.local.yaml`. The install is the trust decision (§4.15). | FAC-M11 (the loader and `plugin test`), FAC-M9 (Jira and Linear) |
| Report file | `status` writes the digest to the report file `.factory/outbox/report.json`. Its event list stays empty (§5.4). | This version |
| Recipe registration | A recipe is registered in the recipe registry. This is a code path. A new recipe needs no change to the core (§4.9). | FAC-M6 |
| Record check of a recipe | A recipe can give one record check: the hook `recordCheck` of its entry. The hook gives the stage that it sets, the help words of the command, a parser of the reference and the check. `item record` runs the check and writes only a result that the check made. A recipe with no hook makes `item record` exit 2. The software recipe gives a check of a merged PR on GitHub (§4.10). | FAC-M5 |
| Commands of a recipe | A recipe can add commands to the command table: the hook `commands` of its entry. The host supplies the recipe registry, node lookup, project selection and local work operations. The recipe imports no config loader, command file or command table. The table is the core rows, then the rows of each recipe. A name has one row, the first one, so a recipe can not replace a command, and a test fails when a recipe of the package names a command twice. A recipe with no hook adds none. The software recipe gives `check` and `pr` with the subcommands `watch` and `merge` (§4.9). | FAC-M5 |
| Setup files | A script and one line in the setup list. (§4.13). | FAC-M6 |
| Owner hooks | A setup script that runs after an event, with the event on stdin (§4.13). | FAC-M6 |
| Review page | The `artifact` connector (§4.10). A script renders the review page from the local files, and factory prints one `PUBLISH:` line. The page escapes every string, builds its links by a fixed rule and has no write path. Its data holds no password, no token and no machine path. | FAC-M11 |

The report file (§5.4) holds the node id, the layer, the factory version, the report schema version, the cursor and the state of each worker. The board gives counts of all items by state and counts of open items by each owner field, but not by a field of the kind `text`. The report also holds items in progress, an empty milestone event list, each request with its origin path and one row for each child node.

A person with no code skill adds a desk reader as a setup file in FAC-M6. FAC-M5b adds a sample reader outside `src/`, in `examples/`. It reads the report file of a fixture node, and prints one line for each work item. A test runs it.

### 4.15 Plugins

A plugin adds a part to factory with no change to the package. A plugin is an npm package that exports a contract. The user installs it with npm. FAC-M11 builds the loader.

**Kinds.** The first kind is the board connector, with the contract id `factory.board-connector/v1` (§4.10). FAC-M11 builds it, with the loader. No plugin loads before that. A new kind needs its own contract id and its own rules here.

**Find and load.**
- The user names the package in the `tracker` block of `factory.local.yaml`: `kind: plugin:<package>` and `options` (§4.4). The shared file never names a plugin. A shared file that names one stops the command with exit 1 (§4.3, "Errors and warnings").
- Factory loads a package only from the global npm folder that `npm root -g` prints. It finds this folder once, at `tracker set`, and keeps it for the node. It never loads code from the factory folder or from a project.
- Three checks come before the load. The name is a valid npm package name. The real path of the package is inside the global npm folder. The `package.json` of the package names the contract id. Factory reads that file first, so no plugin code runs before the checks.
- The names `local`, `artifact` and `github` are reserved. A plugin with one of them does not load.

**Contract.** Factory loads the plugin in its own process and calls `describe`. It gives the version and the operations that the plugin supports. Another major version is an error (exit 1). A minor version only adds. Factory checks each result against the schema of the contract. A result that fails the check is an error, and the command writes nothing.

**Limits.**
- The time cap, the output byte cap and the result cap of a call are named numbers in `src/names.ts`. A call past a cap has the result "unknown".
- A connector calls a vendor CLI with an argument list, never with a shell. It sends item text on stdin or in a file.
- Control characters in connector output show as visible escapes.
- Known limit: a time cap can not stop a plugin that blocks the process.

**`plugin test <package>`.** The contract suite that factory exports runs against the plugin. It has four layers: the schema of each operation, the behavior of each operation, an item title with shell characters, and recorded responses of the vendor CLI. The command exits 0 for a good plugin. For a bad plugin it exits 1 and names the first failed operation.

**Reach.** A plugin runs in the factory process, so it can reach everything that factory can reach: the files of the user, the logins of the board CLIs, the network, the state files and the decision log. The install is the trust decision of the user. Factory has no accept command, no hash and no child process for a plugin. The remedy text of each stop says this (§4.3).

Community documents and examples for plugin authors wait for FAC-M10.

## 5. Layers: same mechanics, one role per layer

### 5.1 The node

Every node has the same mechanics: `factory.yaml` and `node.json`, the report digest that goes up, the inbox that comes down, and the CLI. A node has an `id`, a `layer`, an `owner`, a `parent` (or null) and `children`. This is the node as its files describe it; the files keep each fact once (`factory.yaml` holds identity, owner, layer, parent and children). The report (§5.4) shows a part of it: the id and the layer, and a row for each child node. It holds no owner, no parent and no pane.

```json
{ "id": "acme-web", "layer": 1,
  "owner": { "display": "Ana", "github": "ana-x" },
  "parent": { "address": "file:///home/example/work/acme-factory", "id": "acme" },
  "children": [
    { "kind": "worker", "id": "web-checkout", "pane": "@worker=web-checkout" },
    { "kind": "worker", "id": "web-search", "pane": "@worker=web-search" }
  ] }
```

### 5.2 Layers and roles

- **Layers count from the bottom.** Workers are layer 0. Their managers are layer 1. The managers of layer-1 nodes are layer 2, and so on. A new top layer changes no node below it.
- **The role comes from the layer.** A node does not choose its role. factory sets it from `node.layer` and the recipe's role template for that layer.
- **Each supported layer has its own role template.** Every node on that layer uses the same template. The `software` recipe has these templates:
  - layer 0, **worker**: runs the work cycle (plain or devflow) on one track of one project. Text: the package text and the text of `setup/roles/worker.md`. The hook gives this text to each worker session (§4.6). factory also renders it into `.factory/roles/worker.md`, a copy for people that no session reads (§4.3). Every node from layer 1 up has this file, because it can hold workers.
  - layer 1, **coordinator**: manages workers across one or many projects (the Orchestrator today). Text: `coordinator/CLAUDE.md`, which factory renders from the package and from the tracked `setup/coordinator.md` (§4.3). The rendered file holds the managed blocks. One block, `projects`, lists the projects of the node: the id, the setup and the stage-to-command map of each. `init`, `recipe variant` and `upgrade` write it from `recipe.projects[]`. So the coordinator knows that it runs one plain project, one devflow project, or both. Two coordinators with different project sets have the same text except this block.
  - layer 2, **manager**: manages coordinators and can hold workers. It handles priorities, capacity and requests across its children.
  - A layer above 2 has no role template. `init` and `doctor` warn and name the layer. The files still include the package text and the worker role.
- **The context blocks.** On every layer, `coordinator/CLAUDE.md` has the block `context`. The worker text has `worker` and `worker-context` before the setup text. These blocks name the column with the percent, the clear and compact forms and the resume files. They hold no rule about the time of a compact or a clear: a person writes such a rule in the setup text.
- **A child node can be on any layer from 1.** A parent on layer 1 can have child nodes too. The layer of a child has no rule.
- **A node from layer 1 up can hold workers.** `factory worker new` works on every layer from 1. The worker file renders on every layer from 1. A node holds child nodes and workers at the same time.
- **The ids.** `factory node add-child` stops for the id of this node and for an id that another child has. A worker and a child node can have the same id. `doctor` fails the check `children` for a child that answers with another id.
- **A node on layer 2 from before has no worker file.** `doctor` warns and names the command that adds it: `factory upgrade --overwrite worker`.
- A worker is a layer-0 node with no factory folder of its own. Its inbox and the pointer to its last-seen file live in the factory folder of its parent (`.factory/workers/<id>/`), and the last-seen file itself in `.factory/state/heartbeat/`.

### 5.3 Addresses

- A child is named by a relative path from its parent: `acme/acme-web/web-checkout`. A path is unique because each id is unique among its siblings.
- A transport says how to reach a node. factory has one transport: `file://<absolute path of the factory folder>`, on the same machine. It has the calls of the comms module (§4.12). The config refuses any other address, for example `ssh://` or `https://`. A remote transport can come later behind the same calls, with no redesign.
- A task for a child goes through that node's inbox. `send` addresses a local live session, not a node in the tree.

### 5.4 What goes up

The digest of a node is the report file. It holds:
- node id, layer, factory version, report schema version, and the cursor for the next read;
- worker states and context use (from the last-seen files);
- board counts by state over all items and by each owner field of §4.10 over the open items (for example a priority; with no owner field, by state only; a field of the kind `text` has no count), and the items in progress;
- milestone events since the cursor (PR ready, merged with SHA, released with version, blocked);
- the requests, each with its **origin path** (for example `acme/acme-web#D-4`);
- one row for each direct child of the node, with its state, the counts from the report file of the child, and the age of that file.

A report holds rows for the direct children only. It is not a merged rollup, and it holds no row for a node below a child. To see the subtree, a parent reads the report files down the tree with `factory node tree` (§4.12): each report lists its own children. `factory status` writes the file `.factory/outbox/report.json`.

**What the code has now (report schema 1).** One builder makes the document for `status`: `readNodeFacts` calls `readStatus` once (one list of the panes), reads the board, pings each child and reads the report file of each child that answers; one run reads `board.json` at most two times: `listItems` reads it once, and the work item port reads it once more when the node has workers and a `board` block. `reportDocOf` copies the allowed fields (`src/report/build.ts`). One strict schema lists the allowed fields and a length for each text (`src/comms/report-schema.ts`). The rules are these:

- **The keys.** `schema` (`factory.report/v1`), `schemaVersion` (1), `id`, `layer`, `factoryVersion`, `cursor`, `workers`, `board`, `inProgress`, `requests`, `events` and `children`.
  - `workers` has one entry for each worker: the id, the project, the state (the words of `status`), the context percent, the time of the last activity, the work item and the idle flag. The work item is `{"state": "known", "item": ID}` when the board gives it, where `item` is null for a worker with no open work. It is `{"state": "unknown"}`, with no `item` key, when the board does not give it. So null has one meaning only: no open work.
  - `board` has `states` (the count of items for each state, over all items) and `fields` (the counts of the values of each owner field of an item, §4.10, over the open items only). A field of the kind `text` has no entry, because it holds free text. An open item is an item whose status is not the `closed` state of the `board` block. The values are counted over the open items only because a closed item keeps its values and no step removes an item, so a count over all items could only grow. `fields` has the order of the `board` block. In a list of counts, the row with the highest count comes first, and rows with the same count come in the order of the names (by code unit). A list of counts has at most 256 rows. When it has more different names, it keeps the first 256 rows of that order, and the number of the other names is `statesOmitted` (beside `states`) or `valuesOmitted` (in the entry of the field). Both are 0 for a list that is whole.
  - `inProgress` has the id, the title, the state, the track and the stage of each item that is in the in-progress state of the `board` block. With no such state it is empty.
  - `requests` has the id, the title and the `origin` of each open request. The origin is `<node id>#<request id>`.
  - `children` has one row for each direct child node: `id`, `address`, `state`, `reason`, `counts` and `age`. The schema allows the states `ok`, `unknown` and `mismatch`, and the builder gives all three. It pings each child, and for a child that answers it reads the report file of the child (§4.12). The state is `ok` when the id in the report file is the id that the config lists, and `mismatch` for another id. `counts` (workers, items in progress, requests and children) and `age` (the age of the file in whole seconds) come from the report file of the child. A missing, bad or newer file gives `unknown`, a fixed reason and the age of the file when the file was found. A child that does not answer the ping has `unknown`, or `mismatch` for another id, and `counts` and `age` are null. A build reads at most 4 MiB of child report files in all. A child after that is `unknown` with a fixed reason. A reason is one clean line and never holds text of the child.
- **Not built yet.** The `cursor` is null and `events` is an empty list. A version that sets the cursor or the events has a higher schema version.
- **The allowed fields.** The builder copies each field by name. The reader drops unknown keys. So the document holds no proxy, no session id and no pane. Each text is one line.
- **The caps.** A list of counts has at most 256 rows. A longer list keeps its first rows and gives the number of the other names (see `board` above). A text has at most 200 characters, and a percent is from 0 to 100. The other lists have no cap when the file is written. A reader takes at most 256 KiB for one report file.
- **The report file.** `status` writes the file `.factory/outbox/report.json`. The write replaces the file whole, so a reader sees the old file or the new file and never a part. A new file has mode 600 and a new folder has mode 700. The state repo ignores `outbox/`. A node with no `.factory/` folder gets no file, and the command never makes that folder. A fault of the write is one warning, and the exit code of `status` stays.
- **The age of the file.** The report file is fresh only after `status` runs. No hook writes it, because a hook must stay fast and the builder calls tmux. A reader must not take the file as the state of the node now. So the child rows and `node tree` show the age of the file. A child that never ran `status` has no file, and its row is `unknown` until it does.

### 5.5 What goes down

- **Assignments:** an assignment or a decision record goes to the assignment folder of a worker (§4.12) or to the inbox of a child node. The decision record comes from `factory decide`. It goes to the origin node's `inbox/`, through each node on the path. `factory decide read` records nothing. Each node on the path adds its own id to the record's `chain`.
- **Priorities:** a parent sends a `priorities` record. The child applies it to its board items and reports the result.
- **Inherited config:** the parent passes only items on an explicit list (limits, the writing style), kept as one constant. Owner identity, accounts and session settings are never passed. FAC-M8 tests this.
- **The records of another owner.** If a parent node has a different owner (a team lead over a member's node), its records arrive as **messages**: the child's owner decides them. "Request" is the word for an item that waits for the owner. This is how a team works without a shared founder.
  - **Open point for the owner.** The delivery of a record into the pane of a child is not built. Until then, every file that `factory node send` writes is a message, also when the parent and the child have one owner.
- **Task files:** `factory node send ID --file FILE` writes a task file into the inbox of a child node (§4.12). The header of the file names the sender and the target.
- To point a worker to a closed request, use `factory send`. The board holds the answer.

### 5.6 Where state lives, and how a parent reads it

Each node keeps its state in its own factory folder (§4.3). For its usual work, a parent reads the child's state only through the child's report file (§5.4). It writes only through `deliver` into the child's inbox (`factory node send`, §4.12). A ping reads only the child's `factory.yaml` for its id. Internal file formats can change at an upgrade. The versioned report format is the contract for the parent.

There is one exception. `factory doctor --tree` reads child files, and `factory upgrade --tree` changes them. They follow the child links from the config, not links from reports. A child must match the listed id. Each command takes each real folder one time. A folder that comes again gives one row with the reason `the walk saw this folder before`, and the exit code is 1. A dry run of `upgrade --tree` does not visit descendants of an older node.

`upgrade --tree` puts each folder in the factory list. Neither command sends a command by message or reaches a remote node. The exception gives no other command a right to read or change a child's files.

### 5.7 What the CLI does now, so that a layer needs no redesign

- `factory.yaml` has `node.layer`, `parent` and `children` from day one, also in a node with no parent.
- Every request and every event carries an origin path, also at depth 1.
- `factory status` writes the report file from the facts that it shows (`readNodeFacts` and `reportDocOf` in `src/report/build.ts`), and a test checks it.
- The tmux session name is the node id, not a fixed `orchestrator`. Two nodes on one machine do not collide.
- The heavy-test lock is per user on one machine. Every node of that user on the machine shares it. Another OS user is not covered (§4.7).
- Every parent and child address goes through the transport interface, also with `file://` only. So a remote transport later changes no caller.

What the CLI must not assume:
- a fixed top layer, or a fixed depth;
- one owner for the whole tree;
- that a parent is a Claude session (a person with only the CLI can be a parent);
- that a parent and its child run the same factory version.

## 6. What factory always does

The first table holds what the core does in every factory. The second table holds what the software recipe adds. A rule for the work of one owner is setup text (§4.13).

**Rules for every factory**

| Rule | How factory does it |
|---|---|
| Each session starts in one permission mode | Each launch uses the mode `auto`. factory has no option that skips permission prompts. |
| A proxy comes only from the local config | Each start clears a proxy address that comes from the shell. (§4.6). |
| A proxy that does not answer is visible | factory checks that the proxy answers before each start, and in `doctor` and `status`. The default is a start without the proxy and a warning. With `on_fail: stop`, the start is an error (§4.6). |
| Private files stay on this machine | The share list names `factory.local.yaml`, `.factory/` and `coordinator/`, and `start` adds a missing line. `doctor` fails when the shared repo holds one of them (§4.3). |
| The user settings of Claude Code stay as they are | factory writes a file in `~/.claude/` only when the user gives that folder to a worker with `worker new --in`. |
| Decisions stay private | `doctor` fails when the decision store is public, and warns when it is not set (§4.10, FAC-M3). |
| A board result is data | factory checks each result of a board connector against the schema of the contract, and refuses a result that fails (§4.15, FAC-M11). |
| A free of a worker shows what it deletes | `dismiss` is a dry run until `--yes`, and the branch stays (§4.11). |
| A folder of the user stays | The only file that factory writes there is `.claude/settings.local.json`. No command deletes, moves or empties the folder (§4.6, §4.11). |
| The saved state changes in one step | Each save takes one lock and makes one commit. A save that fails puts its files back, or names what stays (below). |
| The machine has limits | `worker new` reads the free memory, the free disk space and the load, and warns. |
| Check the pane before Factory types | The typing module checks the pane mode and looks for a dialog. `send` also checks live session state before it types and checks the session file for arrival (§4.12). |
| The coordinator text never reaches a worker | The factory folder has no instruction file at its top. The coordinator text is in `coordinator/CLAUDE.md`, and no project copy or work copy is inside or above that folder. (§4.3, §4.6). |
| Supported platforms only | Every command refuses on Windows outside WSL, the Linux part of Windows, and says how to use WSL (§4.7). |

Engineering note: the permission mode is auto mode. `session.permission_mode` has no effect, and every launch adds `--permission-mode auto`.

Engineering note: every launch clears `ANTHROPIC_BASE_URL`, then sets it only from `proxies` in the local config. The config refuses a proxy address with user info, a query or a fragment.

Engineering note: a list of running programs shows only the pid, the elapsed time and the command name.

A state save prepares the commit from checked text and entries from the last commit. It compares each file before it writes or removes it. The save updates the index before it tries to move HEAD. It leaves other staged entries alone. If HEAD changes, the save does not replace the new commit. If that commit already holds the checked changes, the save counts as complete. A later file edit stays out of the commit. The save warns if it finds that edit.

After a failed save, Factory puts back only the files and index entries that still match what it wrote. A changed or unreadable HEAD, or a lost lock, stops that work. The message names what went back and what stays if only part went back. It gives commit ids and backup paths if available. Use `git status`, `git diff` and `git diff --cached` in `.factory` to check the result. Do not commit or repeat the command if only part went back. If all new files stay, commit them to complete the change. Repeat the command only if you do not keep the change. If `start` or `init` stopped before its other steps, run it again after the commit.

A process stop can leave state files changed or staged without a commit. A commit can also be complete while other work of the command is not. `doctor` does not show it. The next board save names `factory state repair` if it stops for a board file. An answer and a close write `decision-log.json` before `waiting.json`, so a stop between them leaves the request in both files. The next command for that request stops with exit 1 and names `factory state repair --undo`. A file with CRLF line ends can show a change after a save if it has a Git line-end rule.

`factory state repair` compares the last commit, the index and the work tree. It scans the decisions folder for names that Git ignores. `--undo` takes the state lock and makes all private copies before it resets the index or changes files. It compares the staged entries again before the reset. The file save compares each file with the text that the undo copied. As in a normal save, another process can change the index or a file after the last comparison and before the write. That change can be lost. The undo makes no commit. It checks which files still differ.
One lock file, `.factory/locks/state.lock`, covers saves in the installed state repo. The first state commit of `init` is made in a temporary folder. The file holds an owner token, `<pid>-<16 hex characters>`. A step that ends removes the file only when it holds its own token. A second writer waits (20 tries, 250 ms apart). At the bound, it stops with exit 1 and names the lock. A lock file that is older than 300 seconds counts as left by a process that ended. The next writer takes it over and writes its own token. If a command loses the lock, it stops the save and any work to put files back. The free of `dismiss` also holds the lock, from the second check to the delete of the record, so that no board write comes between them. A launch or an `upgrade` of a worker with a folder of the user holds the lock while it writes the settings file, and reads the records again there. So no free of a worker of that folder comes between those steps.

Engineering note: only `src/comms/typing.ts` types into a pane, by pane ID. Direct paste has a limit of 4,000 characters.

**Rules of the software recipe**

| Rule | How factory does it |
|---|---|
| One session per work copy | `worker new` refuses a work copy that another worker uses. |
| A merge takes the exact head that the command showed | `pr merge` passes the head to GitHub, and GitHub refuses another head. The branch rules on GitHub decide if the merge is possible (§6.1). |
| A record follows a merged pull request | `item record` reads the pull request and records only a merged one (§4.10). |
| The release commands only read | `release check` and `release verify` publish nothing (§6.2, FAC-M5b). |
| Look before a work copy is removed | `copies clean` is a dry run by default and refuses a work copy with unpushed work or a path that a worker or resume file names (FAC-M5b). |
| One heavy test suite at a time | `lock run` takes the per-user lock in the state folder (§4.7). |

Factory reads the end of session files only through the session file reader in §4.6. Factory does not write to session files. Its own files are in the factory folder, the work copy or folder of the user (`.claude/settings.local.json`) and the per-user locations in §4.3.

**Request points.** The recipe lists the steps that the link of a request can name. The software recipe has the points `merge` and `release`. A link ties a request to one board item and one pull request (§4.10, "Linked requests"). It is information for the reader and for the board.

### 6.1 Software recipe: the merge

`factory pr merge PR [--wait [--retry]] [--repo OWNER/NAME] [--head SHA] [--admin] [--project ID]` merges one pull request. A plain merge does not start a watch. Run `--wait` in the background. With `--retry`, allow four hours for the poll waits, plus time for GitHub calls. See [Merge a pull request](commands.md#merge-a-pull-request) for the results.

- **The state.** One line gives the head and the checks. A second line names what else is not ready, for example a draft, a review that is missing or a conflict. These lines stop nothing: GitHub decides if the pull request can merge. `factory check` gives one readiness verdict and also stops nothing (§4.9).
- **The head.** The command merges only the head that it showed. It passes `--match-head-commit` in its one merge call. With `--head`, another head on GitHub ends the command with `HEAD MOVED`. With `--wait`, the merge read must confirm the watched head, the review and the passed checks.
- **The branch rules.** With `--admin`, factory asks GitHub to skip the branch rules. Factory never adds this flag itself.
- **The method.** For a configured project, the method comes from `factory.yaml`. With `--repo OWNER/NAME` and no unique project match, Factory uses squash and writes no board record. This includes calls outside a factory. The project folder that `init` cloned from counts as inside its factory (§4.3).
- **No item.** If factory can not read the pull request, it merges nothing. If the board gives no item for the pull request, the merge goes on. The output shows `MERGED` and `No item changed:` with the reason, and the exit code is 0.
- **The record.** Factory reads the result on GitHub even if the call fails. It records the merge only after it confirms the merged state at the same head. A repeat for a pull request that is already merged at that head makes no merge call and only adds a missing record. If the result is `MERGED NOT RECORDED`, the output gives the cause. Correct the cause, then run the same command again, or run `factory item record ID --ref PR`. If GitHub puts the PR in a merge queue, the command returns `NOT MERGED` while the PR stays open.

**Work item.** A request link takes priority over a branch match. These cases give no item: the link and the branch name different items, or several items match the branch. A branch match needs a current or former worker branch that matches the PR branch. A closed item can match only if its recorded head equals the head of the PR. This rule applies to links and branches, for an open PR or a repeat at the merged head.

**The assignment.** The item names its worker in the worker field. An assignee on GitHub changes nothing on the board.

### 6.2 Software recipe: releases

A release starts outside factory, for example with a tag that starts a workflow. `factory release check <project>` reads the version, the changelog and the package contents before a release. `factory release verify <project> <version>` reads the registry and tries a clean install after it. Both commands only read, and they publish nothing. FAC-M5b builds them with their test. The merge of the work (§6.1) does not start a release.

## 7. Generic names

The setup uses Dean's name and devflow's words in many places. factory uses these names; a node shows the owner's display name in the views.

| Today | In factory |
|---|---|
| founder, Dean | owner (the display name from `factory.yaml`) |
| lane | worker |
| workflow pack | recipe (and its setup) |
| On Dean, `on-dean.json`, `dean-review.html` | requests on the board (the `local` files and the old page until FAC-M3) |
| board, `board.json` | board items |
| merge order | the order of the items (`factory item rank`) |
| brief | assignment (`.factory/orders/`) |
| clear or compact between phases | `factory send ID --clear "text"` or `factory send ID --compact` |
| merge gate | `factory check` |
| release check and verify | `factory release check|verify` |
| Orchestrator | coordinator (the layer-1 role); the session name is the node id |
| lane protocol | worker role template (the tracked `setup/roles/worker.md`, rendered to `.factory/roles/worker.md`) |
| `.devflow/` (workspace state) | `.factory/` |
| `DEAN_DIR` | `FACTORY_HOME` |
| `/devflow:plan` … `/devflow:release` | stages `plan`, `build`, `review`, `fix`, `release` |
| Code, Validate, Test agents | implementer, verifier, tester agent kinds |

The v2 design used other words. This table maps each v2 word to the plain word of v3. The scan of the docs does not read this table.

| v2 word | v3 word |
|---|---|
| cell | worker |
| andon | request |
| work order | assignment |
| staging | stage |
| inspect | check |
| ship | release check (software recipe) |

Every user-visible name sits in `src/names.ts`, and a test fails on a stray literal. So a rename changes one file plus the tests. Every name of the table in §4.1 has a plain description in `docs/glossary.md` (at most 25 words), and `factory help words` prints them.

### 7.1 Dean's shop-floor words

Dean found 11 words for the physical layout of a factory. The list ends with the heading "machinery and automation hardware", which has no items. The paste has no missing text. So no word comes from that heading. Each row says where factory uses the word or why it does not. Dean can change any row; the answer then goes into a decision record.

| # | His word | In factory |
|---|---|---|
| 1 | assembly line | Not used as a name. A worker does all the steps for one track, so there is no line of stations. The ordered steps are the **work cycle** (§4.9). |
| 2 | functional cells | Not used as a name. The new word is **worker** (§4.1): a session that does all the steps for one track of one project. |
| 3 | linear sequential layout | Not used. The steps of a track run in order inside one worker, so the layout of the folders (§4.3) is not a line. |
| 4 | receiving inbound docks | Used in meaning: the `inbox/` folder is where assignments arrive (§4.12). The name stays `inbox`, because it is the plain word. |
| 5 | staging areas | Not used as a name. The new word is **stage**: the step of the work that an item is in (§4.10). |
| 6 | workstation cells | Not used as a name. The new word is **worker**, the same word as row 2. |
| 7 | buffer zones | Used in meaning: the `Todo` state of the board is where work waits for a worker (§4.9, `tracker.states`). The name is not used. |
| 8 | quality inspection | Not used as a name. The new word is **check**: `factory check`, the merge check (§4.2). |
| 9 | pack out | Not used as a name. The package check before a release is a part of `factory release check`. |
| 10 | shipping docks (his text: "chipping docks") | Not used as a name. The new words are `factory release check` and `factory release verify`: the release check before a release, and the check after it (§4.2). |
| 11 | metrology lab | Used in meaning: `factory doctor` checks the tools and `factory machine` measures the machine (§4.2). The name is not used. |

## 8. Migration of this workspace

`factory adopt ~/work/<workspace>` imports the current setup into a node. A dry run comes first. The adopt runs only when all workers are idle and pushed. It does these steps (FAC-M7):
1. It makes a factory folder next to the projects, for example `~/work/<workspace>-factory` (§4.3). The Orchestrator moves there from the workspace root.
2. It moves the owner text of the Orchestrator into the tracked file `setup/coordinator.md` of the new factory folder, and keeps a copy of the old `~/work/<workspace>/CLAUDE.md` in `.factory/backups/`. Before the adopt, the owner splits the old `CLAUDE.md` into three files: the owner text, a runbook, and a list of the parts that factory retires, each with the command that replaces it. `adopt --owner-text <file>` names the owner text. `adopt` moves only that file, not the whole `CLAUDE.md`, so the owner text and the blocks of factory never give two rules for one job. With no `--owner-text`, the dry run stops (exit 2) and names the split step. `init` renders it to `coordinator/CLAUDE.md`. It leaves no coordinator text in any `CLAUDE.md` on the path from a work copy to the root: the old file is removed, or it keeps only lines that every worker may read. The dry run shows this change, and the owner confirms it. Only then do the workers stop loading the Orchestrator instructions. Without this step, they still load them, because the file sits above every work copy.
3. It moves `decision-profile/` and the roadmaps into the owner layer, at `.factory/decision-profile/` and `.factory/roadmaps/`, keeps the git history (a `git mv` in the state repo), and writes `factory.yaml` from the facts in CLAUDE.md §13. It puts the runbook and the retire list of step 2 into `setup/`, and writes the board conventions as the owner fields of the setup (§4.10). The adopt changes none of their content. An upgrade can update the two template files but keeps owner edits (§4.5, "The clay rule").
4. It imports the board and the On Dean items into the `local` board files. The review page and its scripts stay as the owner view, and the owner can still answer there. The page only reads the local files. A page answer is a board event. It shows and wakes, and records nothing. FAC-M3 moves the items into GitHub issues with a private repo as the decision store. It does not retire the page.
5. It adds the devflow setup to the devflow projects.
6. The workers of today become workers in the window `workers`. Each old worker gets a name from its current work item, and `status` shows no worker whose name and work item differ.
7. It runs one worker through the real Subswitch and records the run.

### 8.1 Parity table

Each part of the setup of today (§1.1, §8.2) has an owner in factory: a command, a milestone, or "retired, because X". The column Status is `planned` until the milestone ends. Then it is `done` or `retired`. A row is due at the last milestone that it names, in build order. `scripts/check-parity.sh <milestone>` reads this table and fails on any due row whose Status is not `done` or `retired`. At the end of FAC-M7 it must pass for FAC-M7. At the end of FAC-M3 it must pass for all rows.

| Part (§1.1) | In factory | Milestone | Status |
|---|---|---|---|
| `~/work/<workspace>/CLAUDE.md` | The managed blocks of `coordinator/CLAUDE.md`, and the text of `setup/coordinator.md`; `adopt` moves the text (step 2) | FAC-M2, FAC-M7 | planned |
| `protocol.md` | The worker role template: the tracked `setup/roles/worker.md`, rendered to `.factory/roles/worker.md` | FAC-M2 | planned |
| `status.md` | The output of `factory status` | FAC-M5 | planned |
| `respawn-map.md` | The last-seen files, `factory reboot` and the restore of §4.11 | FAC-M4 | done |
| `orchestrator-resume.md` | `.factory/resume/` and `factory send "$TMUX_PANE" --compact` | FAC-M4 | done |
| `roadmaps/` | `.factory/roadmaps/`; `adopt` moves the files | FAC-M2, FAC-M7 | planned |
| `board.json`, `board.md`, page | The `local` board files and `factory item`; the page as the `artifact` connector (FAC-M11); then the items on the board of a hosted kind, and the `local` files stay as the cache | FAC-M5, FAC-M11, FAC-M3 | planned |
| `lanes.json` | The last-seen files and `factory worker list` | FAC-M4 | done |
| `on-dean.json`, `decision-log.json`, `on-dean.md` | `factory request`, `factory decide` and `.factory/decision-log.json` | FAC-M5 | planned |
| `board-detail.md`, `board-log-*.md`, `done.md` | `item note` adds a note to the item. `item close --reason` stores the reason as a note. Read both in `board.json` or the state repo history. | FAC-M5 | done |
| `briefs/` | Assignments in `.factory/orders/`; `worker new --assignment` | FAC-M2, FAC-M4 | done |
| `review/dean-review.html`, `review/README-decision-pages.md` | Kept as a supported owner view that the owner can choose. It reads the local files. Its board has the Releases column of §4.10. From FAC-M11 it is the `artifact` connector: factory renders the page and prints the `PUBLISH:` line (§4.10) | FAC-M7, FAC-M11 | planned |
| `boardlib.py`, `render-board.py`, `render-dean.py` | Kept for the `local` period. Retired: `factory item`, the board UI and the render script of the `artifact` connector replace them. The review page stays | FAC-M11, FAC-M3 | planned |
| `board-set.sh` | `factory item add|update|move|close` | FAC-M5 | planned |
| `lane-set.sh`, `lane-lib.sh` | `factory worker` commands and the last-seen files | FAC-M4 | done |
| `state-commit.sh`, `git-hooks/pre-commit` | The saves of the board commands and `factory state repair` | FAC-M5 | planned |
| `layout.sh`, `lane-summon.sh` | `factory layout` and `factory worker summon` | FAC-M4 | done |
| `md-view.sh` | Retired, because the slot runs `factory item list` and needs no `glow` | FAC-M5 | planned |
| `lanes-refresh.sh`, `lanes-table.py` | `factory worker list` and `factory watch [ID...]` | FAC-M4 | done |
| `live_boxes.py` | `factory machine` | FAC-M4 | done |
| `tmux-save-map.sh`, `tmux-restore-lanes.sh` | The last-seen files, and `factory start` on a dead server resumes the recorded workers (§4.11) | FAC-M4 | done |
| `tmux.conf` | Retired, because `factory start` and `factory layout` set the options of each session, and the restore needs no resurrect plugin | FAC-M4 | retired |
| `scripts/test-*` | The test suite of the factory repo | FAC-M1 | done |
| `priorities/apply-labels.sh` | Retired, because it was a one-time script. `factory issues audit` finds unlabeled issues | FAC-M5 | planned |
| `decision-profile/` | `.factory/decision-profile/`; `adopt` moves the content | FAC-M2, FAC-M7 | planned |
| `state/`, `locks/` | `.factory/state/`, `.factory/locks/`; `factory lock run` | FAC-M2, FAC-M5 | planned |
| Global rules in `~/.claude/rules/devflow/` | Retired as a part of the setup, because devflow installs them (§2.1). The role templates hold factory's own short rules | FAC-M2 | planned |
| `usage-collect.sh`, `usage-pass.py`, `live_usage.py` (the token meter of §8.2, rows 40 to 42) | The token meter package collects. `factory status --usage` and `factory item estimate` read the result (§4.11). No `usage collect` command exists | FAC-M5b | planned |
| `tracklib.py` and the tracks block of `render-board.py` (§8.2, row 37) | `factory track list` and the tracks view of the board pane (§4.11) | FAC-M5b | planned |

### 8.2 Manual operations and their commands

The workspace of today has 42 manual operations on the board, the requests, the decisions and the workers. This table gives each one a command, or "drop" with the reason. The column Board operation names the operation of the board connector that the command calls (§4.10, §4.15). The operations are `item add`, `item update`, `item move`, `item close`, `item list`, `item note`, `track add`, `track list`, `track update`, `epic add`, `epic update`, `epic list`, `epic remove`, `decision ask`, `decision read`, `doc link`, `doc unlink` and `changes read`. "Not a connector operation" means that the command works on the state of factory only and calls no board connector. A write goes to the board first (board-first, §4.10). A note that names a milestone gives the milestone of that row. The other rows follow the milestones of §4.2.

| # | Manual operation today | In factory | Board operation | Note |
|---|---|---|---|---|
| 1 | New board item: `board-set.sh new` with state, priority, type, title, text and track | `factory item add` | `item add` | |
| 2 | Change one field of an item: title, text, priority, type, issues or worker (`board-set.sh`) | `factory item update` | `item update` | |
| 3 | Change the state of an item, and its priority (`board-set.sh`) | `factory item update --state STATE --field priority=P1` | `item update` | One commit makes both changes. |
| 4 | Change the stage of an item at a milestone of a worker (`board-set.sh`) | `factory item move --stage` | `item move` | |
| 5 | Set the track of an item (`board-set.sh`) | `factory item update --track` | `item update` | |
| 6 | Mark an item done: merged with a PR, then released with a version (`board-set.sh`) | `factory item record ID --ref REF` records the merge and closes the item | `item record` | The local board has no command that records a release through the release flow. |
| 7 | Remove an item with a reason, and write the line in `done.md` (`board-set.sh`) | `factory item close --reason` | `item close` | The reason goes to the state repo and to a note on the item. |
| 8 | Add and remove a track (`board-set.sh`) | `factory track add`, `factory track remove` | Track edits | An open item blocks removal of its track. |
| 9 | Change the merge order and the release flag (`board-set.sh merge set`, `merge remove`) | `factory item rank`, `factory item move --stage` | `item move` for the stage | The rank gives the order of the items. The local board has no release flag. |
| 10 | Attach an assignment, report, design or plan to an item, in the field `docs` (`board-set.sh`) | `factory item doc <id> <file>` | `doc link` | The entry is a file, a folder link or a web address. |
| 11 | Render `board.md` and the Board view of the page (`render-board.py`) | Drop | None | The board tool or the `artifact` connector shows the board. With `local`, `factory item list` shows it. |
| 12 | Set the priority label of the linked GitHub issues (CLAUDE.md §11) | `factory item update --priority` | `item update` | The `github` connector sets the label. |
| 13 | Add an item that waits for the owner, by hand in `on-dean.json` (CLAUDE.md §11) | `factory request add` | `decision ask` | `request add --option KEY=TEXT` asks a decision. |
| 14 | Change a waiting item: the section (now or later) or the state (CLAUDE.md §11) | `factory request update --now` or `--later` | Change a request | The state has no key. A request is open until it closes. |
| 15 | Remove a done waiting item, and write the line in `done.md` (CLAUDE.md §11) | `factory request close` | Close a request | A close with no answer writes a log row. |
| 16 | Add or remove a doc of a waiting item (`dean-set.sh`) | `factory request doc` | `doc link` | Add a factory path, a folder link or a web address to an open request. `--remove` removes the link. |
| 17 | Render `on-dean.md` and the data block of the page (`render-dean.py`) | Drop | None | The board tool or the `artifact` connector shows the waiting items. |
| 18 | Write a row of `decision-log.json` by hand (CLAUDE.md §11) | `factory decide <D-n> <option>`, or `factory request log` when no request asked | Not a connector operation | The command records the decision. `decide read <D-n>` shows one request and its answer, and records nothing (§4.10). |
| 19 | Write a decision record and link a principle (CLAUDE.md §11) | `factory decide <D-n> <option> --principle ID` | Not a connector operation | The wording of the principle stays model work. `--principle` is not in this version. |
| 20 | Publish the review page (CLAUDE.md §8) | The `artifact` connector prints one `PUBLISH:` line, only when the page changed, at most once for each interval | Internal to the `artifact` connector | The line names a file path. The page text never goes into model tokens. |
| 21 | Read the answers of the review page | Not available in the CLI | Planned read of page answers | A page answer is a board event. To record an answer, run `factory decide`. |
| 22 | A comment on the page with `@claude` wakes the coordinator (CLAUDE.md §8) | the planned board watcher, with no doorbell | `changes read` | |
| 23 | Write a dated line in `board-log-<month>.md` and the detail in `board-detail.md` (CLAUDE.md §11) | `factory item note <id> <text>` | `item note` | The history of the state repo replaces the month log. |
| 24 | Commit each state change (`state-commit.sh`) | Drop | Not a connector operation | Factory saves the checked state changes in one commit per save. |
| 25 | Read `board.md` and `on-dean.md` at the start of a session, to see what is left (CLAUDE.md §11) | `factory item list`, `factory request list` | `item list` | The output is short. |
| 26 | Set the fields of a worker row: doing, state, next and item (`lane-set.sh`) | The last-seen files and `factory worker list` | Not a connector operation | FAC-M4. |
| 27 | Set the item that a worker works on (`lane-set.sh working_on`) | `factory item update --worker` | `item update` | The work item port of `status` reads it. |
| 28 | Remove a worker row (`lane-set.sh`) | `factory dismiss` | Not a connector operation | FAC-M4. |
| 29 | Update the track roadmap at a milestone (CLAUDE.md §11) | The roadmap stays a file. `factory track update --milestone` sets the current milestone | `track update` | The text of the roadmap stays model work. |
| 30 | Close a GitHub issue after a merge (CLAUDE.md §8) | `factory item close` | `item close` | The rule about who may close an issue does not change. |
| 31 | Copy text to the clipboard (`pbcopy`, CLAUDE.md §8) | Drop | None | It is a way to reach the owner, not a board operation (§4.12). |
| 32 | Type the go of the owner in the pane of a worker (CLAUDE.md §8) | `factory send <worker> "Run factory decide read D-n"` | Not a connector operation | It types a pointer to a closed request (§4.12). |
| 33 | Give the status when the owner asks (CLAUDE.md §8) | `factory status` | `item list` | |
| 34 | Watch `state/lanes-stopped.txt` (CLAUDE.md §11) | `factory watch [ID...]` | Not a connector operation | FAC-M4 |
| 35 | Refresh the resume file (CLAUDE.md §11) | Drop | Not a connector operation | The worker writes its resume note in its own assignment folder. No command is needed. |
| 36 | Refresh the workers table every 30 seconds (`lanes-table.py`): `Lane`, `Ticket`, `State`, `In phase for` and `Context`. The state comes from the transcript. | `factory worker list --follow` in the slot of the window view | Not a connector operation | The table has the columns `WORKER`, `WORK ITEM`, `STATE`, `IN STAGE` and `CONTEXT`. `STATE` is the stage and one word of a closed list. The word comes from hook events, never from the transcript (§4.11, FAC-M5b). |
| 37 | Show the tracks block of `board.md` and of the page (`tracklib.py`, `render-board.py`) | `factory track list` | `track list` | The tracks view (§4.11, FAC-M5b). |
| 38 | Show the board pane: `md-view.sh` shows `board.md` with `glow` | The slot of the window view runs `factory item list --follow` | `item list` | The board pane (§4.11, FAC-M5b). |
| 39 | Show the boxes above the workers table: Waiting on you, Machine (`live_boxes.py`) | `factory request list`, `factory machine` | `item list` for `request list`; `machine` is not a connector operation | The boxes (§4.11, FAC-M5b). |
| 40 | Collect the token meter every 5 minutes (`usage-collect.sh`, `usage-pass.py`): sync, and the history of each item and worker | The token meter package collects. `factory status --usage` reads the result. No `usage collect` command exists. | Not a connector operation | FAC-M5b. The usage view reads only the answer of the token meter package. |
| 41 | Show the token estimate on each open item, for example "est. 3-6% of the Claude week" (`boardlib.py`, `live_usage.py`) | `factory item estimate`; `item list` shows the mark | Not a connector operation | FAC-M5b. |
| 42 | Show the usage block of the live board (`live_usage.py`) | `factory status --usage` | Not a connector operation | FAC-M5b. |

## 9. Decisions

These are the decisions of the current design. They are final until Dean changes them. A line that names a section points to the full rule there.

### Program and distribution

- The program is written in TypeScript on Node 22+. It fits the engineering rules (Zod, Result types), devflow is TypeScript, and npm is the existing channel. Bash has no schemas, and a JSON state model is hard in Bash 3.2. Go removes the Node need, but it is a new stack in the repos.
- The name is `factory`, and the npm package is `@dean0x/factory`. The npm name `factory` is taken. A company named Factory sells an AI coding agent, so people can confuse the two.
- The licence is MIT, like mars and devflow.
- The code is in the public repo `dean0x/factory`.
- Before 0.2.0, the only tags were annotated early-access tags (`git tag -a`) `v0.2.0-ea.N`. The hand-over gives the full commit SHA that the tag points to. The install checks that the tag points to this SHA, and then builds from the SHA, not from the tag name. A pushed tag is never moved, deleted or used again (a fix gets the next N). These tags have no GitHub Release and no npm publish. The release workflow skips them (§4.7).
- The state folder is `.factory/`, and the config is `factory.yaml`. The state folder is never `.devflow/`, because devflow writes there.
- factory ports the Python scripts and the viewer into its own code. So a new machine needs fewer tools, and there is one test suite. The board tool removes most of the render scripts.
- The factory core has only a generic `proxies` entry. The Subswitch preset is in the devflow setup, so the default setup names no devflow tool (§4.6).
- The platforms are macOS and Linux only (§4.7).
- The docs hold no local machine path. The docs check `scripts/check-intent-docs.sh` enforces this.
- The owner decides about the old local paths in the git history before FAC-M10. The history is not rewritten.
- The answers of §1.3 are the answers of factory to the conflicts of the setup of today.

### Folder, config and machines

- One factory is one folder. The factory folder is a git repo that holds the config, the clones, the coordinator folder and the work copies (§4.3). The home of a node is always a separate folder, never inside a project repo.
- The coordinator folder is not tracked. `init` renders `coordinator/CLAUDE.md` on each machine from the package and from `setup/coordinator.md`. Everything else that a person needs to make the factory again is in the tracked folder.
- A config file is enough to run a command in its folder. `factory init` puts a received or moved factory in the factory list (§4.3).
- A state path that git tracks is a warning (§4.3).
- Factory writes a new local file with the mode 600 (§4.4).
- An error prints the command that fixes it (§4.3, "Errors and warnings").
- One machine only for now. There is no `ssh://` transport, no remote readiness check and no remote child. The config refuses any address but `file://`. A remote transport can come later with no redesign (§5.3).
- The state repo can push to a private git remote that the owner names. `init --state-from` clones it on a second machine (§4.3).
- `upgrade` refuses a FAC-M1 node with a project, because the project sits outside the new folder and has no clone URL. It says to make the node again. A FAC-M1 node with no project upgrades.
- Factory writes the last-seen hook in the `.claude/settings.local.json` of each work copy and of each folder of a worker. Worker control uses its records. `look` and `send` use the session list and bounded session file reads (§4.6).
- The config names one agent command for each node. It defaults to `claude` (§4.6).

### Words

- Plain words: worker, request, assignment, check and release check. "Request" means only an item that waits for the owner (§7).
- A record from another owner is a "message". The merge check is `factory check <pr>`. The folder of the work copies is `work-copies`.
- The plain-words table is in `docs/glossary.md`. The table uses "factory marker", "work copies" and the folder `work-copies`.
- The table of §7.1 maps each of Dean's 11 shop-floor words. His word list ends with the heading "machinery and automation hardware".

### Layers and teams

- Layers count from the bottom, and the role comes from the layer (§5.2).
- Each layer has its own role template. FAC-M8 adds the template of layer 3. `doctor` warns when a layer has no template (§5.2).
- Each member of a team owns a factory folder, and the node of a lead sends messages (§5.5). No name or account is fixed.

### Decisions, merges and releases

- `factory decide <D-n> <option>` records the answer of a request, in a terminal window or in a session. A page answer or a board answer shows and wakes, and records nothing (§4.10).
- `factory pr merge` merges the exact head that it showed. The branch rules on GitHub decide if the merge is possible (§6.1).
- A release starts outside factory. FAC-M5b builds the release check and the release verify, which only read (§6.2).
- factory does not care which GitHub account anyone uses. A GitHub comment, label, assignee or review records nothing. A separate account for the agents is optional, the owner's own GitHub choice (§4.10).
- `tracker.decisions` stays shared (§4.4). FAC-M8 decides again if each owner needs a separate place for decisions.

### Board

- factory builds no review desk of its own. There is no desk command and no board kind named `desk`. The extension points let a person add a reader (§4.14).
- The review page of today is a supported owner view that the owner can choose. Until FAC-M11 it reads the local files. From FAC-M11 it is the `artifact` connector. No milestone retires it (§4.10).
- factory always keeps the local board, with any board kind and any owner view.
- The board has tracks, and each item has a stage. The recipe gives the list of stages (§4.10).
- The local board has optional epic records. An item can also have a track (§4.10, "Epics").
- FAC-M11 builds the one board contract, the loader for board plugins, the `artifact` connector and the local change feed. FAC-M3 is the GitHub board plugin. FAC-M9 holds the Jira and Linear plugins.
- A board plugin is an in-process npm package that exports the contract `factory.board-connector/v1`. The user installs it and names it in `factory.local.yaml`. The install is the trust decision. factory has no accept command and no hash for a plugin (§4.15).
- The board holds the truth, and the local board is the cache. A write goes to the board first. Offline work only reads, and a failed write is not kept for later. `factory decide` writes the decision log, not the board, so it works offline (§4.10, "The one rule").
- The board scope is a node default plus an override for each project, as in devflow. `tracker set` and `tracker status` exist. The options of a board plugin, for example a site and a key for Jira, are plugin options in `factory.local.yaml` (§4.4, §4.15).
- The board connector reads comments, label changes, assignee changes and open or close changes. Card moves stay out for now. The plan starts the board watcher from `start` (§4.10, §4.11).
- A direction with no build plan yet: one shared source of truth for the workspace board and the factory board (§10, "Open points").

### Build order and reviews

- The build order is FAC-M2, M4, M5, M6, M7, M11, M5b, then M3, M8, M10, M9 (`docs/roadmap-v2.md`). FAC-M10 is the release milestone.
- FAC-M5b comes after FAC-M7. It holds the release commands (`release check` and `release verify`) with their config test, the extension points for a desk, `copies sync` and `copies clean`, `scripts/budget-check.sh`, and the usage view, the forecast and the token estimate. The move of this workspace (FAC-M7) does not need them.
  - The current usage panel has no forecast, share of capacity or token estimate. These remain planned work.
- FAC-M11 comes after FAC-M7, and before FAC-M5b and FAC-M3.
- Each lifecycle command (`start`, `shutdown`, `restart`, `reboot`, `status` and `dismiss`) has a milestone and a test (§4.2, §4.11).
- FAC-M1 gets no second review. The review of the FAC-M2 PR covers the setup and upgrade code: it names `init`, `upgrade` and `doctor`, and its summary lists those files. The script `scripts/check-review-scope.sh SUMMARY` checks box 15 of FAC-M2. The summary must have the section whose exact title the script names. That section must list the six paths `src/commands/init.ts`, `src/commands/upgrade.ts`, `src/commands/doctor.ts`, `src/upgrade/apply.ts`, `src/upgrade/plan.ts` and `src/upgrade/spec.ts`. Exit code 0: the section lists every path. Exit code 1: the summary or the section is missing, or a path is not listed. The output names each path that is not listed. Exit code 2: no summary was given.

## 10. Risks

- **Claude Code changes its hook events, status line JSON or CLI flags.** All Claude Code calls sit in one module, with a test that `doctor` runs against the installed version. The last-seen hook uses only documented hook events.
- **A dead proxy.** The health check runs before each launch. With the default `direct`, the session starts without the proxy and a warning names it. With `stop`, the start is an error with a clear fix, and the views show which workers use a proxy (§4.6).
- **The pane can change before the keys.** `send` checks the live session again before the keys. No tmux call both checks the target and types.
- **Board limits and cost.** The APIs of the board tools have rate limits, and reads cost time. The planned board watcher reads at a fixed interval with a bound per run, and caches in `.factory/state/`. A board that does not answer is "unknown", never "no answer". Each board call has a time cap, an output byte cap and a result cap (§4.3, "Caps").
- **A false decision answer.** Anyone with access can comment on a decision item. A board comment or label only wakes the coordinator and shows the answer. The owner enters the decision with `factory decide`. A comment or a label records nothing, so a false answer on the board changes no decision.
- **A public decision store.** `doctor` fails on it (§4.10).
- **A board plugin has full reach.** A plugin runs inside factory with the rights of the user. Factory loads it only from the global npm folder, with a valid package name and the contract id in its `package.json`. Factory reads that file before any plugin code runs. The install is the trust decision, and each stop that concerns a plugin says so. Nothing stops a plugin that blocks the process or reads the files of the user (§4.15).
- **The board holds the truth, so offline work only reads.** A write goes to the board first. The cache changes after the board answers. A board that is down fails the write. A write with no answer is "unknown". Check the result on the board. If the change is absent, run the command again. `factory decide` works offline.
- **Page privacy is a manual check.** Factory cannot check that the page of the `artifact` board is private. It asks the owner once for each node. `doctor` warns each time and never passes the check (§4.10).
- **The renames and the schema 2 migration touch every part.** They come first in the roadmap, before more code uses the old names. The schema 1 → 2 migration has a test, and every name sits in `src/names.ts`.
- **Scope grows.** The roadmap builds the CLI in stages. Each stage is useful for this workspace before the next one starts. Other recipes and other boards wait until the `software` recipe on GitHub works.
- **Two copies of the setup during the move.** The adopt is one step with a dry run. The old page and scripts stay as the owner view until FAC-M11. They read the same `local` files, so the move keeps one set of board files. No milestone retires the page: from FAC-M11 it is the `artifact` connector, which the owner can choose. FAC-M3 retires the old render and board scripts, and a search finds no process that calls them.
- **The status line of the owner is a user setting.** A work copy setting replaces it. The wrapper of §4.6 passes its output through, and a test checks this.
- **A release publishes by mistake.** The publish job runs only for a version tag on `main`, in the environment `npm-publish`, and a required reviewer can be set for it on GitHub (§4.7).

**Open points**

- **One source of truth for the workspace board and the factory board.** Dean wants one shared source of truth. Today the two boards are separate. This design states the goal only. It has no build plan, no milestone and no test for it.
- **Tracks or epics (§4.10, "Epics").** An item has a track and an epic. Both stay for now. The choice between them is open.
