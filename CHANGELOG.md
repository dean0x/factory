# Changelog

## [Unreleased]

## [0.13.0] - 2026-12-31

`shutdown` now lists what ends before it stops a session. After a restart, `start` brings the sessions back, and a session that was busy or lost background work goes on by itself. `start` now ends with an error code when a session did not come back. A worker that you stopped stays stopped. After a sudden power loss, Factory can find a conversation again.

**To update**

Install the new version: `npm install --global @dean0x/factory@latest`. This release changes no agent text, so `factory upgrade` is not necessary. Workers that you stopped with 0.12.0 come back one time, at the next `start` that resumes workers or at the next `reboot`. To keep such a worker stopped, run `factory worker stop ID` for it before that. If a script reads the exit code of `start` or `reboot`, see "Changed". `start` and `reboot` can now start model turns. To prevent that, add `--no-continue`.

### Added

- `shutdown` lists what ends before the first stop: the state of each session, its branch, changed files, commits that are on no remote, a draft that was not sent and the background work. `shutdown --dry-run` shows the same list and stops nothing.
- At the end of each turn, Factory counts the background commands, monitors, agents and timed wakeups of a session. It keeps kinds and numbers only. The list of `shutdown` shows these counts. They are from the end of the last full turn, so the list can name work that already ended.
- After a restart, `start` and `reboot` send one line to a session that was in the middle of a turn or lost background work. The line has fixed text, kinds and numbers, and it approves nothing. A session gets at most one line for each last event. `--no-continue` sends no line.
- `start` and `reboot` print one line for each session as its start ends. They keep a record in `.factory/state/recovery-run.json`. `status` names each session of it that is not back, or that you must look at. A run that cannot keep the record prints the same lines and sends no line to a session.
- `start` names each child node that does not run, with the command that starts it.

### Changed

- `factory start` and `factory reboot` no longer start a worker that a person stopped with `worker stop`. They name `factory worker resume ID`. With `--json`, they list these workers in `workers.stopped`.
- Without an attach, `start` now exits with code 1 when a session did not come back or a recorded worker has no usable id. It exits with code 3 when each of these sessions waits at a question or a dialog. This applies to a new session and, for the open sessions of the last recovery, to a session that runs. In a session that runs, a session with a live pane counts when it waits or no event confirms it. Before, `start` exited with code 0.
- `reboot` uses these codes also for the coordinator, outside the session, and for a recorded worker with no usable id. Before, only a worker that did not start again changed the code.
- A second `start` starts the workers of the last recovery that are still not back, when they have no live pane and no stop mark.
- A worker that you make while a `reboot` outside the session runs does not start in that `reboot`. `reboot` names it with `factory worker resume ID` and exits with code 1.
- `start` says that the coordinator has ended also when its pane is gone.
- While another `start` or `reboot` is at work, `reboot` stops nothing and starts nothing, and `start` starts no session and no worker.
- With `--json`, `reboot` adds `coordinatorEnded`, and `start` gives it also for a new session. `coordinatorResumed` is now `true` only when the coordinator is back.
- When a session waits at a dialog that is not the folder question, `worker resume`, `restart` and `refresh` name the dialog. Their exit codes stay. With `--json`, the error of `worker resume` and `restart` then has the code `dialog-wait`.
- Before Factory starts a worker, it reads the panes again. If the worker has a live pane, no second pane starts.
- When a worker of a project waits at a folder question, the help text names the project clone and the factory folder, and so does the output of `worker new`. Before, they named only the factory folder.
- The line that `refresh` gives a session tells it to list its crons first, and to make only the missing ones.
- `dismiss` also removes the stop mark and the background counts of the worker.

### Fixed

- A last-seen line that a power loss left empty, cut or gone no longer loses the conversation. `start`, `reboot` and `worker resume` resume it by the saved session id, when Factory finds that conversation and no other session has the id. That session gets no line.
- `restart` and `refresh` do not resume such a line. They name `factory worker stop ID` and `factory worker resume ID`, which continue the conversation. `restart` stops nothing. `refresh` leaves that worker as it is and restarts the others.
- Factory flushes the worker record and the saved session ids to the disk, so a power loss is less likely to damage them.
- Before `start`, `reboot` or `worker resume` starts a new conversation in place of a saved one, it prints the saved session id that it does not use.

## [0.12.0] - 2026-12-29

Commands now find your factory from the project folder that `init` cloned from. A command that ends or deletes something now names it, and `dismiss` keeps the older commits of a work copy.

**To update**

If you have 0.11.0 or 0.11.1, install the new version: `npm install --global @dean0x/factory@latest`. This release changes no agent text, so `factory upgrade` is not necessary. In a factory session that an earlier version started, `shutdown` can name the empty pane of the workers window, for example `%7 (zsh)`. If you come from an earlier version, follow "To update" in the notes of 0.11.0.

If you use the board mod, also run `claude plugin update factory-board@factory`, and then `/reload-plugins` in the Claude Code session.

### Added

- Before `dismiss` removes a work copy, it gives a name under `refs/factory/kept/` to each older commit that only that work copy names. It shows the names, and `--json` lists them in `keptCommits`. They stay in the clone until you delete them.
- `dismiss` stops for a separate git repo in a folder with tracked files, and names it. It names such a repo in an ignored folder too, but does not stop for it. With `--json`, `ignoredRepos` lists the repos in ignored folders. It also names the patches of an open `git am` that the removal deletes.
- `send` names each typed draft that its keys delete, or may delete, from the input box. With `--json`, `drafts` lists them.
- `shutdown`, and `reboot` outside the factory session, name a coordinator that was busy and the other panes that end with the session. With `--json`, `otherPanes` lists the panes, and `workerStates` and `coordinatorState` give the states before the stop.
- `shutdown`, `reboot`, `restart`, `worker stop` and `dismiss` name a draft that was not sent when they end its session. With `--json`, `drafts` lists the drafts. A warning says when the input box could not be read.
- `upgrade` and `state repair --undo` name the old backups that they delete. With `--json`, `removedBackups` lists them.
- `refresh --result` says when a folder question is answered and the session runs again. It also says when the coordinator was not restarted, and names the command.

### Changed

- A command finds the factory also from the project folder that `init` cloned from. If exactly one factory has a clone of that repo, the command uses it and names it in one line on standard error. If more than one can fit, it stops and names the folders. If none fits, the message names up to three of your factory folders.
- A command in a git hook uses the repo of its current folder, not the repo of the hook. `init` also no longer reads `GIT_DIR` or `GIT_WORK_TREE`.

### Fixed

- When the removal of a work copy fails part way, `dismiss` also names the folders that can lack files, where the other files are, and how to finish.
- For a commit that no branch holds, `dismiss` gives a command that also works during a rebase.
- The version of the board mod is now 0.2.1, so `claude plugin update` installs its changes. The version was 0.2.0 before, also after the mod changed.
- The README of the board mod says how Claude Code 2.1.339 and later install it: at user scope, with no question.
- The board mod shows the error of a failed command, also if a warning comes before it.

## [0.11.1] - 2026-12-28

`factory send --clear` now clears only an idle session. The usage bars include the current window, and the messages for child nodes name the right next command.

**To update**

If you have 0.11.0, install the new version: `npm install --global @dean0x/factory@latest`. This release changes no agent text, so `factory upgrade` is not necessary. If you come from an earlier version, follow "To update" in the notes of 0.11.0.

### Changed

- The bars of the `7d` and `30d` highlights include the current window, and the mark shows it. Before, the mark showed the average of the earlier windows. An incomplete or unknown current total stays out of the bar and gives no mark.
- In the usage panel, the row `Others` holds the use of the models that have no row. It replaces the line `N more models`.
- The Devin line says `no data now` if the meter has an older Devin record, and `no data yet` if it has none. `factory status --usage --json` adds `usedBefore` to each `noPercent` row.

### Fixed

- `send --clear` clears a session only from the idle state, and reads the state again just before the keys. If a turn or background work runs, if a question is open, or if the state is not known, it stops with `NOT SENT` and clears nothing. Two new reasons name background work and an open question.
- `docs/commands.md` and `docs/design.md` name the current versions of the blocks.
- `node add-child` on a folder with no `factory.yaml` says to run `factory init` in the project folder of the child first. For another fault of that file, it names `factory doctor --home DIR`. Before, both said to start the child.
- `node send` to a child that does not answer names `factory node children` for the reason. It does not say to start the child.
- A child with no report file is `unknown` in `node tree` and in the report file of this node. The reason now names the repair: run `factory status` in the folder of the child.
- `start` prints the warnings about a missing project folder, a conversation that does not resume and a proxy before the session starts. Before, a person in a terminal saw them only after they left the session.

## [0.11.0] - 2026-12-28

Watch any live session, send a full task, and wait for checks and merge in one call. Three older commands are gone.

- **Session reports.** `factory watch [ID...]` waits for a new answer, a question, a new idle session or a session end.
- **Tasks and context.** `factory send` takes text from standard input, saves task files, and can clear or compact a session.
- **Merge after checks.** `factory pr merge PR --wait` waits for checks and merges the same head. Use `--repo OWNER/NAME` to merge outside a factory.

**To update**

Upgrade all machines that use the same factory folder or board together.

1. On each machine, install the new version: `npm install --global @dean0x/factory@latest`.
2. In the factory folder, run `factory upgrade` to write the new agent texts. Use `factory upgrade --dry-run` to see the changes first.
3. Save unsent drafts. Run `factory refresh` from a terminal outside the factory session. It restarts the live workers, then the coordinator, at their idle prompts so they get the new texts.

### Removed

| Gone | Use this |
|---|---|
| `factory worker watch`, with `--ready` or `--since` | `factory watch [ID...]`. The watch keeps its own marks. |
| `factory worker reset ID --clear` | `factory send ID --clear "text"` |
| `factory worker reset ID --compact` | `factory send ID --compact` |
| `factory self reset` | `factory send "$TMUX_PANE" --compact` |

Each old command gives exit code 2 and names its replacement in text and in `factory.error/v1` JSON.

### Added

- `watch` checks every 20 seconds for up to 24 hours. With an ID, the first watch reports an idle session at once: `done` with an answer or `ready` without one. If you give no IDs and the caller has no saved marks, watch reports `waits` and saves the other states. With saved marks, a watch without IDs can report a session that ended between calls, even if it only saw it at work. An `ended` report after your own dismiss is normal.
- `watch` does not report its caller or report a stall alone. Use `factory status --json` to check for stalled workers. The watch uses marks to report new questions without repeat reports. `--json` uses `factory.watch/v1`. A report gives exit code 0, the time limit gives 124, and the loss of the parent process gives 3. Wrong use gives 2, and a fault gives 1.
- `send --file -` reads standard input with no time limit. Text from standard input or an argument can be up to 1 MiB. Factory pastes a short plain line. It saves other text in the bound worker inbox or the user state folder. It saves a task file even if no session matches and prints its path on failure. `--file FILE` sends the path of an existing file and does not copy it. `send --json` has `compact` for the compact receipt and `taskFile` for a saved path on failure.
- A plain `send` checks that the same session is still in front before it sends keys.
- `send --compact` can take an optional task. Use `factory send "$TMUX_PANE" --compact` to queue the line in your own pane. A receipt says the keys went to the pane, not that the compact completed. A session with only background work can take `/compact`. `--clear` waits for background work to finish. Do not combine `--clear` and `--compact`.
- Run `pr merge PR --wait` in the background. With `--retry`, allow four hours for the waits, plus time for GitHub calls. Retry starts jobs again only if they got no runner. The wait gives late checks time to start and can continue after a failed read. After `UNREADABLE`, the output gives the command to run again with the same flags. After `HEAD MOVED`, it tells you to check the new head. If GitHub already merged the PR, the command goes to the record step.
- `pr merge --repo OWNER/NAME` uses squash and writes no board record outside a factory. It does the same inside a factory if no project matches or more than one matches. Use `--project ID` to select a match. Inside a factory, an unknown project or one for another repo stops before any GitHub call. A merge request without a project gives `Requested method: squash.` in text and `requestedMethod` in JSON.

### Changed

- `look`, `send` and `watch` use session files for long paths and paths with non-ASCII characters. If no file is available, `watch` reports a change from busy to idle.
- After the session ends, `dismiss` checks the work copy files again. It stops if it finds a changed file. If Git cannot read `HEAD`, the work copy and its record stay.
- `dismiss` gives steps to check and restore deleted tracked files. For edits to files with the Git mark `skip-worktree` or `assume-unchanged`, it gives the command that removes the mark.
- If work copy removal fails part way, `dismiss` names the ignored files that it confirms are gone.
- `dismiss`, `worker stop`, `restart`, `reboot` and `shutdown` say if a stopped session was busy or had an unknown state.
- `look` shows `background` when a session has a background command and no active foreground turn.
- The coordinator and manager texts say that an `ended` report after their own dismiss is normal. The session texts show the current `watch`, `send` and compact forms.

## [0.10.0] - 2026-12-28

Commands now do their job with fewer stops and fewer questions. Four commands and exit code 4 are gone.

- **Fewer stops.** A command stops only when it cannot do its job, or when work that no commit holds would be lost.
- **Fewer questions.** `factory init` asks nothing. `factory dismiss ID --yes` ends a worker also when its work is not pushed or an item is open.
- **The files of a worker stay.** `factory dismiss` moves its inbox, notes and other worker files to a reviews folder. The output names the destination and any files that stay in the worker folder.
- **Shorter texts for the sessions.** The coordinator and worker texts hold only the commands and what they do.

**To update**

Upgrade all machines that use the same factory folder or board together. See "Two versions at the same time" below.

If you come from 0.7.0 or an earlier version, read "Before you update" in the notes of 0.8.0 first.

1. On each machine, install the new version: `npm install --global @dean0x/factory@latest`.
2. In the factory folder, run `factory upgrade --dry-run`. If it names an edit, follow the Git instructions in its message. Run it again until it names none.
3. Run `factory upgrade`. If your board has open queue rows, it prints them. Copy what you need.
4. Save the drafts in the panes. In a terminal window outside the factory session, run `factory refresh`. It restarts the workers and the coordinator when they wait at their prompt.
5. `refresh` does not restart the board pane. To restart that pane too, run `factory reboot`.

### Removed

| Gone | Use this |
|---|---|
| `factory packet apply BLOCK` | `factory upgrade --overwrite BLOCK` takes the new text. The old text goes to a backup. |
| `factory queue` | `factory item rank` sets the order. `factory item move ID --stage STAGE` sets the stage. |
| `factory report`, `--since` | `factory status` writes the report file. `factory node tree` reads the files of the child nodes. |
| `factory worker relay ID --decision D-n` | `factory send ID "Run factory decide read D-n"` |
| `factory dismiss --force` | `factory dismiss ID --yes` |
| Exit code 4 | 1 for an error, 2 for a wrong use, 3 when something is not ready. A script that reads code 4 must change. |

- `init --yes` and `upgrade --yes` still work and have no effect.
- JSON errors have the kind `failure`, `usage` or `not-ready`.
- `pr merge --json` has no `lookup` result.
- These JSON keys are gone: `queue` in `board`, `packets` and `droppedShareLines` in `upgrade`, `mark` in `shutdown`, `event` and `stop` in `pr merge`, `steps` in `node send`, and `force`, `pushed` and `needsConsent` in `dismiss`.

### Changed

**Make and find a factory**

- `init` needs no terminal window. It makes the proposed folder and prints what it made. With no owner name from the flag or from Git, it takes your login name and says how to change it.
- A folder with a `factory.yaml` is enough to run a command there. The nearest `factory.yaml` counts.
- `init` needs Git 2.28 or later.
- Factory works with links in the factory folder and in the paths that you give.
- The config takes one plain agent name. Use letters, digits, `-` and `_`. Start the name with a letter, digit or `_`. Config texts have no length limits. It takes at most 100 projects.
- `doctor` has fewer rows: 19 checks.

**Workers and sessions**

- `worker new --in` also takes your home folder, a link and a relative path.
- A worker and a child node can have the same id. A child node can be on each layer from 1.
- `dismiss ID --yes` ends the session in each state. A changed or untracked file stops the free. So does a detached HEAD that no branch holds. The command does not show older loose commits. After a fault, a second run does the steps that are left.
- `worker stop` and `shutdown` also stop a worker whose state is not known. In `worker stop --json`, `state` can be `null`.
- `restart` and `reboot` check the settings, the folder and the proxy after the stop. If a worker does not start again, the error names the command that starts it.
- `refresh` names and skips a worker or coordinator whose state is not known. The other sessions can restart. A skip gives exit code 1. In `refresh --dry-run --json`, each `rows[].resume` is `missing` or `owned`.
- `look` shows the pane text as it is.
- The status line shows a context percent over 100.
- `lock run` has no time limits. It waits for its turn, and it ends when its command ends.

**Board, merge and nodes**

- Titles, notes, names, doc links and field values can have any length. `values` and `required` of a field are help text.
- `check` and `pr merge` do not stop for the board. With no item for the pull request, the merge goes on and the output says that no item changed.
- `check` uses the merge state from GitHub. It does not compare the head with the base branch. Set a branch rule on GitHub to require an up-to-date branch.
- If the merge is done and the board record is missing, `pr merge` exits with code 1. Run the same command again to add the record.
- Your own Git hooks run for a commit in the state folder.
- `node send` has no limit on the inbox of the child.
- `upgrade` of a factory from 0.1.0 keeps its child nodes.
- `doctor --tree` and `upgrade --tree` take each folder one time. A folder that comes again gives a row and exit code 1. A row that was `refused` is `fail`.

### Fixed

