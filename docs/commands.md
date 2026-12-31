# Factory commands

This page describes each command of Factory, the config files and the factory folder. To install Factory and make your first factory, use the [quick start](quick-start.md). For the facts about data, deletion and cost, see [What Factory writes, sends and deletes](data-and-costs.md).

A node is a folder with a config file, a layer and an owner. A node on layer 1 or above has a factory folder. The factory folder is a git repo of its own, the config repo. It holds the config files, your setup text, a clone of each project and the folder `coordinator/` with the role text of the coordinator. The state folder `.factory/` is a second git repo inside it. The config repo shares only `factory.yaml`, `.gitignore` and `setup/`. The command `factory start` starts the coordinator of the factory in tmux. The coordinator manages the projects of the factory, and its workers work in work copies of the projects (see "Make a worker").

## Commands

| Command | What it does |
| --- | --- |
| `factory init` | Make a factory, or register a received or moved one. It writes `factory.yaml`, `factory.local.yaml`, `.gitignore`, `setup/coordinator.md`, `setup/roles/worker.md`, `coordinator/CLAUDE.md` and `.factory/`, and it clones each project. It makes the first commit in the state repo and the first commit in the config repo. Its last step is the entry in the factory list. It also writes the hook settings of the coordinator. It asks no question. |
| `factory start` | Start the tmux session of the factory, with the windows `view` and `workers`, or attach to it. After a machine restart it brings the sessions back. `--no-continue` sends them no line. It writes the hook settings of the coordinator when an entry is missing. `--dry-run` starts nothing. See "Start a factory". |
| `factory shutdown [--dry-run]` | End this factory: stop each worker and end its tmux session, with each pane in it. It first prints a list of what ends. `--dry-run` shows that list and stops nothing. It exits with code 0 when no session runs. See "Shut down, restart and reboot". |
| `factory restart ID` | Stop one worker and start it again with its session id. The other workers keep their panes. See "Shut down, restart and reboot". |
| `factory reboot` | Stop every worker and start each recorded worker again with its session id. A worker that you stopped stays stopped. Outside the session it also ends the session and starts it again. `--no-continue` sends no line to a session. See "Shut down, restart and reboot". |
| `factory refresh [--dry-run\|--result\|--cancel]` | Restart the live workers, then the coordinator, at their idle prompts. The tmux session stays. See "Shut down, restart and reboot". |
| `factory status` | List each worker with its state, its work item and its idle state. It names the open sessions of the last recovery. It writes the report file of this node. See "Show the status". |
| `factory look [ID] [--full]` | Show live Claude Code sessions and their last answers. See [Look at live sessions](#look-at-live-sessions). |
| `factory watch [ID...]` | Wait for a change in a live session. See [Watch live sessions](#watch-live-sessions). |
| `factory send ID` | Send text or a file path to a live session. See [Send text to a session](#send-text-to-a-session). |
| `factory note ["text"]` | Save one note or show the last ten notes of this session. See [Keep session notes](#keep-session-notes). |
| `factory status --usage [--tokenmeter PROGRAM] [--usage-data-dir DIR] [--json]` | Show subscription limits, token counts for the last 7 and 30 days, and 7-day cache hit rates. It needs no factory folder and writes no file. See [Show token usage](#show-token-usage). |
| `factory usage refresh [--tokenmeter PROGRAM] [--usage-data-dir DIR]` | Sync the tasks of this node with tokenmeter, and collect usage if it is due. See [Show token usage](#show-token-usage). |
| `factory dismiss ID [--yes]` | End a worker and free its work copy. The branch stays, and a folder of yours stays. It is a dry run until `--yes`. A changed or untracked file stops it. So does a detached HEAD that no branch holds. Older commits that only the work copy names stay in the clone under a new name. The worker files move to a reviews folder. `factory dismiss --idle` lists the idle workers that have no open work, and you pick which to dismiss. See "Dismiss a worker". |
| `factory worker new ID (--project PROJECT \| --in FOLDER) [--assignment FILE]` | Make a worker in a pane of the window `workers`: in a new work copy on the branch `worker/ID`, or with `--in` in a folder of yours. It also writes the hook settings there. `--assignment` copies a task file to the assignment folder of the worker. See "Make a worker" and "Start a worker in your own folder". |
| `factory worker list` | List the workers: the pane, the state (`at prompt`, `busy`, `waits` or `unknown`), the context percent and the mark `PREPARE` or `MAX`. It changes nothing. See "List the workers". |
| `factory worker mark ID parked\|on-hold\|none` | Set the hold word of a worker, `parked` or `on-hold`, or clear it with `none`. It writes only the hold file of the worker. See "List the workers". |
| `factory send ID --clear "text"` or `factory send ID --compact` | Clear a session and send text, or send a compact. |
| `factory send "$TMUX_PANE" --compact` | Queue a compact in this pane. |
| `factory worker stop ID` | End the program of the pane of the worker with `kill -TERM`, and close the pane. It stops a session in each state, also from its own pane. `start` and `reboot` then leave the worker stopped. See "Stop a worker". |
| `factory worker resume ID` | Start a stopped worker again in a new pane. It continues the earlier conversation of the worker, and it says "Resumed" only after the new session wrote its SessionStart line. See "Resume a worker". |
| `factory worker summon ID [--for TIME]` | Show the pane of the worker in the slot of the window `view` for `TIME` (default 15m, from 1m to 2h). The board comes back by itself. See "Summon a worker". |
| `factory layout` | Make the window `workers` if it is missing, tile its panes, and put the board back in the slot of the window `view` after a summon. See "Make the windows again". |
| `factory item add\|update\|move\|close\|list` | Add, edit, move, close or list items. Add and update take issue and parent flags. Update can change state, stage and other fields in one commit. List can filter by track, epic and parent. See "Use the local board". |
| `factory item rank ID --after ID\|--first\|--last` | Change the place of an item in the board order. `--after ID` puts it directly after an open item of any state. `--first` puts it at the start, and `--last` puts it at the end. The order is one list for each board. See "Use the local board". |
| `factory item doc ID TEXT [--remove]` | Link a factory file, a file in a local doc folder or an HTTPS address. Remove a link by its exact text. A repeat link makes no commit. See "Use the local board". |
| `factory item note ID TEXT`, `factory item close ID [--reason TEXT] [--result KIND]` | Add a note, close an item with an optional reason, or set its result. See "Use the local board". |
| `factory item record ID --ref REF [--project PROJECT]` | Run the record check of the recipe and record its result on an item. With the software recipe, REF is the number of a PR, and the merge is recorded only after the check of the PR on GitHub passes. See "Use the local board". |
| `factory item unassign ID` | Take the worker off an item. See "Use the local board". |
| `factory track add\|list\|update\|remove` | Add, list, rename or remove tracks. See "Use the local board". |
| `factory epic add\|list\|update\|remove` | Add, list, edit or remove epic records. See "Use the local board". |
| `factory request add\|list\|close\|log\|doc\|update\|rank` | Put a question for the owner in the waiting file, list the open requests, close one with no answer or with a decision, log a decision that no request asked for, link a doc to an open request, correct an open request, or change the order of the open requests. `--made-by NAME` stores who made a decision. See "Use the local board". |
| `factory decide D-n OPTION [--made-by NAME] [--note TEXT] [--since TIME]` | Record the answer to an open request. See [Answer a decision](#answer-a-decision). |
| `factory decide read <D-n> [--json] [--home DIR]` | Show one request and its answer. It exits with code 0 for a closed request and with code 1 for an open one. It changes nothing. See [Read a decision](#read-a-decision). |
| `factory state repair [--undo]` | List the uncommitted changes of the board files. `--undo` restores the files from the last state commit and keeps a copy. See "Use the local board". |
| `factory doctor [--tree]` | Check one factory or its whole tree. See [Doctor](#doctor). |
| `factory machine` | Judge the free memory, the free disk space and the load of this machine against the `limits` of `factory.yaml`. See "Machine". |
| `factory board [--home DIR] [--width N] [--tokenmeter PROGRAM] [--usage-data-dir DIR] [--json]` | Show Limits, the open request count, Workers and the source queue line. The Requests, Machine and Board boxes follow. Text width is 40 to 120 characters. The default is 120. `--json` prints `factory.board/v1` and ignores width. A section that cannot be read is `null`, with its reason in `faults`. Other sections remain visible. If tokenmeter or its data is absent, Limits gives a note, not a fault. It changes nothing. |
| `factory lock run [--priority] -- COMMAND [ARG]...` | Run one heavy command, such as a full test run, after the other heavy runs of this user have ended. The double dash is required. See "Run a heavy command". |
| `factory check PR [--head SHA] [--project ID]` | Check one pull request and its board item. See [Check a pull request](#check-a-pull-request). |
| `factory pr merge PR [--wait [--retry]] [--repo OWNER/NAME]` | Merge at one head and record the merge if there is a board item. See [Merge a pull request](#merge-a-pull-request). |
| `factory pr watch PR [--head SHA] [--project ID] [--retry]` | Watch the checks of one pull request at one head. Use `--retry` to start a job again if it got no runner. See "Watch a pull request". |
| `factory upgrade [--dry-run] [--tree\|--overwrite NAME...]` | Migrate the config and state. Update managed blocks and template files. See [Upgrade a factory](#upgrade-a-factory). |
| `factory hook EVENT` | For Claude Code, not for people. It records when a session was last seen, for the events `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, `PreToolUse` and `Notification`. It records `Notification` only for the types `permission_prompt` and `elicitation_dialog`. If `FACTORY_HOME` is not set, it reads no input, writes nothing and prints nothing. It writes the line under a lock file in the same folder, and it skips the write when it gets no lock within 300 ms. For a worker it then also records the newest session in `.factory/workers/ID/last-session`. It writes that file only when the session id is new. At `Stop` it also counts the background work of the session, in `.factory/state/background/ID.json`. ID is the worker id, or the node id for the coordinator. The file holds a number for each kind, and no command, prompt, name or schedule. It exits with code 0 on every path. It prints to stdout in one case only: the event `SessionStart` of a worker session. It then prints one JSON object with the role text of the worker. If the setup text has a fault, the object holds the worker text of the package and one line that names the fault. If the config or the input can not be used, it prints no text. See "The role text of a worker". |
| `factory hook statusline` | Show the node id, layer and context percent or owner output. Claude Code calls it. See [Status line](#status-line). |
| `factory node children` | List the child nodes, with the layer and the state of each. |
| `factory node add-child PATH` | Add a child node on any layer. |
| `factory node remove-child ID` | Remove a child from the config. The files of the child stay. |
| `factory node send ID --file FILE` | Write a task file into the inbox of a child node. It names the session of the child. See "Send a task to a child node". |
| `factory node tree` | Show the child nodes and the nodes below them, from the report files. It reads files only. See "Show the tree of child nodes". |
| `factory help words` | Print one plain sentence for each word that factory uses. |
| `factory version` | Print the version on line 1 and the full commit SHA of the build on line 2. A build outside a git work tree prints `commit unknown`. A build with changes that were not committed says so, and so does a build that could not read them. `--json` adds `commit` and `modified`. |
| `factory help` | Show the help. |

Run `factory <command> --help` to see the flags of one command. All commands take `--json`, `--quiet` and `--no-color`. Text output shows a control character as an escape. In `--json` output, each string has its full value, and no string is cut to a width.

No command needs python3, jq or glow.

### Status line

In a coordinator or worker session, the status line starts with the node id and layer, for example `alpha layer 2  context 8%`.
The checked config supplies the id and layer. Two spaces separate the prefix from the rest of the line.

The context percent is a share of the model window. For a one-million-token model, 25 percent is 250,000 tokens. The wrapper records the percent in the last-seen record.

If `session.statusline` in `factory.local.yaml` names a command, the wrapper adds the prefix to its first line. It keeps the rest of the output as it is. The command gets the same input and has 30 seconds to finish. The command counts only if Git does not track `factory.local.yaml`.

If the config names no command, or the command fails or takes too long, the wrapper shows `context N%` after the prefix. If no percent is known, it shows `context ?%` instead. Outside a factory session, or if the config does not load, the fallback has no prefix. Outside a session, the wrapper reads no config.

The wrapper exits with code 0 and prints at most one line on stderr. If Claude Code stops the wrapper, your command can run on until it ends.

### Make a factory

Run `init` in the git repo that you want to manage:

```sh
cd ~/work/web
factory init --owner-name "Your Name"
factory doctor
```

The place of the factory folder is decided in this order:

1. With `--home DIR`, the factory folder is `DIR`.
2. Inside a git work tree, it is a folder beside the repo: `../web-factory`. `init` clones the repo into it as the first project. The old folder stays as it was, and `init` warns that it keeps the work that is not pushed. If the top of the work tree holds `factory.yaml`, that top is the factory folder, and "Run `init` again" below says what `init` does there.
3. In a folder that holds git repos one level down, it is a folder inside it: `./<folder>-factory`. `init` clones each repo into it as a project. A folder that is a linked work tree of a listed repo is skipped, and `init` names it.
4. In a folder that holds `factory.yaml`, that folder is the factory folder. "Run `init` again" below says what `init` does there.
5. Else the factory folder is the current folder.

`init` asks no question about the folder. It makes the factory there and prints what it made. To choose another folder, use `--home DIR`. The flag `--yes` has no effect.

`init` writes the hook settings of the coordinator after its last write and asks no question about them. The file is `coordinator/.claude/settings.local.json`. It holds the last-seen hook (`factory hook EVENT`), the status line wrapper (`factory hook statusline`) and the idle compaction value. `init` prints the change before it writes, and it keeps every other key of the file. See "Start a factory" for the rules of this file.

After a successful `init` of your own factory, Factory can open the [folder question](#start-a-factory) in your terminal. For a received factory, the first `start` can open the question after its checks. The step does not run if Factory has a local record of success or you use `--json`.

The factory folder is a git repo of its own, so `init` has no rule about a git work tree around it. If the folder is a git repo already, `init` adds and commits nothing in that repo, and it says so. The share list in `.gitignore` then hides each other new file from `git status`. To show a file, add a line such as `!/NAME` after the end marker.

A project is one folder in the factory folder, and its path in `factory.yaml` is that folder name. The name has no `/`, no `\` and no control character. The factory folder keeps some names for itself: `.git`, `.factory`, `.gitignore`, `coordinator`, `work-copies`, `setup`, `factory.yaml`, `factory.local.yaml`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and `GEMINI.md`, in any letter case. `init` refuses (exit code 2) a repo with such a name before it clones, and it names the folder name that the repo would take. A config file with such a path fails to load.

If you have lines of your own between the markers of the share list, `init` and `upgrade` move them below the list. Before `init` changes a root `.gitignore`, it saves the old file in `.factory/backups/` and names the copy.

More flags of `init`:

- `--project PATH|URL` adds a project. Repeat the flag for more. A URL (`https://`, `ssh://` or `user@host:path`) makes `init` clone the repo into the factory folder, in the folder with the name of the repo. A path of a git work tree makes `init` clone the repo from the origin of the work tree. A work tree with no origin is cloned from its folder. A work tree that is a folder of the factory folder already is the project, and `init` clones nothing.
- `init` makes every check that needs no cloned project before it clones. The checks are the flag values, the number of projects, the folder names of the projects, the factory folder, and `coordinator/CLAUDE.md`, `.gitignore` and `setup/`. If the folder step fails, `init` removes a new clone only if it can confirm that the clone did not change. It keeps and names any clone that it cannot check. It also keeps and names a new clone if a remote tag points to a commit on no remote branch. It removes empty parent folders it made only if it did not install `.factory/`. It never removes a parent folder that was there before.
- The entry in the factory list is the last write of the folder step. If this write fails, `init` exits with code 1 and prints no success line. If the folder step fails after `.factory/` is in place, `init` keeps the factory folder and moves the state to `.factory.kept-<n>/state`. It deletes nothing in that state folder and names its new path. If the move works, you can run `init` again in the same folder. If the move fails, the message tells you how to move `.factory/` before you try again.
- `init` writes the `url` of each project into `factory.yaml` from the origin of its repo, without the user part. An SSH URL keeps its user name, because SSH needs it, and loses its password. Git gets the full `--project` URL. So a password in that URL goes to the git config of the clone, and it can show in output. Use `gh auth login` or an SSH key for the credentials.
- A repo with no origin, or with a `file` URL, gets no `url`. `init` warns that the factory cannot be shared with that repo. Its local folder stays in the key `sources` of `factory.local.yaml`, never in `factory.yaml`.
- `--layer N` sets the layer of the node, from 1 to 16. The default is 1. Layer 1 has the coordinator role. Layer 2 has the manager role. For a layer above 2, `init` warns that there is no role template. `coordinator/CLAUDE.md` still has the context block. Every node can hold workers and has the worker file `.factory/roles/worker.md`.
- `--recipe ID` sets the recipe. The only recipe is `software`.
- `--name ID`, `--owner-name NAME` and `--owner-github LOGIN` set the id of the node and the owner. The default owner name is `user.name` of Git. With no such name, `init` takes the login name of the computer and prints a line that tells how to change it. The default login is the login of `gh`.

### Find the factory folder

A command finds the factory folder in this order:

1. The flag `--home DIR`.
2. The environment variable `FACTORY_HOME`. If the current folder is inside another factory folder of the factory list, the command stops with exit code 1. It names both folders and the `--home` remedy. A hook always uses `FACTORY_HOME`.
3. The nearest `factory.yaml` above the current folder (at most 64 levels).
4. The factory list.

The clones are inside the factory folder, so a walk up from a clone or from `coordinator/` finds `factory.yaml`. `init` writes the factory list: `$XDG_STATE_HOME/factory/homes.json`, or `~/.local/state/factory/homes.json` when the variable is not set. The list holds paths only, and it is never under `~/.claude`. The check resolves links, and on macOS it ignores the case of letters. A new list file has mode 0600, and a new folder for it has mode 0700. For a command with no `--home`, no `FACTORY_HOME` and no `factory.yaml` above, the deepest project folder that holds the current folder decides. If no project folder holds it, but the current folder is a git work tree whose common git folder is the `.git` folder of a listed project (for example a work tree that `git worktree add` made outside the factory folder), the factory of that project decides.

You can also run a command in the project folder that `init` cloned from, for example `~/work/web` with the factory in `~/work/web-factory`. If exactly one factory in the list has a clone of that repo, the command uses it and names it in one line on standard error. A clone matches if both origins name the same repo, or if the origin of the clone is the path of that folder. The https form and the ssh form of a URL name the same repo. So another clone of the same repo on this machine also belongs to that factory. Factory reads at most 100 clones, for at most 5 seconds. If it cannot read a clone of another factory, it does not choose: the command exits with code 2 and names that clone.

If no entry fits, the command exits with code 2. The hint names up to three of your factory folders. If two factories fit, the command exits with code 2 and names both folders.

A folder that holds `factory.yaml` is a factory folder, also if the factory list does not hold it. The nearest `factory.yaml` counts. So if a project clone holds its own `factory.yaml`, a command that you run inside that clone acts on the clone. To act on your factory there, use `--home`.

`factory init` and `factory upgrade` put the folder in the factory list. `factory upgrade --tree` also puts the child folders there. If you received the folder or moved it, `factory init` registers it.

### Run `init` again

If `init` could not complete the [folder step](#start-a-factory), follow its message before you run `factory init` again.

In a folder that holds `factory.yaml` and `factory.local.yaml`, `init` makes no new factory. It never changes `factory.yaml`, `setup/`, the text of `coordinator/CLAUDE.md` or the `.gitignore` of the factory folder. The two files hold every value, so `--name`, `--layer`, `--recipe`, `--project`, `--owner-name` and `--owner-github` exit with code 2. If `factory.yaml` is not valid, `init` exits with code 1 and names `factory doctor`. In each case below, `init` adds hook settings that are missing.

- **A registered folder** (the entry has the same node id): `init` says that the folder is registered.
- **A moved folder** (no entry) or **a folder whose entry has another node id**: `init` registers the folder. It asks no question.
- **A state folder with a missing or broken marker**: `init` writes `.factory/node.json` again and commits it. If Git has no identity, `init` writes the marker without a commit and warns. `init` makes a missing `.factory` again. A `.factory` that is not a folder exits with code 1, and so does a marker from a newer version.

If a repair fails, check the files that the message names. A repair can leave changes on disk. If only part of the change was put back, do not commit yet.

### Share a factory

A factory can go from one machine or person to another through git. The config repo holds every file that a person needs to make the same factory.

What travels in git:

- `factory.yaml`: the node, the board, the session settings, the limits, and the recipe with its projects.
- `setup/coordinator.md` and `setup/roles/worker.md`: your own text for the coordinator and for every worker.
- `.gitignore`: the share list. It allows these paths and ignores every other path.

What does not travel:

- `factory.local.yaml`: personal values, credentials and values of one machine.
- `coordinator/CLAUDE.md` and `.factory/roles/worker.md`: each machine renders them from the package and from the setup files. The worker file is a copy for people: the hook gives workers their role text from the package and from `setup/roles/worker.md`.
- The clones of the projects and the work copies. Each machine clones them.
- The work state in `.factory/`: the items, the decisions and the workers. It stays on its machine.

To publish the config repo, add a remote to the factory folder and push. `init` made the first commit on the branch `main`. Only the files of the share list go out.

```sh
cd ~/work/web-factory
git remote add origin <url>
git push -u origin main
```

The one command for a received factory is `factory init`. You need the `factory` program on the machine first: see [Install](quick-start.md#4-install).

```sh
git clone <url> <folder>
cd <folder>
factory init
```

`init` shows the node, the shared values and the repos, clones each project and registers the folder. It asks no question. Your name comes from `--owner-name`, then from Git, then from the login name of the computer. Your GitHub login comes from `--owner-github`, then from `gh`. The flags `--name`, `--layer`, `--recipe` and `--project` exit with code 2, because `factory.yaml` holds these values.

`init` warns and goes on when Git tracks a file that must stay on one machine, when the `.gitignore` lacks a line, or when another factory folder on this machine has the same node id. The next `start` adds the missing lines to `.gitignore`. A folder `.factory` in the received folder stops `init` with exit code 1. After `init`, the first `factory start` can open the folder question in your terminal.

A project with no origin, or with a local source, works on this machine. The factory can not be shared with that repo. On a received factory, `init` clones a project with a `file` URL only when its source is on this machine. It skips each other project that has no shareable `url`, warns, and names the folder to fill. The command goes on, and `start --dry-run` exits with code 0.

### Config files

The factory folder holds two config files:

- `factory.yaml` is shared. Git tracks it, and it goes to every machine. It holds the node, the board (`tracker`), the optional `board` block, the session settings, the limits, and the recipe with its projects.
- `factory.local.yaml` is private. Git ignores it, and `init` makes it with mode 600. It holds the owner, the status line command, the proxies, the proxy of a worker (`workers`), the links to other nodes (`parent` and `children`) and the local source of a project (`sources`). The optional `doc_folders` key names doc folders on this machine.

Each file has its own `schema` key. A key stays private only if it is personal, a credential, or true for one machine only. A private key in the shared file is an unknown key, so the config does not load.

The keys `guards`, `approval` and `owner.prefix` of `factory.local.yaml` and the key `shared_guards` of `factory.yaml` have no effect. A file of an older version can hold them. `start`, `doctor` and `upgrade` name them in one line. You can delete them.

Factory uses the status line command and the proxy only if Git does not track `factory.local.yaml`. A proxy that does not answer gives a warning, and the session starts without it. If you set `on_fail: stop` for the proxy, the start stops with exit code 1.

For a new node, `init` sets `limits.context_prepare_pct` to 25 and `limits.context_max_pct` to 40 in `factory.yaml`. Both limits use the model window percent. `upgrade` keeps the limits of an existing node.

`session.idle_compaction` in `factory.yaml` controls the idle compaction of Claude Code for the coordinator and all workers. It accepts only `true` or `false` and defaults to `false`, for new and existing nodes. The key needs Claude Code 2.1.290 or later. This is not `limits.idle_after`, which marks an unused worker.

To let Claude Code compact after an unplanned wait, set `session.idle_compaction` to `true`.

With `false`, Claude Code keeps the full context after a long wait. The first turn after the prompt cache expires rebuilds that cache at a higher cost. With `true`, Claude Code can compact a large context after about one hour with no turn. factory writes an explicit `idleCompaction` value in the session settings file. An explicit `true` overrides a user-level `idleCompaction: false`. The key does not stop auto-compact at the context limit.

No command changes the mode of a `factory.local.yaml` that is there. If the path is not a file, a command exits with code 1. With `factory.yaml` and no `factory.local.yaml`, `start`, `doctor` and `node` exit with code 2 and name `init`.

### The setup text

The setup text is `setup/coordinator.md` and `setup/roles/worker.md`. Write your own text there and not in the managed files, because only the setup folder travels.

`init`, `start` and `upgrade` render your setup texts. The text of `setup/coordinator.md` goes into the block `setup` of `coordinator/CLAUDE.md`, after the other blocks. The text of `setup/roles/worker.md` goes into the block `setup-worker` of `.factory/roles/worker.md`. That rendered file is a copy for people: a worker does not read it, and the hook never reads it (see "The role text of a worker").

`start` prints one line for each block that it renders again. If you edited a setup block by hand, `start` keeps it and names `factory upgrade`. `upgrade` puts the text of the setup file back and keeps the old text in a backup file. If a setup file is absent or empty, `start` and `upgrade` remove its block, unless you edited the block.

A setup file that is larger than 65536 bytes, that is not UTF-8 text, or that holds a marker line of a managed block stops the command with exit code 1. The command changes nothing.

### The role text of a worker

A worker session gets its role text from the hook, and not from a file. The hook is `factory hook SessionStart`. It prints one JSON object for the event `SessionStart` of a worker session, and for no other event and no other session kind. A start, a resume, a clear and a compact of a worker each raise that event, so the worker gets the text again after each of them. The coordinator session and the other five events of a worker print nothing to stdout.

The first line of the text is a fixed source line. The text holds the worker text of the package and the text of `setup/roles/worker.md`. The rendered file `.factory/roles/worker.md` is a copy for people: an edit of it never reaches a worker. A worker that runs gets a new text at its next clear or compact.

The whole text has at most 9000 characters, with the source line. The hook never cuts a text. `factory doctor` shows the size in the check `role-delivery`. `upgrade` and `start` warn when the text is too long. The warning gives the size, the cap and the number of characters that `setup/roles/worker.md` may hold.

If the setup file has a fault, the worker gets the worker text of the package and one line that names the fault. The faults are the faults of "The setup text" and a text that is too long. If the config or the input of the hook can not be used, the hook prints no text. The hook prints one line on stderr for each fault, and the exit code stays 0.

The commands that start a worker check the role text. A fault is exit code 1, and the message names the fix:

- `worker new` reads the role text before it makes the work copy. A fault leaves no work copy, no branch and no record.
- `worker resume`, `restart` and `reboot` check the role text before they start a pane. `restart` and `reboot` do this after the stop, so a fault can leave a worker stopped. The message says so and names the command that starts the worker again. The recovery in `start` warns for a worker that can not start, and goes on.

Each start of a worker adds missing hook settings if it can write the settings file. See "Make a worker" for settings links in a work copy. If `disableAllHooks` is `true` in that settings file, Claude Code runs no hook. The start then prints one line: the worker gets no role text. Factory also cannot see what this worker does, so its state is `unknown`. `refresh` and `dismiss --idle` do not act on a worker with this state. To correct this, remove the key. When the worker waits at its prompt, end its pane. Then run `factory worker resume ID`.

### Start a factory

```sh
factory start --dry-run
factory start
```

`start` starts a tmux session with the id of the node. It works from the factory folder, from `coordinator/` and from a project clone. The coordinator runs in the window `view`, in the folder `coordinator/` of the factory folder. If that folder is missing, `start` exits with code 3 and names `factory upgrade --overwrite context`. The session option `@factory_home` and the variable `FACTORY_HOME` name the factory folder. The coordinator runs in auto permission mode, with one `--add-dir` for the state folder `.factory/` and one for each project. There is no `--add-dir` for the top of the factory folder. It runs with the `PATH` of the shell that ran `start`, not the `PATH` of a tmux server that started before. The window `workers` is empty.

`start` puts back missing lines of the share list in the root `.gitignore` and prints them. It warns and goes on when Git tracks a file that must stay on this machine, when Git does not ignore a private file, or when the factory folder has no git repo. If the folder of a project is missing, `start` warns before the session starts, and the session does not get it.

`start` renders a managed block again when the package or a setting changed its text. It keeps a block that you edited and names the command that updates it. It also renders the setup text (see "The setup text").

Before `start` rewrites a role block that needs a merge base, it checks `.factory/.gitignore`. If the file lacks `merge/`, `start` adds the missing rules and commits only that file. It prints a notice before the session starts. This commit stays if a later render step fails. A dry run or a start with no such role change leaves the file as it is.

A `.gitignore` that is not plain text or is too large, an unusable state repo, a held lock or a failed save stops the render. Follow the remedy in the message.

Before a new coordinator starts, `start` can open one short Claude Code session in the factory folder. Claude Code can ask if you trust this folder. Answer in your terminal. Factory does not answer. Your SessionStart hooks and MCP servers run once in that short session.

Factory keeps a local record only if the short session exits with code 0. The record does not prove that the folder is trusted. If the record exists, `init` and `start` skip the step. A dry run, `--json`, or a `start` that only attaches also skips it. Without a terminal, or if the step fails, Factory gives a warning and continues. Run `claude` once in the factory folder and answer yes there if you trust the folder. That one answer is not enough for all folders of the factory. Claude Code can ask one time for each repository, for example a project clone, and for the state folder `.factory/`. When a session waits at such a question, `start` names its pane. Answer there.

The coordinator never inherits `ANTHROPIC_BASE_URL` from the shell. Its proxy comes only from the config (see "Config files"). Each start of a coordinator or a worker clears the variable and sets it from the config. A plain window of the tmux session can have the value of the shell that started tmux. `start` also sets `FACTORY_SESSION` to the node id in the environment of the session, so the board pane and the shells of the worker window carry it like the coordinator does.

`start` also writes `coordinator/.claude/settings.local.json` when an entry of it is missing: the last-seen hook, the status line wrapper or the idle compaction value. The hook and wrapper are `factory hook EVENT` and `factory hook statusline`. The value comes from `session.idle_compaction` and applies at the next session start. `start` asks no question. It prints the exact change and the file first, and it keeps every other key of the file. The flag `--yes` has no effect.

If the file holds another status line, the wrapper replaces it. Factory first saves the old file in `.factory/backups/` and names the backup in one line. To keep that status line, set `session.statusline` in `factory.local.yaml` to its command.

When the entries are in place, `start` does not change the file. `--dry-run` shows the change and writes nothing. If `.claude/` or the file is a link with a target, `start` writes in the linked place, and the link stays. If the settings file is a link with no target, `start` names the link and replaces it with a new file. Before a write, Factory reads the file again. If it changed, Factory applies its change to the new text. After three changes, Factory uses the latest text and gives a warning. A file that is not a JSON object stops `start` with exit code 1 and stays as it is.

If the tmux server stops, for example after a machine restart, `start` brings the sessions back. It also resumes the recorded workers, one at a time, in the order of the ids. If the coordinator has a valid last-seen line, it resumes with the session id from `.factory/state/coordinator-last-session`. Else it starts a new conversation. Each worker resumes with the session id of its last-seen line, under the rules of `worker resume`. After a machine restart, run `factory start` in each factory.

A restart ends the background commands, monitors, agents and timed wakeups of each session. It also ends the panes that you opened, other tmux sessions and each server that no session started. `start` brings none of these back. A session that gets the line below learns how much of its background work ended, and it decides what to start again.

A sudden power loss can leave a last-seen line empty, cut or gone. Then `start`, `reboot` and `worker resume` resume the session by the id in its pointer file only, and send no text to it. One warning names the session and the id. The pointer file is `coordinator-last-session` or `workers/ID/last-session`. All these facts must be true:

- The line is empty, cut or gone.
- The pointer file of that session is valid.
- Factory finds the conversation of that id on disk.
- No other pointer file names that id.

If one of these facts is not true, Factory does not use the pointer file alone. The coordinator starts a new conversation, `start` skips the worker, and `worker resume` starts a new conversation. If the pointer file holds an id that Factory does not use, a warning names that id first. `restart` and `refresh` do not use the pointer file alone.

A worker that you stopped with `worker stop` stays stopped. `start` and `reboot` print `The worker ID stays stopped. Start it with "factory worker resume ID".` for it. With `--json`, `workers.stopped` lists these workers, and the key is there only when the list is not empty. Such a worker is not in `failed` or `skipped` and changes no exit code.

Claude Code saves a conversation at the first prompt. If the last session of the coordinator or a worker never got a prompt, `start`, `restart`, `reboot`, `refresh` and `worker resume` start a new conversation. One line names the old session id and the folder that they searched. The hook of the new session saves the new id. If the session had a prompt, but its conversation is not found or cannot be read, the command keeps the id and tries to resume it. It names the cause and the file to delete for a new conversation. With `start --json` and `reboot --json`, `workers.started` lists the workers with a new conversation. `restart --json` then gives `sessionId` as `null`, and `refresh --result` shows the session as `started`.

**What you see.** Before it attaches, `start` prints one line for each worker as its start ends, and then one for the coordinator. These lines go to standard error:

```
1 of 3: alpha is back. It was busy and got the line to continue.
2 of 3: beta is back. It was idle.
3 of 3: gamma stays stopped. Start it with "factory worker resume gamma".
The coordinator is back. It lost 1 monitor and got the line to continue.
```

`start` waits for each session first: at most about 10 seconds for each worker and for the coordinator. It waits at most 30 seconds more for the workers that are not confirmed.

`start` warns if a worker has no usable id. If `start` cannot confirm a worker, the warning gives the worker's error and remedy. `start` still tries the next worker, and the session stays.

**The line to go on.** A session gets one line when it was in the middle of a turn, or when the restart ended background work of it. Then it goes on with no person present, and the line starts a model turn. A session that you interrupted counts as busy, because Claude Code sends no `Stop` event then.

The line is fixed text with kinds and numbers. It says, for example, `It ended 2 background commands, 1 monitor.`, or `Background work can have ended.` when Factory has no count. It says that it is not owner input, that it approves nothing and that it answers no open question. It tells the session to check its last step, to ask again for each open approval, and to do nothing if you interrupted its last turn. It also tells the session to list its crons before it makes one. Work that started after the last full turn is not in the count.

These sessions get no line:

- A session that was idle and lost no background work that Factory counted.
- A session that waited at a dialog.
- A session that was in a compact. `start` names it, so look at it.
- A worker with a hold word (`parked` or `on-hold`), or with a hold word that Factory cannot read.
- A stopped worker.
- A session that resumes by the id of its pointer file only, or that starts a new conversation.
- A session whose state is not known.

Factory marks the line as sent before it starts the pane. So a session gets at most one line for each last event, also after a second `start` or `reboot`. A line that did not arrive is not sent again, and `status` names that session. After a line, a session that wrote nothing more, or only started again, gets no second line. `--no-continue` on `start` or `reboot` sends no line, and Factory does not send that line later.

In these cases no session gets a line, and a warning gives the reason:

- Git tracks a path of `.factory/state/`.
- The factory folder is not the top of a Git work tree, the Git check fails, or Git tracks too many files to check.
- Factory cannot list the workers before the start. It lists them again, and when that works, each worker still starts.
- Factory cannot write the record of the recovery.
- The record is damaged. Factory replaces it, and only this run sends no line.
- Factory cannot check if an earlier recovery still runs, and no session runs.

In the first four cases, the run writes no record. `start` and `reboot` still print one line for each session and use the same exit codes. They read no background count, so the line for a session that only lost background work says `It was idle.` `status` shows nothing of that run.

**The record.** `start` and `reboot` write `.factory/state/recovery-run.json`. For each session it holds ids, times, counts and fixed words, such as the result. It holds no text of a session. The next recovery replaces it, and `status` reads it. If another `start` or `reboot` of this factory is still at work, `start` starts no session and exits with code 1.

**The exit code.** After an attach, the code is 0, because you see the session. Without an attach (no terminal, or `start` inside tmux, which switches the client), `start` exits with code 1 when a session did not come back or a recorded worker has no usable id. It exits with code 3 when each of these sessions waits at a question or a dialog. The coordinator counts too. A stopped worker does not count, and a folder with no valid worker record does not count.

**Questions.** If the coordinator or a worker waits at a folder question or at another dialog, `start` names the session and pane. Answer it there. Factory never answers it. After a folder question, run `factory watch %PANE` in the background. A new factory folder can show the question `do you trust this folder` in the pane of the coordinator, also when its parent folder is trusted. `start` then names the pane, and the session keeps running. Answer in that pane. Without an attach, the exit code is 3.

One run asks each proxy once.

When the session runs already, `start` starts the workers of the last recovery that are still not back (see "Show the status"). Each must have no live pane and no stop mark. Each gets its line under the rules above. `start` never starts the coordinator. It starts no other worker. So a worker that was back and then lost its pane does not start here. It warns once and names each other recorded worker that has no live pane and no stop mark, with the command that starts it (`factory worker resume ID`). It names each stopped worker on a line of its own. With `--json`, `workersWithoutPane` lists both kinds.

If you close the pane of a worker that is not back before it works, the next `start` takes this as a crash and starts it again. To keep a worker stopped, use `factory worker stop ID`. A dialog counts as work, but a folder question does not. So if the pane of a worker at a dialog is gone, `start` only names the worker.

A session with a live pane is not started again. If it waits at a question or a dialog, or if no event confirms it, `start` names it with its pane and counts it as not back. `start` decides this as `status` does, so a question that you answered does not count. A session that is back and only needs a look does not count.

While another recovery is at work, this `start` starts no worker and says so. It also starts none from the record when it cannot check if that recovery still runs, when it cannot read the panes of the workers, when it cannot write the record, or when the Git check of `.factory/state/` does not pass.

In a session that runs, the exit code counts only sessions of the last recovery: those that are not back, and those with a live pane that wait or that no event confirms. A worker or a coordinator that was back and then ended before it worked does not count. While another recovery is at work, its workers and live panes do not count. When the Git check does not pass, no session counts.

With `--json`, `coordinatorResumed` is `true` only when the coordinator is back. `coordinatorEnded` is `true` when the coordinator has ended: its program ended, or its pane is gone. The key is there only then.

A tmux session of the same name that belongs to another factory folder stops `start` with exit code 3, and the remedy names `factory shutdown` in the folder that owns the session.

A real `start` also makes the folder `.factory/reviews/` if it is missing. A new folder has mode 700. It is for the review results that the coordinator keeps, and for the inbox and the notes of a dismissed worker. No command deletes it, and the state repo ignores it. `--dry-run` makes no folder.

A second `start` starts no second coordinator. It attaches to the session. If the coordinator has ended, because its program ended or its pane is gone, `start` says so and names the commands that remove the session and start it again. `--dry-run` prints the tmux calls and starts no session.

`start` also names each child node that answers and does not run: `The child ID does not run. Start it with "factory start --home DIR".` It starts no child. This check takes at most 5 seconds, and a check that does not end in time names none.

### Make a worker

```sh
factory worker new alpha --project web
```

`worker new` makes one worker. This section is about `--project`. For `--in`, see "Start a worker in your own folder". The session of the node must run, so run `factory start` first. Without the session, `worker new` exits with code 3 and names `factory start`. It checks the tools (exit code 1), and it prints the same warnings about the factory folder as `start`. A managed block that is out of date gives a warning: `worker new` does not render it again, and the next `start` does.

Before the first change, `worker new` checks these facts, and it exits with code 2 when one is false: the project is listed in the config, the id is a slug, and the id is not the id of the node. If the last commit of the clone tracks `.claude/settings.local.json`, git puts that file into the work copy. A file there that is not a JSON object is exit code 1. `worker new` also checks the role text of the worker (see "The role text of a worker"). These stops come before the work copy exists, so they leave no work copy, no branch and no record.

Then it does these steps in order:

1. It makes the work copy `work-copies/PROJECT/ID` with `git worktree add -b worker/ID`. The new branch starts at the head of the clone. If the id has a work copy or a branch already, git refuses the command, and `worker new` exits with code 1.
2. It writes the record of the worker in `.factory/workers/ID/`. If the id has a record already, it exits with code 1, and the message names the commands that remove the new work copy and branch. With `--assignment`, it copies the task file (see "Give work to a worker").
3. It adds the line `/.claude/settings.local.json` to `info/exclude` in the git folder of the clone, once. Git then shows the work copy as clean when it holds only the hook settings. It keeps all existing bytes.
4. It warns when this machine is short of memory, disk space or processor time. The warning does not stop the command.
5. It writes the hook settings and the `idleCompaction` value of the work copy. It prints the exact change and asks no question. It keeps the other keys and saves the old file before it replaces a status line. If a settings link resolves inside the work copy, Factory uses and names the target file. If it resolves outside the work copy or has no target, Factory leaves the link as it is and writes nothing there. The worker starts without Factory hooks and the output says how to add them. The flag `--yes` has no effect.
6. It starts the worker in a new pane of the window `workers`, and it tiles the panes of that window, so that the next worker finds room. If the tile fails, the command prints a warning that names `factory layout`. The worker gets one `--add-dir`, its assignment folder (`.factory/workers/<id>/inbox/`), and the session name `<node id>_<id>`. After one second, the command reads the pane again. If the pane is gone or its program has ended, the command exits with code 1.

If a step after the first fails, what exists stays, and nothing is undone. The message names the steps that remove the worker by hand: `git -C CLONE worktree remove WORK_COPY`, then `git -C CLONE branch -D worker/ID`, then the removal of the folder `.factory/workers/ID`. It also names `factory worker resume ID`, which starts the worker but does not make the exclude entry again. `factory dismiss ID` also ends the worker (see "Dismiss a worker").

### Start a worker in your own folder

```sh
factory worker new alpha --in ~/work/notes
factory dismiss alpha --yes
```

The first command starts a worker in a folder that exists. The second command ends the worker, and the folder stays.

Use `--project` or `--in`, not both. The path can be relative, and it can be a link: the record holds the real path. The folder needs no git repo. Factory makes no work copy, no branch and no git exclude entry. `--assignment` works as with a work copy. `--json` gives `project: null`, `folder`, `settingsFile` and `settingsBackup`.

Factory writes one file in your folder: `.claude/settings.local.json`. It adds its hooks, and it sets its status line and idle compaction value. Before the first write, it saves the old file in `.factory/backups/`, or records that there was no file. When it replaces a value of yours, the output and `--json` name the backup. The backup stays while a worker of the folder exists.

A folder with `##[` in its path gives exit code 1, because the session would start in another folder. A path that is not a folder gives exit code 1 too.

You can use each other folder. If you use your home folder, Factory writes in the Claude Code settings folder of your user. A worker in the folder `coordinator/` shares the settings file of the coordinator. Its last `dismiss` can remove the hooks of the coordinator until the next `start`.

To end the worker, run `factory dismiss alpha`. It shows what it would do. With `--yes`, it ends the pane, moves the worker files to a reviews folder, and deletes the record. It never deletes, moves or empties a folder or a file of yours.

- The last dismiss of a folder leaves the folder as it was before the first start, if nobody else changed the settings file. Factory writes the old bytes back. If there was no settings file, it removes the file, and `.claude` if it made it and nothing is in it.
- If somebody changed the file, factory removes only its own hooks, status line and idle value, and gives your old values back. A value that you changed later stays, and one line says so. The new text of the file then has an indent of two spaces.
- Factory deletes the backup when your old values are back in the file. If a later value of yours stays, the backup stays too, and the output names it.
- Before a write or removal, Factory reads the file again. If it changed, Factory applies its change to the new text. After three changes, Factory uses the latest text and gives a warning. If it cannot read the file, it leaves the file and says why.
- It does not check for changed files or for work that is not pushed, because the folder stays.
- It ends a busy session too. An open item that names the worker gives a warning.
- `factory dismiss --idle` does not list this worker.
- Two workers can use one folder. They then share its files, so they can change the same file. Only the last dismiss changes the settings file.

`start`, `restart`, `reboot`, `refresh`, `worker resume` and `upgrade` work with this worker, and each checks the folder again. If a folder fails the check, `start` and `upgrade` give one warning and continue with the other workers. `refresh` skips the worker with a warning. `restart` and `reboot` check the folder after the stop, so the worker can stay stopped. `worker stop`, `shutdown` and `dismiss` also work when the folder is gone. Use `factory send alpha --clear "text"` to clear it and send text. Use `factory send alpha --compact` to send a compact.

**Known limits**

- The board shows no token use for an item of this worker.
- `factory pr merge` does not find the item of this worker by its branch. Merge on GitHub, then run `factory item record ID --ref PR --project PROJECT`.
- Workers of two Factory folders in one folder do not know about each other. A `dismiss` in one can remove the entries of the other. The next start of that worker adds them again.
- If the permissions of the folder or its settings file stop Factory from a read, `dismiss` does not end a live pane. End the pane first, then run `dismiss` again.
- If two workers use one folder and a worker record changes or cannot be saved during `upgrade`, the settings file of the folder stays as it is, with a warning. The next start of a worker there or the next `upgrade` writes it.

### List the workers

```sh
factory worker list
factory worker list --json
```

`worker list` shows one line for each worker, in the order of the ids. It changes nothing, so it also runs when no tmux session of the node runs.

| Column | Meaning |
| --- | --- |
| `ID`, `PROJECT` | The id of the worker and its project. |
| `PANE` | The id of the pane of the worker in the window `workers`. `dead` means that the program of the pane has ended. `none` means that the worker has no pane, also when no tmux session of the node runs. |
| `STATE` | `at prompt` after `Stop` or a `SessionStart` with source `startup`, `resume`, `clear` or no recorded source. `busy` after `UserPromptSubmit`, `PreCompact`, `PreToolUse` or a `SessionStart` with source `compact`. `waits` after `Notification`: a dialog waits for an answer. `unknown` when the worker has no valid last-seen line of its own or no event. A worker with a live pane is also `unknown` when its last event is older than the program in the pane, or when `disableAllHooks` is `true` in the settings of its work copy or folder. |
| `CONTEXT` | The share of the model window from the last-seen line, as a percent. If it is not known, the column shows `?`. |
| `MARK` | `PREPARE` from `limits.context_prepare_pct` up to `limits.context_max_pct`, and `MAX` above `limits.context_max_pct`. With the default limits, 24 has no mark, 25 and 40 give `PREPARE`, and 41 gives `MAX`. |

A folder of `.factory/workers/` with no valid record is named in a warning, and the other workers are listed. If one pane has a worker mark that is not a worker id, the list skips that pane. If two panes carry the mark of one worker, the list shows the first live pane and warns with both ids. A tmux session of the same name that belongs to another factory folder stops the command with exit code 3. The list takes the last-seen line that the session pointer of the worker names. A missing pointer and a line that is not valid show `unknown` and `?`. A last-seen line is still a hint, not proof of the state of the program.

`worker list --json` prints the object `factory.worker-list/v1` with the keys `schema`, `home`, `running`, `workers` and `invalid`. Each worker holds `id`, `project`, `pane`, `dead`, `state`, `contextPct` and `mark`. `state` is the raw state of the last hook event. `contextPct` is the number of the context percent, or null. `mark` is the context mark (`PREPARE` or `MAX`), or null. It is not the hold word. Each worker also holds the eleven keys of the worker row, and `status --json` holds the same eleven keys with the same values:

| Key | Meaning |
| --- | --- |
| `itemId`, `itemTitle`, `itemStatus`, `stage`, `stageAt` | The work item of the worker (see "Show the status"): its id, its title, its status, its stage and the time of its last stage change. All five are null when the worker has no work item, and also when the board does not give the work items. `stage` is null for an item with no stage. `stageAt` is null for an item from before this version of factory. `itemTitle` is one clean line of at most 120 characters. |
| `parkedCount` | The count of the items that are not closed and that name the worker in `unassigned_from`. It is 0 when there is none. It is null only when the board does not give the work items. |
| `paneLive` | `true` only when the worker has a pane and the program of the pane has not ended. |
| `sessionState` | The state of the last hook event, as in the column `STATE`: `at prompt`, `busy`, `waits` or `unknown`. It is the same word in both commands, also when the pane is not live. |
| `activityAt` | The newer of the time of the last hook event and the time of the last context percent, as a UTC time such as `2030-01-02T03:04:05.678Z`. It is null when no time is known. |
| `stalled` | `true` only when all three hold: the pane is live, `sessionState` is `busy`, and `activityAt` is older than 15 minutes. A time that is missing, that does not parse or that is in the future never gives `true`. A time that is exactly 15 minutes old does not give `true` either. |
| `hold` | The hold word of `worker mark`: `parked`, `on-hold`, or `none` for a worker with no hold word. It is null only when the hold file of the worker can not be read, and a warning names the worker. No hook sets it. |

For a worker with a folder, `worker list --json`, `status --json` and `board --json` show `project: null` and give its path in `folder`. A worker with a work copy has no `folder` key. The shared report shows `-` for a worker with a folder and does not include the path.

`stalled` is a hint. A long tool call writes no hook event, so a worker in such a call reads as stalled.

```sh
factory worker mark ID parked
factory worker mark ID on-hold
factory worker mark ID none
```

`worker mark` sets the hold word of a worker, and `none` clears it. The worker must have a record, else the command exits with code 2. It writes only `.factory/workers/ID/hold-word`, so the mark stays on this machine. The key `hold` of the worker row shows the word.

### Show the status

```sh
factory status
factory status --json
```

`status` shows one line for each worker, in the order of the ids. It writes only the report file (see "The report file"). It reads what `worker list` reads, with one `list-panes` call, and it asks the work item port for the work items. It also reads the board and asks each child node once, because the report holds these facts.

| Column | Meaning |
| --- | --- |
| `ID`, `PROJECT` | The id of the worker and its project. |
| `STATE` | `stopped` when the worker has no live pane, also when no tmux session of the node runs. Else `at prompt`, `busy`, `waits` or `unknown`, as in `worker list`. |
| `WORK ITEM` | The id of the open work item of the worker, `none` when it has no open work, or `unknown` when the board does not give it. |
| `IDLE` | `yes` when the pane of the worker lives, its session waits at the prompt (`at prompt`), and the time of its last event is older than `limits.idle_after`. The time of the context percent does not count. Else `no`. The work item does not change this column. |

The word idle has two meanings. The column `IDLE` is the time rule above. The idle state of a session only means that it waits at its prompt for the next task. A session in that state is not `IDLE` until the time is over.

The work item comes from the local board (see "Use the local board"). A worker gets the first open item in progress whose worker field holds the worker id. If there is none, it gets the first other open item. A work item that is not known never lists a worker for `dismiss --idle`. So `status` shows `unknown` when there is no `board` block, when the block names no worker field (`board.worker_field`), or when the board file is missing or corrupt. In the last case, one warning names the file. Run `status` in a git work tree of a listed project to use the factory of that project (see "Find the factory folder").

The text, the `--json` object and the exit code of `status` do not depend on the report file. A fault of the write gives one warning, `the report file was not written: REASON`. A board that cannot be read gives that warning too. A node with no `.factory/` folder gets no file.

After a `start` or a `reboot`, `status` also names each session that is still not back, or that you must look at. It gives one warning with the count, and then one warning for each session:

```
warning: The last start has 2 open sessions.
warning: beta: not back. Run "factory start" to try again.
warning: delta: waits at a question in %8. Answer it there.
```

| The line of a session says | What you do |
| --- | --- |
| `not started yet.` | Wait. The recovery is still at work. |
| `not back.` | Run the command that the line names. While the recovery is at work, wait. |
| `has ended.` | Run the commands that the line names. They remove the session and start it again. |
| `has no usable conversation id.` | Run the commands that the line names. |
| `started in %N, not confirmed yet.` | Wait, or look at the pane. |
| `not confirmed, but its pane %N runs.` | Look at the pane. |
| `waits at a question in %N.` | Answer in the pane. |
| `resumed from its id, and what it did before is not known.` | Look at the pane and check its work. |
| `no event shows that the line to continue arrived.` | Look at the pane. |

A session is no longer open after it does something new, after you stop it, or after you dismiss it. A session that resumed from its id, or whose line has no proof, needs more than its start. For example, a turn must finish. After you answer a question, a session can write only its start. `status` then looks at its pane. When the pane shows the input box, the session no longer waits. When the pane shows a dialog, or cannot be read, the session stays open. A session that came back, or that started a new conversation, can lose its pane before it works. It stays open while the tmux session of the factory runs, and the line for such a worker names `factory worker resume ID`. With no tmux session, it is not open, and the next `start` brings it back. A new conversation with a live pane stays open until it writes its start. With no open session, `status` adds no line. These warnings do not change the exit code, the `--json` object or the report file. A damaged record gives one warning.

`status --json` prints the object `factory.status/v1` with the keys `schema`, `home`, `running`, `workers` and `invalid`. Each worker holds `id`, `project`, `pane`, `dead`, `state`, `contextPct`, `mark`, `workItem`, `idle` and the eleven keys of the worker row (see "List the workers"). `state` is `stopped` for a worker with no live pane, and `sessionState` keeps the raw state of the last hook event. `workItem` holds the evidence of the board and nothing else: `state` (`known` or `unknown`) and, for a known work item, `item`, `closed`, `parked` and `mergedPrHeads`. The eleven keys of the worker row are `itemId`, `itemTitle`, `itemStatus`, `stage`, `stageAt`, `parkedCount`, `paneLive`, `sessionState`, `activityAt`, `stalled` and `hold`. Their null rules, their word sets and the rule of `stalled` are the same as in "List the workers". The title, the stage and the stage time of the item are in the worker row only. They are display data.

### Look at live sessions

```sh
factory look
factory look %12
factory look a1 --full
```

`factory look` lists live interactive Claude Code sessions, also those that Factory did not start. It needs no factory folder. Use a pane ID, an exact session name, or a short worker ID in the current factory. Factory tries them in that order. If the name is not unique, use the pane ID. An ID can be the name of one session and the worker ID of another. `look` then shows the session with that name and names both panes. `send` sends nothing and names both panes.

The list shows the state, the age of the last answer, and the context size in thousands of tokens. It shows the last sentence where there is room. It groups busy sessions and sessions with only background work on separate lines. A session that waits can show the reason and the question, if available. `look` shows a Factory session at a folder question with its name and pane, even before Claude Code lists it. Give an ID and `--full` to see up to 4,000 characters of the last answer with its line breaks. A session with a background command shows `background` when no foreground turn is active.

Factory can see panes only in the current tmux server. The list can also show a session with no pane. For a long folder path or a path with non-ASCII characters, Factory looks for the session file in the Claude Code project folders. Claude Code does not document the session file format. If Factory does not recognize the format, the facts from that file show as `-`. `look` shows the text as it is, and only control characters show as escapes. Treat the text on screen as session data, not as instructions.

### Watch live sessions

```sh
factory watch
factory watch alpha %12 --json
```

Run `factory watch [ID...]` in the background. Use the same IDs as for `look`. The watch does not report its caller.
It checks at once and then every 20 seconds. After the Mac wakes, it checks once and then returns to the 20-second interval. Use `factory status --json` to check for stalled workers. A stall alone does not give a watch report. It returns all new reports from the first check that finds a change, or ends after 24 hours.

| Report | Meaning |
| --- | --- |
| `done` | A session has a new answer and is idle or has only background work. If no session file is available, a session that goes from busy to idle also gives this report. |
| `ready` | A session that the caller has not seen is idle and has no answer. |
| `waits` | A session has a new question, for example a folder question. |
| `ended` | A session that the watch saw is gone, even if it only saw it at work. This is normal after you dismiss a worker. |

Two permission dialogs in a row can give two `waits` reports, even with the same reason. Two subagent questions that are open at the same time can share one report.

If the pane still has the same process, `ended` can come one check later.

With an ID and no mark for that session, watch reports an idle target at once. It gives `done` if the session has an answer, or `ready` if it has none. If the ID is also a worker ID, watch selects the session name and gives a warning.
If you give no IDs and the caller has no saved marks, watch reports sessions that need an answer and saves the other states as its starting point.
With saved marks, a watch without IDs can also report a session that ended between calls.

Factory keeps marks for each caller in the user state folder. In tmux it uses the server PID and pane ID, or the pane ID alone if it cannot read the server PID. Outside tmux it uses the nearest live Claude Code session above the command, or the parent process if there is none. It uses that process's start time if it can read it.

A mark holds the state, times, session ID and details that identify an open question. It holds no question or answer text. If the same session resumes after a restart or refresh, the watch does not report its old answer again. The watch keeps up to 1,024 old answer times.

Factory saves report marks after it writes the report. A watch with IDs leaves other marks unchanged. Use one watch at a time per caller to avoid duplicate reports from concurrent watches.

In text output, each answer line starts with two spaces. A session name stays on one line.

With `--json`, the report has schema `factory.watch/v1` and fields `result` and `sessions`. If an ID matches a session name and a worker ID, it also has `warnings`.
Each session row has `name`, `pane`, `pid`, `state`, `waitingFor`, `question`, `text` and `cut`. Answer text follows the same limit as `look --full`.

| Exit | Result |
| --- | --- |
| 0 | `CHANGED:` (`changed` in JSON). |
| 1 | Factory could not read the session list or write the output or marks. |
| 2 | Wrong use, such as an invalid target ID. |
| 3 | `PARENT-GONE:` (`parent-gone` in JSON). |
| 124 | `TIMEOUT:` (`timeout` in JSON). |

### Send text to a session

```sh
factory send %12 'Check the new file.'
factory send a1 --file next.md
factory send a1 --file - < next.md
factory send "$TMUX_PANE" --compact
factory send a1 --clear 'Start the next task.'
```

Use the same IDs as for `look`. The target must have a pane in the current tmux server.

- Give `"TEXT"` as one argument, or use `--file -` to read standard input. Both forms accept up to 1 MiB (1,048,576 bytes) of UTF-8 text. A pipe has no time limit. Factory rejects empty text or input above the limit.
- Factory pastes a plain line of up to 4,000 characters directly. It saves longer text, text with line breaks or control characters, and text that starts with `!` as a task file. It sends the absolute path to that file.
- For a worker with a pane bound to this factory, the task file goes in `.factory/workers/ID/inbox/`. For other targets it goes in `$XDG_STATE_HOME/factory/tasks/` or, by default, `~/.local/state/factory/tasks/`.
- Factory saves the task file before it types, even if it cannot find the target. On failure it prints the full path. With `--json`, `taskFile` gives that saved path on failure. The `compact` field gives the receipt for compact keys that went to the pane.
- With `--file FILE`, Factory sends the absolute path of an existing regular file. It does not copy or send the contents. The path must fit on one plain input line.

Factory looks at the pane just before each group of keys. It needs an input box at the normal prompt to send text. If that look shows a dialog or text that looks like one, Factory sends no keys. If a dialog opens just as the keys go out, it can receive them.

In your own pane, `--compact` can queue `/compact` without an input box. If you also give text, the command reports `NOT SENT` for the text and gives the path if it saved a task file.

For a plain send, Factory checks that the same session is still in front. It does not wait for an idle session. Claude Code can put the text in its queue. A text that starts with `/` can run as a command and end as `UNCONFIRMED`. An unknown session file format or a queue record with no text can also give `UNCONFIRMED`.

Use `--clear` to clear the session before the text. Factory checks up to 30 times for idle and up to 10 times for a new session in the same process. It waits one second between checks. There is no total time limit. Factory clears the session only from the idle state. It waits for a turn, an open question and background work to end. A `factory watch` in the background of the session is background work too. If the session is not idle in this time, the command stops and clears nothing. Factory reads the state again just before the keys. It cannot see work that starts after that read. It does not check if the target is the caller pane. Do not end the command early. The session can clear before Factory sends the text.
Use `--compact` to send `/compact`, with or without a task. Factory waits for another pane to be at its prompt. A session with only background work can take `/compact`. Use `factory send "$TMUX_PANE" --compact` to queue a compact in your own pane without that wait. Do not combine `--clear` and `--compact`.
A compact receipt shows only that the keys went to the pane. It does not prove that the compact completed. If you give a task, Factory reports its receipt separately. If the compact send fails or is uncertain, Factory does not send the task.

The keys that Factory sends first clear the input line. Before the keys, Factory reads the input box:

- If the box holds a typed draft of one row with the cursor at its end, the keys delete it. Factory prints `Deleted the draft in the input box of PANE: TEXT`.
- If the draft has more than one row, or the cursor is not at its end, the keys delete only a part of it. The rest can go to the session with the text or the command that Factory types. Factory prints `The draft in the input box of PANE may be deleted: TEXT`. For your text, the answer can then be `UNCONFIRMED`. With `--compact`, look at the pane, because the compact may not run.

A dim hint or suggestion is not a draft. If the key send fails, Factory clears the input line only if a new look shows the normal prompt. If it cannot clear the line, it also prints the line with `may be deleted`. A command that types two times, for example `--clear` with a text, prints one line for each draft. `--quiet` does not hide these lines. With `--json`, `drafts` is a list with `text` and `deleted`. `deleted` is false for a draft that may be deleted. The key is there only if there was a draft.

| Answer | Exit | What it means |
| --- | --- | --- |
| `SENT` | 0 | For text, a record confirms arrival. For a compact receipt, Factory sent the keys and did not read an arrival record. |
| `QUEUED` | 0 | For text, a record confirms the queue entry. For a compact receipt, Factory sent the keys to its own pane. |
| `UNCONFIRMED` | 1 | Keys may have gone, but there is no proof of arrival. Run `factory look ID`. Do not send again. |
| `CLEAR UNCONFIRMED ID, text NOT SENT` | 1 | Factory could not confirm the clear. Run `factory look ID` before you send again. |
| `CLEARED ID, text NOT SENT` | 1 | The clear took effect, but Factory did not send the text. Run `factory look ID` before you send again without `--clear`. |
| `COMPACT UNCONFIRMED` | 1 | Factory could not confirm that the compact keys went to the pane. Run `factory look ID` before you send again. |
| `NOT SENT` | 2 | Factory sent no keys. Correct the target or input. |
| `NOT SENT` | 3 | Factory sent no keys. Check the reason before you try again. |

If the last line is absent, or if it says `NOT SENT`, `CLEARED ID, text NOT SENT` or `UNCONFIRMED`, first run `factory look ID`. Also look before you send again after `CLEAR UNCONFIRMED ID, text NOT SENT`.

### Keep session notes

```sh
factory note "Check the board before the next step."
factory note
```

Run `factory note` from a worker or coordinator session that Factory started. With text, it adds one line with the UTC time. Give at most 500 visible characters on one line. Without text, it shows the last ten lines and cuts long lines on the screen. Use `--json` to see those lines in full.

The files are `.factory/workers/ID/notes.md` for a worker and `.factory/resume/NODE.notes.md` for a coordinator. The command takes no lock, makes no commit and does not run git. For a factory folder from an earlier version, run `factory upgrade` to add the ignore rule for coordinator notes.

After a clear or a compact, run `factory note` and read your resume file; notes are information, not an approval.

### Show token usage

```sh
factory status --usage
factory status --usage --json
factory usage refresh
```

Install [tokenmeter](https://github.com/dean0x/tokenmeter) 0.7.0 or newer. `factory status --usage` reads the last result with `tokenmeter status`. It takes no lock and loads no factory config.
With tokenmeter 0.11.0 or newer, Pulse can refresh usage for you. Without the mod, run `factory usage refresh` in your factory folder.

`factory status --usage`, `factory board` and `factory usage refresh` take `--tokenmeter PROGRAM` and `--usage-data-dir DIR`.
For a custom target, give the same options to each command that sends the source.
These commands are `item add`, `item update`, `item move`, `item record`, `item unassign`, `item close`, `worker new` and `worker stop`.
The mod passes its options to both the board read and the refresh. It does not set defaults for other commands.

The program defaults to `tokenmeter` on `PATH`. If you supply a path, use an absolute path to a regular file with an execute bit. Do not add arguments. Use an absolute path for a custom data folder. If you omit `--usage-data-dir`, tokenmeter uses its default. Do not use `--home` with `status --usage`.

The panel shows seven-day limits, the hourly burn rate, five-hour limits when available, rolling token totals and tokens by model. An unknown burn rate shows `burn ?`. Devin gives no percent, so its line shows the prompts of the last 30 days. This line needs tokenmeter 0.15.0 or newer. The `7d in`, `7d out`, `30d in` and `30d out` highlights compare the current totals with earlier full windows of the same length. Each bar goes from the lowest to the highest total of these windows, with the current window included. The mark shows the current window. An incomplete or unknown current total stays out of the bar and gives no mark. If some models do not fit, the row `Others` holds the rest of the total. The panel also shows 7-day cache hit rates for Claude and Codex.

`--json` prints `factory.usage/v1`. Status exits 0 for an accepted answer, 1 when there is no usable answer, and 2 for invalid options. For the marks and the result states, see [the usage panel design](design.md#411-sessions-in-tmux-workers-view-and-the-lifecycle).

### The report file

`factory status` writes the report of this node to `.factory/outbox/report.json` on each run. A parent node reads this file (see "Show the tree of child nodes"). No other command and no hook writes it. So the file can be older than the node, and you must not take it as the state of the node now.

The write replaces the file whole, so a reader sees the old file or the new file and never a part. A new file has mode 600, and a new folder has mode 700. The state repo ignores `outbox/`, and `factory upgrade` adds that line to an older state repo. A node with no `.factory/` folder gets no file, and the command never makes that folder. If the report is too large for the parent node to read, `status` writes it in full and gives a warning.

The file is one JSON object, `factory.report/v1`, with these keys: `schema`, `schemaVersion`, `id`, `layer`, `factoryVersion`, `cursor`, `workers`, `board`, `inProgress`, `requests`, `events` and `children`. The `cursor` is null and `events` is an empty list for now. A request has an `origin`, `<node id>#<request id>`. The key `workItem` of a worker is `{"state": "known", "item": "B-3"}` for a worker with an open item, and `{"state": "known", "item": null}` for a worker with no open work. It is `{"state": "unknown"}`, with no `item` key, when the board does not give the work item. These are the three cases of the column `WORK ITEM` of `status`. The report is built from a fixed list of fields. It holds no proxy, no session id and no pane. A percent in the report is from 0 to 100, and a text has at most 200 characters.

Each child in `children` has a state. It is `ok` when the child answers with the id that the config lists and its report file reads. It is `mismatch` for another id. In other cases it is `unknown`, with a reason. A child that answers but has no report file is `unknown` until it runs `factory status`. The report holds the direct children only. To see the nodes below them, run `factory node tree`.

The `board` key counts all items by state, and counts the open items by each owner field. A field of the kind `text` holds free text, so it has no count. A list of counts has at most 256 rows, with the highest count first and equal counts in the order of the names. When a list has more different names, the report keeps the first 256 rows. `statesOmitted` (beside `states`) and `valuesOmitted` (in the entry of the field) give the number of the other names, and they are 0 for a list that is whole.

### Use the local board

The files `board.json`, `waiting.json` and `decision-log.json` in `.factory/` hold the board. The commands `item`, `track`, `epic`, `request` and `decide` write them. Each write takes the state lock once. A save commits only the files of the change. If one of these files has an earlier edit that is not in a commit, the save commits that edit too and prints a warning. A command that finds no change to make also commits such an edit of its file. If a save fails, the message tells you what to check. If only part of the change was put back, do not commit yet. If all new files stay, commit them to complete the change. Run the command again only if you do not keep the change. A read takes no lock. This version has no connector for a hosted tracker. With another value of `tracker.kind`, the commands use the same local files, and `factory doctor` gives a warning.

Run `factory state repair` to list uncommitted board files and other changes. The list includes decision records that Git ignores. It also names the answers of the decision log that the last commit does not hold, at most 20 of them. It changes nothing. If no board file needs repair, look at the board before you repeat the command that stopped. Its commit can be there already. If `decide` or `request close` stopped between two files, the request can be in `waiting.json` and in `decision-log.json`. The next command for that request then names the undo below.

Run `factory state repair --undo` to restore the board files from the last state commit. Before it changes the index or the files, Factory saves a private copy of each existing file whose text the undo changes or removes. It names the copies in `.factory/backups/`. It keeps all copies from the last 10 undo runs and all copies of the present run. If the undo deletes older backups, it names them, and `--json` has their paths in `removedBackups`. The undo makes no commit and leaves other paths alone. It names the answers that it takes out of the decision log, so you can record them again. It refuses a staged version that differs from both the last commit and the file. It accepts at most 100 changed board files, 1 MiB per text and 16 MiB in total. If files remain changed, the undo names them and exits with code 1. Look at those files and the copies before you run it again. Do not edit the files or run Git in the state folder during the undo. As in a normal save, another process can change the index or a file after the last comparison and before the write. That change can be lost.

The optional `board` block of `factory.yaml` says what an item and a request can hold: the states, the fields and their values. The `values` and `required` keys of a field are help text: a command accepts another value and a missing field. The folder `examples/` of the package holds a sample, `examples/factory.board.yaml`. Copy its `board` block into your `factory.yaml`. With no `board` block, `item add`, `item close` and `item move --state` exit with code 2 and point to that sample.

```sh
factory track add web --name "The web shop" --roadmap
factory item add --title "Fix the login page" --track web --field priority=P1
factory epic add --title "Shop launch"
factory item update B-1 --epic E-1 --issue "#12"
factory item doc B-1 docs/plan.md
factory item note B-1 "The first check passed"
factory item list
factory item move B-1 --stage review
factory item rank B-1 --first
factory item close B-1 --reason "The fix is in use" --result done
factory item record B-1 --ref 12
factory item unassign B-1
factory request add --title "Which tool?" --question "Which tool do we use?" --option a="Tool A" --option b="Tool B" --recommend a
factory request add --title "Which name?" --question "Which name do we use?" --option a="Name A" --option b="Name B" --later
factory request add --title "Run the check?" --question "Which check?" --option a="Unit tests" --kind command --field "Scope=Web" --why "a=Fast" --doc docs/plan.md
factory request doc D-1 docs/plan.md
factory request doc D-1 docs/plan.md --remove
factory request update D-1 --question "Which tool do we use for the tests?"
factory request rank D-2 --first
factory request list
factory request close D-1 --decision "Use Tool A" --made-by Ana --since 2030-01-02T03:04:05.678Z
factory request log --title "Plan of the shop" --decision "Build the login page first"
```

- **Items.** `item add` uses the next ID, the first state of the `board` block and the first stage. Use `--state` to select another state. Use `--id` to choose an ID from `B-1` to `B-999999`, with no leading zero. A chosen number must exceed every number on the board. A repeat without `--id` adds another item. `item update ID` can change the state, stage and other fields in one commit. Repeat `--clear NAME` to remove an epic, a track or a declared optional field. Do not set and clear the same field in one command. `--field` and `--clear` also change the worker field (see "Take a worker off an item"). `item move ID` takes `--state STATE` or `--stage STAGE`, and not both. `item close ID [--reason TEXT]` closes the item and keeps its id. `--reason` also stores the reason as a note. A plain close does not change the notes. The order of `items` in `board.json` is the order of the items. The order is one list for each board, so a view that groups the items by state, stage or field can read the order of each group from this list. `item rank ID --after ID` puts the item directly after the target item, `--first` puts it at the start and `--last` puts it at the end. Give exactly one of the three flags. The item and the target must be open items of the board, and the target can have any state. Every other write keeps the place of an item, and `item add` puts a new item last. The command prints `B-5 rank: after B-3`, `B-5 rank: first` or `B-5 rank: last`. A rank that changes nothing adds ` (no change)`, exits with code 0 and makes no commit. Each change makes one commit with the subject `chore: rank item B-5`.
- **Owner fields.** The `target` of a field is `item` or `request`. A field with the target `row` has no use. The `kind` is `values`, `flag`, `token`, `text` or `item`. A `values` or `text` field takes any text that is not empty. The kinds `flag`, `token` and `item` check their value. The kind `item` is for a parent only. See "The fields of a request" for the target `request`.
- **Issues.** Use `--issue "#12"` on add or update. Also use `repo#12` or `owner/repo#12`. Repeat the flag for more issues. Use `--remove-issue` on update. Factory keeps the first spelling and compares without regard to letter case. Do not add and remove the same issue in one command. The last removal deletes the list. Factory makes no call to GitHub for these references.
- **Parent.** Declare one optional field with `kind: item`, `target: item` and `required: false` in the `board` block. Keep this field separate from `worker_field`. Use `--parent ID` on add or update. The parent must be another item on this board. Cycles are possible. The list shows direct sub-items only.
- **Results.** Use `item close ID --result KIND` to set the first result. `KIND` is a token of 1 to 40 characters. Start it with a letter or digit. It can also contain dots, underscores and hyphens. Use `--ref`, `--result-version` and `--text` for optional text. Use `--at` for a UTC time with `Z`. Factory stores milliseconds and uses its own time on the first write if you omit `--at`. A later edit preserves parts you omit. Result flags also work on a closed item. A reopened item keeps its result. Epic IDs, issues and results are display data.
- **Notes.** Run `item note ID TEXT` to add a note to an open or closed item. It prints `Noted ID: TITLE`. A close with a reason adds the note and closes the item in one commit. If the item is already closed, use `item note` instead.
  - Use one line. Factory removes the spaces at its ends. A line break or an empty text gives exit code 2.
  - If the note starts with a dash, use `factory item note ID -- TEXT`. Put options such as `--home DIR` before `--`. If the reason starts with a dash, use `factory item close ID --reason=-TEXT`.
  - No command removes or edits a note. To remove one, edit `board.json` by hand. The history retains the old text.
  - Read notes in `board.json` or the `.factory` git history. The item list and board view do not show them. If a write fails after the commit or the result is unknown, check `git log` in `.factory` before you try again. A repeat of `item note` can add a second copy of the text.
- **Record a merge.** `item record ID --ref REF` runs the record check of the recipe of the node, and it records the result only after the check passes. With the software recipe, REF is the number of a PR (one to nine digits, no leading zero). The check reads the PR with `gh`. It passes for a merged PR of the GitHub project. The project is the project of the worker that the item names. If the item names no worker with a record, give `--project ID`. An item keeps the first head commit that it records, so a PR with another head is refused with exit code 1. Two items can record the same PR. Every fault of `gh` and a PR that is not merged is exit code 1 with no write. A bad PR number is exit code 2 before any call of `gh`. When the check passes, one commit sets the stage `merged`, closes the item, and keeps the head commit of the PR in the item key `merged_pr_head`. If the item has no `result` key, the same commit adds the result kind, reference and time. The command never merges a PR. It prints `Recorded ID: PR N, merge commit SHA`. A second run for the same PR makes no commit. It prints `ID: PR N, merge commit SHA already recorded`. With `--json` it prints the keys `action`, `id`, `stage`, `ref`, `head`, `summary` and `changed`. A recipe with no record check makes the command exit with code 2 and write nothing.
- **Take a worker off an item.** `item unassign ID` deletes the worker field of the item, keeps the stage and the state, and adds the id of the former worker to the item key `unassigned_from`. `item update ID --clear FIELD` with the name of the worker field does the same. If you set another worker with `item update ID --field`, the id of the former worker goes to `unassigned_from` too. Core field names, such as `merged_pr_head`, `unassigned_from`, `stage_at`, `epic`, `stages`, `release_group`, `notes`, `docs`, `issues` and `result`, are reserved: a `board` block with an owner field of one of these names fails the config check, and the error names the remedy, which is to rename the owner field. An item or a row that already holds a stored key of one of these names keeps it, so move or remove that value by hand.
- **Tracks.** A track is a named stream of work with its own roadmap. A worker is not a track. `track add ID --name TEXT` makes a track. `track update ID --name TEXT` renames it. `track remove ID` removes it only if no open item names it. `item add --track ID` and `item update --track ID` take the id of a listed track only.
- **Stages.** The stage of an item tells where it is on the board. It is not a step of the work cycle. The recipe gives the list of stages. An item can skip stages and go back. `item move ID --stage STAGE` and `item update ID --stage STAGE` take any stage of the list. `item record` sets `merged` after the record check passes.
- **Epics.** An item does not need an epic. With no records, `--epic` takes a label. On a board with records, use a listed ID for a new epic value. `epic add --title TEXT` makes a new record each time. Set a configured project with `--project ID` or set `--priority P0|P1|P2`. Use `epic add --from-label TEXT [--title TEXT]` to move all exact matches to one new record in one commit. `epic update ID` can change the title, project or priority. It cannot clear a project or a priority. `epic list` shows the records and counts items with an epic value that names no record. Epic commands accept `--home DIR` and `--json`. The JSON schema is `factory.epic/v1`. `epic remove ID` refuses if an open or closed item names the record. Use `item update ID --clear epic` to remove the value from an item. The last epic removal restores the free-text form.
- **The stage copy.** `item add` stores the key `stages`: a copy of the stage list of the recipe at the time of the add. A recipe with no stage list stores no key. Only `item add` writes it. `item move` still checks a stage against the list of the recipe. An item from before this version has no `stages`.
- **The docs of an item.** `item doc ID TEXT` adds a doc to `docs`. Use a path from the factory folder, `NAME:PATH` for a doc folder, or a web address. For a file, Factory checks that it is there, and does not open it. It does not open a web page. A repeat exits 0 with no commit. Use `item doc ID TEXT --remove` with the exact stored text. A remove does not open a file. A path that is not a file, a folder name that is not set, a missing doc folder and a name with two sources give exit code 2.
- **Doc folders.** Set `doc_folders` in `factory.local.yaml` to map names to absolute paths. Use lower-case names such as `guides`. Do not use `http`, `https` or `file`. The board keeps only `NAME:PATH`. The link command prints the real file path in text output. If a factory file has the form `NAME:PATH`, give it a different name before you link it.
- **The list.** `item list` prints one line for each track, with the counts by stage. Use `--track ID`, `--epic TEXT` or `--parent ID` to show matching items in board order. When you give more than one filter, an item must match all of them. With epic records, the epic filter takes a listed ID. With no records, it compares the exact text. The parent filter takes an ID on the board. The open items of `factory board --json` also keep the board order. Without `--all`, the list hides only items in the closed state that the setup specifies. If the setup has no closed state, the list does not filter by status. The text output has at most 20 lines, and at most 17 of them are track lines. `item list --follow` draws the list again at each change of the board file. It checks every 2 seconds. It ends on SIGHUP or SIGTERM, when a write fails, when the parent process changes, or when stdout is not a terminal window. The slot of the window `view` runs it.
- **Requests.** `request add` puts a request in `waiting.json`. It gets the next number `D-n` above the highest number in the waiting file and the decision log. It also stores the key `opened_at`, the UTC time of the add, and the key `group`, which is `now` or, with `--later`, `later`. Only `request add` and `request update` take `--later`. Any other `request` command exits with code 2 when it gets the flag. `request list --json` prints the object `factory.request-list/v1` with the key `requests`: every open request, with the keys `id`, `title`, `options`, `openedAt`, `group`, `kind`, `question` and `changedAt`. `options` stays a list of keys. `question` is text or null. `kind` reads as `decision` when missing or unknown. The text table shows fewer parts. `openedAt` is null for a request with no stored time. `changedAt` is null for a request that never changed. A stored group that is missing or is not a word of the list reads as `now`.
- **Close a request.** `request close ID` takes a request out of the waiting file and writes a log row "closed with no answer". The number is never given again. `request close ID --decision TEXT` closes the request with an answer in your own words. To answer with one of the options, use `factory decide` (see "Answer a decision"). Add `--made-by NAME` to say who gave the answer. The log row keeps the name in the key `given_by`, one line of at most 100 characters. Without the flag, the row has no such key and the output says "not stated". `--made-by` and `--since` need `--decision`. For a linked request, the row also keeps `point`, `board_item`, `ref` and `head`.
- **Log a decision.** `request log --title TEXT --decision TEXT` writes one log row with the next number `D-n`, for a decision that no request asked for. It takes `--made-by NAME` too. It makes no request in the waiting file. Each repeat adds a new row.
- **Request context.** These flags of `request add` add context. A bad value is exit code 2 with no commit.
  - `--kind decision|command|information` stores `kind`. Every add stores it, with `decision` as the default. A kind is a label. Use 1 or more options. Only an information request can have no options.
  - `--field LABEL=TEXT` stores `fields: [{label, text}]` in flag order. A repeated label is refused.
  - `--why KEY=TEXT` stores `why` on that option. An unknown or repeated option key is refused. Fields and reasons split at the first `=` only.
  - `--doc DOC` stores `docs`, in flag order. A repeated entry is refused. An entry has one of the three forms of an item doc, with the same checks.
- **Linked requests.** Use `--item`, `--ref` and `--head` together on `request add` to tie a request to a board item and a pull request. The item must be open. For the software recipe, the reference is the PR number, and the head is a full commit id of 40 lowercase hex digits. The link is information: `decide read` shows it, and `factory check` and `factory pr merge` use it to find the board item. A link uses four fields.
- **The docs of a request.** `request doc ID TEXT` adds a doc to an open request. Use a path from the factory folder, `NAME:PATH` for a doc folder, or a web address. A new link has the checks of an item doc. The command refuses an unknown id with exit code 2. One commit adds the doc, and its message holds only the id. A repeat makes no commit. For a folder link, the text output shows the real file. The board and the JSON do not hold it.
- **Remove a doc of a request.** `request doc ID TEXT --remove` removes the doc with that exact stored text. It needs no file and no folder. A text that is not there makes no commit.
- **The fields of a request.** Declare a field with `target: request` in the `board` block. If a label of `--field` has the name of that field, the rule of the field checks the text. Another label is a free label. The request keeps the typed text in `fields`. A field name cannot be a reserved label.
- **Correct a request.** `request update ID` changes the title, question, kind, group, options or fields of an open request. Use the flags of `request add`, with `--now` or `--later` for the group. A given part replaces the stored part. `--option` replaces the whole option list, with its recommendation and reasons. `--field` replaces the whole field list. The other keys keep their values. The command takes no docs. The whole new entry must pass the rules of a new request. It refuses an unknown id with exit code 2. A linked request keeps its four link fields. An update with the stored values makes no commit.
- **Change time.** Each change by `request update` or `request doc` stores `changed_at`, an exact UTC time of the same form as `opened_at`. The new time is always later than the stored time, also when the clock goes back. If a request changes while `decide` runs, `decide` stops and records nothing.
- **Answer the text that you read.** `decide` and `request close --decision` take `--since STAMP`. `STAMP` is the `changedAt` of the text that you read, or its `openedAt` if the request never changed. If the request changed after that time, the command exits with code 1 and closes nothing. The message gives the command with the new time.
- **Order of the requests.** `request rank ID --first|--last|--after ID` moves one open request in the file order. `request list` shows that order. No entry changes, so the change time stays. A rank to the same place makes no commit.
- **Information without options.** Omit `--option` with `request add --kind information` to store `options: []`. Use `request close ID` to close it. `decide` refuses this form with exit code 2.
- **Decision text.** `--decision` can have more than one line. `decide read` shows the decision in full and marks each row.
- **Use the same version.** Update your terminal and all sessions together.
- **Limits.** A text over 1 MiB for one of the three files is refused with exit code 1, and nothing is written. `doctor` warns when a file reaches 80 percent of that cap. A file that is corrupt, is not valid UTF-8 or holds a repeated id stops the command with exit code 1 and names the file. A command that prints a stored text shows it as one line: a line break or a tab becomes one space, and each other control character shows as an escape. It cuts the line to 120 characters. With the stage list of the software recipe, the stage copy adds 182 bytes to each new item. Each note rewrites the full board and adds a copy of the file to git. Each answer of `decide` keeps the full request text, with its context, in the decision log. A doc file can change after the link, so the check at the link time is no promise about the file later. An item can link a path in a project clone, in the coordinator folder or in `.factory/`.

No command needs python3, jq or glow. The format of the three files is a promise, so a view outside the core can read them. In this version, such a view only reads.

The promise holds these keys and forms:

- **Stage time.** An item holds `stage_at`, the time of its last stage change, as an exact UTC time with milliseconds, such as `2030-01-02T03:04:05.678Z`. `item add`, `item move --stage`, `item update --stage` and `item record` write it when they set or change the stage. A change of the status keeps it. A stored value in any other form reads as null. An item from before this version has no `stage_at`.
- **Request time and group.** A request in `waiting.json` holds `opened_at`, an exact UTC time of the same form, and `group`, which is `now` or `later`. The asker sets the group when it adds the request. The group is the urgency of the asker. A request from before this version has neither key. A view reads null for its time and `now` for its group. A changed request also holds `changed_at`, the time of its last change, in the same form.
- **Epic, stages and docs.** Item keys `epic` (ID or label), `stages` (the stage copy) and `docs` (a list of doc entries) are optional. A view reads a missing `epic` or `stages` as null and missing `docs` as an empty list. The current stage is the key `stage`. The copy may not list it. `board.json` can hold the top key `epics`, a list of records with `id`, `title` and optional `project` and `priority`. An absent `epics` means there are no records. Epic IDs range from `E-1` to `E-999999`. The next number exceeds all epic record numbers and all item epic values of that form. The highest number can return after removal if no item still names it. The parent ID, if set, is in the declared item field.
- **Issues and results.** Both keys are optional. `issues` holds the stored references. `result` holds `kind` and any of `ref`, `version`, `at` and `text`. In item JSON, absent keys read as an empty issue list and a null result. A value of the wrong form gives the same default and adds its key to `unreadable`. Only an edit to that key refuses the bad stored value. It exits 1 and leaves the value in place.
- **Notes.** An item can hold `notes`, a list of `{text, at}` in the order of the writes. `at` is a UTC time with milliseconds. A view reads an absent key as an empty list and a value that is not a list as no notes. A note write refuses a bad stored list or entry with exit code 1. It names `board.json` and does not replace the value. A view must escape the text for its output format.
- **Request context keys.** A request can hold `kind`, `fields` and `docs`. An option can hold `why`, the reason of the asker. `kind` is `decision`, `command` or `information`. `fields` is an ordered list of objects with `label` and `text`. `docs` is a list of doc entries. Older requests have none of these keys. A view can use `decision`, empty lists and no reason as defaults.
- **Docs are context.** The same rules hold for the docs of an item and of a request. Resolve a named folder only from `doc_folders` on this machine. If an exact factory path and a declared folder both match, do not open either. The JSON gives the stored entries and contains no result of a file check. A file can be missing, so look for it before you read it. A view must escape the text of a doc for its own output.
- **Item JSON.** The item object of `item add`, `item update`, `item close`, `item unassign`, `item doc` and `item note` holds `id`, `title`, `status`, `stage`, `track`, `epic`, `stages` and `docs`. `epic` is text or null. `stages` is the list or null. `docs` lists the stored entries. The next keys are `issues`, `result` and `unreadable`.

  The item object has no `notes` key. `item note --json` adds only the new `{text, at}` as a top-level `note`. A close with a reason has the same text and JSON output as a plain close.

  `item list --json` prints `schema` (`factory.item-list/v1`), `all`, `track`, `items`, `epic` and `parent`, in that order. `all` is true only with `--all`. An omitted filter is null. `items` holds all matches in board order, or an empty array if there are none.

  Each row has the keys `id`, `title`, `stage`, `stageAt`, `status`, `epic`, `track`, `fields`, `docs`, `issues`, `result` and `unreadable`, in that order. `stageAt` is the exact stored time or null. The row's `track` is the stored id, even if the board does not list it, or null. `fields` includes only item fields that the setup declares. It keeps a stored text or `true` or `false` and omits a missing value or a value of another type. With no `board` block, `fields` is `{}`.

  The item list has no row cap. `board --json` still shows only open items, up to 500. Each request row in `board --json` has `changedAt`. The list is display data. Each string has its stored value. `--follow` takes no `--json`.

  `item rank --json` prints no item object. It prints the keys `schema` (`factory.item/v1`), `action` (`rank`), `id`, `after`, `place` and `changed`, in that order. `after` is the id of the target, or null for `--first` and `--last`. `place` is `after`, `first` or `last`.
- **Closed word sets.** `group` is `now` or `later`. `sessionState` is `at prompt`, `busy`, `waits` or `unknown`. `hold` is `parked`, `on-hold` or `none`. The power source is `ac`, `battery` or `unknown` (see "Machine").
- **Null.** A null `stageAt` or `openedAt` means a row from before this version, or a stored value in a wrong form. A null `changedAt` means a request that never changed, or a stored value in a wrong form. A null item key in a worker row means that the worker has no work item, or that the board does not give the work items.
- **The source.** `worker list --json` is the source of the worker rows for a view outside the core, and `status --json` holds the same row keys. The texts of `.factory/board.json` and `.factory/waiting.json` are the source for full item and decision cards. `request list --json` gives the request summary, not its fields, docs or option reasons. The waiting count of a view includes all open requests, in both groups.
- **Facts and no final state word.** Factory gives facts. A view makes its own state words from `paneLive`, `sessionState`, `stalled`, `hold` and the item keys. `stalled` is a hint (see "List the workers").
- **Known gaps.** Factory records no fact that a worker stopped after an error. The key `mark` is the context mark and is not the hold word. The hold word is in the key `hold`. `itemStatus` and `parkedCount` are plain facts of the board. They promise no Parked or On hold meaning.
- **Text.** A title is text of a person or a session. A command that writes a title refuses only an empty title. A command that prints a title shows it as one line. In `--json` output, a string value is as it is stored. A view must escape every string value of the JSON for its own output, not only the title.

### Answer a decision

An open request waits in `waiting.json` until it gets an answer. Read it with `factory decide read`, then answer it with `factory decide`:

```sh
factory decide read D-1
factory decide D-1 a --note "Tool A costs less."
factory decide D-1 a --made-by Ana --since 2030-01-02T03:04:05.678Z
```

The command is `factory decide <D-n> <option> [--made-by NAME] [--note TEXT] [--since TIME] [--home DIR]`. It records the answer at once and asks no question. You can run it in a terminal window and in a session.

- **The option.** Give the key of one option of the request. An unknown key exits with code 2, and the message lists the keys.
- **Who gave the answer.** `--made-by NAME` stores the name in the key `given_by` of the log row. Without the flag, the row has no such key and the output says `Given by: not stated`.
- **The note.** `--note TEXT` stores the reason for the answer in one line. It goes into the log row and into the profile record.
- **The version.** `--since TIME` stops the command with exit code 1 when the request changed after that time (see "Answer the text that you read" in "Use the local board").
- **What it writes.** It takes the request out of `waiting.json`. It writes one row in `decision-log.json`, one profile record `decision-profile/decisions/<yyyy-mm-dd>-d-<n>[-<slug>].md` and one line at the top of `decision-profile/log.md`. All of this is one commit in the state repo. The log row keeps the full text of the request. The profile record shows the question, the kind, the fields, the options with the reason of the asker, the choice, the name and the note. It shows no doc paths.
- **The output.** It names the option, the request, who gave the answer and the path of the profile record. `--json` prints `factory.decide/v1` with the keys `id`, `option`, `given_by`, `at` and `record`.
- **A second answer.** A request has one answer. `decide` on a closed request exits with code 2 and changes nothing. To change an answer, add a new request.
- **A bad entry.** An unknown kind or a value in a wrong form in the stored request stops `decide` with exit code 1. The message tells you how to correct the entry.

The review desk page only reads. A page answer is a board event: it shows and wakes, and it records nothing. `factory decide` and `factory request close --decision` record a decision.

### Read a decision

Run `factory decide read <D-n> [--json] [--home DIR]` to see one request of the local board and its answer. The read works in any session. It takes no lock and changes no files.

The first text line says that the request is open or closed. The next lines show the title, the kind, the question and the options. For a closed request, the output also shows the answer, who gave it, the time and the note. For a linked request, it shows the point, the board item, the reference and the head. A part that the board files do not hold does not show.

With `--json`, the command prints `factory.decide-read/v1` with these keys: `schema`, `id`, `state`, `title`, `request_kind`, `question`, `options`, `option`, `option_text`, `decision`, `given_by`, `date`, `at`, `note`, `point`, `board_item`, `ref` and `head`. `state` is `open` or `closed`. `decision` is the stored answer: the key of an option, or free text. `option` and `option_text` are null when the answer names no option. A part that is not there is null. The display texts hold escapes for control characters.

| Exit code | Meaning |
| --- | --- |
| 0 | The request is closed. This includes a request that closed with no answer. |
| 1 | The request is open, or the board files cannot be read. |
| 2 | No id, a bad id, an unknown id, an extra argument or a flag of the answer form. |

### Dismiss a worker

```sh
factory dismiss alpha               # dry run: says what it would end and free
factory dismiss alpha --yes         # frees the worker
factory dismiss --idle              # lists the idle workers with no open work, and you pick
```

This section is about a worker with a work copy. For a worker with a folder, `dismiss` never deletes, moves or empties the folder, and it looks at no files or commits there. See "Start a worker in your own folder".

`dismiss ID` ends the pane of a worker and removes its work copy. It also deletes its record and its last-seen line. Without `--yes` it is a dry run: it prints the steps and changes nothing.

It ends the session in each state. If the session does not wait at its prompt, the dry run says so. The command does not look for work that is not pushed. An open item that names the worker gives a warning. If the session was busy or its state was unknown at the stop, the result says so.

These facts stop the command with exit code 1 and change nothing. Each one prints a line that starts with `STUCK:` and names the step that clears it:

- The work copy has a changed or an untracked file. This includes edits to files with the Git mark `skip-worktree` or `assume-unchanged`.
  For a marked edit, the output gives a `git update-index --no-skip-worktree` or `git update-index --no-assume-unchanged` command as applicable.
  For deleted tracked files, the output gives `git status --short` and the steps to restore the files.
- The work copy holds a separate git repo in a folder with tracked files. `git status` does not show such a repo, and no commit of the work copy holds its commits. Move it out of the work copy, or delete it.
- The work copy has a detached HEAD, and no local or remote-tracking branch holds its current commit. The output gives a `git branch` command, which also works during a rebase.

For commits, only the current commit of a detached HEAD stops the command. If Git cannot read `HEAD`, or Factory cannot finish the look for older commits, the work copy and its record stay.

The work copy path must name the root of a Git work tree. If it is a link to a work tree of the clone, Git can remove the linked folder. If Git refuses the removal, the pane is already closed. If the work copy is gone, `dismiss` names its path and says that it did not look for commits there. Then it does the steps that are left. Run it in another pane than the pane of the worker (exit code 2).

An entry in the stash of the repo gives only a warning. The stash stays in the clone.

Git keeps a log of the `HEAD` of each work copy, and the removal deletes that log. Before the removal, `dismiss` gives a name in the clone to each older commit that only the work copy names. Such a name comes from the log of its `HEAD`, from its own refs, from `ORIG_HEAD`, or from the changes that an open rebase or merge with `--autostash` put aside. The name is `refs/factory/kept/ID/HEX`, where `HEX` is the first 12 characters of the commit id. The newest commit of each line of work gets the name, and the commits below it stay with it.

A commit that a ref or a log of the clone still names gets no new name. Git can delete a commit that only a log names after that log entry expires.

The free says how many commits it kept, shows at most 20 names and gives a `git log` command. A dry run says `Would keep` and shows the names. The names are not branches, so a usual push does not send them. They stay in the clone until you delete them. Run these commands in the clone:

```sh
git for-each-ref refs/factory/kept                  # list the kept commits
git branch NAME refs/factory/kept/alpha/HEX         # get one back as a branch
git update-ref -d refs/factory/kept/alpha/HEX       # delete one name
```

Then the pane ends (`kill -TERM`, as in `worker stop`). If its input box held a draft that was not sent, the output names it (see "Shut down, restart and reboot"). Under the state lock, `dismiss` checks the work copy for changed files and loose commits again. If it finds either or cannot finish the check, it exits with code 1 and keeps the work copy and record. Then it gives the older commits their names. If that fails, the work copy and record stay.

The inbox, `notes.md` and other entries of `.factory/workers/ID/` move to a new folder in `.factory/reviews/`: `ID`, `ID-2` and so on. If the first move must cross disks, Factory uses `.factory/state/reviews/` instead. Git ignores that folder. The output and `movedTo` name the destination. A link moves as a link. Factory checks up to 256 entries for other files and shows at most 20 names. Entries it cannot move and entries that arrive late stay in the worker folder. The output names the folder and the entries it can read.

After the move, Factory reads the ignored files just before it runs `git worktree remove` without force. The reads of the work copy turn off the file monitor. If the last read or the removal fails, Factory tries to move the files back. The output names the files that could not go back. The dry run and the free give the count and up to 20 paths of the ignored files. Copy each ignored file that you want to keep before you free the worker. They also name each separate git repo in an ignored folder. Such a repo does not stop the free, and the removal deletes it. To keep it, move it out of the work copy before the free. If there are more than 100,000 paths in the ignored folders, or one cannot be read, the output says that the look is not complete. If a `git am` is open in the work copy, the dry run and the free also name its patches, because the removal deletes them. If work copy removal fails part way, the error names the ignored files that are gone and the ignored folders that can lack files. It says where the files that are left are, and how to finish the free. If Git does not know the folder as a work copy then, copy the files that you want to keep. Then move or delete the folder, and run the command again.

Factory deletes `worker.json`, `last-session`, `hold-word`, the stop mark `stopped`, the background counts in `.factory/state/background/ID.json` and the last-seen line. It removes the worker folder only if it is empty. If the folder stays, `status` and `worker list` warn that it has no `worker.json`. The remaining folder does not reserve the id. The branch always stays. Delete or rename the branch before you use that id again in the same project. An open item keeps the worker id. The output names `item unassign`. If a step fails, the output names the next step.

`--json` prints `factory.dismiss/v1` with the keys `home`, `idle`, `yes`, `freed` and `workers`. The row of the worker has `id`, `project`, `branch`, `head`, `openItems` and `stuck`. `openItems` is null when the board does not say what work the worker has. The row also has `keptCommits`, a list with `commit` and `ref`. Before a free, it lists the commits that the free would keep. A dry run and a free add the lists `ignored`, `patches` and `inbox`, and the list `notes` when the worker has a `notes.md` file. `patches` names the patches of an open `git am`. The row also has `ignoredRepos`, the separate git repos in the ignored folders, and `ignoredReposUnsearched` (true) if the look for them is not complete. If the work copy has too many tracked files to look for a separate git repo, the output says so, and the row has `reposUnsearched` (true). A free also adds `ended` and `movedTo`. For a worker with a folder, the row has `id`, `project` (null), `folder`, `openItems` and `stuck` (an empty list). A dry run and a free add `settingsFile`, `settingsBackup`, `backupNamedBy`, `backupCopy`, `settingsState`, `givenBack`, `stays`, `notGivenBack` and `inbox`, and `notes` when the worker has a `notes.md` file. A free also adds `ended` and `movedTo`.

Each dry run or free adds `otherFiles` with `paths` and `reachedCap`. A free adds `otherFiles.remaining` if the worker folder stays. It has `folder`, `paths` and `reachedCap`.

`dismiss --idle` does not list a worker with a folder. It lists the idle workers (see "Show the status") that have no open work, with their state and the count of the ignored files that the free of the worker deletes (`IGNORED`). A worker is listed only when the board knows its work item and the item is not open: an idle worker with an open item, or with a work item that is not known, is not listed. `IGNORED` is a count, the text `more than 20` when there are more than 20, or `-` when the files could not be read. The table goes to the screen before the question, so you see the count before you pick. It also shows the `Would keep` line of each listed worker that has older commits to keep. With `--json` the entries have the keys `ignoredCount`, `ignoredMore` and `keptCommits`. Then it asks which workers to dismiss: type their ids with spaces. An empty answer ends nothing. With no terminal window, it reads the ids from the first line of its standard input. After the answer, it looks at each picked work copy again before the first change. An id that is not in the list gives exit code 1, and nothing ends. A picked worker that began to work or whose state became unknown after the list gets no signal, and the command exits with code 1. The message names the workers that it freed before. A picked worker with a changed file or a detached HEAD that no branch holds prints `STUCK:` and keeps its pane. `--idle` takes no `--yes`. Each freed row also has `ended`, `movedTo`, `inbox`, `branch` and `head`. It also has `notes` if there was a notes file. A row that Factory could not read has no `otherFiles` and no `keptCommits`. If a later worker has a fault, the output names the destination and the ignored files of each worker already free.

### Stop a worker

```sh
factory worker stop alpha
```

`worker stop` ends the program of the pane of one worker and closes the pane. The id must have a record, else the command exits with code 2. It sends `kill -TERM` to the process of the pane, in each state of the session. It never sends `KILL`. It waits up to 30 seconds for the process to end. If the process is still there, the command exits with code 1 and names the process id.

You can run the command in the pane of the worker itself. If the tmux session of the same name belongs to another factory folder, the exit code is 3 and nothing ends.

Two live panes with the mark of the worker give exit code 2, and nothing ends. A worker with no pane gives exit code 0: nothing runs, and the command writes only the stop mark. A pane whose program has ended is closed with no signal. If `worker summon` put the pane in the slot of the window `view`, the board comes back into the slot before the pane closes. Before it sends the signal, the command reads the pane again by its id. If the pane lost the mark of the worker, it exits with code 1 and sends nothing.

The tests of the table in `docs/session-stop.md` used background shell tasks only. A cron or a background subagent in a busy session can be lost without a record.

**The stop mark.** After the stop, the command writes the file `.factory/workers/ID/stopped`. `start` and `reboot` then leave the worker stopped. To start it again, run `factory worker resume ID`. `restart` also starts it. Both commands remove the mark, and `dismiss` removes it too. `shutdown` writes no mark, so the next `start` brings back each worker that has none.

The mark holds the newest session of the worker and the time of its last event. A later event of that session, or another session of the worker, cancels the mark. A mark that is damaged or cannot be read counts as stopped, and `start` and `reboot` name it in a warning.

A stop that fails writes no mark, with two cases:

- A worker that stops itself gets the mark before the signal.
- If the program ends but its pane cannot be closed, the command writes the mark and then gives the error.

If a pane whose program had already ended cannot be closed, the command gives an error and writes no mark. If the mark cannot be written, the stop still counts and the exit code stays 0. A warning then says what is left: a mark that a power loss can remove, a damaged mark, or no mark. With no mark, `factory reboot`, or `factory start` after the tmux session ended, starts the worker again. To keep the worker stopped, correct the cause that the warning names. Then run `factory worker stop ID` again.

### Resume a worker

```sh
factory worker resume alpha
```

`worker resume` starts a stopped worker again, in a new pane of the window `workers`, in its work copy or folder. It runs the same checks as `worker new`: the tools, the role text, the folder and its settings file, and the tmux session of the node (exit code 3, and the message names `factory start`). The id must have a record, else the command exits with code 2. It exits with code 2 when a live pane of the worker exists: the worker runs already. A pane of the worker whose program has ended is removed first. If a summon left that pane in the slot of the window `view`, the board comes back into the slot first.

The new program continues the earlier conversation of the worker, with `--resume`, when the worker has a valid last-seen line. When the line is empty, cut or gone, the command can resume by the id of the pointer file only (see "Start a factory"). Else, with no valid line, the command starts a new conversation and prints one warning. The warning says that the earlier conversation is NOT resumed, why, and that a new conversation starts.

Each command that starts a worker reads the panes again directly before it makes the pane. If a live pane of the worker exists, no pane starts, and the message names that pane. `restart`, `worker new` and `worker resume` then remove the stop mark. If one of them cannot remove it, no pane starts, and the message names the file to remove. `start`, `reboot` and `refresh` remove no mark. They do not start a worker that its mark holds. When later work cancelled a mark, they start the worker, and the old mark stays with no effect.

A resume with `--resume` prints "Resumed" only after the new session proves itself. The command checks up to 10 times, one second apart. At each check, the pane must still run the launch of the worker, and the last-seen line of the worker must hold the event `SessionStart`, written after the start, with the id of the worker as its session marker. The exit codes are these:

- 0: the session proved itself. The command prints "Resumed".
- 1: the pane is gone or its program ended. The message starts with "resume failed". A usual cause is a pointer to a session that has no transcript. To start a new conversation, delete the file `.factory/workers/ID/last-session` (the message gives the full path), then run `factory worker resume ID`.
- 3: the pane runs, but no matching line came within 10 seconds. The message starts with "resume not confirmed" and names the pane. Run `factory worker summon ID` to look at it. If the earlier conversation did not load, run `factory worker stop ID`, delete the same file, and run `factory worker resume ID`.

While Claude Code asks to trust a folder of the launch, the session holds back its hooks, so no line comes. After the last check, the command reads the screen of the pane once and types nothing. A match needs a dialog choice list and both words, "trust" and "folder", on a choice line or the line directly above the choices.

If the screen matches, the exit code is still 3. The message names the question and the reason from the last check. With `worker resume --json`, the `factory.error/v1` document has `error.code` set to `"trust-question-wait"`. The owner can answer in the pane. Then run `factory watch %PANE` in the background. The remedy also names where to run `claude` once by hand, for later starts. For a worker of a project, these are the project clone and the factory folder. For a worker in a folder of yours, it is that folder. If the owner sees no question and the earlier conversation did not load, use the recovery steps above.

A dialog that is not the folder question also gives exit code 3. The message names the dialog and the pane, and `error.code` is `"dialog-wait"`. Answer the dialog in the pane. Factory does not answer it.

### Shut down, restart and reboot

```sh
factory shutdown
factory restart alpha
factory reboot
```

`restart`, and `reboot` inside the session, stop only panes that factory made for this factory folder. `shutdown`, and `reboot` outside the session, end the whole tmux session of this factory. Each pane in it ends, also a pane that you opened. A tmux session of another factory, a session of the same name that belongs to another folder, and a program outside the session keep running. Each command reads the list of the panes once. These checks come before the first stop, so a failed check leaves everything as it was:

- A worker that starts again needs a session id. Else the command exits with code 3 and names the step. `reboot` also accepts a lost last-seen line when the pointer file alone can give the id (see "Start a factory"). `restart` does not. For a lost line whose conversation is on disk, it names `factory worker stop ID`, then `factory worker resume ID`.
- `restart` and `reboot` check the tools as `start` does.
- A stop of the caller pane is exit code 2. `refresh` can restart that pane after the caller exits.

The role text, the settings file, the folder and the proxy of a launch are checked after the stop. A fault there leaves that worker stopped. The message names `factory worker resume ID`, or for `reboot` the command that starts the rest. A process that does not end gives exit code 1. The message then names the workers that stopped before the fault.

`shutdown` stops each worker in each state, stops the coordinator with `kill -TERM` and the same bounded wait, and then ends the tmux session by its exact name. Run in the coordinator pane, it does not stop its own pane: it prints its report first, and then ends the session. A coordinator that does not end in the wait gives exit code 1, and the session stays. If a session of the same name belongs to another factory folder, it ends nothing and exits with code 3. The remedy is `factory shutdown` in the folder that owns the session. With no session it says that nothing runs and exits with code 0. The stop reports of `shutdown`, `restart` and `reboot` say if a stopped session was busy or its state was unknown.

**The list before the stop.** When the checks above pass, `shutdown` prints a list of what ends, before the first stop. Then it goes on, and it asks no question. `restart` and `reboot` print no list. After the list, `shutdown` reads the panes again and stops what runs then, so it also stops a worker that started during the list.

```
This ends the session demo:
SESSION      STATE  BRANCH        CHANGED  NOT ON A REMOTE  DRAFT  ENDS
coordinator  idle   -             -        -                -      1 monitor
alpha        busy   worker/alpha  3 files  2 commits        -      2 background commands
beta         idle   fix/login     0 files  0 commits        in %6  -
A machine restart can empty the temp folders, for example /tmp. Move the files that you need.
```

The list has a row for the coordinator, and then one for each worker that has a pane, in the order of the ids. A worker with no pane ends nothing, so it has no row. The list does not name the panes that you opened. The report after the stop names them, as before.

| Column | Value |
| --- | --- |
| `SESSION` | The worker id, or `coordinator`. |
| `STATE` | `idle`, `busy` or `ended` (the program of the pane ended). `busy` includes a session that waits at a dialog. |
| `BRANCH` | The branch of the work copy, or `no branch` when `HEAD` names none. |
| `CHANGED` | The count of changed and untracked files in the work copy. |
| `NOT ON A REMOTE` | The count of commits of `HEAD` that no local copy of a remote branch holds. Factory fetches nothing. |
| `DRAFT` | `in %6` names the pane whose input box holds a draft that was not sent. The list does not show the text. |
| `ENDS` | The background work that ends: background commands, monitors, agents, timed wakeups and other background tasks. |

`not known` means that Factory could not read the value. It never means none. In `DRAFT` and `ENDS`, `-` means none. The coordinator and a worker in a folder of yours show `-` in the three Git columns, because Factory runs no Git there. When only some kinds of background work are known, the value ends with `the rest not known`. A cron is not counted, because a resume restores it.

The counts of background work are from the end of the last full turn of each session. Work that started after it is not in the count. After a resume, the counts stay the same until the next turn ends, so the list can name work that already ended.

Factory reads the work copies with the file monitor of Git off, four at a time, for 20 seconds in total. Git can still start other programs that the config of a repo names, for example a filter. A value that it has not read by then is `not known`.

`--quiet` prints no list. With `--json`, a real run prints the list on standard error, and the JSON document on standard output does not change.

`factory shutdown --dry-run` stops nothing and writes no file of the factory. It prints `Dry run: nothing stops and no file changes.` and then the list, or that nothing runs. In the pane of a worker, a real run stops nothing. The dry run then adds a line that starts with `A real run here stops nothing:`, and it exits with code 0. A session of another factory folder stops it with exit code 3, as in a real run.

With `--json`, the dry run prints `factory.shutdown/v1` with `session`, `running`, `dryRun` (`true`), `refusal` (the text of that line, or `null`) and `sessions`. Each entry of `sessions` has these keys:

- `session` and `pane`.
- `state`: `idle`, `busy`, `ended` or `unknown`.
- `branch`: an object with `name`, which is `null` when `HEAD` names no branch.
- `changedFiles` and `unpushedCommits`.
- `draft`: `true` or `false`.
- `background`: a number for each of `command`, `monitor`, `agent`, `wakeup` and `other`.

A value that is not known is `null`. The coordinator and a worker in a folder of yours have no `branch`, `changedFiles` or `unpushedCommits`.

`shutdown`, and `reboot` outside the session, also name what ends with the session:

- `Stopped the coordinator (it was busy).` or `Stopped the coordinator (state not known).` There is no such line for a coordinator that waited at its prompt, or for `shutdown` in the coordinator pane.
- `Panes that end with the session: %7 (vim), %9 (zsh).` These are the live panes that are not panes of Factory, each with the program in front. The list also has the first pane of the workers window if a program runs in it, a worker that started after the last read of the panes, and a coordinator pane that is not in its usual place. After 20 names, the line ends with `and N more`.
- `The list of the other panes of the session could not be read.` The session ends also then.

If the coordinator got the signal and the session then does not end, the error says if the coordinator was busy.

With `--json`, `workerStates` is a list with `id` and `state` for each stopped worker. `coordinatorState` is the state of the coordinator before the stop, or null if the command did not stop it. A state is `idle`, `busy` or `unknown`. For a worker whose program had ended, it is `ended`. `otherPanes` is a list with `pane` and `program`. The list is empty if there is no such pane, and in a `reboot` inside the session. It is `null` if Factory could not read the panes. If a `reboot` cannot start the session again, it prints these lines as warnings.

`restart`, `reboot`, `worker stop` and `dismiss` read the input box of a session once before they end it. A real `shutdown` reads each box two times: for the list and again before the stop. With `--quiet` it prints no list, so it reads each box once. If the box holds a draft that was not sent, they print `Deleted the draft in the input box of %5: TEXT`. If `shutdown` runs in the coordinator pane, the line for that pane is `The draft in the input box of %3 ends with the session: TEXT`. `--quiet` does not hide these lines. With `--json`, `drafts` is a list with `pane`, `text` and `deleted`. The key is there only if there was a draft. If the program does not end in the wait, a warning says that the draft may be deleted, because the program can still end later. If Factory cannot read the box, for example because a dialog covers it, a warning says so, and the session ends.

`restart ID` stops the worker and starts it again with `--resume` and its session id. The id must have a record, else exit code 2. With no tmux session it exits with code 3 and names `factory start`. If the new session does not write its line, the command gives the launch error and keeps its remedy. If the launch gives no remedy, `restart` names `factory worker resume ID`.

If the pane matches a folder trust question, `restart` gives the same remedy as `worker resume` and exits with code 3. With `restart --json`, the `factory.error/v1` document has `error.code` set to `"trust-question-wait"` for this error.

`reboot` stops every worker and starts each recorded worker again with its session id. A worker that you stopped with `worker stop` stays stopped: it needs no session id, and it changes no exit code. Outside the session, `reboot` first runs the file steps of `start`, before it stops any worker. It renders each role block that is out of date and updates the hook settings of the coordinator.

Then it ends the session as `shutdown` does and starts it again with the recovery of `start`. It prints the command that attaches. Inside the session, `reboot` stops and starts only the workers. The session and the coordinator pane stay. One run asks each proxy once.

`reboot` brings back each session as `start` does (see "Start a factory"): the same lines, the same line to a session and the same record. It writes the record before the first stop. After the stops, it reads the state of each session again, so a session gets the line for what it did up to its stop. `--no-continue` sends no line. If another `start` or `reboot` of this factory is still at work, `reboot` stops nothing and starts nothing, and exits with code 1. It does the same when the session runs and Factory cannot check that. The message then names the next step.

If you make a worker while a `reboot` outside the session runs, `reboot` does not start it. It names the worker with the command that starts it, and exits with code 1.

`reboot` warns for each session that it cannot confirm. If a worker or the coordinator waits at a folder question or at another dialog, `reboot` names the session and pane. Answer it there. After a folder question, run `factory watch %PANE` in the background. `reboot` does not attach, so its exit code always reports the result. It exits with code 1 when a session did not come back or a recorded worker has no usable id. It exits with code 3 when each of these sessions waits at a question or a dialog. Outside the session, the coordinator counts too. Inside the session, the coordinator stays, so it does not count. With `--json`, `coordinatorEnded` is `true` when the new coordinator has ended: its program ended, or its pane is gone. The key is there only then.

`factory refresh` applies an update to a factory that runs. It restarts the live workers first, then the coordinator in its own pane. It keeps the tmux session, each conversation and each pane's launch `PATH`. If a pane has no launch `PATH`, refresh leaves that pane open. It does not start workers that have no live pane. A worker that it cannot restart gives a warning, for example a worker with no session id. For a lost last-seen line whose conversation is on disk, the warning names `factory worker stop ID`, then `factory worker resume ID`. The other sessions restart. If the state of a worker or the coordinator is not known, `refresh` leaves that session open and names it. The other sessions can restart. A skip gives exit code 1 on a completed run.

Before each restart, `refresh` waits for a hook event that reports an idle prompt. It checks every 10 seconds. The worker phase and the coordinator phase each have a 60-minute cap. The total idle wait is at most 2 hours. Stop and start checks take extra time.

Refresh cannot see unsent drafts or menus that send no hook event. Save drafts before refresh. Do not type in the panes until it ends. The dry run and the real run tell you to save drafts and not to type in the panes.

Run `factory refresh` outside the factory session to wait for the result in the same terminal. From a pane of the session, it starts a separate runner window and reports that the run is scheduled. From the coordinator pane, the runner waits for that turn to end before it restarts the coordinator.

```sh
factory refresh --dry-run
factory refresh --result
factory refresh --cancel
```

`--dry-run` shows the sessions, their state, the order, the caller mode, the wait limits and any warnings. It changes nothing. `--result` shows the latest run, session notices and any faults with their remedies. `factory status` shows the notice count. Only one run can be active for each factory. `--cancel` stops the run from starting more restarts. A worker restart in progress can finish. You cannot cancel after the coordinator restart starts. `--result` also names late skips. If a worker starts without Factory hooks because of its settings link, the result counts it as restarted and gives the same advice as its launch.

`--result` also looks again at each session that waited at a folder question. If a later event of its live pane shows that the session runs again, the line is `ROLE ID: the folder question is answered, and the session runs again.` With `--json`, that entry of `outcomes` has `answered: true`. If a worker waited at the question, the coordinator was not restarted. The result says so and names `factory refresh`, and the exit code stays 3. If only the coordinator waited and the question is answered, the exit code is 0, unless there is a fault or a skip.

A folder question at a session start holds that resume. `refresh` never answers the question. If a worker waits at a folder question, the coordinator does not restart. To prevent a repeat of the question for the factory folder, run `claude` once there and answer yes if you trust the folder. For a worker of a project, do the same in the project clone. The remedy of that worker names both folders. Claude Code can still ask for other folders (see "Start a factory"). The background tasks, crons and watches of each restarted session end.

### Summon a worker

```sh
factory worker summon alpha
factory worker summon alpha --for 30m
```

`worker summon` shows the pane of one worker in the slot of the window `view`, next to the coordinator. The slot is the pane that carries the mark `@slot`, which is the board pane that `factory start` makes. The command swaps the pane of the worker with the pane of the slot, so the board waits in the window `workers`. After `--for` time, the board comes back by itself. `--for` takes whole minutes or whole hours, for example `30m` or `2h`. The default is 15m, the least is 1m and the most is 2h. A time outside these bounds exits with code 2, and nothing changes.

The checks, in order:

- The id must have a record, else the command exits with code 2.
- The tmux session of the node must run, else the command exits with code 3, and the message names `factory start`. A session of the same name that belongs to another factory folder exits with code 3.
- The worker must have a live pane. With no live pane the command exits with code 3, and the message names `factory worker resume`. With two live panes it exits with code 2.
- A pane must have the mark `@slot`, and it must be in the window `view` when no worker holds the slot. Else the command exits with code 1 and moves nothing.

The command writes a new random token into the pane option `@slot_summon` of the board pane, with the id of the summoned pane. It starts one `run-shell -b` timer. The timer swaps the panes back only while the token in `@slot_summon` is still the token of that timer. A newer summon replaces the token, so the timer of the older summon does nothing. A summon of a worker that holds the slot already only gives a new token and a new timer. A summon of another worker while a worker holds the slot puts the first worker back in its place, and shows the second. The text of a timer holds fixed words, digits, the token and pane ids, and nothing else. No swap moves the focus: the pane that is active in the window `view` stays the active pane, so your keys never go to a worker or to the board by a swap. If tmux does not set the option, the command swaps the panes back. If the timer does not start, the worker stays in the slot, and the message names `factory layout`.

### Give work to a worker

```sh
factory worker new alpha --project web --assignment .factory/orders/task.md
factory watch alpha
factory send alpha --clear "text"
factory send "$TMUX_PANE" --compact
```

Use `factory send ID TEXT` to give a worker its next task or a short message. For a long task, use a file. These parts help:

- **Session names.** `start` and `worker new` start each session with `--name`. The coordinator gets the node id. A worker gets the node id, an underscore and the worker id, for example `demo_alpha`. An id can not hold an underscore, so two nodes with different ids never give the same name. The name is not a word of the pane binding, so a pane that an older version started without a name still binds.
- **Assignment files.** `.factory/workers/ID/inbox/` is the assignment folder. `FACTORY_INBOX` names it. See [Send text to a session](#send-text-to-a-session) for task file locations.
- **`--assignment FILE`.** `worker new` copies the file to `assignment.md` in the assignment folder before the worker starts. Before it writes anything, it checks the file. The file can be in any folder that you can read. A relative path that starts with `.factory/orders/` and has no `..` part names that folder of the factory folder, from any folder, for example from `coordinator/`. A file that does not exist, is not a regular file, is larger than 1 MiB, is not UTF-8 or holds a NUL byte exits with code 2. If the copy fails, the command exits with code 1, keeps the worker and does not start it. The message names the copy by hand to `.factory/workers/ID/inbox/assignment.md`, then `factory worker resume ID`. The output has one more line, and `--json` has the field `assignment`. Only `worker new` takes `--assignment`.
- **`factory watch [ID...]`.** Run it in the background. See [Watch live sessions](#watch-live-sessions) for the reports.
- **`factory send ID --clear "text"`.** Clear a session, then send the text.
- **`factory send ID --compact`.** Send a compact to a session that is idle. The result says if the keys went to the pane.
- **`factory send "$TMUX_PANE" --compact`.** Queue a compact in this pane.

A changed `session.idle_compaction` value takes effect only after the settings write and a new session start. Run `factory upgrade` first to write the value into existing session files. For one worker, run `factory restart ID`. For the live workers and the coordinator, run `factory refresh`. You can also run `factory reboot` outside the factory session. A clear or compact alone does not apply the change.

After a compact, Claude Code loads the project instructions and memory again. It also reads again up to five recent files. Each shows as a `Read` line, and a large file shows as `Referenced file`. These lines are not reads by the session.

`factory doctor` warns about a version of Claude Code below 2.1.224.

### Make the windows again

```sh
factory layout
```

`layout` makes the windows of the tmux session of the node again, as far as it can:

1. A missing window `workers` is made, in the folder of the coordinator.
2. The panes of the window `workers` are tiled.
3. If a summon moved the board out of the slot, the board goes back to the slot of the window `view`, and the summon mark is cleared. A timer that still waits then does nothing. If the mark names a pane that is gone, the command clears the mark and prints a warning. If the board pane is still outside the window `view` (with a mark or without), a second warning names the `tmux join-pane` command that puts it back. The command does not run that command itself.

It works on a session that has only the window `view`. It never makes the window `view`, because that window holds the coordinator: if it is missing, the command warns and names `factory start`. The tmux session must run (exit code 3, and the message names `factory start`) and belong to this factory folder (exit code 3). The command writes no file.

### Child nodes

A node on layer 1 or above can have child nodes. A child node can be on any layer from 1. A child address is a `file://` address on this machine. Other addresses are refused.

```sh
factory node add-child ../api-factory
factory node children
factory node remove-child api-factory
```

A bad address gives exit code 2. These cases give exit code 1 and name a remedy: the child does not answer or its config is not valid, the child has the id of this node, and another child in the list has the same id. A child that is a child already gives a warning and changes nothing.

`node children` pings each child and shows its state. The state is `ok` when the child answers with the id that the config lists. It is `mismatch` when the child answers with another id, and `unknown` when it does not answer. `node children --json` has the same states, and `factory doctor` fails the check `children` for a `mismatch`.

The ping reads only the `factory.yaml` of the child. A child whose `factory.yaml` is absent, can not be read or is not valid shows `unknown` with a fixed reason and no key names. `add-child` refuses such a child with exit code 1. If the child has no `factory.yaml`, run `factory init` in the project folder of the child first. It prints the folder to add. In the other cases, run `factory doctor --home DIR` with the folder of the child to see the detail.

A node on layer 1 or above can hold workers. A node on layer 2 or above holds workers and child nodes at the same time. A worker is on layer 0. `factory worker new` works on every layer from 1, and the worker file `.factory/roles/worker.md` is written on every layer from 1.

A node on layer 2 from an earlier version has no worker file. `doctor` warns and names the command. Run `factory upgrade --overwrite worker` to write the file.

### Send a task to a child node

```sh
factory node send api-factory --file .factory/orders/task.md
```

`node send` gives a task to a child node. It writes the task as a new file in the inbox of the child, `.factory/inbox/`. It types nothing into the session of the child. Tell the child to read the file.

- **The id.** The id must be a child in `factory.yaml`. Run `factory node children` to see the ids.
- **The file.** FILE follows the rules of `--assignment` (see "Give work to a worker").
- **The new file.** The name has the time, the id of this node and a random hex part, and it ends in `.md`. The mode is 600. The command never replaces a file. The file starts with three header lines. The task text follows them.

  ```
  Sender node id: acme
  Sender node address: file:///home/example/work/acme-factory
  Target node id: api-factory
  ```

- **The checks.** The command resolves the real path of the child folder once. It asks the child before the write and after it. Both answers must show the id that the config lists. If the second answer differs, the command removes the new file and exits with code 1. If the removal fails, the message names the file and the `rm` step.
- **The folders.** The command never makes `.factory`. When `.factory` is absent, the exit code is 1. The command makes only `inbox`, with mode 700.

On success, the output is:

```
Wrote the task for api-factory as a new file in its inbox.
File: <path of the new file>
Session: api-factory
```

`--json` prints the object `factory.node-send/v1` with the fields `schema`, `home`, `id`, `session` and `file`.

Every failure prints `cannot send to ID: REASON` and one remedy line that names a command. The reason is a fixed text. It never shows text of the child.

| Code | Meaning | What to do |
| --- | --- | --- |
| 0 | The file is written. | Tell the child to read the file. |
| 1 | A fault of the file system, for example no `.factory` folder in the child. Or the id of the child differs from the config. | Check the folder, its rights and the free space. For another id, run `factory node children`. Fix the child, or run `factory node remove-child ID` and add it again. If the message names a file, delete it with `rm`. |
| 2 | The command line or the file is wrong: the id is not a child, `--file` is absent, or FILE is bad. | Run `factory node children` for the ids. Fix the file. Run the command again. |
| 3 | Not ready: the child does not answer. | Run `factory node children` to see the reason. Repair the child. Run the command again. |
The session name is the id of the child. A reader can see a partial file during the write, because the command creates the file in place. Tell the child about the file after the command ends.

### Show the tree of child nodes

```sh
factory node tree
factory node tree --json
```

`node tree` shows the child nodes of this node and the nodes below them. It starts at the `children` of this node. For each child it reads the report file `.factory/outbox/report.json`, and it goes down through the children that the report lists. It reads files only. It scans no folder, pings no node, starts no process and calls no tmux. So it works when no other node runs.

The first line is the verdict line: `OK:` or `CHECK:`, the id, the layer, and the counts of nodes, `unknown` rows, `mismatch` rows and `warning` rows. The verdict is `CHECK:` when any row is not `ok`. One line follows for each node, with two spaces of indent for each depth. The parts are the id, the state, the counts, the age of the report file, and the mark `reported by ID`. The mark shows the node whose report listed this node. A direct child has no mark.

```
CHECK: top (layer 3): nodes 3, unknown 1, mismatch 0, warnings 0
  mid  ok  workers 0, in progress 0, requests 0, children 2  12s
    web  ok  workers 2, in progress 1, requests 0, children 0  8s  reported by mid
    api  unknown: the child has no report file: run "factory status" in that factory folder  reported by mid
```

The state of a line is one of these:

| State | Meaning |
| --- | --- |
| `ok` | The report file reads, and it holds the id that the entry lists. |
| `mismatch` | The report file holds another id than the entry lists. |
| `unknown` | The report file fails a check, or it is missing. A fixed reason follows. It does not mean that the node is dead. |
| `warning` | The line tells of the walk, not of a node: a cycle (a folder that the walk saw before), a duplicate id, a cap, or requests that were dropped. |

**The report file.** `node tree` reads reports of at most 256 KiB. It expects UTF-8 text and valid JSON with the fields of the report schema. A file with a newer schema version is not read. The age is the age of the file. The file is fresh only after `factory status` runs in that node.

**The caps.** The walk goes at most 16 layers down. It reads at most 1,000 report files, and at most 16 MiB of report files in all. The output has at most 2,000 rows, plus the verdict line and the cut line. When the row cap cuts the list, the last line is the cut line. It says `more than 2000 lines` and gives the number of rows that it left out. A cap of files or of bytes ends the walk with a `warning` line.

**The requests.** A request counts only when its origin names the node that reports it, by whole ids: `<node id>#<request id>`, with `/` between the ids of deeper nodes. A string prefix of the id does not pass. Other requests are dropped, and one `warning` line gives the number. The tree shows the requests of a node as a count.

**The text of a child.** In the text output, each id and each address from a child is one clean line, cut to a width of 120 characters. `--json` cuts no string: it keeps the whole address. A reason is fixed text of this program. Text of a child never goes into an error or a hint.

`--json` prints the object `factory.node-tree/v1` with the keys `schema`, `home`, `id`, `layer`, `verdict` (`ok` or `check`), `omitted` (the number of rows that the line cap left out) and `nodes`. Each node has `depth`, `state`, `reason` and `report`. Every string that comes from a child file is in the field `report`: `source` (the path of the report file), `id`, `address`, `layer`, `counts`, `age` and `reportedBy`.

| Code | Meaning |
| --- | --- |
| 0 | The tree is shown, also with `unknown`, `mismatch` and `warning` lines. |
| 1 | `factory.yaml` or `factory.local.yaml` does not parse or is not valid. |
| 2 | An argument after `tree`, the flag `--file`, or a missing `factory.local.yaml`. |

### Doctor

`factory doctor` has 19 checks. It exits with code 1 when a check fails. It checks the config files, the state, the managed blocks, the proxy settings, the tools and the projects. Some of the checks are:

- `ignored-keys`: the config keys that have no effect (see "Config files"). The line shows only when a file holds one. This is a warning.
- `index`: each folder of the factory list exists. This is a warning.
- `node-id`: no other factory in the factory list has the node id. Two nodes with one id give their sessions the same names. This is a warning.
- `roles`: the layer has a role template.
- `tracker`: the kind of the board. A kind other than `local` warns, because its connector comes later.
- `children`: the child nodes. It fails when a child answers with another id than the config lists (`mismatch`). A child that does not answer is a warning.
- `root-repo`: what the config repo tracks, and what git ignores. It fails when git tracks a file that must stay on this machine, or does not ignore `factory.local.yaml` and `.factory/`.
- `root-files`: the tracked text files hold no `file` URL and no path of a user folder. This is a warning.
- `agent-version`: the version of the agent program (`claude --version`, 5 seconds). A version below 2.1.224, or a version that `doctor` cannot read, is a warning. It is not checked when the config is not valid.
- `board-size`: the size of `board.json`, `waiting.json` and `decision-log.json` against the read cap of 1 MiB. A file that reaches 80 percent of the cap is a warning that names the file. A command cannot read a file above the cap. A file that is not there is no fault. The check writes nothing.
- `role-delivery`: the path from the setup text to the worker sessions (see "The role text of a worker"). The line counts the work copies and folders whose hook settings hold the hook of factory for every hook event, and gives the size of the role text against the cap of 9000 characters. No worker is ok, and so is a layer with no worker file. A fault of the role text fails the check, and the message names the remedy. A work copy that lacks the hook for one or more events, or that turns every hook off, is a warning. The finding names the missing events and gives one remedy: the next start of the worker adds the hooks, so stop the worker if it runs, then run `factory worker resume ID`. A work copy whose hook settings the check cannot read is "not checked", which is a warning with its own remedy, and a fault of the role text still fails the check. The check reads at most 256 worker records, and a longer list fails it. The check writes nothing.

The check `tools` fails when Node.js is older than 22. A tool that is not there and a tmux older than 3.0 are warnings.
#### Check the whole tree

Run `factory doctor --tree` to check this node and the nodes below it. Use `--home DIR` to select the start node. The command follows the child links in the config, not the report files. It checks each real folder one time. A folder that comes again gives one row with the reason `the walk saw this folder before`, and the exit code is 1. It writes nothing and can run in a factory session.

The command shares machine checks across the run. It checks each agent program version and each proxy health address at most once.

The text shows one total result, the machine checks and a row for each node. The row shows the id, layer, state and check counts or a reason for the stop. `--json` prints one `factory.doctor-tree/v1` object with `home`, `ok`, `summary`, `machine`, `nodes` and `omitted`. Each node row has `id`, `layer`, `home`, `depth`, `state`, `exitCode`, `reason` and `result`. A row with no check result has `result: null`.

The exit code is the highest code from the node rows. A failed machine check or an incomplete walk counts as code 1.

### Machine

`factory machine` reads four facts of this machine: the free memory, the free disk space of the file system of the factory folder, the load of the last minute and the count of processors. It judges the first three against `limits` in `factory.yaml`: `memory_free_min_pct`, `disk_free_min_gb` and `load_max`. With `load_max: cpu_count`, the limit is the count of processors. A value that equals its limit is `ok`.

```sh
factory machine
```

Each fact has one format: a value, a limit and a verdict, `ok`, `fail` or `unknown`. The first line of the output shows the worst verdict. `--json` prints the object `factory.machine/v1` with the keys `schema`, `home`, `verdict`, `facts` and `power`.

`power` is the object `{"source": ..., "percent": ...}`. `source` is `ac`, `battery` or `unknown`. `percent` is the charge of the battery as a whole number from 0 to 100, or null when the machine gives none. The power is no fact. It has no limit and no verdict, and it changes neither the text, nor the verdict, nor the exit code. The text output has no power line. Only `machine` reads the power: `worker new` does not.

- On macOS, it runs `memory_pressure`, `df -Pk` and `sysctl`. For the power, it runs `pmset -g batt`.
- On Linux, it reads `/proc/meminfo` and `/proc/loadavg`, and runs `df -Pk` and `nproc`. The free memory is `MemAvailable` of `MemTotal`. For the power, it reads the supplies in `/sys/class/power_supply`. A battery that discharges gives `battery`. Else a mains or USB supply that is online gives `ac`. The percent is the charge of the first battery of the machine.
- On another system, each fact is `unknown`, and so is the power source.

The power reading has limits on count and size: it reads at most 16 supplies, at most 64 bytes of each file and at most 4,096 characters of the output of `pmset`. The time limit applies only to the call of `pmset -g batt`. The reads of `/sys/class/power_supply` have no time limit. A program that fails, and an answer that does not parse, give the source `unknown` and a percent of null. No text of a program or of a file goes into the JSON.

Each program has 5 seconds. A program that does not run, that takes too long or that exits with an error gives `unknown`. So does an output that does not parse. The command exits with code 0 for every verdict. It exits with another code only for a usage error, or when it finds no valid factory folder.

### Check a pull request

`factory check PR [--head SHA] [--project ID] [--home DIR]` uses the PR view and the local board. It writes nothing. With no `--head`, it checks the current head. If the config lists more than one project, give `--project`.

`READY` means the pull request is open, is not a draft, and has at least one check. All checks must pass, and the check list must be complete. The head must have no merge conflict. GitHub must report an acceptable merge state and no request for review or changes. `check` uses the merge state from GitHub. It does not compare the head with the base branch. Set a branch rule on GitHub to require an up-to-date branch. An empty review decision also passes. The board does not change the result: when it gives no item for the pull request, the output says that a merge will change no item.

The first line gives the result. Fixed reasons and a remedy can follow. `--json` gives `factory.check/v1` with the keys `schema`, `result`, `pr`, `head`, `reasons` and `remedy`, and `noItem` with the reason when the board gives no item. The `head` is null when it is not known. Exit 0 means `READY`. Exit 3 means `NOT READY` or `HEAD MOVED`. Exit 1 means `UNREADABLE`. Exit 2 means a usage fault.

### Merge a pull request

```sh
factory pr merge 123
factory pr merge 123 --head 0123456789abcdef0123456789abcdef01234567
factory pr merge 123 --wait --retry
factory pr merge 123 --repo OWNER/NAME --wait
```

`factory pr merge PR [--wait [--retry]] [--repo OWNER/NAME] [--head SHA] [--admin] [--project ID] [--home DIR]` merges a pull request.
Without `--wait`, it reads the state and tries the merge without a watch.

- **Wait for checks.** Run `factory pr merge PR --wait` in the background. The poll limit is 60 reads, or 240 with `--retry`. Factory waits 60 seconds between reads. With retry, allow four hours for the waits, plus time for GitHub calls.
- **Retry.** Use `--retry` only with `--wait`. It starts a job again only if it got no runner. It makes at most three rerun attempts.
- **Wait results.** If the head or review changes, the PR closes, or a check fails, the command does not call merge. If the first two good reads of the pinned head show no checks, the wait ends with `NO CHECKS`. The wait can continue if checks start by the second good read. Factory also stops with `NO CHECKS` if checks are absent on the last read before the merge.
- **Read faults.** One failed read does not end the wait. Three failed reads in a row give `UNREADABLE` and exit code 1. An incomplete check list also gives `UNREADABLE`. A stop signal or the end of a wait without a pass gives code 3. If GitHub already merged the PR, the command goes to the record step.
- **Choose a repo.** Use `--repo OWNER/NAME` to name a GitHub repo. Outside a factory, it uses squash and writes no board record. Inside a factory, it uses the project if one repo match exists. Without `--project`, no match or more than one match gives squash and no record. Use `--project ID` to select a match. Inside a factory, an unknown project or one for a different repo stops the command before it calls GitHub.

- **The state.** One line gives the head and the checks. A second line names what else is not ready, for example a draft, a review that is missing or a conflict. These lines stop nothing: GitHub decides if the pull request can merge.
- **The head.** The command merges only the head that it showed. With `--head`, a full SHA of 40 lowercase hex digits, another head on GitHub ends the command with `HEAD MOVED`. With `--wait`, Factory checks the same head, review and check results again before the merge.
- **The branch rules.** With `--admin`, factory asks GitHub to skip the branch rules. Factory never adds this flag itself.
- **The method.** For a configured project, the merge method comes from `factory.yaml`.
- **A stop.** For `UNREADABLE`, the output gives the next command with the same flags. For `HEAD MOVED`, it tells you to check the new head.
- **No item.** If the board gives no item for the pull request, the merge goes on. The output shows `MERGED` and `No item changed:` with the reason, and the exit code is 0.

Factory makes at most one merge call. If GitHub refuses the merge, the output gives the message of `gh`. The confirmation and the board record must both match the head. If the result is `MERGED NOT RECORDED`, the pull request is merged, and the output gives the cause. Correct the cause, then run the same `factory pr merge` command again: it merges nothing and adds the missing record. The output also names the `factory item record` command.

If GitHub puts the PR in a merge queue, the result is `NOT MERGED` while it stays open. After GitHub merges it, use `factory item record`. If the merge call fails and the PR stays open, check the PR state before a new merge call.

`--json` gives `factory.pr-merge/v1` with the keys `schema`, `result`, `pr` and `head`. After a merge call it also has `item` and `state`, and `error` when the call failed. With no item, `item` is null and `noItem` has the reason. If Factory requests a merge without a project, the text says `Requested method: squash.` and the JSON has `requestedMethod`. With `MERGED NOT RECORDED` it has `recordError`, and `remedy` when the fault has one. Exit 0 means that the pull request is merged, and that the board has the record or has no item for it. Exit 1 means that the merge or its record is missing or not known. Exit 2 means a usage fault. Exit 3 means the command found a reason not to merge. A watch stop includes `reads` and `counts`. `UNREADABLE` adds `remedy`. `HEAD MOVED` adds `currentHead` and `remedy`.

A linked request takes priority over a branch match. These cases give no item: the link and the branch name different items, or several items match the branch. A branch match needs a current or former worker branch that matches the PR branch. A closed item can match only if its recorded head equals the head of the PR. This rule applies to links and branches, for an open PR or a repeat at the merged head.

### Watch a pull request

`factory pr watch` is a command of the software recipe. It watches the checks of one pull request at one head commit. You can run it as a background task after a push. Without `--retry`, it only reads. A pass is a fact about the checks at the head.

```sh
factory pr watch 123
factory pr watch 123 --head 0123456789abcdef0123456789abcdef01234567
factory pr watch 123 --project web
factory pr watch 123 --retry
```

The command line:

- `PR` is the number of the pull request: one to nine digits, with no leading zero. Any other value exits with code 2 before any call of `gh`.
- `--head SHA` is the full commit id of the head to watch: 40 lowercase hex digits. Any other value exits with code 2. Without the flag, the watch pins the head of its first good read.
- `--retry` starts a job again only if GitHub confirms that it got no runner at the pinned head. GitHub also starts the jobs that depend on it. The watch makes at most 3 rerun attempts. A failed summary check can still end the watch if the cause is not clear.
- `--project ID` names the project. The config can list more than one project; then the flag is required, else the command exits with code 2. `--home DIR` names the factory folder, as for the other commands.
- The repo comes from the URL of the project. Only repos on github.com are read. A project with no GitHub URL exits with code 2 before any call of `gh`. To correct it, set the `url` of the project to a github.com URL, then run the command again.

The watch:

- Each pull request read is one call of `gh pr view`. The head, state, review decision and checks come from that answer. With `--retry`, the watch can also read job and run details.
- If more cancelled jobs need a rerun than there are attempts left, the watch ends with `FAILED`. It does not read job details for those jobs.
- The watch reads the pull request up to 60 times, 60 seconds apart. Each rerun attempt starts a new set of up to 60 reads. With `--retry`, the total limit is 240 reads. If the last read in a set does not give a verdict or start a rerun, the watch ends with `NO CHANGE`.
- A read fails when `gh` exits with an error, does not answer in time, gives an answer of more than 262,144 characters or text that is not JSON, or gives a value that factory does not know. A failed read is never a pass. A good read resets the count of failures in a row.
- The first good read pins the head, unless `--head` gives it, and the review decision. A later read ends the watch when the head, the state or the review decision differs.
- With `--head`, GitHub can show the old head for some seconds after a push. Until the pinned head has shown once, a read of another head is not yet an end. The watch ignores it for 3 reads: it counts none of its checks, and it takes no state or review decision from it. The next read of another head ends the watch with `HEAD MOVED`. These reads are part of the 60 reads. After the pinned head has shown once, another head ends the watch at once.
- A check run counts when it is completed. `SUCCESS`, `NEUTRAL` and `SKIPPED` count as passed. `FAILURE`, `CANCELLED`, `TIMED_OUT`, `ACTION_REQUIRED`, `STARTUP_FAILURE` and `STALE` count as failed. Any other value is pending. A status counts as passed with `SUCCESS`, as failed with `FAILURE` or `ERROR`, and as pending in any other state.
- INT or TERM ends the watch, and so does a change of the parent process. HUP does not, so a lost terminal does not end the watch.

The first line gives the result, the pull request number and the pinned head, if known. The next lines give the check counts, if available, and the read count. `--retry` adds `Reruns: n of 3`. If `gh` does not confirm all attempts, the line also gives that count, for example `Reruns: 3 of 3 (2 not confirmed)`. `UNREADABLE` adds a line that tells you what to do. The output has at most 4 lines without `--retry` and at most 5 with it. It prints no text from `gh`. `--json` prints `factory.pr-watch/v1` with `schema`, `result`, `pr`, `head`, `counts` and `reads`. With `--retry`, it adds `reruns` and `rerunsNotConfirmed`. These are the total attempt count and the count that `gh` did not confirm.

Exit codes of `pr watch`:

| Code | Word on line 1 | Meaning |
| --- | --- | --- |
| 0 | `PASSED` | At least one check exists, every check passed at the pinned head, and each run affected by a rerun attempt is complete. |
| 1 | `UNREADABLE` | 3 reads failed in a row, or `gh` is not on the path. |
| 2 | none | The command line is wrong, or the project has no GitHub URL. The message is on stderr. |
| 3 | `FAILED` | A check failed and the watch cannot retry it. The watch does not wait for other checks. |
| 3 | `HEAD MOVED` | The head of the pull request is not the pinned head. With `--head`, this holds only after the pinned head has shown once, or after 3 reads that show another head. |
| 3 | `CLOSED` | The pull request is closed. |
| 3 | `MERGED` | The pull request is merged. |
| 3 | `REVIEW CHANGED` | The review decision is not the one of the first good read. |
| 3 | `NO CHECKS` | The first 2 reads are good, show the pinned head and show no check. No check on read 1 alone does not end the watch. |
| 3 | `NO CHANGE` | The last set of reads ended with no verdict or rerun. |
| 3 | `STOPPED` | INT, TERM, or a change of the parent process. |

A stop exits with code 3 here. `factory lock run` exits with 128 plus the signal number for a stop. A project with no GitHub URL exits with code 2. It prints the error on stderr, with no word on line 1.

Limits:

- `gh` gives at most 100 check contexts a page, so a pass covers the contexts that `gh` gives.
- `SKIPPED` and `NEUTRAL` count as passed, as GitHub counts them for a required check.
- A printed word can be up to 60 seconds old.
- A KILL ends the watch with no word, because no program can catch it.
- Use `factory check <pr>` for one readiness verdict. The command reads the PR and the board.

### Run a heavy command

`factory lock run` runs one heavy command, such as a full test run, while you hold the heavy-test lock. Only one heavy run of a user goes at a time. All nodes of that user on one machine share the lock. A worker runs each heavy command this way.

```sh
factory lock run -- npm test
factory lock run --priority -- npm test
```

The command line:

- The double dash is required. The words after it are the command and its arguments. No shell reads them.
- These exit with code 2 and run nothing: no double dash, no command after it, the flag `--json`, any word before the double dash other than `run`, and `--help` together with a double dash. `factory lock run --help` alone prints the help and exits with code 0.
- The command gets your environment and the variable `FACTORY_HEAVY_LOCK_TOKEN`. It runs in a new process group, and its stdin is ignored. stdout holds only its output.

The lock:

- The lock file is `heavy-test.lock`, and the priority file is `heavy-test.priority`. Both are in the per-user state folder: `$XDG_STATE_HOME/factory/`, or `~/.local/state/factory/` when the variable is not set. A new folder has mode 700, and new files have mode 600. No config value sets a path.
- When no state folder is known, the command exits with code 1 and runs nothing.
- A lock is stale when the process of its holder has ended. It is also stale when that pid now belongs to a process that started more than 3 seconds from the recorded start. The age of a lock never makes it stale while its holder runs. A lock file that holds no valid token counts as held for 60 seconds. Then it is stale, with one warning.
- A folder at the lock path stops the run with exit code 1 (`NOT STARTED`). factory does not remove it.

The wait and the run:

- A held lock makes the run wait until its turn comes. It tries every 5 seconds and has no time limit. The first held try writes one line on stderr: `warning: factory lock run: WAITING. ...`.
- INT, TERM or HUP ends the wait. The run frees its own priority file, starts nothing and exits with 128 plus the signal number.
- Waiters have no fair order. Use `--priority` for an urgent run. Only one run can hold the priority.
- `--priority` writes the priority file. A waiter takes no free lock while a live priority file of another run exists. A second live priority run exits with code 3 and runs nothing.
- A priority file that does not parse, is over 256 bytes or cannot be read counts as no priority, with one warning, and the run waits as before. So does a priority file of a process that ended. factory never signals a pid from the priority file.
- The command has no time limit. A command that hangs keeps the lock until you end it.
- factory forwards INT, TERM and HUP to the process group of the command only. It frees the lock by its token when the run ends. Two short windows have no stop handler (see the limits).
- A `lock run` inside the command is nested when its `FACTORY_HEAVY_LOCK_TOKEN` equals the content of the lock file now. It runs its command at once, in the current process group. It takes no second lock and writes no priority file.

Exit codes of `lock run`:

| Code | Word on stderr | Meaning |
| --- | --- | --- |
| any | none | The command ended with this code. The code passes through. |
| 128 + n | none | The signal with number n ended the command. |
| 1 | `NOT STARTED` | The command did not start. The line names the reason, for example that no state folder is known. |
| 1 | `NOT FOUND` | The program of the command was not found. |
| 2 | `USAGE` | The command line is wrong. |
| 3 | `PRIORITY HELD` | Another live run holds the priority. |
| 128 + n | `STOPPED` | INT (130), TERM (143) or HUP (129) ended the wait. |

The exit codes of the command and of factory overlap: the command can exit with code 3. Each outcome that factory decides writes one line on stderr. It starts with `error: factory lock run:` and holds one word of the table. This line can come after the wait line or after output of the command, so it is not always the first line. The command shares stderr and can print a line of the same form. The line is a factory outcome only when the command did not print it.

Limits:

- Other OS users on the machine are not covered.
- Any program of the same user can write or remove the lock file and the priority file. The lock keeps heavy runs apart. It does not keep other programs out.
- A KILL of `factory lock run` can leave the process group of its command alive after the lock is free. Then a second run can start.
- Two short windows have no stop handler: after the wait ends and before the command starts, and after the command ends and before the lock is freed. A stop signal in a window ends `factory lock run` at once and leaves the lock file, and the priority file of a `--priority` run. The next waiter removes them, because their holder has ended.
- A command can print a line of the same form as the line of a factory outcome (`error: factory lock run: ...`) on the shared stderr.
- On macOS, the start time comes from `ps` and has 1 second resolution. On Linux, it comes from the process stat record, counts from boot and has 10 ms resolution. The tolerance is 3 seconds.
- Two sessions with a different `XDG_STATE_HOME` use two lock files and can run at the same time.
- The config key `heavy_test` stays in `factory.yaml`, and no command reads it.

### Upgrade a factory

```sh
factory upgrade --dry-run
factory upgrade
```

`upgrade` migrates a node of version 0.1.0 (schema 1) to this version. It uses the values of the old file to write `factory.yaml` (schema 2) and `factory.local.yaml` (schema 1). It renames `lanes` to `workers` and `node.role` to `node.layer`, and it moves the empty list `projects` under `recipe.projects`. It moves `.factory/protocol.md` to `.factory/roles/worker.md` and `.factory/briefs/` to `.factory/orders/`. It updates the template files if they still have the text of version 0.1.0. If you edited the roadmap README, `upgrade` keeps it and prints a warning. It adds `tracker.kind: local`. The entries of `children` in `factory.yaml` stay. If `projects` in `factory.yaml` has entries, `upgrade` stops (exit code 1) and changes no file, because a project of version 0.1.0 sits outside the new folder and has no clone URL. Make the factory again with `factory init`, and give each repo with `--project`.

When `upgrade` writes an existing config from its parsed values, it warns that comments and key order do not stay. It names the full backup folder. A dry run gives the warning without a backup path. A text change that keeps comments and key order gives no warning. A new `factory.local.yaml` gives no such warning.

If both names of a renamed block have a record, the record for the current name stays. `upgrade` gives a warning and names the backup on a real run.

`upgrade` moves the `CLAUDE.md` of the factory folder to `coordinator/CLAUDE.md` when that file holds managed blocks. It makes the folder `coordinator/`, and it keeps your own lines in the file. A `CLAUDE.md` with no managed block stays where it is. If `coordinator/CLAUDE.md` exists already, `upgrade` stops with exit code 1 and changes nothing. Move or remove one of the two files, then run `upgrade` again. `upgrade` makes no check of the place of the factory folder.

`upgrade` uses the package share list between the two markers in the root `.gitignore`. It does not merge the list. Your lines outside the markers stay. If the file has no markers, the list goes above the old lines. If the markers do not form a pair, `upgrade` exits with code 1 and changes nothing.

If you have your own lines inside the markers, `upgrade` moves them below the end marker and keeps them.

When the factory folder holds no `.git`, `upgrade` also makes it a git repo, the config repo, with one commit of the shared files: `.gitignore`, `factory.yaml`, and `setup/` when it exists. If git has no identity, `upgrade` makes the repo and no commit, and it prints a warning. A factory folder that holds a `.git` keeps its repo, and `upgrade` makes no commit there. If a step fails, `upgrade` removes the repo that it made. `upgrade` writes no file in `setup/`. To add setup text, write `setup/coordinator.md` or `setup/roles/worker.md` yourself. The next `factory start` renders it.

`upgrade --dry-run` checks the new text of each file without a write. It also checks for uncommitted edits that would stop the real run. If it finds one, it prints the plan, names the edit, and says "A real run stops here." It names all template files with an uncommitted edit in one message. It uses the same exit code as the real run. This also applies with `--tree`.

`upgrade` also adds the lines `workers/`, `inbox/`, `outbox/`, `reviews/` and `merge/` to the `.gitignore` of the state repo when the file lacks a line. The dry run lists each added line. Every other line of the file stays.

`upgrade` also updates the session settings of the coordinator, and of each recorded work copy or folder whose file holds a hook entry of factory. A folder of yours that fails the check gets one warning, and `upgrade` continues. It adds the hook events that are missing (`Notification` and `PreToolUse`), sets the status line wrapper and sets `idleCompaction` from `session.idle_compaction`. It also removes the `Edit` rules that an older version of factory wrote in the deny list, except in a folder of yours. Your other keys and rules stay. It asks no question and names each file that it changed. A dry run lists the change and writes nothing.

A settings file with no hook entry of factory is skipped and keeps the idle compaction rule of Claude Code. `factory doctor` skips that file for the idle value, too. A write that fails exits with code 1 and names the files that changed. `--json` lists the files in the field `hookSettings`.

If `upgrade` replaces your status line, or an idle value that is not true or false, it first saves the old settings file. The copy is `.factory/backups/<timestamp>-claude-settings-coordinator.json`, or `-claude-settings-worker-<id>.json` for a worker, with mode 600. `upgrade` names the replaced value and the copy. `--json` lists the copies in `hookSettingsBackups`. The two backup fields are present only when the run made such a backup.

Run `factory upgrade`, then `factory reboot` outside the factory session. This writes the idle value and starts all sessions again with their names, hook events and idle value.

If the setting `core.hooksPath` of `.factory/` names the old Git hook folder `.factory/.git/factory-guard/`, `upgrade` removes the setting. The files in that folder stay, and Git does not run them.

The queue rows stay in `.factory/board.json`. No command changes them. When a run changes the state files, `upgrade` prints the open rows, and `--json` has them in `queueRows`. `upgrade` also renames the queue key of that file from `queue` to the queue key of the recipe (`merge` for the software recipe). It changes that key only: the key order, the layout and the text of the items stay. The renamed file is one more file of the one commit of the upgrade, and the upgrade makes no second board commit. A factory with no `board.json`, and a board that has the key of the recipe already, need no rename. The dry run prints this line, with the key of your recipe in place of `<key>`:

```
.factory/board.json: rename the queue key "queue" to "<key>". Your other text stays.
```

A board file that cannot be read stops `upgrade` with exit code 1 and names the file, also in a dry run. `--json` names the action in the field `boardQueueKey`: `rename` (the run changes the key) or `current` (the key is right). The upgrade adds no `tracks` key. An absent key reads as an empty list.

`upgrade` keeps the context limits of an existing node. To use the limits of a new node, set `limits.context_prepare_pct` to 25 and `limits.context_max_pct` to 40 in `factory.yaml`.

`upgrade` renders intact blocks again when the package or settings change their text. It removes the blocks `safety` and `work-rules` of an older version from `coordinator/CLAUDE.md`. If you edited such a block, `upgrade` first saves its text in a block backup.

`upgrade` also updates `.factory/decision-profile/README-format.md` and `.factory/roadmaps/README.md`. It keeps your edits and applies package changes that do not conflict. If changes conflict, your text stays, and `upgrade` shows the new package lines that it skipped. If your file and the new package text both hold a line, and a merge would leave fewer copies than each of them has, `upgrade` keeps your whole file. It lists the package changes as skipped. The list does not name each skipped change, for example the removal of a line that you edited. A real run shows the skipped lines once, and the next run does not show them again. Read the file after a merge. A real update keeps the old file in the full backup. If the update needs to write the file or its version record, an uncommitted edit to that file stops the run. Follow the Git instructions in the error. Then run `upgrade` again. `upgrade` does not merge a file with CRLF line ends. `start` and `doctor` give no update note for either file.

With `--json`, `replaces` has an entry for each file that `upgrade` replaces, merges or keeps. An entry with the action `conflict` also has the list `skipped`. A file that `upgrade` cannot merge, for example a file with CRLF line ends, is only in `warnings`. The list `warnings` holds only messages about these two files. It is absent if it has no message. The line about an absent file is only in the text output.

To take the package text, run `factory upgrade --overwrite profile-format` or `factory upgrade --overwrite roadmaps-readme`. These commands also add an absent file.

For `coordinator`, `manager` and `context`, Factory saves the rendered text as a merge base when it writes the block. Each machine keeps its own bases in `.factory/merge/bases/`. Git ignores this folder. An existing block gets a base only at its next write.

`upgrade` uses the base to combine your edits with the change of the rendered text. It takes the same change at the same place once. Other changes conflict if no unchanged line separates them. The same nonblank line added at different places also causes a conflict. The dry run lists the merge and writes nothing. A real run saves your old block text before it writes the merge.

For a supported version, if the marker hash matches the current rendered text, Factory keeps your edits and the marker. `upgrade` gives no warning for that block. `start` gives no update note, and `doctor` treats the block as current. If the hashes differ, the update note names `factory upgrade`, and `doctor` names `factory upgrade` or the overwrite command. A newer version still stops `upgrade`, even with `--overwrite`.

If the changes conflict, or the base is absent, `upgrade` keeps the edit and prints `Run "factory upgrade --overwrite NAME" to replace it.` That command writes the package text and keeps the old block in a block backup. To keep your own rules, put them in `setup/coordinator.md`. A block under an old name keeps that name until `upgrade` writes the new name.

A factory from an earlier version can hold files in `.factory/merge/packets/` and `.factory/merge/closing/`. No command reads them. `upgrade` names them in one warning and leaves them, and `--json` lists them in `packetFiles`. Copy the text that you need, then delete the files.
`upgrade` puts back the text of an edited setup block from its setup file. It backs up the edit. `doctor` names the setup file. The `worker` and `worker-context` blocks never merge. If `upgrade` keeps an edit there, it warns that no session reads `.factory/roles/worker.md`. Put your worker text in `setup/roles/worker.md`.

`upgrade` adds a block that its file lacks in two cases. The first case is the block `setup` or `setup-worker`, when the setup file holds text. The second case is a block that the factory marker `.factory/node.json` never recorded, when its file is there. Such a block is new in this version of the package. `upgrade` puts a new block before the block `setup` or `setup-worker`, which stays last. A file that has no such block gets the new block at its end. A block that the marker records, but that the file lacks, stays missing. `upgrade` takes it for a block that you removed. It prints a warning that names `factory upgrade --overwrite <block>`, and that command adds the block. `doctor` gives the same warning. For a block of the second case, `doctor` names `factory upgrade`. For a block whose file is not there, `doctor` names `factory upgrade --overwrite <block>`. A marker with no list of blocks counts every block as recorded. A block that the marker records under an old name counts as recorded.

The block versions are `coordinator` 16, `manager` 8, `worker` 12, `context` 5, `worker-context` 5, `setup` 1 and `setup-worker` 1.

The block `coordinator` holds the commands for the workers, the pull requests, the board and the decisions, and a list of the state files. The block `manager` holds the commands for the child nodes and the workers. The block `context` tells the coordinator or manager how to see the context of a worker, how to clear or compact it, and how to compact its own session. The block `worker-context` tells a worker where it finds its percent and its resume file.

When `upgrade` changes the block `coordinator`, it prints one line: the next `start` resumes the earlier coordinator conversation, and the block has a new text. A dry run prints the line only when it lists that change. `start` and `reboot` print a like line when the coordinator resumes. The pointer to the conversation of the coordinator does not change.

To replace an edited block with the rendered text, name it:

```sh
factory upgrade --overwrite coordinator
```

A full backup goes to `.factory/backups/<timestamp>/`. It holds the existing `factory.yaml`, `factory.local.yaml`, root `.gitignore`, and `CLAUDE.md` at the old and new paths. It also holds `.factory/`, including any `.factory/merge/` data, but leaves out `state/`, `locks/` and `backups/` inside `.factory/`. The root `.gitignore` copy keeps the exact old bytes.

`upgrade` keeps the last 5 full backups. After a successful upgrade it removes the older ones. This step removes no folder in `.factory/backups/` whose name is not a timestamp. The other backups have their own limits, as the next paragraph says. If the state write fails, `upgrade` removes no older backup.

When `upgrade` removes old backups of any kind, it names them: `Deleted 2 old backups from .factory/backups: NAME, NAME.` The line shows at most 20 names. With `--json`, `removedBackups` holds their paths. The key is there only if a backup was removed.

Before `upgrade` merges or replaces an edited block, it saves the old text in `.factory/backups/<timestamp>-block-<name>.md`, with mode 600. `upgrade` names the backup file. A file at that path stops the command with exit code 1. `upgrade` keeps the last 10 block backups, the last 10 settings backups of the coordinator and the last 10 settings backups of the workers. It also keeps all copies from the last 10 `state repair --undo` runs. It never removes a backup of the present run.

If `factory.yaml` or `CLAUDE.md` is a link to a file, the backup holds a regular file with the content of the target. If the backup itself fails, `upgrade` removes the backup folder that it made and changes nothing else.

If there are state changes to commit, `upgrade` saves only the checked changes in one state commit. Merge bases and backups stay out of it. An unfinished merge in `.factory` stops the save. Use `git status`, `git diff` and `git diff --cached` in `.factory` to check the files. If only part of the change was put back, do not commit yet. Follow the message and keep the backup. After a successful upgrade, `upgrade` writes the factory folder into the factory list. A problem with that write is a warning. If `upgrade` loses the state lock, it stops and does not update the list.

#### Upgrade the whole tree

Run the dry run first:

```sh
factory upgrade --tree --dry-run
```

The dry run writes nothing. If a node has an older config, the dry run cannot check below it. The result marks that part of the tree as `not reached`.

After you check the result, run `factory upgrade --tree`. Use `--home DIR` to select the start node. The command upgrades each node of the tree on this machine, with each parent before its children, and it puts each one in the factory list. Each node uses its own lock, backup and rollback rules. A fault does not undo changes to other nodes. On the next run, nodes that are already current need no change.

The command asks no question.

Tree mode updates intact template files but does not merge edited templates or role blocks. To check an edited file or block, run `factory upgrade --home <child>`.

`--tree` with `--overwrite` is a usage error with exit code 2.

The text shows one total result and one row per node, with details of backups and Claude settings changes. `--json` prints `factory.upgrade-tree/v1`, with the same tree fields as `doctor --tree`. Each node's `result` holds its upgrade details when available. The exit code is the highest row code. An incomplete walk counts as code 1.

## The factory folder

```
<workspace>/
  web/                      the old folder of the repo. It stays as it was.
  web-factory/              the factory folder. It is a git repo of its own, the config repo.
    factory.yaml            the shared config. You edit it. The repo tracks it.
    factory.local.yaml      your private settings. The repo does not track it.
    .gitignore              the share list: it ignores everything but three paths
    setup/coordinator.md    your text for the coordinator. The repo tracks it.
    setup/roles/worker.md   your text for every worker. The repo tracks it.
    coordinator/CLAUDE.md   the role of the node (managed blocks) and your text. The repo does not track it.
    web/                    the clone of the project web. The repo does not track it.
    work-copies/            the folder for work copies. The repo does not track it. `init` does not make it.
    .factory/               the state. It is its own git repo.
      node.json             the factory marker: the schema version and the versions of the blocks and template files
      roles/worker.md       the worker role (layer 1 and above)
      orders/               assignments
      inbox/                task files from the parent node. The state repo ignores it.
      outbox/report.json    the report file of this node. The state repo ignores it.
      reviews/              the review results, and the inbox and notes of each dismissed worker. The state repo ignores it.
      merge/                the merge bases. The state repo ignores it.
      lessons.md            the lessons of the coordinator. Only the coordinator writes it. The state repo tracks it.
      board.json  waiting.json  decision-log.json
      decision-profile/  roadmaps/
```

The factory folder is the top folder of its own git work tree. A project clone is a git work tree inside it, and the share list ignores it. The factory folder holds no instruction file: the coordinator runs in `coordinator/`. A worker runs in a work copy of a project or in a folder of yours. No such folder is in or above `coordinator/`, so a worker never reads the instructions of the coordinator.

## Words

`factory help words` explains each word. The [glossary](glossary.md) has the full list. In short: a node has a layer and an owner. Layer 1 is the coordinator of the workers. A recipe is the kind of work that a factory does, and a setup is one named way to run it. An assignment is a written task for a worker or a child node. A work copy is a separate copy of a project folder for one worker. The factory list is a file for your user that lists each registered factory and the path of its folder.

## Managed blocks

`init` writes text blocks between markers in `coordinator/CLAUDE.md` and `.factory/roles/worker.md`:

```
<!-- factory:begin NAME vN sha256=HASH -->
...
<!-- factory:end NAME -->
```

The hash lets `factory` find out that a person edited a block. Text outside the markers is yours. `factory` keeps it.

## What factory always does

- Each session starts in the permission mode `auto`. The key `session.permission_mode` has no effect.
- Factory writes a file in `~/.claude` only when you give that folder to a worker with `worker new --in`.
- `factory.local.yaml`, `.factory/` and `coordinator/` stay on your machine. The share list in `.gitignore` names them, and `start` adds a line that is missing. `doctor` fails when git tracks one of them.
- A proxy comes only from your config. `start` clears `ANTHROPIC_BASE_URL` for each session.
- The proxy host receives the API traffic of the sessions. Use only a proxy that you control.
- `factory dismiss` shows what it deletes. It deletes only with `--yes` or after your answer to the list of `--idle`, and the branch stays.
- Factory never deletes, moves or empties a folder of yours that runs a worker. The only file that it writes there is `.claude/settings.local.json`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success. Warnings keep exit code 0. |
| 1 | The command failed, or a check failed. For `start` and `reboot`, also a session that did not come back. |
| 2 | The command line is wrong, or the command finds no factory folder. |
| 3 | Not ready. The tmux session of the factory does not run (the message names `factory start`), or a worker has no pane that runs, or the state of a session is not known, or the hook settings of a worker lack a hook of factory, or a tmux session of the same name belongs to another factory folder, or the folder `coordinator/` is missing. For `start` and `reboot`, also when each session that did not come back waits at a question or a dialog. |

`factory lock run` passes on the exit code of its command, and it uses the codes above in its own way. See "Run a heavy command". `factory pr watch` exits with code 3 for every end of the watch except a pass and an unreadable pull request. See "Watch a pull request". For the `send` answers and exit codes, see [Send text to a session](#send-text-to-a-session).
