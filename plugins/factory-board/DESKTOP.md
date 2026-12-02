# Factory board in Claude Desktop

The pane shows the full factory board. The Usage section comes last.
The desktop widget shows the session header, the Usage section, then the open request count.
If the board has no Usage section, the widget shows the header and the request count.
If a refresh fails, the widget shows the fault and keeps the last good lines.

## Requirements

- Use a factory 0.2.0 build that shows `Usage` in `factory board`.
- Use a Claude Desktop build with the early-access mod API from Claude Code 2.1.326.
- Install [tokenmeter](https://github.com/dean0x/tokenmeter) 0.7.0 or newer. Use Node 22 or newer.
- Set your own collect schedule. See [Keep the numbers fresh](https://github.com/dean0x/tokenmeter#keep-the-numbers-fresh).

Factory never runs `tokenmeter collect`. It reads the last result with `tokenmeter status`.

## Install and set options

1. Follow the [mod install steps](README.md#install) in a Claude Code terminal session. Select **Install for you**.
2. In your shell, run `command -v factory` and `command -v tokenmeter`. Use the absolute paths those commands show.
3. In Claude Code, open `/plugin`, then select **Installed**. Select **Factory board**, then **Configure options**.
4. Set the options at user scope. Use absolute paths without shell quotes or arguments.
5. Start a local Claude Desktop Code session in your factory folder. Use `/board` to open the pane.

The desktop app's PATH can differ from your shell's PATH. Absolute program paths let the mod use the correct programs.

| Option | Value |
| --- | --- |
| `command` | Absolute path from `command -v factory`, for example `/Users/example/bin/factory`. |
| `tokenmeter` | Absolute path from `command -v tokenmeter`, for example `/Users/example/bin/tokenmeter`. |
| `usageDataDir` | Absolute path of your custom tokenmeter data folder, for example `/Users/example/usage-data`. Leave empty for the default folder. |
| `home` | Factory folder. Leave empty to let factory find it from the session folder. |
| `refreshSeconds` | Seconds between reads, from 5 to 300. The default is 10. Use a larger value for fewer reads. |
| `open` | `asked` opens the pane on `/board`. `auto` requests the pane at session start. |

Only set the two usage options on a factory build with the Usage section.
The mod refreshes the widget only while it is visible. The early-access mod API can change in later builds.

## Read the two sets of limits

The header shows the current Claude Code session's context and limits.
The Usage section shows the limits and token counts that tokenmeter reports.
The limits can differ because the header and the panel use different sources.

## If the panel shows no numbers

| Panel line | What to do |
| --- | --- |
| `Tokenmeter is not installed or cannot start. Check the program path.` | Install tokenmeter or correct the `tokenmeter` path. |
| `No usage data. Factory never runs tokenmeter collect. Set your own collect schedule.` | Set your collect schedule. Set the same data folder in the mod if you use a custom one. |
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