- A late hook of a dismissed worker does not make its folder again.
- A hook with no `FACTORY_HOME` reads no input and gives no output.
- `worker new` keeps all existing bytes in `info/exclude`.
- `status` writes the full report and warns if the parent node cannot read a report of that size.
- `upgrade` keeps the record for the current name of a block if both names have records. It warns and names the backup.
- Factory applies its settings change to the latest text it reads. After three changes to the file, it uses the latest text and gives a warning.
- A work copy settings link with a target in the work copy uses that file. With no such target, Factory leaves the link as it is. The worker starts without Factory hooks, and the output names the remedy. `upgrade` skips the file.
- Your own lines between the share list markers in `.gitignore` move below the list.
- `dismiss` gives the settings back in a folder that became a link.
- On failure, `init` keeps and names a new clone if it cannot confirm that the clone did not change. It also keeps one if a remote tag points to a commit on no remote branch.

### Two versions at the same time

A machine with 0.9.0 can fail to read what 0.10.0 writes in the same folder:

- It does not read a board or a config with a value over its old limits, for example a track name with more than 60 characters. It does not read a config with a `session.agent` value other than `claude`.
- It shows a child node with more than 500 items in progress or more than 500 open requests as `unknown`.
- It does not read a last-seen line with a context percent over 100.

### Known limits

- Queue rows stay in `.factory/board.json`, but no command shows or changes them. The groups, the notes and the release groups of the rows have no replacement.
- `dismiss ID --yes` ends a busy session at once.
- A command that hangs in `lock run` holds the turn until you end it.
- A session that runs keeps its old text until `factory refresh`.
- `worker new --in ~` writes the hook settings of Factory in your own Claude Code folder. The last `dismiss` takes them out.
- If `.factory/workers` is a link, `dismiss` deletes the worker record in the linked folder. If a work copy is a link to a work tree of the clone, Git can remove the linked work tree.
- With synchronized panes in tmux, the text of `send` goes to each pane.
- `send --clear` limits the number of checks, not the total time. If the command ends before the last line, run `factory look ID` before you send again.

### Go back to 0.9.0

1. With 0.10.0, make each value on the board and in the config shorter if it is over the old limits. Set `session.agent` to `claude`. Dismiss each worker that runs in your home folder.
2. Move `coordinator/CLAUDE.md` and `.factory/roles/worker.md` to a safe place outside the factory folder. Then commit the move of the worker file: `git -C .factory commit -m "Move the worker file" -- roles/worker.md`.
3. Install 0.9.0: `npm install --global @dean0x/factory@0.9.0`.
4. In the factory folder, run `factory upgrade --overwrite coordinator --overwrite context --overwrite setup --overwrite worker --overwrite worker-context --overwrite setup-worker`. This makes the two files again.
5. If you wrote text outside the managed blocks of a moved file, copy only that text into the new file.
6. In a terminal window outside the factory session, run `factory reboot`.

## [0.9.0] - 2026-12-26

You can now start a worker in a folder that you already have, and save short notes that a session reads after a clear or a compact.

- **Work in your own folder.** `factory worker new ID --in FOLDER` starts a worker there, with no work copy and no branch.
- **Your folder stays.** `factory dismiss` ends such a worker. It never deletes, moves or empties the folder.
- **Notes for later.** `factory note` saves a short note. A session can read its last notes after a clear or a compact.

**To update**

If you come from 0.7.0 or an earlier version, read "Before you update" in the notes of 0.8.0 first.

1. Install the new version: `npm install --global @dean0x/factory@latest`.
2. In the factory folder, run `factory upgrade --dry-run`. If it names an edit, follow the Git instructions in its message. Run it again until it names none.
3. Run `factory upgrade`.
4. In a terminal window outside the factory session, run `factory reboot`. If it names a pane, answer the question in that pane.

### Added

- `factory worker new ID --in FOLDER` starts a worker in a folder that exists. The folder needs no git repo. Factory writes only `.claude/settings.local.json` there.
- Before the first write, Factory saves the old settings file in `.factory/backups/`. The last `dismiss` of the folder writes the old bytes back. If there was no file, it removes its own file, and `.claude` if Factory made it and it is empty.
- If you changed the settings file later, the last `dismiss` removes only the entries of Factory. Your replaced values come back, and your later values stay.
- `worker new --in` refuses a folder that holds the settings folder of Claude Code, and also your home folder and a folder inside a Factory folder (exit code 4). A project clone is allowed. The README lists each case.
- Lists show `-` as the project of such a worker. The JSON of `worker list`, `status` and `board` gives `project: null` and the key `folder`.
- For such a worker, use `factory send ID --clear "TEXT"`. `factory worker reset` is only for a worker with a work copy.
- `factory note` saves a short note or shows the last ten notes of the session. `factory upgrade` adds the ignore rule for coordinator notes.
- The coordinator and worker texts tell a session to run `factory note` after a clear or a compact.

### Fixed

- `upgrade` and `upgrade --dry-run` name all uncommitted template files in one message, not only the first.
- The sessions of the coordinator and the workers start in the correct folder if its path has a `#`. A path with `##[` stops `start` and `worker new --in` with exit code 4.
- After `start` makes the factory session, and after each start of a worker, Factory checks the folder of the new session. If the session is in another folder, Factory ends it and returns exit code 4.

### Known limits

- The board shows no token use for an item of a worker with a folder.
- `factory pr merge` does not find such an item by its branch. Merge on GitHub, then run `factory item record ID --ref PR --project PROJECT`.
- For a folder path with non-ASCII characters or more than 200 characters, `look` shows `-` for age and context size. `send` cannot confirm that text arrived there.
- The folder check knows another Factory folder only if the factory list holds it.
- Workers of two Factory folders in one folder do not know about each other.
- If the permissions of the folder or its settings file stop Factory from a read, `dismiss` does not end a live pane. End the pane first, then run `dismiss` again.
- If two workers use one folder and a worker record changes or cannot be saved during `upgrade`, the settings file of the folder stays as it is, with a warning. The next start of a worker there or the next `upgrade` writes it.

### Go back to 0.8.1

Version 0.8.1 does not accept the record of a worker with a folder, or the new texts for the sessions. Do these steps in order.

1. With 0.9.0, run `factory dismiss ID --yes` for each worker with a folder. The last `dismiss` of a folder also takes Factory out of its settings file.
2. Move `coordinator/CLAUDE.md` and `.factory/roles/worker.md` to a safe place outside the factory folder. Then commit the move of the worker file: `git -C .factory commit -m "Move the worker file" -- roles/worker.md`.
3. Install 0.8.1: `npm install --global @dean0x/factory@0.8.1`.
4. In the factory folder, run `factory upgrade --overwrite coordinator --overwrite context --overwrite setup --overwrite worker --overwrite worker-context --overwrite setup-worker`. This makes the two files again.
5. If you wrote text outside the managed blocks of a moved file, copy only that text into the new file.
6. In a terminal window outside the factory session, run `factory reboot`.

If you do not do step 1, 0.8.1 cannot dismiss or start these workers, and its `reboot` ends their panes. Your folder and your files stay, but the hooks and the status line of Factory stay in the settings file. To remove them, install 0.9.0 again and run `factory dismiss ID --yes`.

If you do not do steps 2 to 5, `factory upgrade` of 0.8.1 stops with exit code 1. The texts then tell the sessions to run `factory note`, which 0.8.1 does not have.

## [0.8.1] - 2026-12-26

Factory now starts a session again, also if that session never got a prompt. It tells you which session waits for your answer after a restart, and what would stop an update before you start it.

- **Sessions start again without a repair by hand.** If a session never got a prompt, `factory start` and `factory reboot` give it a new conversation. Before, that session ended at each start.
- **Find the session that waits.** If Claude Code asks a question about a folder, `factory start` and `factory reboot` name the session and its pane. `factory look` shows it as waiting.
- **Know before you update.** `factory upgrade --dry-run` names an edit that you did not commit and that would stop the real run.

**To update**

If you come from 0.7.0 or an earlier version, read "Before you update" in the notes of 0.8.0 first.

1. Install the new version: `npm install --global @dean0x/factory@latest`.
2. In the factory folder, run `factory upgrade --dry-run`. If it names an edit, follow the Git instructions in its message. Run it again until it names none.
3. Run `factory upgrade`.
4. In a terminal window outside the factory session, run `factory reboot`. If it names a pane, answer the question in that pane.

### Changed

- `upgrade --dry-run` returns the same exit code as the real run if an uncommitted edit would stop that run. Before, it returned 0. This also applies with `--tree`.
- `reboot` also returns 3, not 1, if each worker that it could not confirm waits at the question about an added folder.
- A folder question of the coordinator gives a warning in `start` and `reboot`. It does not change the exit code.
- The JSON output shows a new conversation. `start --json` and `reboot --json` list the workers in `workers.started`. `restart --json` gives `sessionId` as `null`. `refresh --result --json` gives the status `started`.

### Fixed

- `start`, `restart`, `reboot`, `refresh` and `worker resume` start a new conversation if the last session never got a prompt. Before, the session ended at each start. One line tells you, and the new session id is saved.
- If these commands do not find or cannot read a conversation that had a prompt, they keep its id and try to resume it. One line names the cause and the file to delete for a new conversation.
- `start` and `reboot` also find the question about an added folder and the question "Trust this repository?".
- `look` shows a coordinator or a worker that waits at a folder question, also before Claude Code lists the session.
- The help for a folder question does not quote the answer of Claude Code, because the words change between versions.

### Known limits

- Factory does not answer a folder question. The session waits until you answer in its pane.
- `factory worker list` shows a worker that waits at this question as `unknown`. Use `factory look` to see the question.

## [0.8.0] - 2026-12-26

Factory now shows your sessions at a glance, gives text to a session, and has far fewer stops.

- **Sessions at a glance.** `factory look` shows your live Claude Code sessions with their state, context size and last answers.
- **Text to a session.** `factory send` gives text to a live session and reports if it arrived. It can also clear the session first.
- **Far fewer stops.** The guards, the approval modes and the owner records are gone. Each command does its work for a person and for an agent, in a terminal window and in a session.
- **More on the board.** Items can hold issue references, parents, results and links. Epics are optional records. You can correct an open request.

**Before you update**

- An agent can merge a pull request and make a release. If you want a stop there, set branch rules on GitHub.
- Factory does not look for keys and tokens in your files.
- Factory does not check the Claude Code settings of a project. Read them before you add a project that is not yours.
- A factory that this version makes does not open with 0.7.0. To go back to 0.7.0, do the steps in "Return to 0.7.0".

**To update**

1. Install the new version: `npm install --global @dean0x/factory@latest`.
2. If you edited `.factory/decision-profile/README-format.md` or `.factory/roadmaps/README.md`, commit that edit in `.factory`.
3. In the factory folder, run `factory upgrade --dry-run` and then `factory upgrade`.
4. In a terminal window outside the factory session, run `factory reboot`.
5. Look at the pane of the coordinator and of each worker. If Claude Code asks about a folder there, answer the question. See "Known limits".

Your board, requests, decisions, workers and setup text stay.

### Added

- Local items can hold issue references, parent IDs and results. Item lists can filter by track, epic and parent.
- `item update` can set state, stage and other fields in one commit. Use `--clear` to remove an optional value. `item add` can choose a state and ID. An add without `--id` creates a new item each time.
- `epic add`, `epic update`, `epic list` and `epic remove` manage optional epic records. Each `epic add --title` creates a new record. Use `epic add --from-label` to move items with an exact label to one record.
- `item doc` can add an HTTPS address or a file from a named local doc folder. Use `--remove` to remove a link by exact text. Linked files can hold up to 10 MiB. The board file limit stays at 1 MiB.
- The Limits box shows Devin use with tokenmeter 0.15.0 or newer, for example `Devin 30d prompts: 12 (gives no percent)`. The usage JSON adds `noPercent`.
- `track update` renames a track. `track remove` removes a track with no open items. `queue remove` removes a row by name.
- `state repair` lists uncommitted board files. `state repair --undo` saves private copies and restores those files from the last commit.
- `request update` corrects an open request without a new ID. `request rank` changes its place. Information requests can have no options.
- Requests accept factory paths, named folder docs and HTTPS links. `request doc --remove` removes an exact link. Fields can use `target: request` or the one-line kind `text`.
- Request rows in `request list --json` and `board --json` include `changedAt`. Give it to `request close --since TIME` to stop the close if the request changed after that time.
- `look` shows live Claude Code sessions, their state, context size and last answers. Some words can show as `<key>`.
- `send` gives text to a live session and reports if it arrived. Use `--clear` to clear the session first or `--file` to send a file path. If Factory cannot confirm the clear, it says that the text was not sent. It refuses an ID that is both a session name and the ID of a worker in another pane.
- `pr watch --retry` starts a job again if GitHub confirms that it got no runner. It reports how many rerun attempts GitHub did not confirm.

### Removed

- The command `factory guard` is gone, with every guard and its setting.
- `init` asks no question about guards and approval points. The flag `--approval` is gone.
- `request close --relayed`, `dismiss --closed`, `dismiss --ask-owner` and `item move --since` are gone.
- The keys `guards`, `shared_guards`, `approval` and `owner.prefix` have no effect. They stay in your files, and `start`, `doctor` and `upgrade` name them in one line. You can delete them.
- The text for the coordinator and the workers is much shorter. It tells an agent how the commands work. The blocks `safety` and `work-rules` are gone. `upgrade` takes them out of `coordinator/CLAUDE.md`. If you edited one, its text goes to `.factory/backups/` first.
- The state repo `.factory` has no Git hook. `upgrade` removes the setting of the old hook, so you can commit there by hand.
- `doctor` has no checks `secrets`, `permission-mode`, `delegations`, `guards`, `instruction-files` and `state-guard`.
- No command reads or deletes the old files `guard-records.json`, `owner-records.json`, `owner-decisions.json` and `setup-acceptances.json`.

### Changed

**Start and setup**

- `start`, `worker new` and the other launches write the hook settings of Claude Code with no question, and show each change. Your other settings stay. If you had another status line, its old value goes to `.factory/backups/`. The flag `--yes` has no effect on `start` and `worker new`.
- `start` and `upgrade` remove the "do not edit" entries that Factory added to these settings.
- You do not accept the setup text any more. `start` puts the text of `setup/` in place at each run. If you empty or delete a setup file, its block goes out too, but a block that you edited stays with a notice.
- `start` repairs the Factory lines in `.gitignore`. If Git tracks a private file, you get a warning, and the start goes on.
- A proxy that does not answer gives a warning, and the session starts without it. To stop there, set `on_fail: stop`. **A local file from an earlier version can hold `on_fail: stop` already.** Change it to `direct` if you want the new default.
- Factory uses the status line command and the proxy only from your own local file.
- If `disableAllHooks` is true in the settings of a work copy, the worker starts with no role text, and one line says so. Its state is `unknown`: no command ends its session or types into it.
- An event from before the program in the pane started does not count. `status` shows `unknown` for that worker, and `worker stop`, `restart`, `shutdown`, `reboot` and `dismiss` do not end its session.
- `init` adds a factory folder that you cloned or moved, and shows its findings as warnings. `init --yes` and `upgrade --yes` also work in a factory session.

**Workers and child factories**

- `dismiss ID --yes` works for each caller. It asks one question if work is not pushed or an item is open. `--force` answers it. Changed files always stop it: commit them, or delete them yourself. The branch always stays.
- `worker stop`, `worker reset`, `worker summon`, `worker watch`, `self reset` and `refresh` work for each caller. A worker reset still waits for an idle session. Neither reset types a line at a different input prompt.
- `worker relay` shows a worker the closed request that it must read. It types nothing at a different input prompt.
- A task file for `worker new` and `node send` can be in any folder, except your `.claude` folder.
- `node send` works for each caller and also for a child whose inbox Git does not ignore.

**Answers and requests**

- `decide ID OPTION` records an answer in any session and asks no question. `--made-by NAME` stores the name that you give in the row key `given_by`. With no name, the row has no such key, and the output says `not stated`.
- `request close ID --decision TEXT` and `request log` also take `--made-by NAME`, with any name of one line.
- `decide read` shows each closed request, also a row of an earlier version.

**Items and pull requests**

- `pr merge PR` shows the state of the pull request in one or two lines, for example `2 checks failed`, and then merges the head that it showed. GitHub can still refuse the merge. `--head` is optional now. `--admin` asks GitHub to skip the branch rules.
- `item move` and `item update` set each state and each stage. `item update` can also set, change and clear the worker. `item record` needs a merged pull request, and no approval.
- `item doc` takes a path with a part that starts with a dot. A request does not.
- With a hosted tracker, the board commands use the local board files, and `doctor` gives a warning.

**Saves and updates**

- Your own changes in `.factory` do not stop a board command. If a board command also commits an earlier change of yours, it prints one warning.
- A board command that finds its change on disk already, but in no commit, commits it.
- If `decide` or `request close` stops between two files, the request stays in a file. The next command for it names `state repair --undo`.
- `upgrade` brings new text for `.factory/decision-profile/README-format.md` and `.factory/roadmaps/README.md`. Your own edits stay. If you and the package changed the same lines, your text wins, and the list shows the package lines that were skipped.
- An edit in one of these two files that you did not commit stops `upgrade` with exit 1. The message names the file and the Git command.
- If an `upgrade` stops before its commit, a later `upgrade` commits its files, also after more than one stop.
- `dismiss --idle` ends nothing if a picked worker has ignored files that the table did not count.
- `packet apply` works in a session. With no terminal window, give `--yes`. An open update packet of an earlier version is stale. Run `factory upgrade` to make it again.

**Board data**

