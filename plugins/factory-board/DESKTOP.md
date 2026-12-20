# Pulse in Claude Desktop

The Pulse pane shows Limits, the open request count, Workers and the source queue line. The Requests, Queue, Machine and Board boxes follow.
The Workers box shows item titles, time in phase and the Tokens column when space permits.
The widget shows the session header, the Limits lines and the open request count.
It reads the `┌─ Limits ` start, the `└…┘` end of that box and the next `── Requests open: <n>` line.
If a marker is absent, the widget shows a fault. If the process fails, the widget shows the fault and keeps the last good lines.

## Requirements

- Use a factory build that shows the Limits box in `factory board`.
- Use a Claude Desktop build with the early-access mod API from Claude Code 2.1.326.
- Install [tokenmeter](https://github.com/dean0x/tokenmeter) 0.7.0 or newer for Limits.
- For source sync, Tokens and the source queue line, use tokenmeter 0.11.0 or newer.
- Use Node 22 or newer for tokenmeter.
- Sign in to tokenmeter.

## Task estimates and source queue

Open Pulse to let the mod refresh usage apart from the board read.
The mod runs collect at most once in 5 minutes. The values fill by themselves, with no schedule to set.
Tokens needs enough finished tasks before it can show an estimate.
Factory sends this home's task source after each change to the open set, a stage or an assignment.
It also sends the source after `worker new` or a worker stop that changes a pane.
Other sync clients keep their data. `factory board` only reads.
The task key is `factory:<home tag>:<item id>`. The queue source is `factory-<home tag>`, for example `factory-0a1b2c3d`.
In Tokens, `-` means no estimate, `?` means unreadable, and `open` means no upper bound. A queue line with `?` has a count but no readable range.

## Install and set options

1. Follow the [mod install steps](README.md#install) in a Claude Code terminal session. Select **Install for you**.
2. In your shell, run `command -v factory` and `command -v tokenmeter`. Use the absolute paths those commands show.
3. In Claude Code, open `/plugin`, then select **Installed**. Select **Factory board**, then **Configure options**.
4. Set the options at user scope. Use absolute paths without shell quotes or arguments.
5. Start a local Claude Desktop Code session in your factory folder. Use `/board` to open the pane.

The desktop app's PATH can differ from your shell's PATH. Absolute program paths let the mod use the correct programs.

| Option | Value |
| --- | --- |
| `command` | Absolute path from `command -v factory`. |
| `tokenmeter` | Absolute path from `command -v tokenmeter`. |
| `usageDataDir` | Absolute path of your custom tokenmeter data folder. Leave empty for the default folder. |
| `home` | Factory folder. Leave empty to let factory find it from the session folder. |
| `refreshSeconds` | Seconds between reads, from 5 to 300. The default is 10. Use a larger value for fewer reads. |
| `open` | `asked` opens the pane on `/board`. `auto` requests the pane at session start. |

The mod reads board text only while the widget is visible. The early-access mod API can change in later builds.

## Read the two sets of limits

The header shows the current Claude Code session's context and limits.
The Limits box shows the quotas, burn rates and token counts from tokenmeter.
The limits can differ because the header and the box use different sources.

## If the panel shows no numbers

| Panel line | What to do |
| --- | --- |
| `Tokenmeter is not installed or cannot start. Check the program path.` | Install tokenmeter or correct the `tokenmeter` path. |
| `No usage data. Run factory usage refresh.` | Keep Pulse open for the next refresh. If the line stays, check the meter version and sign-in. |
| `Use tokenmeter 0.7.0 or newer.` | Update tokenmeter. Confirm that the option points to the new program. |
| `Use Node 22 or newer for tokenmeter.` | Install Node 22 or newer. Make sure the desktop session can start that version. |
| `Tokenmeter refused the call. Check the usage options.` | Check the program and data folder options. |
| `Tokenmeter could not read usage. Check tokenmeter status.` | Run `tokenmeter status` in your shell with the same data folder. |
| `Tokenmeter could not read its store. Check the usage data.` | Check the tokenmeter store with `tokenmeter doctor`. |
| `The usage store needs a newer tokenmeter. Update tokenmeter.` | Update tokenmeter to a version that can read your store. |
| `The tokenmeter store is too large. Check the usage data.` | Check the data folder and see the tokenmeter guide for store limits. |
| `Tokenmeter refused the data folder. Check the usage data path.` | Set `usageDataDir` to the absolute path of the folder that your collect schedule uses. |
| `Tokenmeter could not find its source folder. Check tokenmeter setup.` | Check the source folder in your tokenmeter setup. |
| `Tokenmeter is busy. Try again after collect ends.` | Wait for collection to finish and let the widget refresh again. |
| `No usable answer from tokenmeter.` | Run `tokenmeter status` in your shell. Check that the selected program is tokenmeter 0.7.0 or newer. |
| `Cannot run tokenmeter.` or `Cannot run tokenmeter (…).` | Check that the program path points to an executable file. Run `tokenmeter status` in your shell. |
| `The tokenmeter answer is too large.` | Run `tokenmeter status` in your shell. Check the data folder and the size of the answer. |
| `Tokenmeter did not answer in time.` or `Section read timed out.` | Wait for the next refresh. If the fault returns, check `tokenmeter status` in your shell. |
