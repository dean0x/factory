# Quick start

This guide takes you from the install of factory to your first worker.

Each step names its place:

- **A terminal window outside the factory session.** Use a normal terminal window. Do not use a pane of the tmux session that `factory start` makes.
- **The factory folder.** Make it the current folder, then run the command.
- **Ask the coordinator.** Type the request in the pane of the coordinator.

In the examples, `~/work/web` is your own project repo. `~/work/web-factory` is your own factory folder.

## 1. Versions

Factory is on the npm registry as `@dean0x/factory`. The code is in the public GitHub repo `dean0x/factory`.

Each version has a tag `vX.Y.Z` in the repo and a GitHub Release with its notes. The release workflow of the repo publishes the version to npm with provenance. The npm page of the package shows the commit and the workflow run that built each version.

`factory version` prints the version on line 1. Line 2 names the full commit SHA of the build.

Factory is before 1.0. The commands and the config files can change in a minor version. `factory upgrade` migrates the config and the state (part 11).

## 2. What you need

Run each check in a terminal window. Each check must show the result in the last column.

| You need | Check | The check shows |
| --- | --- | --- |
| macOS, Linux, or Windows with WSL | `uname -s` | `Darwin` or `Linux` |
| Node.js 22 or newer | `node --version` | `v22` or a higher number |
| git | `git --version` | version 2.28 or newer |
| tmux 3.0 or newer | `tmux -V` | `tmux 3.0` or a higher number |
| Claude Code 2.1.224 or newer | `claude --version` | `2.1.224` or a higher number |
| An npm prefix that your user owns | `npm prefix --global` | a folder that your user owns |
| The GitHub CLI, logged in | `gh auth status` | that you are logged in to github.com |

The checks of your access to GitHub are in part 3. Do them after you set up your credentials.

Native Windows does not work. Every command exits with code 1 and says to use WSL.

With a git older than 2.28, `factory init` cannot make the git repo of the factory folder. `factory doctor` warns when Claude Code is older than 2.1.224.
**Your own login and subscription.** Use your own Claude Code account on your own subscription. Use one login on this machine. The plan must allow auto mode, because factory starts all its sessions in auto mode. This guide gives no command for this check. Start `claude` in a terminal window. Read the account and the plan that it shows. If you can not tell, stop and check your plan first.

## 3. Credentials

Never use `sudo` for a command in this guide. Use a Node install that your user owns, for example one that a Node version manager made. Then `npm install --global` writes only in folders of your user.

Choose one path to GitHub.

The install of factory from the npm registry needs no login. A path gives you access to your project repos, which can be private.

**Path A: an SSH key.** Place: a terminal window. Read this rule first. Run the command below before any other command that uses an SSH URL.

The first time, ssh shows the host key fingerprint of github.com and asks if you trust it. Compare the fingerprint with the list "GitHub's SSH key fingerprints" on docs.github.com. Answer `yes` only if the fingerprint is on that list. If it is not on the list, answer `no` and stop.

Then run this once:

```sh
ssh -T git@github.com
```

The command must show a message with your GitHub user name. This is your check of SSH access to GitHub.

**Path B: no SSH key.** Use HTTPS with the GitHub CLI, in a terminal window:

```sh
gh auth login
gh auth setup-git
```

`gh auth login` asks you to log in. Keep the default place where gh stores the token. `gh auth setup-git` makes git use gh for the credentials of github.com. Then use the `https` URL of each project repo.

Never put a token in a URL. Never write a token in a command or in a file.

### Check your access

Place: a terminal window. Do these checks after you finish your path. Each check must show the result in the last column.

| You need | Check | The check shows |
| --- | --- | --- |
| Read access to each project repo | `git ls-remote <url> HEAD` | one line |

In the last row, replace `<url>` with the URL of your project repo.

## 4. Install

**Step 1. Remove an earlier install.** Do this step only if you installed factory before from a package file, a tag build or `npm link`. Place: a terminal window, in any folder.

```sh
npm rm -g @dean0x/factory
```

This step is a clean-up. It removes the old command and keeps your factory folders.

**Step 2. Install.** Place: a terminal window, in any folder.

```sh
npm install --global @dean0x/factory
```

The package has no runtime dependencies and no install scripts.

**Step 3. Check the result.** Place: the terminal window of Step 2.

```sh
factory version
```