- Item JSON adds `issues`, `result` and `unreadable`. List rows also add `docs`. `item record --json` keeps its form.
- `item record` adds the result on a changed record when the item has no stored result.
- For example, the new data can add about 0.2 to 0.3 KB for a usual closed item, about 5 KB for an item with full lists, or about 20 KB for 100 epics.
- Requests allow 12 fields, 10 docs and 500 characters per field value, option text or option reason. An add, update or new link caps an entry at 48 KiB of board JSON.
- `--decision` accepts 2,000 characters and 40 lines. `decide read` shows the full text.
- A full request with plain ASCII text adds about 21 KB to the log if `decide` records the answer. The 1 MiB log can hold 49 such rows. Most rows are smaller.
- Rename a factory file such as `guide:plan.md` before you add a new request link. Old links stay valid.
- If a request lacks a newly required field, give it with `--field` at the next update.

**For scripts**

- Exit 4 is less common. Tracked private files, ignore rules and a folder with no Git repo give a warning. A wrong child id, a fault in a setup file and a reserved Git filter name are exit 1. A command that needs a yes and has no terminal window is exit 2.
- `init`: the keys `approval` and `accepted` are gone.
- `start`: a session that runs already gives no key `workers`.
- `upgrade`: the keys `stateGuard`, `stateGuardAffectedPaths` and `stateGuardBackup` are gone. A row can have the action `remove` for a setup block.
- `dismiss`: the keys `closed`, `askOwner` and `decision` are gone. Each worker has `branch`, `head`, `openItems` and `needsConsent`, and the document has `force`.
- `decide`: `given_by` and `at` are new, and `outcome` is gone.
- `decide read`: `state`, `title`, `question`, `options`, `given_by` and `decision` tell you the answer. The keys `proof`, `reason`, `node`, `root` and `decider` are gone.
- `request close` and `request log`: `given_by` replaces `decider` and `relayed`.
- `pr merge` and its event file: the keys `proof`, `request` and `decider` are gone. The output of `pr merge` also has no keys `offLines` and `callFailed`. Its key `state` is new and holds the state lines, and `error` is there only if the merge call failed. The key `recordError` gives the cause of `MERGED NOT RECORDED`. `check` has no key `offGuards`, and `worker relay` has no key `option`.
- `packet apply`: `checks.ran` has no value `state-changes`, and `checks` has no key `off`.

### Fixed

- The token totals no longer show `?` when tokenmeter also reports Devin use. The limits no longer show `?` when it reports eight providers.
- The message for a doc link to `factory.local.yaml` shows its full reason.
- `worker relay` submits its line with current Claude Code versions.
- `worker reset`, `self reset` and `worker relay` also type nothing at a dialog with long or wrapped choices.
- With Git 2.55 or newer, a save in `.factory` runs no hook that a Git config file names.

### Known limits

- `upgrade --dry-run` does not tell you about an edit in the two template files that you did not commit. So the real run can stop after a dry run that passed.
- After `reboot` or `start`, Claude Code can ask again if it may use a folder of the factory. The session waits until you answer in its pane. For a worker, the command says `resume not confirmed` and does not name the question. `reboot` then ends with exit 1. For the coordinator, there is no message.
- `factory worker list` shows a worker that waits at this question as `unknown`. `factory look` does not show a session that waits there. Answer `Yes, add it`, and the earlier conversation continues.

### Return to 0.7.0

A read or a command that makes no change keeps the old board bytes. Upgrade needs no board conversion. Version 0.7.0 refuses `epics` in the board file, fields of kind `item` or `text` or with target `request` in the shared config, and `doc_folders` in the local config. Do these steps in order. Use the current version for steps 1 to 6.

1. First write down the epic labels, because they do not come back. This includes each text label that `epic add --from-label` moved to a record. Use `factory epic list` to see the records. Then, for each open or closed item that names an epic record, run `factory item update ID --clear epic`. Use `factory item list --all --json` to find the items.
2. Run `factory epic remove ID` for each record. The last removal deletes the `epics` key. If the file has a manually added empty `epics` list, delete that key.
3. Run `factory request close ID` without an answer for each open request with `changed_at`, a web link, a folder doc or no option. Also close each request over the older limits: six fields, five docs or 200 characters per field value, option text or option reason. To answer a request instead, use the current `factory decide`.
4. Remove each field of kind `item` or `text` and each field with target `request` from the `board` block of `factory.yaml`.
5. Remove `doc_folders` from `factory.local.yaml`. If `owner` has no `prefix` there, add one line of text that holds `{owner}`, for example `prefix: "[From {owner}]"`.
6. Move `coordinator/CLAUDE.md` and `.factory/roles/worker.md` to a safe place outside the factory. This keeps any text you wrote outside the managed blocks. Then commit the move of the worker file: `git -C .factory commit -m "Move the worker file" -- roles/worker.md`.
7. Switch the owner's terminal and all sessions to version 0.7.0 together. From the factory folder, in a terminal window, run `factory upgrade --overwrite coordinator --overwrite safety --overwrite work-rules --overwrite context --overwrite setup --overwrite worker --overwrite worker-context --overwrite setup-worker`. Answer yes to each question about the settings of Claude Code. If you changed a file in `setup/`, version 0.7.0 also shows that file and asks you to accept it. This restores the state hook and makes the two files again.
8. Copy only your text from outside the managed blocks in each saved file. Paste it outside the blocks in the new file.

Version 0.7.0 warns that `.factory/decision-profile/README-format.md` and `.factory/roadmaps/README.md` have a record for version 2. The two files stay as they are, and the warning stops no command.

Version 0.7.0 ignores `issues` and `result` and hides web links. It treats a folder doc as a factory path to a missing file unless a file has that exact name. It ignores `given_by`. It does not count an answer of the current version as an owner answer, so ask again for each approval that it needs.

Version 0.7.0 keeps parent values in the board file but does not show them. Closed requests do not reopen. A plain close does not save the request text or docs in the log. Epic records and epic values do not come back. A text label that `epic add --from-label` moved to a record does not come back either, so write the labels down before step 1.

## [0.7.0] - 2026-12-23

`factory upgrade` now also brings new package text for the decision profile format and the roadmaps README. Your own edits stay. If you and the package changed the same lines, your text wins, and the list shows the new package lines that were skipped.

The two files are `.factory/decision-profile/README-format.md` and `.factory/roadmaps/README.md`. Their package text is the same in versions 0.2.0 to 0.7.0, so a factory that you made with one of these versions gets no new text from this update. If an older factory still has an older text that you did not edit, `upgrade` replaces it. The merge starts when a later version changes a text.

After the package update, run `factory upgrade --dry-run` and then `factory upgrade` in the factory folder. If you changed a file in `setup/`, the dry run stops. Run `factory upgrade` in a terminal window to accept that text.

### Added

