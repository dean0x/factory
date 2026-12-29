# Pulse: the factory board mod

Pulse shows the factory board beside the chat. The header shows the session context percent, session limits and the UTC time of the last successful read.
The pane shows Limits, the open request count, Workers and the source queue line. The Requests, Machine and Board boxes follow.
The Workers box shows item titles, time in phase and the Tokens column when space permits.

The desktop widget shows the header, the Limits lines and the open request count. It reads the `┌─ Limits ` start, the `└…┘` end of that box and the next `── Requests open: <n>` line.

## Meter data

Use tokenmeter 0.7.0 or newer for Limits. For source sync, Tokens and the source queue line, use tokenmeter 0.11.0 or newer.
Install tokenmeter 0.11.0 or newer. Open Pulse to let the mod refresh usage apart from the board read.
The mod runs collect at most once in 5 minutes. The values fill by themselves, with no schedule to set.
Tokens needs enough finished tasks before it can show an estimate.
Factory sends this home's task source after each change to the open set, a stage or an assignment.
It also sends the source after `worker new` or a worker stop that changes a pane.
Other sync clients keep their data. `factory board` only reads.
The task key is `factory:<home tag>:<item id>`. The queue source is `factory-<home tag>`, for example `factory-0a1b2c3d`.
In Tokens, `-` means no estimate, `?` means unreadable, and `open` means no upper bound. A queue line with `?` has a count but no readable range.

## Install

Install a factory build that shows the Limits box in `factory board`.
The mod uses the early-access mod API of Claude Code 2.1.326. Later builds can change this API.
For desktop setup, see the [desktop guide](DESKTOP.md).

At the prompt of a Claude Code terminal session, run:

```text
/plugin install factory-board --marketplace dean0x/factory
```

Claude Code 2.1.339 and later install the mod at user scope, with no question. An earlier version asks you to confirm the marketplace and to select a scope.
To set the options later, run `/plugin configure factory-board@factory`.
Run `/board` to open the pane. The default opens no pane until you ask.

## Options

Set these fields in the plugin options of Claude Code at user scope:

| Field | Default | Use |
| --- | --- | --- |
| `command` | `factory` | Program name without `/`, or an absolute path. Do not add arguments or shell quotes. |
| `home` | empty | Factory folder. With no value, factory finds the home from the session folder, also from the project folder that it cloned. |
| `tokenmeter` | empty | `tokenmeter` or an absolute program path. Leave empty to use the factory default. |
| `usageDataDir` | empty | Absolute path to a custom tokenmeter data folder. Leave empty to use the tokenmeter default. |
| `refreshSeconds` | `10` | Whole seconds from 5 to 300. The mod holds a value outside this range to the nearest end. |
| `open` | `asked` | `asked` waits for `/board`. `auto` asks for a pane at session start. |

When factory is not on the session PATH, set `command` to its absolute path.
A path with spaces stays one argument. The mod does not start a shell.
An empty or blank `command` uses `factory`. An invalid path shows an option hint and starts no program.
The mod omits each empty usage option.
When an automatic pane has too little room, Claude Code leaves it undrawn. Run `/board` to open it at any width.

## Refresh and faults

The mod runs `factory board --width N` only while the pane is visible.
It uses the last body width, held from 40 to 120 columns. A resize takes effect at the next tick.
At most one run stays open. Each run has an explicit timeout: the refresh interval, at most 30 seconds.
The timer stops when the session ends.

The mod keeps at most 400 plain text lines. It removes terminal controls from process text.
The Limits box and request count come before the worker rows, within this cap.
If the board lacks a marker, the widget shows a fault instead of part of the result.
A process failure shows one fault line and keeps the last good text with its UTC time.
A later valid read clears the fault. The mod reads no shared board file or JSON.
The mod runs `factory usage refresh` as a separate process. It uses the same usage options as the board read.

## Update

From a shell, run:

```sh
claude plugin update factory-board@factory
```

Then run `/reload-plugins` in the Claude Code session.
The mod ships through this repo's marketplace. The npm package does not contain it.

## Tests

From the repo root, run:

```sh
npm run test:mod
npx vitest run test/unit/board-contract.test.ts
```

`npm run test:mod` runs `claude plugin validate plugins/factory-board`, `claude plugin validate .` and `claude plugin test plugins/factory-board`. CI runs it on Linux and macOS.

The contract test compares `test/board.txt` with `factory board --width 100` for one shared fixture home.
It also checks `test/board.json` and `test/board.ts`. The mod test host imports code modules, so it uses the generated text export.
To refresh all three files after an intended text change, run:

```sh
UPDATE_BOARD_FIXTURE=1 npx vitest run test/unit/board-contract.test.ts
```