It must print the version on line 1 and `commit <sha>` on line 2, with a full 40-character commit SHA. If the check fails, stop and report the problem (part 13).

If your shell does not find `factory`, check that the folder `bin` inside the output of `npm prefix --global` is in your PATH.

## 5. Make your factory

Place: a terminal window outside the factory session, in your project repo.

```sh
cd ~/work/web
factory init
```

`factory init` asks no question about the folder. For a project repo, it makes the factory in a folder beside the repo, for example `~/work/web-factory`, and prints what it made. The command clones the project repo into that folder. It also writes the Claude Code settings of the coordinator and prints the change. If Git has no `user.name`, Factory uses your login name and says how to change it. If it has no login name, it uses `owner`. Use `--owner-name` to set the name yourself.

After that, Claude Code can ask if you trust the factory folder. Read the question, then answer in your terminal window.

Place: the factory folder.

```sh
cd ~/work/web-factory
factory doctor
```

`factory doctor` checks the factory, its config and its state. It exits with a code other than 0 when a check fails. Fix each failure before you go on.

To give your factory to another person, see [Share a factory](https://github.com/dean0x/factory/blob/main/docs/commands.md#share-a-factory).

## 6. Start

Place: a terminal window outside the factory session, in the factory folder.

```sh
cd ~/work/web-factory
factory start
```

`factory start` starts the tmux session of the factory and attaches your terminal window to it. The coordinator is a Claude Code session. It runs in the window `view`.

To see the tmux calls first, run `factory start --dry-run`. It starts no session and changes no file.

A second `factory start` does not start a second coordinator. It attaches to the session.

## 7. Move in tmux

Factory sets no tmux key and no prefix. The default keys work. A personal tmux config can change them.

The session has two windows:

- The window `view` has the coordinator in the left pane and the board slot in the right pane.
- The window `workers` has one pane for each worker. It is empty until you make a worker.

Use the names of the windows, not their numbers.

The prefix is `Ctrl-b`. Press it, release it, then press the key:

| Key after the prefix | What it does |
| --- | --- |
| Arrow keys | Select the pane in that direction. |
| `o` | Select the next pane. |
| `n` | Go to the next window. |
| `p` | Go to the previous window. |
| `w` | Show the window tree. Choose a window by its name. |
| `z` | Zoom the pane to the whole window. Press it again to zoom out. |
| `[` | Enter copy mode. You can scroll back in the pane. |
| `d` | Detach from tmux. The sessions do not stop. |

To leave copy mode, press `q` without the prefix.

After `factory start`, your terminal window is inside tmux. To type the next commands, press `Ctrl-b`, then `d`, or open a second terminal window. To come back, run `factory start` again.

## 8. Make the first worker

In this guide, a worker is a Claude Code session in its own work copy of one project. You can also [start a worker in a folder of yours](https://github.com/dean0x/factory/blob/main/docs/commands.md#start-a-worker-in-your-own-folder). The factory session must run, so run `factory start` first.

**Step 1. Write the assignment.** Place: the factory folder. Make a plain text file under `.factory/orders/`, for example `.factory/orders/assignment-1.md`. Write in it what the worker must do. The file can have at most 1 MiB.

**Step 2. Make the worker.** Place: a terminal window outside the factory session, in the factory folder.

```sh
cd ~/work/web-factory
factory worker new alpha --project web --assignment .factory/orders/assignment-1.md
```

`alpha` is the ID of the worker. Choose a short name. `web` is the ID of a project. The list of projects in `factory.yaml` holds the IDs.

The command makes a work copy on the new branch `worker/alpha`, and a pane in the window `workers`. It also writes the Claude Code settings of the work copy and prints the change.

You can also ask the coordinator to make the worker.

## 9. Status, stop and resume

Place: the factory folder, or ask the coordinator.

```sh
factory status
factory worker list
factory worker stop alpha
factory worker resume alpha
```

`factory status` shows each worker with its state, its work item and its idle state. `factory worker list` shows each worker with its pane, its state and its context percent. If a state is `waits`, a dialog waits for an answer in the pane of that worker.

`factory worker stop alpha` ends the program of the pane and closes the pane. `factory start` and `factory reboot` then leave the worker stopped. `factory worker resume alpha` starts a stopped worker again in a new pane. It continues the earlier conversation when the worker has a valid last-seen record. If that record is lost, the saved session id can be enough.

The work items are on the local board. Place: the factory folder.

```sh
factory track add web --name "The web shop"
factory item add --title "Fix the login page" --track web --field priority=P1
factory item list
```

The command `item add` needs a `board` block in `factory.yaml`. The package holds a sample with that block, `examples/factory.board.yaml`, in the folder of the installed package. Copy the block into your `factory.yaml`. No command needs python3, jq or glow. See [Use the local board](https://github.com/dean0x/factory/blob/main/docs/commands.md#use-the-local-board).

To give the worker a task from a file, run `factory send alpha --file - < task.md`.
Run `factory watch alpha` in the background to get a report when the worker has an answer or needs you.
If a pull request is open, run `factory pr merge PR --wait` in the background. Replace `PR` with its number.

## 10. Dismiss a worker

Dismiss a worker when its work is done. Run the command from the factory folder, or ask the coordinator.

```sh
factory dismiss alpha
factory dismiss alpha --yes
```

The first command is a dry run. It prints the steps and changes nothing. Read it.

The second command frees the worker. It ends the pane, removes the work copy and deletes the record. The inbox, notes and other worker files move to a reviews folder. The output names the destination and any files that stay in the worker folder. The branch `worker/alpha` stays. If your watch reports `ended` after the dismiss, that is normal.

A changed or untracked file in the work copy gives `STUCK:`. So does a separate git repo in a folder with tracked files, and a detached HEAD that no branch holds. Older commits that only the work copy names do not stop the command. The free keeps them in the clone under `refs/factory/kept/` and names them (see [Dismiss a worker](https://github.com/dean0x/factory/blob/main/docs/commands.md#dismiss-a-worker)). The command does not look for work that is not pushed.

## 11. Update

**Step 1. Push the work.** Place: the pane of each worker, or ask the coordinator. The reboot in Step 5 stops every worker. Ask each worker to push its work.

**Step 2. Find the new version.** Place: a terminal window, in any folder.

```sh
npm view @dean0x/factory version
```

The command prints the newest version. The GitHub Release of each version on the repo page has its notes.

**Step 3. Install the new version.** Place: a terminal window, in any folder.

```sh
npm install --global @dean0x/factory@latest
factory version
```

Line 1 of `factory version` must print the new version.

Claude Code runs `factory hook` from the settings of each session. After the install, the live sessions use the new program for the hook at once.

**Step 4. Upgrade the factory.** Place: a terminal window, in the factory folder.

```sh
factory upgrade --dry-run
factory upgrade
```

The first command shows the plan and changes no file. If it names an uncommitted edit that stops the upgrade, follow the Git instructions before you continue. The second command migrates the config and state and updates the managed blocks and template files.

**Step 5. Reboot.** Place: a terminal window outside the factory session, in the factory folder.

```sh
factory reboot
```

The command stops every worker and starts each one again with its session id. A worker that you stopped with `worker stop` stays stopped. Outside the factory session, it also ends the tmux session and starts it again. It prints the command that attaches.

**Step 6. Look at the panes.** Place: the factory session.

Claude Code can ask again if it may use a folder of the factory. If it does, `reboot` names the pane. `factory look` shows the session as waiting and names the pane. Answer the question in that pane. Factory does not answer it.

## 12. Known limits

- **The board pane.** The right pane of the window `view` runs `factory item list --follow`, so it shows the board. If that program ends, the pane stays as it is, and nothing starts it again.
- **Work items.** `factory status` shows the id of the open item of a worker only when the factory has a `board` block that names a worker field. Without that block, it shows `unknown` as the work item of each worker, and `no` as its idle state. Then `factory dismiss --idle` lists nothing.
- **devflow.** Factory has no devflow setup yet. If you want devflow, install it as a normal Claude Code plugin.
- **The installed commit.** The command `npm ls --global @dean0x/factory` shows the version only. Line 2 of `factory version` shows the commit of the build. Give both lines in a problem report.

## 13. Report a problem

Open an issue in the repo `dean0x/factory` on GitHub. Give:

- The command that you ran, and the text that it printed.
- The output of `factory version` and `factory doctor`. Place: a terminal window, in the factory folder.
- The output of `node --version`, `npm --version`, `claude --version` and `tmux -V`.

Remove each token and each key from the text before you send it.