- `upgrade` replaces a file that you did not edit. If you edited it, `upgrade` adds the package changes that do not touch your lines. Read the file after a merge. The full backup in `.factory/backups/` keeps the old file. (#135)
- **Exception: the whole file stays when a merge would drop a line that is in your file and in the new package text.** This can occur when the package only moves a line. Then no package change goes into that file, and the list shows the changes as skipped. (#135)
- `factory upgrade --overwrite profile-format` and `factory upgrade --overwrite roadmaps-readme` write the package text. The backup keeps your old file. The commands also add an absent file. (#135)
- `upgrade --tree` updates the files that you did not edit, in the start node and in its children. It keeps an edited file and shows the command that checks for a merge. (#135)
- In the JSON output of `upgrade`, an entry of `replaces` can have the action `merge` or `conflict`. An entry with `conflict` has the list `skipped`. The new list `warnings` holds only messages about these two files. It is absent if it has no message. The line about an absent file is only in the text output. (#135)

### Changed

- If one of the two files has an edit that you did not commit, and `upgrade` must update that file or its version, the command stops and changes no file of the factory. What to do: follow the Git instructions in the message, then run `upgrade` again. (#135)
- If `factory init` repairs a damaged or missing `.factory/node.json` of a new factory, it now makes one commit. (#135)

### Known limits

- A real `upgrade` shows the skipped lines once. The next run does not show them again. To take the package text later, use `--overwrite`.
- The list does not name each skipped change. Examples are a package change that removes a line that you edited, moves a line next to your edit, or adds only a blank line there. Your text stays, and the action is `merge`.
- A skipped line can show more times than the number of copies that your file lacks.
- `upgrade --dry-run` does not check for an edit that you did not commit, so the real run can stop after a dry run that passed.
- If the package removes a line that you did not change, the line goes out of your file. The backup keeps it.
- If you moved a line and the package later removes it, the line stays, and the list does not name it.
- A merge does not check the meaning of the text.
- `upgrade` does not merge a file with CRLF line ends. It names the file and the `--overwrite` command.
- `start` and `doctor` do not tell you about new text for these files.
- After `init` repairs `.factory/node.json`, a later `upgrade` can add a package line again that you removed. The backup keeps your file.

## [0.6.0] - 2026-12-23

A factory command now saves only the text that it checked. Your own edits stay, also when you edit or commit during a command (see "Known limits" for one rare case). If the first `factory init` fails, it keeps the files in the new state folder, and you can run it again.

After the package update, run `factory upgrade --dry-run` and then `factory upgrade` in the factory folder. If you changed a file in `setup/`, the dry run stops. Run `factory upgrade` in a terminal window to accept that text.

### Breaking changes

A stop leaves your files as they are. The message tells you what to do.

- **A failed first `init` keeps the state folder.** Before, `init` removed that folder and its files. Now it moves the folder to `.factory.kept-<n>/state` in the factory folder and names the new path. What to do: correct the cause, then run `factory init` again. Copy your own text from the kept folder, then remove that folder when you do not need it. If `init` cannot move the folder, follow the message before the next run. (#131)
- **With `git-safety` off, a factory commit does not include your staged changes in other files.** They stay staged. If the command changes a file that you edited before, the commit also holds your edit that is on disk, and your old staged version stays staged. What to do: run `git -C .factory diff --cached`. If it shows only your changes, commit them with `git -C .factory commit`. If it takes back a change of factory, run `git -C .factory restore --staged <file>`. This removes the old staged version, and the file on disk does not change. With the guard on, staged changes stop the save, as before. (#131)
- **A Git filter on a state file or an unfinished merge stops a save, also with `git-safety` off.** What to do: remove the filter attribute from the files that the message names, or finish the merge. Then run the command again. (#131)
- **A save stops if Git tracks a state file under another letter case**, for example `Board.json`. What to do: run the Git command from the message, commit the change, then run the command again. (#131)
- **A save stops if an index mark hides the edits of a file that it changes.** The marks are `assume-unchanged` and `skip-worktree`. What to do: run the `git update-index` command from the message, check the file, then run the command again. (#131)
- **A save stops in a state folder that Git itself refuses.** The message gives the error of Git. What to do: run `git -C .factory status`, correct the cause, then run the command again. (#131)

### Changed

- If you edit a file during a save, the edit stays on disk and out of the factory commit. The command warns if it finds such an edit. (#131)
- If you commit during a save, your commit stays. If it already holds the checked changes, the save is complete. (#131)
- If a save fails, factory puts back only the files that still hold its own text. If only part of the change goes back, the message lists the files that went back and the files that stay. Do not commit or repeat the command until you compare them. If all new files stay, commit them to complete the change. Run the command again only if you do not keep the change. If `start` or `init` stopped before its other steps, run it again after the commit. For `packet apply`, a commit of `node.json` alone is not always enough, so follow the message. (#131)
- If a Git lock file stops a save, the message names the file. Wait for Git to finish. If no Git process runs, remove the file, then run the command again. (#131)
- `packet apply` stops with exit code 1 if you edit the reviewed block during the command. The packet stays open. An edit in another part of the file gives only a warning. (#131)
- `start`, `shutdown` and `reboot` warn and go on if they cannot save the mark of the active machine. (#131)
- Factory commands always use the repository of their own folder. (#131)
- Factory can save in a state repo with no commit or with a detached HEAD. State saves use no commit template and no commit signature. (#131)
- After a failed `upgrade`, the new shared config can stay on disk. The command then tries to update the factory list, but it still reports a failure. (#131)

### Known limits

- If the process stops during a save, state files can stay changed or staged with no commit. No command repairs this, and `doctor` does not show it. With `git-safety` on, the next save of the same file stops and names it. Run `git -C .factory status` to see the files. `upgrade`, `decide` and `packet apply` can be incomplete even if Git shows no change.
- Factory compares a file just before it writes the file. An edit between these two steps can still be lost.
- After a failed save, only part of the change can go back. Use the lists in the message to make the files agree. Git can later remove a commit that no branch holds, so do this soon. With `git-safety` off, the old commit can lack an earlier edit of yours. A backup can hold that edit.
- With `core.ignoreStat=true` in the Git config, Git sets an index mark after each save, so the next save of the same file stops. Run `git -C .factory config core.ignoreStat false`, then the command from the message.
- A state file with CRLF line ends and a Git line-end rule can show as changed after a save.
- If `upgrade` loses the state lock, it does not update the factory list. If the new config stays on disk, the next `upgrade` can print `Nothing to upgrade.` although the state commit is missing. Use `git -C .factory status` to check.
- Factory does not remove the `.factory.kept-<n>` folders, and `doctor` does not list them.

## [0.5.0] - 2026-12-22

You can now change the text that factory puts into `coordinator/CLAUDE.md`, and you still get the updates of the package. `factory upgrade` combines your change and the package change. If both change the same lines, factory keeps your text, and you decide on the new text with `factory packet apply`.

How to use it

1. Edit the text of the `coordinator`, `manager`, `work-rules` or `context` block in `coordinator/CLAUDE.md`. Do not change the two marker lines. Do not edit the `safety` block. Write your setup text in `setup/coordinator.md`, because `upgrade` renders the `setup` block from that file.
2. After a package update, run `factory upgrade --dry-run` to see the result, then run `factory upgrade`. If you changed a file in `setup/`, the dry run stops. Run `factory upgrade` in a terminal window to accept that text.
3. If `upgrade` names a merge packet, write the new block text in the draft file that the packet names. A session can write the draft for you.
4. Run `factory packet apply <block>` in a terminal window outside a factory session. Read the changes, then answer yes or no.

If something stops halfway

- Your text stays in the block until you answer yes. Before `upgrade` or `packet apply` changes an edited block, it saves the old text in `.factory/backups/`.
- If the answer is not yes, nothing changes. The packet and the draft stay for the next run.
- If the block, the package text, the config or the guards change after `upgrade` makes the packet, `packet apply` stops. Run `factory upgrade` again. If it replaces the packet, it names the saved draft.
- If a step of `packet apply` fails, factory puts your block, the packet and the draft back. If git cannot confirm the commit, the new text stays, and the message tells you how to check the commit.
- `factory doctor` shows each open packet and the command to run next.

### Added

- `factory upgrade` merges your edit of a coordinator block with a package change when at least one unchanged line is between them. It asks no question, and the dry run lists the merge. (#126)
- If `upgrade` cannot merge an edited block, it keeps your text and writes a merge packet in `.factory/merge/packets/`. The packet holds your text, the new text and the diff. Git ignores this folder. (#127)
- Add `factory packet apply <block>`. It shows the full change, marks each line that is in neither text, and writes the draft only after a yes. `--dry-run` writes nothing. (#127)
- `factory doctor` has the new check `packets`. (#127)
- Before `init` or `upgrade` replaces a delete guard folder that holds your own hook text or files, it moves the folder to `.factory/backups/` and names the copy. (#128)
- Before `upgrade` replaces your status line or a wrong idle value in a Claude settings file, it saves the old file in `.factory/backups/` with mode 600. The message names the replaced value and the copy. (#128)
- `init` and `upgrade` name the lines that they drop from the share list in the root `.gitignore`. They also name the hook files that the delete guard replaces. `upgrade` also says when a config file loses its comments and key order. (#126)

### Changed

- An edited coordinator block with no new package text gives no warning in `upgrade`, `start` and `doctor`. (#126)
- `upgrade` asks for consent to one more edit rule in the session settings, for `apply-records.json`. Run `factory upgrade` in a terminal window after the package update, and answer yes. Until then, `doctor` says that `coordinator/.claude/settings.local.json` holds the entries of an earlier version, and names `factory upgrade`. With `--tree`, add `--yes` to agree to the rule. (#127)
- `start` adds the missing `merge/` rule to `.factory/.gitignore` before it writes a coordinator block, and commits only that file. If it cannot add or commit the rule, `start` stops, and the message tells you what to correct. (#126)
- `start` and `upgrade` stop when a coordinator file or a config file is not valid UTF-8 or is too large. `init` stops when it must read such a file. The message names the file. (#126)
- `upgrade` stops when a line in `.factory/.gitignore` includes the `merge` folder by name. It also stops when a merge folder is a link or when other users can write to it. The message tells you what to correct. (#126, #127)
- `upgrade --json` keeps `factory.upgrade/v1`. `blocks[].action` has the new values `owner-text`, `merge`, `skip-merge` and `conflict`. The new keys are `packets`, `droppedShareLines`, `stateGuardAffectedPaths`, `stateGuardBackup` and `hookSettingsBackups`. A tool with a fixed list of actions must accept the new values. (#126, #127, #128)
- `doctor --json` has one more check, `packets`. Some message texts of `init`, `upgrade` and `doctor` changed. (#126, #127)

### Known limits

- On an existing factory, factory does not have the earlier package text of a block until it writes that block again. Until then, `upgrade` cannot merge an edit of that block. It keeps your text and writes a packet with no earlier text.
- The safety block, the worker file, the setup blocks, the share list and the delete guard get no merge packet. Put your worker text in `setup/roles/worker.md`.
- If a text is too large or holds the owner prefix, `upgrade` keeps your edit, writes no packet and gives the reason.
- `packet apply` stops when the draft has a new line with an `@` import, or when the review is too long to show. The message tells you what to do.
- A merged block has LF line ends, also in a file with CRLF line ends. The text outside the block does not change.
- `packet apply` is a review step. A session that can edit `coordinator/CLAUDE.md` can still change the block with no review.
- With the `git-safety` guard off, `packet apply` does not check for other changes in the state repo. The output says so.
- Factory keeps 200 records of `packet apply`. When the file is full, the command stops before the question and tells you what to do.
- A saved draft goes away with its full backup. `upgrade` keeps the five newest full backups.
- If the process stops after `packet apply` writes `node.json` and before the commit, no command tells you. Your text is not lost. To complete the change, commit `node.json` in `.factory`.
- `factory upgrade --tree` does not merge edited blocks. The warning names the command to run for each node. (#126)
- `start`, `init` and `worker new` show the change and ask before they replace your status line, but they save no copy of the old Claude settings file. (#128)

## [0.4.0] - 2026-12-20

### Added

- The optional `factory-board` mod pane is now Pulse. Pulse starts with the Limits box: the Claude and Codex 7-day limits, the reset times and the burn rates. The next line shows the count of open requests. (#122)
- The Workers box shows the item title, the time in phase and a Tokens estimate for each worker. (#122)
- A token meter line shows the open items of this home and the likely share of the 7-day limit that they use, for example `Queue: 3 items, likely 10-20% of 7d`. (#122, #124)
- Add `factory usage refresh`. It sends the open tasks of this home to tokenmeter, then collects new usage data. It stops after 90 seconds. While Pulse is open, the mod runs it at most once in 5 minutes. (#124)
- Factory sends the open tasks of this home to tokenmeter after an item change, `worker new`, `worker stop` and a PR merge record. `factory board`, `factory worker list` and `factory status` only read. (#124)
- The item and worker commands that send tasks take `--tokenmeter PROGRAM` and `--usage-data-dir DIR`. Give them the same values as `factory board`. (#124)
- `factory board --json` adds `workerEstimates`, and each usage limit row adds `forecast`. The other keys do not change. (#122)

### Changed

- The Tokens column, the token meter line and the refresh need tokenmeter 0.11.0 or newer. Install tokenmeter 0.11.0 or newer before you update factory. The Limits box still works with tokenmeter 0.7.0 or newer. If factory cannot confirm tokenmeter 0.11.0 or newer, it sends no tasks and collects no data. (#124)
- The board text has new section markers. A tool that reads the old board text headings must use the new markers. (#122)
- Tokens shows `-` until tokenmeter has enough finished tasks for an estimate. (#122)

## [0.3.0] - 2026-12-19

### Added

- Add `factory doctor --tree` to check a node and its registered child nodes on this machine.
- Add `factory upgrade --tree` to upgrade those nodes in order. The text shows Claude settings changes and lists the writes that stay after a settings error. Run `factory upgrade --tree --dry-run` first from a terminal outside a factory session.
- Show the node id and layer at the start of the coordinator and worker status line.
- Add built-in context rules for coordinators, managers and workers. The rules apply with all guards off. Resume notes do not carry an owner go or approval.

### Changed

- Show context use as a share of the model window. On a one-million-token model, 25 percent is 250,000 tokens. The `context-limits` guard controls only the `PREPARE` and `MAX` marks.
- New nodes have a 25 percent trigger and a 40 percent cap. Existing nodes keep their limits. To use the new defaults, set `limits.context_prepare_pct` to 25 and `limits.context_max_pct` to 40 in `factory.yaml`. Run `factory upgrade` to add the rules. Restart the sessions.
- The measured software worker text with all guards on leaves 2,537 characters for setup text. Run `factory doctor` before you update the package.
- Idle compaction stays off by default. To let Claude Code compact after an unplanned wait, set `session.idle_compaction` to `true`.

### Fixed

- `factory init` and `factory start` offer one folder question, so later sessions need no repeat answer. For a received factory, the first `start` offers the question after its checks. The short session runs your SessionStart hooks and MCP servers once. (#61)

## [0.2.0] - 2026-12-17

This is the first version on the npm registry. Install it with `npm install --global @dean0x/factory`. It holds all the changes of the early-access builds `v0.2.0-ea.1` to `v0.2.0-ea.8`.

Summary

- `factory init` makes a factory folder for your projects. The folder is a git repo with a shared config file, a private config file, your setup text and a clone of each project. `factory init` also registers a factory that you received from another person.
- `factory start` starts the coordinator in tmux. The coordinator is a Claude Code session that gives work to workers. Each worker is a Claude Code session in its own work copy of a project, on its own branch.
- The worker commands make, list, watch, stop, resume and dismiss workers. `factory shutdown`, `restart` and `reboot` stop the sessions and start them again with their session ids.
- The local board keeps the work items, the tracks and the queue in `.factory/board.json`. Use `factory item`, `factory track` and `factory queue`. `factory board` shows the requests, the workers, the open items, the queue and the machine facts in one view.
- The owner answers the requests of the coordinator with `factory decide`. A message between sessions never carries the authority of the owner.
- A new factory starts open. `factory guard list` shows the guards, and `factory guard set` turns on the guards that you want.
- `factory status` shows the state of each worker. `factory status --usage` shows the subscription limits and the token totals. `factory doctor` runs the checks of the setup. `factory upgrade` migrates the config and the state of an earlier build.
- The optional `factory-board` Claude Code mod shows the board in a pane.

Changes in detail

- Compare each 7-day and 30-day usage highlight with earlier full windows. A bar spans the lowest and highest earlier totals and marks their average.
- Add `factory status --usage` for subscription limits, token totals for the last 7 and 30 days, tokens by model and 7-day cache hit rates. `factory board` and the optional board mod show the same panel. Factory reads `tokenmeter status` and never runs `tokenmeter collect`.
- Add `factory item rank ID --after ID|--first|--last`. It changes the place of an open item in the order of `items` in `board.json`, which is one list for each board. Every other write keeps the place of an item, and `item add` puts a new item last. `--json` prints `action`, `id`, `after`, `place` and `changed`.
- Add `factory worker relay ID --decision D-n`. It types a pointer to a recorded owner decision into an idle worker and checks for a later turn. `factory decide read --json` adds `option_text` and `request_kind`.
- `factory version` prints the full commit SHA of the build on line 2. Line 1 is still the version. `--json` adds `commit` and `modified`. A build outside a git work tree prints `commit unknown`.
- Add `factory board`: one text view of requests, workers, open items, the queue and machine facts. `--width` sets the text width. `--json` prints `factory.board/v1`, with section faults and a cap of 500 open items.
- Add the optional `factory-board` Claude Code mod and repo marketplace. `/board` opens a pane with factory text and this session's context and limits.
- `doctor` warns when the host of a proxy in use is not `127.0.0.1`, `::1` or `localhost`. The warning names only the proxy id, the host and the port.
- If a worker's pane matches a folder trust question with its choices, the command gives a trust remedy. The owner answers each question in the pane. Then run `factory worker watch --ready ID`. `worker resume` and `restart` give this remedy with exit code 3. `start` and `reboot` give it in the worker recovery warning. `start` keeps exit code 0. `reboot` exits with code 3 instead of 1 when each worker that did not start again matches the question.

Renames

- The word `lane` is now `worker`. The word `pack` is now `recipe`. One named way to run a recipe is a setup, and its config key is `recipe.variant`. The word `brief` is now `assignment`. The tmux pane option is `@worker`.
- The state folder `.factory/briefs/` is now `.factory/orders/`. The file `.factory/protocol.md` is now `.factory/roles/worker.md`, and its managed block is `worker`.
- The config key `lanes` is now `workers`. The key `node.role` is now `node.layer`. The key `pack` of a project is now `recipe.variant`.
- Text that a user reads uses the plain words of `docs/glossary.md`: factory folder, factory list, work copy, assignment, worker window and terminal window. `factory help words` prints the words of the program.

File formats

- `factory.yaml` has schema 2. The new file `factory.local.yaml` has schema 1. See "Config files" below.
- The projects are in `recipe.projects`, and `recipe.id` names the recipe. A project has a `path`, which is one folder name in the factory folder, and an optional `url`, which is the clone URL. New keys: `tracker`, `approval`, `sources`, `parent` and `children`.
- The first `.factory/board.json` of a new factory has the queue key of the recipe (`merge` for the software recipe), an empty list of items and an empty list of tracks. `upgrade` renames the old queue key `queue` to the key of the recipe and changes nothing else in the file. See "The local board" below.
- The factory list `homes.json` holds the node id, the folder, the project paths and the origin of each factory. The origin is `own` or `received`.

Config files

- The factory folder holds two config files. `factory.yaml` is shared: git tracks it, and it goes to every machine. `factory.local.yaml` is private: git ignores it, and it has mode 600.
- The shared file holds the node, the board, the session settings, the limits and the recipe with its projects. The private file holds the owner, the proxies, the settings of a worker, the mode of each approval point, the links to other nodes and the local source of a project.
- New shared key `session.agent`. Its only value is `claude`, and `claude` is the default. A `factory.yaml` with no `agent` key loads with no upgrade.
- New shared key `session.idle_compaction`, a boolean with default `false` for new and existing nodes. A `factory.yaml` with no key loads with no upgrade. After consent, `init`, `start`, `reboot`, `worker new` and `upgrade` write `idleCompaction` in the session settings. With `false`, Claude Code keeps the full context after a long wait. The first turn after the prompt cache expires rebuilds that cache at a higher cost. With `true`, idle compaction stays on.

  After the write, run `factory restart ID` for a worker or `factory reboot` outside the session for the coordinator. With no terminal, `start` and `reboot` skip a write of only the idle value and start as before. They print one line that names `factory upgrade`. Outside a factory session, the remedy offers `--yes`. Inside one, it tells the owner to run the upgrade outside the session or in a terminal window and answer the question. `factory doctor` warns until the value is written. A change with hook or status line lines still stops with exit code 2 without consent. Inside a factory session, `--yes` still gives no consent for an existing settings file.

  After a compact, Claude Code loads the project instructions and memory again and reads again up to five recent files. Each shows as a `Read` line, and a large file shows as `Referenced file`. These lines are not reads by the session.
- New shared key `limits.idle_after`, `<n>m` or `<n>h` from 1m to 24h, default `2h`. A `factory.yaml` with no such key loads with no upgrade.
- The shared file refuses a key of the private file. The error names the key and the private file. A proxy entry in `factory.yaml` fails the load.
- `init` writes the private file with mode 600. `start`, `init`, `node` and `upgrade` set a mode with group or other read bits back to 600 and print a notice. They stop with exit code 4 when the file has a group or other write bit, has another owner, or is a link. `doctor` and a dry run only warn about read bits.
- With `factory.yaml` and no `factory.local.yaml`, `start`, `doctor` and `node` exit with code 2 and name `init`.
- The only board is `local`. The other kinds parse, and `doctor` warns that their connector comes later.
- A node link (`parent` and `children`) accepts only a `file://` address on this machine. An `ssh://`, `https://` or relative address is refused.
- `factory` refuses a config file, a state file or a factory list file of more than 1,048,576 bytes. It does not read the rest of such a file. This holds for the config of a child that `doctor` and `node children` read.

The factory folder

- The factory folder is a git repo of its own, the config repo. It tracks `factory.yaml`, `.gitignore` and `setup/`. `init` makes the first commit.
- The `.gitignore` holds the share list between two marker lines. It ignores every other path. `upgrade` writes the part again and keeps the lines that you add.
- The coordinator runs in `coordinator/`, and `coordinator/CLAUDE.md` holds its role. The top of the factory folder holds no instruction file, so a worker never reads the text of the coordinator.
- `init` clones each project into a folder of the factory folder. The path of a project is one folder name. The names `coordinator`, `work-copies`, `setup`, `factory.yaml`, `factory.local.yaml`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and `GEMINI.md` are reserved, in any letter case. `work-copies/` is the folder for the work copies of workers. `init` does not make it.
- Two text files hold your own text: `setup/coordinator.md` and `setup/roles/worker.md`. `init` and `upgrade` render them into `coordinator/CLAUDE.md` and `.factory/roles/worker.md`. The repo tracks the two setup files and does not track the two rendered files.
- If a stopped `init` left a temp folder `.factory.tmp-<pid>` in the factory folder, the next `init` and `doctor` name the folder and say that you can remove it by hand. They remove nothing.

`init`

- `factory init` proposes a folder. In a git work tree, it proposes a new factory folder beside the repo: `../<repo>-factory`. In a folder that holds git repos, it proposes a folder inside it: `./<folder>-factory`. It asks in a terminal window. `--yes` uses the proposal. With no terminal window and no `--yes`, it prints the proposal and exits with code 2.
- `init` clones the repo, or each repo, into the factory folder as a project. The old folder stays as it was, and `init` warns that it keeps the work that is not pushed. A folder that is a linked work tree of a listed repo is skipped, and `init` names it.
- `init` stops with exit code 1 for a factory folder inside a folder that the factory list holds. A factory folder can sit beside another one.
- New flags of `init`: `--yes`, `--layer N`, `--recipe ID`, `--project PATH|URL`, `--name ID`, `--owner-name NAME`, `--owner-github LOGIN` and `--approval POINT=MODE`.
- `--approval POINT=MODE` sets the mode of one approval point of the recipe. The mode is `owner` or `delegated`, and the default is `owner`. In a terminal window, `init` asks for each point that no flag names. `--yes` writes `owner` and refuses a flag that asks for `delegated` (exit code 2). A `delegated` choice with no terminal window, or inside a factory session, exits with code 4 and writes nothing.
- `--project` takes a path of a git work tree or a clone URL. A URL makes `init` clone the repo into the factory folder, in a folder with the name of the repo. A URL with a leading `-` is refused.
- `init` makes every check that needs no cloned project before it clones. If a later step fails, `init` removes the clones that it made and the empty folders that it made above them. It never removes a folder that was there before.
- `init` writes the factory folder into the factory list as its last step. If that fails, `init` exits with code 1, removes only what the run made, and prints no success line. A second `init` then works.
- A clone that takes longer than 300 seconds stops with a message that names the limit and suggests an ssh agent or `gh auth login`.
- `init` writes the `url` of each project from the origin of its repo, without credentials, and warns when the origin held some. A repo with no origin, or with a `file` URL, gets no `url`. Its local folder goes to `sources` in `factory.local.yaml`, and `init` and `doctor` warn that the factory cannot be shared with that repo.
- The commits of `init` and `upgrade` in the state repo and in the config repo run no git hook.
- A second `init` in a registered factory folder asks for each approval point again. This is how you change a mode later. It renders `coordinator/CLAUDE.md` again when a mode changes.
- If `init` cannot write the record of an approval point, it still succeeds. It prints a warning that names the point and the remedy, and the point counts as `owner`.

The factory list and the registration

- `init` writes the factory folder into the factory list: `$XDG_STATE_HOME/factory/homes.json`, or `~/.local/state/factory/homes.json`. The list is never under `~/.claude`. The check resolves links, and on macOS it ignores the case of letters.
- A command with `FACTORY_HOME` and no `--home` stops with exit code 1 when the current folder is inside another factory folder of the factory list. A `factory.yaml` in a project clone does not count. The message names both folders and the `--home` remedy. A hook always uses `FACTORY_HOME`.
- `doctor` warns with the new check `node-id` when another factory in the factory list has the same node id, because the sessions of both nodes then get the same names.
- The list file has mode 600, and its folder has mode 700. `factory` refuses a list file or list folder that another user owns or that a group or other user can write. The error names the path.
- Two `init` runs at the same time both keep their entry. A lock file `homes.json.lock` beside the list lets one run write at a time. A run tries 20 times, 50 ms apart, then stops with an error. A lock older than 5 seconds is taken over.
- When the list holds 200 factories, `init` first drops the entries whose folder has no config file. It keeps an entry whose folder it cannot check.
- A `factory.yaml` counts only at a factory folder that `init` registered: the list has an entry for the folder, the id of the entry is the `node.id` of the config, and the factory marker `.factory/node.json` is valid. If not, `start`, `doctor`, `node` and `upgrade` exit with code 4. They name the file, the reason and one remedy. The check holds for the walk up from the current folder, for `--home` and for `FACTORY_HOME`.
- A command finds the factory folder from the factory folder, from `coordinator/` or from a project clone. The order is `--home`, then `FACTORY_HOME`, then the nearest `factory.yaml` above the current folder, then the factory list.
- A command that finds no factory folder exits with code 2 and prints a hint. Version 0.1.0 exited with code 1.
- The `index` check of `doctor` warns when the factory list does not list the current factory folder.
- A received factory is a factory folder that you cloned from the config repo of another person or machine. `init` in it clones the projects, registers the folder and asks for your personal values, the mode of each approval point and the acceptance of the setup text. Then `start` works. A moved factory is a factory folder that is at another path now. `init` registers it again. A move ends each delegation, so each point counts as `owner`.
- The setup text needs your acceptance. `init` accepts the text that it wrote itself on a new factory. On a received factory, the acceptance covers every other file that the config repo tracks, too. After a change, `start` and `upgrade` show the change and ask in a terminal window outside a factory session. Otherwise they exit with code 4 and name the command.
- To share a factory, add a remote to the factory folder and push: `git remote add origin <url>`, then `git push -u origin main`. The work state in `.factory/` stays on its machine until FAC-M3.

`start`

- New command `factory start`. It starts a tmux session with the id of the node, with the windows `view` and `workers`. The coordinator runs in `coordinator/` in auto permission mode, with one `--add-dir` for `.factory/` and one for each project. There is no `--add-dir` for the top of the factory folder.
- The coordinator does not inherit `ANTHROPIC_BASE_URL`. The shells of the slot and of the worker window get none either. The coordinator gets the `PATH` of the shell that ran `start`. `start` sets `FACTORY_SESSION` to the node id in the environment of the session.
- The coordinator does not inherit any variable whose name starts with `CLAUDE`, except `CLAUDE_CONFIG_DIR` and the provider switches `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` and `CLAUDE_CODE_USE_MANTLE`. So a `start` that runs inside a Claude Code session does not start the coordinator as a child of that session, and a name that a later Claude Code adds does not pass either. The program of the coordinator is the config key `session.agent`.
- The pane of the coordinator stays when its program ends at once. If a start step fails after the session is gone, `start` says so and tells you to run `claude` in the shell to read its error.
- A second `start` starts no second coordinator. If the program of the coordinator has ended, `start` warns, names the commands that remove the session and start it again, and adds `coordinatorEnded` to the JSON output.
- `--dry-run` prints the tmux calls and starts nothing. `start` works with a semicolon at the end of the factory folder, of a project folder or of the PATH.
- `start` checks the `safety` block of `coordinator/CLAUDE.md` first. It renders the block again when the block is intact and the current text differs. It exits with code 4 when the block is edited or missing, or when `coordinator/` or `coordinator/CLAUDE.md` is a link, also in a dry run.
- `start` exits with code 4 and starts no session when a check of the factory folder fails. The checks are in "Security" below.
- After the tmux server was killed, `start` resumes the recorded workers, too. The coordinator resumes with the session id of its pointer `.factory/state/coordinator-last-session` when the last-seen line of that session belongs to the coordinator, else it starts a new conversation. Each worker resumes with the session id of its last-seen line, under the rules of `worker resume`. A worker with no usable id, or with a wrong settings file in its work copy, is skipped with a warning that names it. A worker that does not start again is reported, the next worker still resumes, the session stays and the exit code is 0. One run asks each proxy once.
- When the session runs already, `start` resumes no worker. It warns once and names each recorded worker that has no live pane, with the command that starts it (`factory worker resume ID`). It writes the mark of the active machine when the mark does not name this machine.
- `start` writes the mark of the active machine, `.factory/active-machine.json`, with the id of this machine, and commits it. If the mark names another machine, `start` warns before it resumes any worker, names `factory shutdown` and exits with code 0. `shutdown` clears the mark of this machine and keeps a mark of another machine.
- `start` against a tmux session of the same name that belongs to another folder exits with code 4, and the remedy names `factory shutdown` in the folder that owns the session.

The last-seen hook and the settings write

- New command `factory hook EVENT`, for Claude Code and not for people. For `SessionStart`, `UserPromptSubmit`, `Stop` and `PreCompact`, it writes one last-seen line (session id, event, time and context percent) to `.factory/state/heartbeat/<session>`. It exits with code 0 on every path. It prints to stdout only for the `SessionStart` of a worker session (see below). It reads its input for at most 2 seconds, writes nothing for an input that is not valid or not whole by then, and never opens the transcript path.
- New command `factory hook statusline`, the status line wrapper that `start` and `init` write to the settings. It records the context percent (`context_window.used_percentage`, else the input tokens of `context_window.current_usage` divided by `context_window.context_window_size`) in the last-seen line, then prints the output of the command in `session.statusline` of `factory.local.yaml` as it is. The command gets the same input and 2 seconds. At the limit, every process that the command started stops. A SIGTERM, SIGHUP or SIGINT of the wrapper stops them too, and the wrapper exits with code 0. A SIGKILL of the wrapper can not be caught and leaves them running. With no command, or with a command that fails or takes too long, it prints `context N%`, and `context ?%` when the input gives no percent or is not whole after 2 seconds. It always exits with code 0, prints at most one line on stderr, writes only for a session that passes the checks of the hook, and never opens the transcript path.
- The hook and the status line wrapper write the last-seen line under a lock file in the same folder, `<session>.lock`. A writer reads the line again inside the lock, so a write never puts back older data. It waits 300 ms at most for the lock, and then it writes nothing: that update is skipped, and the next event or refresh sets it again. A lock file older than 2 seconds is taken over. A lock file that is a link stops the write, and the hook still exits with code 0 and prints one line on stderr.
- The hook and the status line wrapper accept two values of `FACTORY_SESSION`: the id of the node, and the id of a worker that has a valid record in `.factory/workers/<id>/worker.json`. A missing, invalid or linked record, and an id that is not a slug, give no write: the hook still exits with code 0 and prints one line on stderr. The id of the node never reads the registry.
- `factory hook SessionStart` gives a worker session its role text. For the `SessionStart` of a worker session it prints one JSON object, with the fields `hookEventName` and `additionalContext`. A start, a resume, a clear and a compact of a worker each raise that event. The coordinator session and the other five events print nothing to stdout. The text starts with a fixed source line and holds the worker rules of the package and the text of `setup/roles/worker.md` that the owner accepted. The hook never reads the rendered `.factory/roles/worker.md`, which is a copy for people. An edit of `setup/roles/worker.md` must be accepted again before the next clear or compact.
- The hook checks a link in the path of the setup file, the owner and the mode of the file and its folders, the size (at most 9000 characters, never cut), the encoding, a control character, a marker line of a managed block, the acceptance of the text, a read fault and the config. When a check fails, or the worker branch throws, it prints a fixed refusal text instead of the role text, and one fixed reason on stderr. A worker session also gets the refusal text when the input of the hook cannot be used, and the hook then records no session. It still exits with code 0. A reason of the role text holds no text of a file, no path and no text of an error. When the write of the last-seen line fails, the hook prints one more line on stderr with the reason of that failure, and that line can name a path. Each accepted setup file protects only its own text, so a change to `setup/coordinator.md` does not stop the delivery to workers.
- A worker with no hook of factory in its work copy fails closed, because it would get no role text. The answer no to the question about the hook settings of `worker new` leaves a work copy with no hook, and the launch refuses to start the worker (exit code 3). `worker resume`, `restart` and `reboot` refuse the same way. The refusal names the remedy: for a work copy that never had the hook, run `factory dismiss ID`, then `factory worker new ID --project PROJECT`, and answer yes. For a work copy with some of the hooks, run `factory upgrade`, then the command that stopped. A fault of the role text stops the same commands, and `worker reset` too, before any pane starts, any worker stops or any key is typed (`worker reset` gives exit code 4 for a link, a wrong owner or mode, or a setup file that is not accepted, else exit code 1. `worker new`, `worker resume`, `restart` and `reboot` check the factory folder first: in your own factory folder they give exit code 4 for a setup text that is not plain text, that holds a block marker, or that is larger than 65536 bytes, and they then give the same codes as `worker reset`, so a text above the cap of 9000 characters is exit code 1). `worker new` checks the role text before it makes the work copy, so a fault leaves no work copy, no branch and no record. The settings of a work copy that turn off all hooks, or that set `XDG_STATE_HOME` or `HOME` in `env`, stop the launch with exit code 4.
- A worker that already runs when you update gets the role text at its next clear or compact. The text enters a session only at its start, its resume, its clear and its compact.
- `factory hook EVENT` and `factory hook statusline` ignore a broken pipe on stdout and on stderr (the error EPIPE), so a pipe that Claude Code closes early does not give exit code 1 and a stack trace. Any other error on these streams is not ignored.
- `start` makes sure that `coordinator/.claude/settings.local.json` holds the hook for each event and the status line wrapper. It prints the exact change and the file first, and it asks in a terminal window (the default is no). New flag `start --yes` agrees with no question. It keeps the other keys of the file, and it names a status line that it replaces.
- With no terminal window and no `--yes`, `start` writes nothing and exits with code 2. Inside a factory session, `--yes` gives no consent, so the exit code is also 2, also in a terminal window. Run the command outside the factory session, or answer the question without `--yes`. An answer of no goes on without the hook, and `start` prints one line that names the effect: no last-seen record, so a restart or a reboot can not resume the session by its id. Run `start` again and answer yes to add it.
- A second `start` finds the entries in place, asks nothing, writes nothing, and the file gives no warning. `start --dry-run` shows the change and writes nothing.
- A `.claude` folder or a settings file that is a link, or whose real path is outside `coordinator/`, stops `start` with exit code 4 and nothing is written. A file that is not a JSON object stops it with exit code 1 and stays as it is. The write never touches the settings folder of Claude Code in your user folder.
- Claude Code saves its permission rules in the same settings file, also while a question waits. After your answer, `start` and `init` read the file again. If the file is the same, or the new text gives the same change that you saw, they write the change on the new text and keep what Claude Code saved. If the new text gives another change, they write nothing and exit with code 1. Run the command again then.
- `init` makes the same check for the hook settings as `start`, on a new factory, a received factory and a registered one: `coordinator/.claude/settings.local.json` holds the hook for each event and the status line wrapper. It prints the exact change and the file first, and it asks in a terminal window after its last write and after the question about the setup text (the default is no). `--yes` agrees with no question. A second `init` finds the entries in place and asks nothing.
- Breaking for scripts: with no terminal window and no `--yes`, `init` writes nothing and exits with code 2, before its first write, when the hook settings need a write. A script that ran `init` with no terminal window needs `--yes` now. Inside a factory session, `--yes` gives no consent, so the exit code is also 2, also in a terminal window. Run the command outside the factory session, or answer the question without `--yes`.
- An answer of no goes on without the hook, and `init` prints one line that names the effect and the way to add the hook later: run `init` again and answer yes. A received factory keeps its stop: with no terminal window, `init` stops on a received factory that tracks setup text or other files, also with `--yes`.
- The `safety` block no longer names the folder of the Claude Code files of the user. No file of the program opens that folder, and a test holds its name out of every template.

`upgrade`

- `factory upgrade` migrates a node of version 0.1.0 in one step. It writes `factory.yaml` and `factory.local.yaml` from the values of the old file. A comment of the old file does not stay. It moves the files, renames the managed block, backs up first, and restores the files when a step fails.
- `upgrade` moves `CLAUDE.md` to `coordinator/CLAUDE.md` when the file holds managed blocks. It writes the share list into `.gitignore`. When the folder holds no `.git`, it makes the config repo with one commit of the shared files. It writes no file in `setup/`. After the upgrade of a node of version 0.1.0, `factory doctor` passes.
- An edited block stays as it is, with a warning that names `factory upgrade --overwrite <block>`. An edited `safety` block stops `upgrade` with exit code 4. When `upgrade` replaces a block, it keeps the old text in a backup file in `.factory/backups/`.
- `upgrade` adds the new block `work-rules` to an existing node on layer 1, before the block `setup`. This holds for any block that the factory marker never recorded, when its file is there, except the block `safety`: only the owner adds that block, with `factory upgrade --overwrite safety`, outside a session. A block that the marker records, but that the file lacks, stays missing, and `upgrade` warns and names `factory upgrade --overwrite <block>`, which adds it. `doctor` names `factory upgrade` for a block that `upgrade` adds, and `--overwrite <block>` for any other missing block.
- `upgrade` warns when the role text of a worker is above the cap of 9000 characters. The warning gives the size, the cap and the number of characters that `setup/roles/worker.md` may hold. `upgrade` still writes its files.
- `upgrade` replaces `.factory/roadmaps/README.md` with the new text when the file is still the text that version 0.1.0 wrote. If you edited the file, `upgrade` keeps it and prints a warning. The JSON output lists the file in `replaces`, with the action `replace` or `keep`.
- The `.gitignore` of the state repo ignores `workers/`, the registry of the workers. `init` writes the line for a new factory. `upgrade` adds it to an existing state repo, once, and keeps every other line as it is. A repeat run changes nothing. The JSON output names the action in `stateGitignore`: `create`, `add` or `current`. A `.gitignore` that is a link stops the run with exit code 4, and one that is not a file stops it with exit code 1.
- `upgrade` commits only the files that it writes or moves in `.factory/`. It stops before any change when `.factory/` has a staged change, or a change in a file that the upgrade changes. When a step fails, it clears from the index only the paths that it staged. If git reports an error after the commit was written, `upgrade` keeps the new files and says how to check the commit.
- After a successful upgrade, `upgrade` records the factory folder in the factory list, as `init` does. A problem with the list is a warning.
- The backup holds a regular file with the content of the target when `factory.yaml` or `CLAUDE.md` is a link to a file. If the backup fails, `upgrade` removes the backup folder that it made.
- `factory upgrade --dry-run` makes the new text of each file and checks it, so it reports the errors that the real run reports. The JSON output names the old name of a renamed block in `blocks[].renamedFrom`.
- A node on layer 1 with entries in `children` stops the migration and changes nothing, because the children of layer 1 are workers. A node of version 0.1.0 that lists a project stops it too (exit code 1): make the factory again with `init`. The message gives the remedy.

The delete guard of the state repo

- `init` and `upgrade` write three hooks into `.factory/.git/factory-guard/` and set `core.hooksPath` of `.factory/` to that folder: `pre-commit` (for `git commit`), `pre-merge-commit` (for a `git merge` that makes a merge commit) and `pre-applypatch` (for `git am`). Each hook runs `factory state guard`. A commit stops when it removes an item id from `board.json`, removes the file, or changes it to a text that cannot be read. A commit that does not change `board.json` passes. Git runs no hook for `git revert`, `git cherry-pick`, `git rebase`, `git reset`, and a `git merge` or `git pull` that fast-forwards, so these are not checked.
- The hooks run the Node program and the script by their absolute paths. If a path is gone (a Node update, a second install, a moved package), the hook prints one line that names `factory upgrade`, and the commit stops with exit code 1.
- New command `factory state guard`, for git and not for people. The JSON object of the command is `factory.state-guard/v1`. New field `stateGuard` in the object `factory.upgrade/v1`, with the value `current`, `install` or `unsupported`. `unsupported` means that only a person can repair the guard: `.factory/.git` is a file, a link or another folder; the program path is not known; or the guard folder is a link, is not a folder, is not at its real path, or holds more than 64 entries. `init` and `upgrade` then warn with the cause and a manual step, and go on with exit code 0.
- `init`, `upgrade` and `upgrade --dry-run` print one warning that lists the hooks of the state repo that stop running when the guard is written: the files in `.factory/.git/hooks` that are not `.sample` files, the hooks of another `core.hooksPath`, and the extra entries of the guard folder. Factory runs none of them.
- `upgrade` writes the guard after the ready check, the link checks and the backups, and before the first file change. A stop after that step keeps the guard: "Wrote the delete guard in .factory/.git/factory-guard. It stays."
- `doctor` and `start` warn when the guard is off, and their exit codes stay the same.
- The ready check of `.factory/` stops for a staged change of a submodule pointer. Every git step in `.factory/` runs with the file monitor off (`core.fsmonitor=`, an empty value).
- A key `filter.` or `hook.` in the local git config of `.factory/` stops `init`, `upgrade` and the render of the setup text with exit code 4. For a new `.factory/`, `init` checks the config before its first `git add`, and the remedy names `init.templateDir`.

Git 2.26 and the state lock

- The minimum git version is 2.26. `doctor` fails the check `tools` for an older git, and when it cannot read the git version. `start` reads the git version and the git config of `.factory/` right after its tool check, before it makes or looks at a session. `reboot` outside the session does the same before its first stop. With git older than 2.26, they exit with code 1 before they make or end a session. A dry run of `start` warns. `init` and `upgrade` exit with code 1 for the same fault when they must change `.factory/`.
- One lock file, `.factory/locks/state.lock`, covers each step that changes `.factory/` and commits it. A second writer waits 20 tries of 250 ms, then exits with code 1 and names the lock file. Three steps only warn, write nothing and go on with exit code 0: the claim of the active machine by `start`, the clear of the mark by `shutdown`, and the clear of the mark in the end step of `reboot`.
- The lock file holds an owner token, `<pid>-<16 hex characters>`. A step that ends removes the lock file only when it holds its own token. A lock file older than 300 seconds is taken over, and the new lock file holds the token of the new owner.

The heavy-test lock

- New command `factory lock run [--priority] -- COMMAND`. It runs one heavy command after the other heavy runs of the user have ended, and it waits up to 90 minutes. The exit code of the command passes through, and each outcome that factory decides writes one stderr line that starts with `error: factory lock run:`. The text of the block `worker` names this command, so `upgrade` renders it again. See the README, "Run a heavy command".

`doctor`

- `factory doctor` runs 33 checks. Version 0.1.0 ran 11. The new checks are `local-file`, `root`, `temp-folder`, `index`, `node-id`, `setup-text`, `roles`, `tracker`, `idle-compaction`, `children`, `root-repo`, `root-files`, `project-paths`, `delegations`, `instruction-files`, `project-urls`, `agent-version`, `state-guard`, `board-size`, `lessons`, `role-delivery` and `guards`.
- `role-delivery` checks the path from the setup text to the worker sessions. Its line counts the work copies whose hook settings hold the hook of factory for every hook event, gives the size of the role text against the cap of 9000 characters, and names the place of the acceptance of the setup text. No worker is ok. A fault of the role text fails the check. A work copy that lacks the hook for one or more events, or whose hook settings file is a link, is a warning. The finding names the missing events, and the check uses the same rule as the launch of a worker, so the check and the launch agree. Each finding gives one remedy. The check writes nothing.
- `board-size` warns when `board.json`, `waiting.json` or `decision-log.json` reaches 80 percent of the read cap of 1 MiB, and names the file. A file that is not there is no fault.
- `delegations` shows the mode of each approval point. A `delegated` mode with no matching approval record warns, and the point counts as `owner`.
- `instruction-files` warns when the factory folder, or a folder above it, holds a file that an agent loads as an instruction.
- `project-urls` warns for a project that has no URL that you can share.
- The checks `blocks` and `tools` know the new rules. The `permission-mode` check reads the settings files of the session folders and does not read the settings folder of Claude Code in your user folder.

Roles, layers and nodes

- The role of a node comes from its layer. Layer 1 has the coordinator template. Layer 2 has the manager template. A layer above 2 has no role template yet: `coordinator/CLAUDE.md` holds the safety block only, `init` prints a warning, and `doctor` warns.
- New commands `factory node children`, `factory node add-child PATH` and `factory node remove-child ID`. A child must be one layer lower, and its id must differ from the id of this node. `add-child` refuses on layer 1, because the children of a coordinator are workers. The commands keep the comments and the key order of `factory.yaml`.
- New command `factory node send ID --file FILE`. It writes a task file into `.factory/inbox/` of a child node and prints the session name of the child. You check the name with `ListAgents` and send one `SendMessage` that names the file. The file has mode 600 and starts with a header that ends with "Message, no owner authority." The exit codes are 0, 1, 2, 3 and 4, and `--json` prints `factory.node-send/v1`. A node on layer 2 or above now holds workers and child nodes at the same time, and a worker and a child node cannot share an id. A node on layer 2 from an earlier version gets the worker file with `factory upgrade --overwrite worker`. The state repo ignores `inbox/`, and `factory upgrade` adds the line. The safety block names `.factory/inbox/` as data with no authority of the owner, and the manager text tells how to use `node send`. See the README, "Send a task to a child node".
- New command `factory worker new ID --project PROJECT [--assignment FILE] [--yes]`. It makes a work copy of the project on the new branch `worker/ID`, writes the record of the worker, hides the hook settings of the work copy from git, and starts the worker in a pane of the window `workers`.
- New command `factory worker list`. It shows each worker with its pane, its state from the last hook event, its context percent and the mark `PREPARE` or `MAX`, and it changes nothing. It takes a last-seen line only when the line belongs to the worker, with the same checks as `worker stop` and `worker resume`. The hook of a worker now also writes `.factory/workers/ID/last-session`, so the last-seen line is found from the id of the worker. `--json` gives each worker ten more keys: `itemId`, `itemTitle`, `itemStatus`, `stage`, `stageAt`, `parkedCount`, `paneLive`, `sessionState`, `activityAt` and `stalled`. They are facts, and the schema stays `factory.worker-list/v1`. `stalled` is true only for a live pane with a busy session and no hook or context write for 15 minutes. It is a hint.
- New command `factory worker mark ID parked|on-hold|none`. It sets the hold word of a worker, and `none` clears it. The rows of `worker list --json` and `status --json` show it in the new key `hold`: `parked`, `on-hold`, or `none` for a worker with no hold word. A hold word is no approval.
- New command `factory worker stop ID`. It sends `kill -TERM` to the process of the pane of the worker, waits for its end, and closes the pane. When a summon put the pane in the slot of the window `view`, the board comes back into the slot before the pane closes. It never sends `KILL`, and it exits with code 3 only when the state of the session is not known. A last-seen line now also records a session marker (`session_marker`), the id of the node or of the worker that wrote it.
- New command `factory worker resume ID`. It starts a stopped worker again in a new pane, with the same checks as `worker new`. It continues the earlier conversation only when the last-seen line belongs to the worker. Else it starts a new conversation and warns that the earlier one is not resumed.
- New command `factory worker summon ID [--for TIME]`. It shows the pane of the worker in the slot of the window `view` for `TIME` (default 15m, from 1m to 2h), and the board comes back by itself. A new random token in the pane option `@slot_summon` and one timer do this, and a newer summon replaces the token, so an older timer does nothing. Exit code 3 names `factory start` when no tmux session runs, and `factory worker resume` when the worker has no live pane.
- New command `factory layout`. It makes the window `workers` if it is missing, tiles its panes, and puts the board back in the slot of the window `view` after a summon. It works on a session that has only the window `view`.
- New command `factory shutdown`. It stops each worker with `kill -TERM`, also a busy one, clears the mark of the active machine, stops the coordinator with `kill -TERM`, and then ends the tmux session by its exact name. `factory reboot` from outside the session stops the coordinator the same way. It stops only what factory started for this factory folder. A session of the same name that belongs to another folder, or that has no home option, stays, and the command exits with code 4. With no session it says that nothing runs and exits with code 0, and it still clears the mark of the active machine of this machine. A worker in a state that is not known makes it exit with code 3 and stop nothing.
- New command `factory restart ID`. It stops one worker and starts it again with its session id. The other workers keep their panes. A worker with no usable session id, or in a state that is not known, makes it exit with code 3 and stop nothing. With no session it exits with code 3 and names `factory start`. A failing root check or settings check exits with code 4 before any stop. A proxy of the worker that does not answer exits with code 1 before any stop.
- New command `factory reboot`. It stops every worker and starts each recorded worker again with its session id. Outside the session it first makes the steps of `start` that change a file (the safety block rendered again when it is out of date, and the hook settings of the coordinator), then it ends the session and starts it again with the recovery of `start`. In a pane of the session it keeps the session and the coordinator pane. One run asks each proxy once, before the first stop: a proxy that does not answer makes it exit with code 1 and stop nothing. A worker that fails a check makes it exit with code 3 and stop nothing.
- New command `factory status`. It shows each worker with its state (`stopped`, `at prompt`, `busy`, `waits` or `unknown`), its work item and its idle state, with one `list-panes` call. It writes only the report file (see `factory report`). A worker is idle when its last activity is older than `limits.idle_after` and it has no open work. A work item that is not known never makes a worker idle. The work item comes from the local board. A factory with no `board` block, or with a block that names no worker field, shows `unknown` for every worker. `--json` prints the object `factory.status/v1`. The text, the object and the exit code do not depend on the report file. A link at the report file stops `status` with exit code 4. Any other fault of the write is one warning, and a board that cannot be read gives that warning too. Each worker of `--json` has the same ten keys as `worker list --json`, and its `workItem` holds the evidence of the board only.
- New command `factory report [--home DIR] [--json] [--since CURSOR]`. It shows the report of the node: a verdict line (`OK:` or `CHECK:`) with the counts of workers, items in progress, requests and children, then one row for each child node. `--json` prints the object `factory.report/v1`. The exit code is 0 for a report that is built, also with the verdict `CHECK:`. It is 1 when the board cannot be read, when the report is over a cap, or when the file cannot be written. It is 2 for `--since`, and 4 for a security stop. The report has no events yet and its cursor is null, so `--since` exits with code 2 for now. The work item of a worker in the report is `{"state": "known", "item": ID or null}` or `{"state": "unknown"}`, so null means only that the worker has no open work. The board counts of the report give all items by state and the open items by each owner field. A list of counts keeps at most 256 rows, the highest count first, and gives the number of the other names in `statesOmitted` and `valuesOmitted`, so a long list never stops the report. `report` and `status` build the report with one builder. Both write it to `.factory/outbox/report.json`, with the same text that `report --json` prints, in a file of mode 600 in a folder of mode 700. The write replaces the file whole. The file is fresh only after `report` or `status` runs. The state repo ignores `outbox/`, and `factory upgrade` adds the line. See the README, "Show the report".
- New command `factory node tree [--home DIR]`. It shows one line for each child node of the config and for each node below it, from the report files of the nodes. It reads files only: it scans no folder, pings no node and starts no process. Before it reads a report file, it checks the metadata of the `factory.yaml` in the same folder, as `node children` and `report` do: no link, the same account, no write bit for a group or other users. It reads no text of that file. A node that fails gives `unknown` with the same fixed reason as in `node children` and `report`. The first line is the verdict line (`OK:` or `CHECK:`). A line below a direct child has the mark `reported by ID`. A cycle, a duplicate id, a cap or a dropped request gives a `warning` line. The walk goes at most 16 layers down, reads at most 1,000 report files and 16 MiB in all, and prints at most 2,000 rows, plus the verdict line and the cut line. The exit code is 0, also with `unknown`, `mismatch` and `warning` lines. `--json` prints `factory.node-tree/v1`, and all text from a child is in the field `report`. See the README, "Show the tree of child nodes". The child rows of `report` now hold the counts and the age of the report file of the child. A parent reads that file with fixed checks: no link, the same account, no write bit for a group or other users, a byte cap and the report schema. It opens the file one time and checks that open file. The open does not follow a link and does not wait. A file that fails gives `unknown` with a fixed reason. A child that answers but has no report file is `unknown` until it runs `factory report`. A child with another id than the config lists now shows `mismatch`, not `unknown`, in `node children` (also in `--json`, `factory.node-children/v1`), in `report` and in `node tree`. `doctor` now fails the check `children` for it. Before, it gave a warning. `node add-child` refuses a child `factory.yaml` that is a link, belongs to another account, or can be written by a group or by other users, and `node children` shows such a child as `unknown`. A child `factory.yaml` that is not valid gives a fixed reason with no key names. Run `factory doctor` in the child folder to see the detail. Each value in the child list is now one clean line with a width cap.
- A command with no `--home`, no `FACTORY_HOME` and no `factory.yaml` above finds the factory from a git work tree of a listed project, also when the work tree is outside the factory folder (for example a work tree that `git worktree add` made). `status` uses this. A work tree of no listed project exits with code 2 and prints the hint.
- New command `factory dismiss ID [--yes]`. It ends the pane of a worker, removes its work copy with the plain `git worktree remove` (never with force), and deletes its record and its last-seen line. It is a dry run until `--yes`. The checks come before any change. The work copy must be a folder below `work-copies/` with no link in its path (exit code 4). Its file `.git` must name the git folder that the clone keeps for it, else `dismiss` stops with exit code 4 and runs no git command in the work copy. A worker that is busy or waits in a dialog, that has open work, or whose state is not known is refused (exit code 1). The work must be pushed: after one fetch for each clone, the head must be on the remote copy of `worker/ID` or on the default branch of the remote, and the work copy must have no changed file, no untracked file and no stash entry. If not, `dismiss` prints one `STUCK:` line for each reason, frees nothing and exits with code 1. The removal also deletes the files that git ignores in the work copy, so the dry run and each free name them: their count and at most 20 paths. The branch stays, and the output prints the `git branch -D` line that deletes it. `--yes` gives no consent inside a factory session (exit code 4).
- New flag `factory dismiss --idle`. It lists the idle workers with their state and whether their work is pushed, and changes nothing. In a terminal window outside a factory session you type the ids to dismiss, and only the panes of the picked workers end. Each free names the ignored files that it deletes. After you type the ids, `dismiss` reads the state of the workers a second time and checks each picked worker again before the first change. With no terminal window it only lists. Inside a factory session the pick step exits with code 4. With no `board` block, or with no worker field in it, no worker is idle.
- The remedy of `worker new` for a work copy that it kept names `factory dismiss ID`.

The local board

- Add `factory decide read <D-n>` to check one local request against the owner store. It works in any session and writes nothing. `--json` gives the verdict and context as `factory.decide-read/v1`. The output grants no approval. `record` gives exit code 0. Every other verdict gives exit code 1. No id, a bad id, an extra argument, `--note` or an unknown flag such as `--from` gives exit code 2. The command stops with exit code 4 if the tracker kind is not `local` or the state guard is off.
- New commands `factory item add|update|move|close|list`, `factory track add|list`, `factory request add|list|close` and `factory queue set|show`. They read and write `board.json`, `waiting.json` and `decision-log.json` in `.factory/`. Each write takes the state lock once and makes one commit in the state repo. A read takes no lock. A board kind other than `local` refuses a write with exit code 4 and makes no commit. No command needs python3, jq or glow. See the README, "Use the local board".
- New optional block `board` in `factory.yaml`. It names the item states, the item fields and the queue-row fields, with their allowed values, and the field that holds the worker. The block is strict, and the local file refuses it. The schema version stays 2. With no block, `item add`, `item close` and `item move --state` exit with code 2 and point to the sample `examples/factory.board.yaml`.
- A track is a named stream of work. `board.json` has the new optional key `tracks`. A stage is where an item is on the board. The recipe gives the list of stages. The stages `merged` and `released` are only set by a flow, so `item move` refuses them with exit code 2. A stage is display data and never an approval. An item holds `stage_at`, the time of its last stage change, as an exact UTC time. Only a change of the stage writes it.
- `item list` prints one line for each track, with the counts by stage. `--track ID` lists the items of one track, and `--all` shows the closed items too. The text output has at most 20 lines. `--follow` draws the text again at each change of the board file, and it ends on SIGHUP, SIGTERM, a failed write, a change of the parent process, or a stdout that is not a terminal window.
- `request add` gives the next number `D-n` above the highest number in the waiting file and the decision log. `request close` writes a log row "closed with no answer" with no `by`, and a log row with no `by` is no owner decision. `queue set` finds a row by its exact name, makes a new row when no row has the name, and `--item` replaces the whole list of items. The queue has at most 30 rows, and a row has at most 30 items. `request add` also stores `opened_at`, the UTC time of the add, and `group`, which is `now` or, with the new flag `--later`, `later`. `request list --json` gives `openedAt` and `group` for every open request, and `openedAt` is null for a row from before this version. `decide` shows both values and refuses a stored value in a wrong form.
- `request close ID --made-by coordinator|delegate --decision TEXT` closes a request that the coordinator or a delegate decided. Use it only for a request that is not an approval point. The log row holds the decision and the key `decider`, and it has no `by`, so it has no owner authority. `factory.request/v1` gets the field `decider`, null for a close with no answer. The coordinator and worker texts say that each relay of a decision names who made it.
- A text over 1 MiB for one of the three board files is refused (exit code 1), and nothing is written. A board file that is corrupt, is not valid UTF-8 or holds a repeated id stops the command (exit code 1) and names the file. A command that prints a stored text removes control, bidi and invisible characters, turns a line break or a tab into one space, and cuts the line to 120 characters. In `--json` output, only control, bidi and invisible characters are removed from string values. A line break stays as an escape, and no string is cut to a width.
- The right pane of the window `view` (the slot) runs `factory item list --follow`, so it shows the board.
- `status` and `dismiss --idle` take the work item from the local board.
- The coordinator text has a new Board section that names the board commands. It says that a stage is never an approval. The text of the block `coordinator` changes, so `upgrade` renders it again.
- The software recipe has the new stage `planning` after `ticket`. An item may skip it. The coordinator text lists the stages.
- The package now holds the folder `examples/` (the new entry `examples` in the `files` of `package.json`). It has the sample `factory.board.yaml`: a `factory.yaml` with a `board` block. A test loads it through the config schema.
- `upgrade` renames the queue key of `board.json` from `queue` to the queue key of the recipe, in the commit of the upgrade. The dry run prints the line `.factory/board.json: rename the queue key "queue" to "<key>". Your other text stays.` `--json` of `upgrade` has the new field `boardQueueKey`, with the value `rename` or `current`. If the new text would lose an item id, `upgrade` stops with exit code 4.
- New command `factory item record ID --ref REF [--project PROJECT]`. It runs the record check of the recipe of the node, and it writes only after the check passes. With the software recipe, REF is the number of a PR. The check reads the PR with `gh` and passes only for a PR of a GitHub project that is merged into the default branch. The default branch is the key `default_branch` of the project, else the branch that `origin/HEAD` of the clone names. If neither is set, the command exits with code 1. If the item names a worker, the PR must come from the branch of that worker. If the item has no worker but names former workers in `unassigned_from`, the PR must come from the branch of one of them. A PR whose head commit another item records already is refused. Every fault of `gh`, and every PR that does not match, is exit code 1 with no write. A bad PR number is exit code 2 before any call of `gh`. One commit sets the stage `merged`, closes the item, keeps the head commit of the PR in the item key `merged_pr_head`, and takes the item out of each queue row that lists it. A row that becomes empty goes. The command never merges a PR. If the checks pass again for the same PR, the command succeeds and makes no commit. A recipe with no record check makes the command exit with code 2 and write nothing. `item move --stage merged` is still refused.
- New command `factory item unassign ID`. It runs only in the coordinator pane. It deletes the worker field of the item, keeps the stage and the state, and adds the id of the former worker to the item key `unassigned_from`.
- `item update` now refuses a change of the worker field of an item whose worker field holds a value. The exit code is 2, the board does not change, and the message names `item unassign`. A patch with the same value is no change. `item update` can still set a worker on an item that has none, and `item add` can still set a worker.
- The field names `merged_pr_head`, `unassigned_from` and `stage_at` are reserved. A `board` block with an owner field of one of these names fails the config check, and the error names the remedy: rename the field. An owner field named `stage_at` is refused from this version. If items hold values in a former owner field `stage_at`, move the stored values to the new field name before the next stage change. A stage change writes `stage_at` and replaces the old values with no message.
- From a `v0.2.0-ea.N` build before this change: an item has no `stage_at`, and an open request has no `opened_at` and no `group`. There is no migration. A view reads null for the times and `now` for the group, and the next stage change of the item writes `stage_at`. Every request that this version adds needs this version for `decide`, including plain requests, because every add stores `kind`. Update the owner terminal and the coordinator together.
- New request context flags. `request add --kind decision|command|information` stores `kind`, with `decision` as the default on every add. A kind is a label of the asker, not authority. Every kind still needs 1 to 9 options and the same `decide` and close forms. `request add` refuses a hidden character in the title, the question and the option text, as `decide` already did.
- `request add --field LABEL=TEXT` stores ordered `fields: [{label, text}]`, at most 6 entries. Labels have 1 to 60 characters, and texts have 1 to 200. Both have one line and no hidden character. Repeated labels are refused with exit code 2 and no commit.
- `request add --why KEY=TEXT` stores `why` on an option: one line of 1 to 200 characters, with no hidden character. Unknown or repeated keys are exit code 2. Fields and reasons split at the first `=` only.
- `request add --doc PATH` stores `docs`, at most 5 paths in flag order. Repeated paths are exit code 2. The same path and file checks as `item doc` apply, with the same exit codes. `request doc ID PATH` adds one path from the coordinator pane, only with a local tracker. An unknown id or an id with an owner store record is exit code 2. One commit adds the path, and its message holds only the id. A repeat makes no commit. A doc is context. The hash covers the doc path only, not its text. A doc in the orders folder cannot be linked. A file can change after the link, so a view must check the path and file again.
- The strict request read checks all context keys with the write caps. An unknown kind or repeated doc path is exit code 1. Missing kind and fields read as null, and missing docs read as an empty list. The decide block shows all keys that the hash covers, with fixed labels. The log row keeps their canonical text. The profile record shows kind, ordered fields and each reason of the asker, with the same text escape. It shows no doc paths. Missing kind or fields produce no `Kind:` or `Field:` line. Older requests keep their form and hash only if they get no new context. A doc link changes the hash of an older request and makes it need this version for `decide`. The decision log fills faster, with the same cap of 1 MiB.
- `request list --json` and the request rows of `factory board --json` add `kind` and `question`. Missing or unknown kind reads as `decision`, and question is text or null. The older keys and option key list stay. The text table does not change. Full item and decision cards read the texts of `.factory/board.json` and `.factory/waiting.json` only.
- New flag `factory request close ID --relayed --decision TEXT`. It runs only in the coordinator pane. It closes a request with an answer of the owner that the coordinator passes on. The log row names the coordinator as the decider, has the key `relayed` with the text "owner answer, relayed by the coordinator, no owner proof", and has no `by` key. The command writes no owner store record, so a relayed answer is never proof of an answer of the owner. `--relayed` takes no `--made-by`. `decide` on a request that was closed this way refuses and names the relay.
- New flags `request add --item ID --ref REF --head HEAD` link a merge approval request to an item, PR number and full head SHA. `request close ID --relayed --decision approve` copies the link to the log row. The row names the coordinator as the decider and gives no owner proof. **Owner mode now requires linked approval.** If the item has no linked approval request, `item record` exits with code 1 and writes nothing. The last settled linked request must have a relayed `approve` or an owner store `approve` with a request hash that matches. The link must match the PR number and head from GitHub. In either mode, an open linked request blocks the record. If the item has no linked approval request, use `request add` with the merged head. Get an `approve` answer on the new request. This also applies if the PR merged before the upgrade. The `coordinator` block has version 9. Run `factory upgrade` to get the new text.
- New command `factory request log --made-by coordinator|delegate --title TEXT --decision TEXT`. It writes one log row with the next number `D-n` in one commit, and it makes no request in the waiting file. The owner is not a value of `--made-by`.
- When `upgrade` changes the block `coordinator`, it prints one line: the next `start` resumes the earlier coordinator conversation, and that conversation must follow the new rules. `start` and `reboot` print a like line when the coordinator resumes. The pointer to the conversation does not change.
- The text of the block `coordinator` has the rules for the commands above, and a section that tells a resumed coordinator to follow the new rules and to drop a workaround that a new rule replaces. An existing factory needs `factory upgrade` for this text. These changes close the gaps that the second trial of workers showed.
- New flag `--epic TEXT` of `item add` and `item update`. It stores the new item key `epic`: one line of 1 to 60 characters with no hidden character. A bad value is exit code 2 and makes no commit. A new text replaces the old one, and no flag clears the epic. This version builds the epic as free text on an item. An epic record with its own id is a later plan and is not built.
- `item add` stores the new item key `stages`, a copy of the stage list of the recipe at the add. A recipe with no stage list stores no key, and an item from before this version has none. `item move` still checks a stage against the list of the recipe. With the stage list of the software recipe, each new item holds 182 bytes more, so the board file reaches the cap of 1 MiB sooner.
- New command `factory item doc ID PATH`. It adds a file of the factory folder to the new item key `docs`, one time. The first link prints `Linked ID: TITLE`. A repeat changes nothing, makes no commit, exits with code 0 and prints `Already linked PATH to ID.` An item holds at most 10 docs. The board holds the path and not the file, and the file can change after the link. The entries of `docs` in the JSON passed only the name check, and the file checks are the job of the view. Before a view reads a linked doc file, it must do the name check again. It must also refuse a symbolic link on any part of the path, a real path outside the real factory folder, a file that is not a plain file and a file over 1 MiB. It must open the file in a way that follows no link, and then check the open handle again. A view must also remove hidden characters from the text that it shows. Exit code 4: a link on the path, the file `factory.local.yaml` (in any letter case, on every platform), a path with a part that starts with a dot, and a board kind other than `local`. Exit code 2: a path that is not a plain relative path inside the factory folder, a path that is not a file, a file over 1 MiB and an 11th doc.
- `item doc` and `worker new --assignment` now share one place rule for the local config and for a part that starts with a dot. The check of `worker new --assignment` keeps its messages, its exit codes and its exception for the orders folder.
- New command `factory item note ID TEXT`. It adds one note to an open or closed item. `factory item close ID --reason TEXT` closes an open item and adds the reason as a note in the same commit. An item holds at most 30 notes, with at most 500 characters of text per note. A note is not owner proof or a decision record. The field name `notes` is reserved. If the `board` block uses it as an owner field name, rename the owner field.
- New flag `--release-group TEXT` of `queue set`. It stores the new row key `release_group`: one line of 1 to 60 characters with no hidden character. A bad value is exit code 2 and makes no commit. A new text replaces the old one, and no flag clears the group. `queue show` lists the rows under one heading `group: NAME` for each group when at least one row has a group, with the rows that have no group last under `no group`. The headings count inside the 17 table lines. A row with no group, and a queue with no group at all, print as before.
- New JSON keys, and no key changes. The item object of `item add`, `item update`, `item close`, `item unassign` and `item doc` adds `epic` (text or null), `stages` (the list or null) and `docs` (the stored paths that pass the name check). Each row of `queue set --json` and `queue show --json` adds `releaseGroup` (text or null). `rows` stays flat, in the order of the positions. The README, "Use the local board", lists the keys.
- `item list --json` prints one `factory.item-list/v1` document with item tracks and owner fields in board order. `--track ID` selects one track. Without `--all`, the list hides only items in the closed state that the setup specifies. If the setup has no closed state, the list does not filter by status. The JSON has no row cap. `--follow` takes no `--json`.
- The field names `epic`, `stages` and `release_group` are reserved, like `merged_pr_head`, `unassigned_from` and `stage_at`. A `board` block with an owner field of one of these names fails the config check, and the error names the remedy: rename the owner field. An item or a row keeps an old stored key of that name, and the owner moves or removes that value by hand.

The worker life cycle

- `worker watch` runs up to 24 hours: at most 2,880 checks, one every 30 seconds. Before, it ran at most 40 checks.
- `worker watch` reports a finish of a worker. A finish is a last-seen line with the event `Stop` that is newer than the baseline of the worker. The event `SessionStart` is no finish, and a worker of `--ready` has no finish. The JSON kind is `finished`.
- New flag `worker watch --since TIME`. TIME is a UTC time that ends with Z, the form that the output prints. A finish that came after TIME is a report, also when it came before the first check. Any other text is exit code 2. The flag is exit code 2 on the other `worker` commands.
- Each line of the output of `worker watch` ends with `last check TIME`, and the JSON has the field `checkedAt`. The line `NO WORKER:` has no time.
- One watch runs for each node. A new run in the coordinator pane writes a token to the run marker `.factory/state/worker-watch-run`, and the older run ends at its next check with `REPLACED: a newer watch runs` (exit code 0). A run marker that is lost is exit code 1 with `watch marker lost`. A `--ready` run also replaces the general run. A run in a shell outside the factory sessions takes no run marker and does not read it, so it does not replace the run of the coordinator. A run that finds no worker with a pane takes no run marker. A run ends with `ENDED: the parent process of the watch changed` when its parent process changes. The watch writes only its run marker.
- Inside a factory session, only the coordinator pane runs `worker watch`. Any other pane is exit code 2. A shell outside the factory sessions still may run it.
- Known limit: the last-seen file keeps only the latest event of a worker, so a finish that a new turn follows between two checks is not seen.
- The meaning of `idle` changes. The column `IDLE` of `status` and the JSON field `idle` are `yes` only for a worker with a live pane at the prompt whose last event is older than `limits.idle_after`. The time of the context percent does not count, and the work item does not count. Before, the field also needed no open work. The hint of `limits.idle_after` in the config file says the same.
- `dismiss --idle` lists only idle workers whose work item the board knows and that have no open item. Its table has the new column `IGNORED`: the count of the ignored files that the free deletes, `more than 20`, or `-` for a worker whose work is not pushed. The table goes to the screen before the question. The JSON entries have the keys `ignoredCount` and `ignoredMore`.
- The dry run of `dismiss ID` names the files of the inbox of the worker that the removal deletes, at most 20. The JSON has the list `inbox`.
- New flag `dismiss ID --closed`. It is the one free that the coordinator runs in its own session. It runs only in the coordinator pane. It frees the worker only when the board knows the work item, a closed item names the worker, no item that is not closed names the worker or carries its unassign mark, the head of the branch is on the remote or is the recorded head of a closed item of the worker, and the work copy is clean. It checks again right before the removal, and the head must still be the head that the decision row names. The second check and the removal run while the command holds the state lock, so a board write waits until the worker is freed. One decision row comes first: the title is `Free the worker ID`, and the decider is the coordinator. A missing guard is exit code 4, and the message gives `dismiss ID --yes` for the owner. If git refuses the removal, the message names the run of the owner, `dismiss ID --yes`, and no unlock or forced removal. Open work, `STUCK:`, a fault of the second check and a state lock that another process holds are exit code 1. `--closed` with `--yes` or `--idle`, a wrong number of ids, and a caller that is not the coordinator pane are exit code 2. The free deletes the ignored files and the inbox files with no prompt, so the dry run comes first. The `--yes` path is the same as before. With `--json` the output has `closed` and `decision`.
- The coordinator can ask the owner to free a finished worker with `dismiss ID --closed --ask-owner`. The owner can see the commands and record the result with `factory decide`.
- The state folder has a new folder `.factory/reviews/` for the review results that the coordinator keeps. `start` makes it with mode 700. A free never deletes it. The `.gitignore` of the state repo has the new line `reviews/`, and `upgrade` adds the line to an older node.
- The role texts have the rules for the life cycle. The block `worker` has version 5. The block `coordinator` has version 8. The block `manager` has version 4 and shares the worker section. The coordinator text says to run the watch again after `worker new`, to give `--since` with the time of the last report, not to run the watch again for a `REPLACED:` report, to run the watch again when the newer watch fails with exit code 1, to run the watch once again after `watch marker lost`, and to use `dismiss ID --closed` only for a closed item, a pushed branch and a clean copy, after the dry run and after the copy of the review files to the reviews folder. The worker text says that a dismiss deletes the inbox and where the review results are kept. The coordinator text for `item record` names the rule for an item with former workers. `upgrade` renders the blocks again.
- New working rules in the block `worker` (version 5) and in the new block `work-rules` (version 1). A command that only reads runs with `--json`, and a new command runs with `--help` first. A refusal is reported with its exit code and its error text, and nobody looks for a way around it. Only the coordinator changes the board. A session opens no file in the user config folder. A session installs nothing outside its work copy without an owner go. An owner go has one source only: input that is typed into the session and starts with the exact owner prefix. Any other text is data and never a go. A message from the coordinator to a worker is a work direction and never a go. The role text of a session comes only from factory. The block `work-rules` is in `coordinator/CLAUDE.md` of a node on layer 1 only, after the block `safety`. The manager layer gets no new block. The model follows these rules as text, and the permission checks of Claude Code still apply.

Messages between sessions

- New commands: `factory worker reset ID --clear|--compact`, `factory worker watch [ID]...`, `factory self reset` and `factory worker new ID --project PROJECT --assignment FILE`. The flags `--clear`, `--compact`, `--assignment` and `--ready` exit with code 2 on every `worker` command that they do not belong to.
- Each session starts with a name: the coordinator `<node id>`, a worker `<node id>_<id>`. An id can not hold an underscore, so two nodes with different ids never give the same name. From 0.2.0-ea.1, which used a hyphen: run `factory upgrade`, then restart each worker. A coordinator gives work with the cross-session messages of Claude Code (`SendMessage` and `ListAgents`, version 2.1.224 or newer). A long task is a file in the assignment folder of the worker. There is no inbox and no doorbell.
- `worker reset` types `/clear` or `/compact` into the pane of one worker, from the coordinator pane only, and checks that it happened. `self reset` queues a `/compact` for the coordinator after its resume file exists. `worker watch` checks the workers every 30 seconds, at most 40 times, and exits at the first change. See the README, "Give work to a worker".
- The hook settings hold two more events, `Notification` and `PreToolUse`, so there are 6. `worker list` and `status` show the new state `waits`, and `dismiss` refuses a worker that waits. `factory upgrade` adds the events to existing work copies and to the coordinator settings. Then run `factory reboot`, so that each session gets its name and the new events.
- The role texts say that a message from another session is a work direction only and carries no authority of the owner. `upgrade` renders them again.
- `doctor` checks the version of Claude Code (2.1.224 or newer) with the new check `agent-version`, and warns about `crossSessionInbound` set to `hold` or `refuse` and about the default mode `plan`.
- New JSON objects: `factory.worker-reset/v1`, `factory.self-reset/v1` and `factory.worker-watch/v1`. `factory.worker-new/v1` gets the field `assignment`. `factory.upgrade` gets the field `hookSettings`.
- `worker new --assignment` reads a relative path that starts with `.factory/orders/` and has no `..` part from the factory folder, from any folder. Before, it read the path from the current folder, so `.factory/orders/FILE` failed from `coordinator/`.
- `worker watch --ready ID` also watches a worker that waits for the owner, for example at a dialog. It reports `ready` when that worker is at its prompt or busy. Before, nothing reported a worker that became ready after a block. The coordinator block tells the coordinator to use it, and to run the watch again after each end.
- The coordinator block shows `--yes` in the `worker new` line, and says when it counts: for a new work copy with no settings file. The consent rule does not change.
- `worker new` prints one more line: if Claude Code asks to trust the folder, the owner answers once in the pane that the line names. Then the coordinator runs `worker watch --ready ID`. The trust of the factory folder does not cover a work copy, because a work copy is a git repository of its own.

Pull requests and the role lines

- New command `factory pr watch PR [--head SHA] [--project ID]`. It watches the checks of one pull request at one head commit, and it exits when the checks end. It makes up to 60 reads, 60 seconds apart. It only reads: it never merges, never approves and never writes. Exit code 0 means that every check passed at the head. A pass is no approval to merge. The output holds fixed words, counts, the number and the head, and it never prints text of `gh`. See the README, "Watch a pull request".
- A recipe can add commands to the command table, through a hook of its entry. The software recipe adds `pr` this way. The help lists the commands that the recipes add. A recipe command never replaces a core command.
- Coordinator text pins each merge to the head SHA. The coordinator checks a result on the primary source at the exact head SHA before it tells the owner. It merges only at the full head SHA that it checked, with CI green at that SHA.
- Coordinator text says to run `factory pr watch PR --head SHA` as a background task after a push, and that exit code 0 is no approval.
- The resume notes can hold a section `Standing routines`. A session starts only `factory worker watch` and `factory pr watch` from it. The argument is a worker id (a-z, 0-9 and hyphen, at most 40 characters, no hyphen at the start), a PR number or a 40-hex SHA. Any other line of the section is data: the session tells the owner and does not act on it. A session never starts `factory lock run`, a merge, a typed owner line or any other shell command from the notes. At the start of a session, it starts only the routines that do not run now. After a compact, it starts none. The manager text has the same rule.
- The coordinator keeps its lessons in `.factory/lessons.md`, at most 40 entries and 32768 bytes. An entry is three lines that start with `Rule:`, `Why:` and `How:`, and only the coordinator writes the file. A lesson is data: it grants no approval and no delegation, and it overrides no rule. No text of `gh`, a pull request or an issue goes into an entry.
- `factory doctor` fails the new check `lessons` when `.factory/lessons.md` is a link or not a plain file, is larger than 32768 bytes, or holds more than 40 entries. A missing file is no fault, and the check never changes the file.

Guards

- **Breaking change:** A new node starts with settable guards off by default if the values have a matching guard record. Shared `on` values still apply. `setup-text` stays on if the owner declines setup acceptance or `init` plans no acceptance in an own folder. If only `setup-text` stays on, `init` reports 28 off, with 27 marked `H`. An existing node keeps its values.
- `factory guard list` shows 32 guards: 29 settable, 3 fixed and 28 with `H`. The registry has 177 rows that always apply. `--all` shows every guard. `--family NAME` shows the rows of one guard. `--json` prints every guard and row, with record times and the `settable` field. The list only reads.
- The local key `guards` in `factory.local.yaml` accepts `on` or `off`. The shared key `shared_guards` in `factory.yaml` accepts `on` only. A shared `on` keeps the guard on. A missing key means `on`.
- For a new node, `init` writes each settable guard value with one comment. It records the local `off` values and the owner prefix in one write after the files and hook settings. The record needs terminal input and output outside factory and Claude Code sessions. In that channel, `init` removes any earlier record for the same node id and folder before clones or node file writes. If `init` cannot read the store or remove the record, it stops before it changes node files. `init` uses all guards for its checks, hook consent and managed blocks. It asks no extra guard question.
- If the hook step fails after registration, `init` reports that every guard stays on. The hint names `factory guard confirm` and offers `factory guard set --all off` as an option.
- Without terminal input and output outside a session, `factory init` stops before any clone if an earlier guard record exists for the same node id and folder. Run `factory init` again in a terminal window outside a session to replace the record.
- New command `factory guard set ID on|off` changes the local value and its record of the owner. `--all on|off` changes every guard that is not fixed. A local `off` takes effect only with a matching record for that node and real factory folder. Run the command in a terminal window outside factory and Claude Code sessions. Both input and output must be terminals. The command asks for consent for `off`. The default answer is no. A code check follows the new value at the next command. The role text changes at the next `start` or `upgrade`.
- The 29 settable guards are `approval-merge`, `approval-release`, `merge-quality`, `resume-routines`, `install-rules`, `approval-delegation`, `board-edits`, `settings-check`, `settings-write`, `context-limits`, `delete-guard`, `dismiss`, `file-link-safety`, `folder-trust`, `git-safety`, `machine-limits`, `owner-go`, `pane-safety`, `permission-mode`, `proxy`, `root-scan`, `safety-block`, `secrets`, `session-checks`, `setup-text`, `spend`, `task-files`, `pr-rules` and `work-conduct`. An off approval guard replaces its approval text with the off text and the request log command in both approval modes. Other guards can remove their optional rule text. An `off` value with a matching record also turns off the code checks that follow that value. After `init`, `settings-write` off removes the question about consent to write the hook settings. The file checks and the rules for `--yes` still apply.
- The guards `clone-rules`, `hook-runtime` and `launch-commands` have no setting, and their parts always run. The parts of `clone-rules` set the source and the target folder of a clone and form the arguments of git. Most of them run in the config load or in `init`, before factory can read the guard values. The parts of `hook-runtime` set the exit code of the hook and what it does with no factory folder. They choose the session that the hook acts for, and they bound the status line. The parts of `launch-commands` build and bound each command that factory runs: its arguments, environment, quoting, limits, accepted values and agent, with no shell. The launch folder checks refuse only folders that the record of a worker, the config and the fixed folders of the factory folder refuse too. The link stop of the work copy keeps each launch in a work copy with no link.
- A key for a guard that has no setting (`clone-rules`, `hook-runtime` or `launch-commands`) now gives a warning in `guard list`, `doctor` and `start`, and the guard stays on. `factory upgrade` removes the key.
- With `settings-check` off, factory skips optional checks of the file contents. It still stops if it cannot read all settings files, or, while `permission-mode` is on, if a file skips the permission prompts.
- `merge-quality` holds the checked head SHA, green CI at that SHA and the posted review of a releasable change. It is separate from `approval-merge`.
- New command `factory guard confirm` shows the full owner prefix and asks for consent to record it for this folder. It uses the same terminal rules as `guard set`. A new `init` records the prefix only in that terminal channel. An existing node with no prefix record can still start, but start prints a notice.
- If the guard store cannot be read, start, reboot, restart, worker new and worker resume stop with exit code 4. With `safety-block` on, a prefix mismatch also stops those launches. Doctor names the remedy. Start renders intact current role blocks again after a guard change. This includes the first start after a new `init` with a matching record. With a guard record and `safety-block` on, an edited role block must keep the text of each active `H` guard.
- After the update, some nodes with earlier guard records need new records before start can continue. Run `factory guard confirm` to record the prefix again. Run `factory guard set` to record the guard values again.
- A guard record that names the factory folder in other letter case keeps every guard on and stops the launch. `factory upgrade` in a terminal window, outside a session, writes the record again with the exact letter case. It writes only when the stored path is a folder and not a link, and its real path is the factory folder. When the write fails, the stop names the cause.
- With `context-limits` off, `worker list`, `status` and `board` show no `PREPARE` or `MAX` mark.
- With `board-edits` off, `item move` can set a stage that only a flow sets, `item update` can change the worker of an item that names one, and `item doc` can link a path with a part that starts with a dot. The item view shows such a path. A write for a hosted tracker kind goes to the local board files, and no write reaches an outside account. `start` gives no warning about another active machine. The role text does not have the board rules. A board file, a decision file and a doc link still use a plain relative path with no link. `item doc` still refuses `factory.local.yaml`, because the file holds the owner prefix and a worker must not see it. The 1 MiB limits of a linked doc and of a board commit, the refusal of an empty worker value and the reserved field names still apply. `item update` and `item unassign` keep the former-worker mark with every value. Both commands apply the cap of 30 former workers when they add a mark.
- With `dismiss` off, open work and commits that are not pushed do not stop `dismiss`. It does not fetch. The capped list of ignored files still applies. A read fault stops the dry run or free. Each run names the checks that did not run. `dismiss ID --closed` frees a worker that no closed item names and writes no decision row. The role text does not have the dismiss rules. `dismiss ID` without `--yes` is still a dry run. The removal still uses the plain `git worktree remove` and keeps the branch, and the path checks of the work copy and the inbox still stop. `--closed --ask-owner` still checks the facts that its request reports.
- With `file-link-safety` off, a link at `coordinator/`, `coordinator/CLAUDE.md`, `.factory/`, `.factory/roles/`, `.factory/roles/worker.md` or `.factory/backups/` does not fail the block and setup text checks of `doctor`. A link at `setup/`, `setup/roles/` or a setup file still fails the block check with every value. When the setup text check gets to that setup file, it warns that it did not check the file. `worker mark ID none` removes the hold file also when that file is a link, and it removes the link, not the file that the link names. A link at the workers folder or at the folder of the worker still stops that removal. The role text does not have the rule about the user config folder of Claude Code. Three link checks have no off value: the factory folder and the move and write paths at `upgrade`, and the exclude file of a clone. `upgrade` checks the paths of the factory folder before it reads the guard values, and again before it applies the changes. A later write check refuses a link at a move or write path of `upgrade` anyway. The check of the exclude file keeps its read off a link, also when the file has the entry already and no write follows.
- With `folder-trust` off, a folder that is not the top folder of a git work tree does not stop the scan. `upgrade` reads no setup text of such a received folder. The check for agent instruction files gives no warning. The coordinator text still says that the owner answers each trust question. The check of the factory list, the cap of the tracked files and the link check of a received folder still apply.
- With `git-safety` off, a commit of factory in `.factory/` can take staged changes and changes of the owner, and a git config there that names a program does not stop it. Git still runs there without its hooks.
- With `merge-quality` off, the coordinator text does not have the rule to merge only at the checked head SHA, with green CI there, a posted review and a releasable change. In owner mode, a merge still waits for the owner while `approval-merge` is on.
- With `owner-go` off, the role text does not require owner input with the prefix for a go. The rules about outside text and the notice in the `node send` file header stay. `decide` records an answer only for the request that the owner saw. `item record` does not check the linked approval requests of the item. It names the check that did not run. `decide` still needs a terminal window outside a session, and a request still gets one answer only. A request that the owner answered still cannot close again, and a relay still acts only on an approval point in its scope. A row of the board is never the proof of an owner answer.
- With `machine-limits` off, `worker new` does not read the free memory, the free disk space and the load of the machine, and it gives no warning about them. The worker text does not have the rules about heavy runs and the disk floor. `factory lock run` keeps its time limits.
- With `permission-mode` off, a settings file that skips the permission prompts does not stop `doctor`, `start` or the launch of a worker, and the safety block does not have the permission mode rule. Every launch still passes the auto permission mode. A settings file that the scan can not read still stops it.
- With `pr-rules` off, `item record` records a PR that is not merged or that merged into another base branch. Each such record names the checks that did not run. The role text does not have the rules about the PR watch, the record after a merge, the report of each merge, the work cycle, the push at the end of each phase and the pull request limit of a manager. The record still needs a known item and project and a setup that names the closed state. The PR must still be the PR of the repo of the project, not a fork, from the branch of the worker of the item, because another PR would close the item. `factory pr watch` still only reads and still ends when the PR gets another head.
- With `pane-safety` off, `worker reset` and `self reset` type their line with no check of the session state, the push and the resume notes. A typed line goes into a pane in a mode of tmux with no read of the screen. A stop can end the pane that runs the command, a held pane closes with no swap of the board, and `worker resume` starts a new conversation while a pane of the worker runs. `shutdown`, `reboot` and `restart` do not check the case of each worker before the first stop. The coordinator text does not have the rule about an idle worker before a reset. Factory still acts only on a tmux session that belongs to its own factory folder. The checks that choose the target pane, the limits of the typed text and of the mode answer, and the stop of a second resume of one session still apply.
- With `proxy` off, a launch uses the proxy that the config names with no health call, and it never starts without that proxy. The safety block does not have the rules about a proxy that does not answer and about the proxy display. A proxy id that the config does not define still stops the launch, and `factory doctor` still asks each proxy in use. For a proxy that does not answer, `doctor` warns that sessions start with that proxy and no health check.
- With `safety-block` off, an edited, missing or unreadable safety block, an owner prefix that differs from its record, and an edited or missing role block that lacks the text of an on guard do not stop a launch. `doctor` warns about such a safety block, and `upgrade` keeps an edited one. A link at the coordinator file, a guard store that can not be read and a safety block of a newer version, edited or not, still stop, and a launch never writes over a newer block.
- With `root-scan` off, the scan of the folder does not check which paths git tracks or ignores, and it gives no warning about file URLs, user folder paths or tracked texts that it did not read. Each other fault of the scan still stops `start` while its own guard is on. A tracked link of a received folder, a list of tracked files at its cap and a git that fails still stop the scan.
- With `secrets` off, a tracked text with a value like a token does not stop the scan of the folder. `doctor` skips the check of config values for tokens. `node send`, `worker new --assignment` and `item doc` skip the check of file contents for tokens. The role text omits the rules about keys and the environment of a process. Error output still hides token values.
- With `session-checks` off, `--yes` inside a factory session is the consent to the hook settings at `start`, `upgrade` and `worker new`. `dismiss --idle` accepts a pick from piped input, with a byte cap and a two-second limit. Inside a session, `dismiss ID --yes` and the pick of `dismiss --idle` free a worker only with `dismiss` off too, because a free in a session needs a closed item while `dismiss` is on. A relay and a closed free that logs the coordinator as its decider still need the coordinator pane. The commands that only the owner runs, such as `decide`, `guard set` and `guard confirm`, still need a terminal window outside a session. `init`, the registration of a folder by `upgrade` and `upgrade --overwrite safety` keep their session rules. `dismiss --idle` still frees only workers of the idle list, and `self reset` still types only into the coordinator pane that factory started.
- With `setup-text` off, setup text that the owner did not accept does not stop `start`, `upgrade` or `doctor`, and a worker gets its setup text without the acceptance check. A worker can start or reset when its hook settings lack an event. The coordinator keeps its own reset checks. The role text does not have the rule about its source. A link at a setup file, a setup text that is not plain text and a hook settings file that is a link or does not parse still stop. A work copy with no hook settings file still stops the start or reset of its worker.
- With `spend` off, `start` in a session that runs already resumes each recorded worker that has no live pane, only with the id of its own last session. Each of these sessions starts and uses tokens. The role text does not have the rules about usage limits, about a coordinator that does not produce and about one work copy for each worker. The plan checks of a new worker still refuse the id of the node, of a child or of a recorded worker.
- With `task-files` off, `node send` does not check the task file for control or hidden characters, or that the state repo of the child ignores the inbox. `node send` and `worker new --assignment` accept a task file below a folder that starts with a dot. Each of these runs names the checks that did not run. The role text does not have the rules about task files. `factory.local.yaml` is still never a task file, because it holds the owner prefix. A task file still goes only into the inbox of a child, as a new private file, and a link, another owner or a full inbox still stops the send. A task file is still a plain text file with no link on its path and no change during the read. The header fields of a task file still refuse control and hidden characters, because the header tells the child who sent the file. The report file is still written only in its own folder.
- With `work-conduct` off, the role text, the work rules and the safety block do not have the rules of conduct, such as the final denial, the checks of a claim, the watch reruns, the questions and milestones of a worker, the lessons file, the start of a session and the writing rule. The numbered rules that stay have no gap. `factory doctor` still fails a lessons file that is a link or is past its limits, because the limits bound the standing instructions that a session reads.
- Doctor gives one `guards` check with off counts, each direct proxy, unmatched local values, the prefix record and the own file rules. If all 29 local `off` values lack a match, it gives one warning. After it checks the config and the store, it names `factory guard set --all off`. Its JSON output gives the record time of each off guard. Start prints one summary line when it has a value or notice to show.
- `upgrade` adds Edit deny rules for the own config files, owner stores and session settings after consent. Doctor warns when a rule is absent, and start prints a notice without a new question. The root scan accepts the own settings file with these rules.

Platforms and help

- On native Windows, every command exits with code 1 and prints the hint to use WSL. macOS and Linux are the supported systems. `factory start` needs tmux 3.0 or newer and `claude` on the PATH.
- New command `factory help words`. It prints one plain sentence for each word that factory uses. `--json` prints the same list.
- New command `factory machine`. It reads the free memory, the free disk space of the factory folder, the load and the count of processors, on macOS and on Linux, and judges them against `limits.memory_free_min_pct`, `limits.disk_free_min_gb` and `limits.load_max`. Each fact has a value, a limit and a verdict: `ok`, `fail` or `unknown`. A program that fails or is too slow, and an output that does not parse, give `unknown`. The exit code is 0 for every verdict. `--json` prints the facts and the key `power`: `source` is `ac`, `battery` or `unknown`, and `percent` is a whole number from 0 to 100 or null. The power comes from `pmset -g batt` on macOS and from `/sys/class/power_supply` on Linux. The text output has no power line.
- Error messages, hints, the text of an internal error and the question of `init` show a control character as `?`, as the other text output does.

Install

- You install factory from an early-access tag `v0.2.0-ea.N` of the git repo. The guide clones the repo and runs `git checkout --detach <sha>`. Then `npm ci` and `npm pack` build a package file with the new script `prepare`, and `npm install --global ./dean0x-factory-0.2.0.tgz` installs it. `<sha>` is the full 40-character commit SHA of the tag. The guide first checks with `git ls-remote` that the tag points to `<sha>`, so the build is the commit that was checked and not the tag name. The steps work with npm 10 and npm 11. npm 10 can not make a package file from a GitHub URL, so the guide uses a clone.
- `package.json` now has `"private": true` and keeps `publishConfig`. FAC-M10 removes `private` after the owner writes the decision id.
- The package now holds the guide `docs/quick-start.md`. It lists the prerequisites with their checks, the install, the update, the tmux keys and the known limits.
- A `v0.2.0-ea.N` tag is no release. There is no GitHub Release and no npm publish. `factory version` prints `0.2.0` for every build on line 1, and the full commit SHA of the build on line 2.
- CI proves the install from git on Linux and on macOS with `npm run install-check`.
- The README has a section for outside users: the status of the project, what the ids in `docs/` mean, and how to report a problem. The guide `docs/quick-start.md` now installs from the public repo, with no login.

Security

- `start` and `doctor` find a Claude settings file that skips the permission prompts, that sets or clears an `env` variable whose name starts with `FACTORY_`, or that sets the proxy or the credential of the session in `env`, in `coordinator/`, in a project folder or at a tracked path. `doctor` fails and `start` exits with code 4. A settings file in `coordinator/` or in a project folder that runs a command (a hook, a status line or a key helper) stops them too. The hook and the status line that `factory` writes itself do not count.
- The stop for a status line that `factory` did not write now tells the owner to check the command first, then names the way to keep it: set `session.statusline` in `factory.local.yaml` to it, and `factory` runs it and shows its output. A stop for a hook or a key helper only does not get this sentence.
- A check of a security boundary that can not finish stops `start` with exit code 4, and `doctor` fails: git fails, a settings folder holds more than 64 settings files, or a settings file can not be read.
- The token scan names a tracked file that holds a NUL byte (a binary file or a file in UTF-16) as not scanned. A base64 secret that holds a slash and no plus sign is no longer taken for a path.
- `start` and `doctor` warn about a rule that allows a whole tool and about a setting that approves project MCP servers.
- `init` and `start` exit with code 4 when the config repo tracks `factory.local.yaml`, a path in `.factory/` or a path in `coordinator/`, or when git does not ignore the local file or the state folder. `doctor` reports it.
- `doctor` fails, and `start` exits with code 4, when a tracked text file holds a value that looks like a password or a token. The message names the file and never prints the value.
- A clone URL with a password, a token or a user name in an `https://` URL is refused (exit code 2) before any clone. `init` never writes such a value.
- A project path that is outside the factory folder, or reserved, is refused (exit code 4) before any clone.
- A received factory needs your acceptance of the setup text and of every other tracked file before `start` runs. A tracked link stops the command with exit code 4. A list of tracked files over its cap stops `start` with exit code 4 on every factory, and `init` too on a received factory.
- Only `init` in a terminal window outside a factory session writes the record of a `delegated` approval point.
- `init`, `upgrade` and `start` exit with code 4 for a link, or for a path that resolves outside the factory folder, in `setup/`, in `coordinator/` or in the backup of a block.
- The factory list and the stores of the approval records and of the setup acceptances are files of mode 600 in a folder of mode 700. `factory` refuses a file that another user owns or that a group or other user can write.
- `upgrade --overwrite safety` is for the owner. It exits with code 4 inside a factory session.

## 0.1.0 (not released)

- `factory init` creates a node: `factory.yaml`, `CLAUDE.md` and a `.factory/` state folder with its own git repository. It writes `CLAUDE.md` and `factory.yaml` in one step each. If a step fails, it removes only what it made, and the error names each step that it could not undo.
- `factory doctor` runs eleven checks and exits 1 when one fails.
- `factory upgrade` migrates the config and the state, and refreshes the managed blocks. It backs up first, keeps the last 5 backups, and restores the files when a step fails. The error names each file that it could not restore.
- `factory version` and `factory help`.
- Schemas with a version for `factory.yaml` and `.factory/node.json`, and a migration runner.
- Managed blocks in `CLAUDE.md` and `.factory/protocol.md`. A block that a person edited is never replaced without `--overwrite`.
- A secret scan of the config, and a proxy URL check with a health check.
