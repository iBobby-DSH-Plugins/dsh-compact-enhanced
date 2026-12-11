# dsh-compact-enhanced

An enhanced compaction plugin for DeepSeek Harness: queueable, cancellable, and with user-friendly status hints.

Verified in the Web UI served by DSH 0.2.2-rc.1 and the Desktop-bundled
0.2.2-rc.5 runtime. Both checks cover multiple compactions, ordinary messages,
and removal from the mixed queue. Desktop window interaction has not been tested.

## Quick start

```bash
dsh plugin --profile web add github:iBobby-DSH-Plugins/dsh-compact-enhanced
```

```text
# Run compaction.
/compact
# Cancel compaction.
/compact-cancel
```

## Why this exists

The built-in `/compact` command has two limits that hurt on a slow or unstable
upstream:

- **It refuses instead of queueing.** A manual compaction rejects whenever the
  agent is not idle, so the request is lost in the middle of a running turn.
- **It cannot be stopped from the UI.** The command request stays open for the
  whole summarization run, and the composer ignores submissions while a command
  is in flight. A summarizer that hangs without streaming leaves nothing to
  press and nothing to type.

This plugin runs manual compaction in the same order as queued follow-ups.
You can submit **message A → `/compact` → message B → `/compact` → message C**.
Each compaction runs after the earlier messages, then DSH sends the next
message using the saved context.

## Commands

| command | behavior |
| --- | --- |
| `/compact` | compact after earlier queued messages and before later queued messages |
| `/compact-cancel` | abort the running compaction, or remove the next queued request when none is running |

Both commands reject arguments. Pending compactions appear in the same list
as queued messages, at their submitted positions. Each compaction row has a
trash button that removes that request. Cancelling a running compaction lets
the queue continue when the summarizer stops.

If compaction fails or an earlier turn is interrupted, later compactions
are skipped and the messages stay in the native queue until DSH next starts
processing it. If there is no compactable history, the queue continues
automatically. Messages explicitly sent as steering can still join an active
turn.

The cancel row settles once the abort reaches the summarizer: it reads
`Compaction cancelled.` when the run ended, and `Cancellation requested; the
summarizer has not stopped yet.` when the run ignored the abort within
`cancelTimeoutMs`.

## What the transcript shows

The transcript shows the standard compaction card after the summary lands.
The native queue shows pending requests. The command lifecycle still
records the outcome against the original command id:

- `Compacted 42 history items (~12,345 tokens).`
- `No compactable history yet.`
- `Compaction cancelled.`
- the documented failure text for `busy`, `changed`, `summary`, `commit` and `persistence`.

The extra `command/done` is deliberate: the command service closes the request
as soon as the handler returns (that is what frees the composer), so the only
way to report the background outcome on the same row is a second lifecycle edge
for that id. Clients fold it into the existing row.

## Live status hint

The `/compact` row in the slash menu is a status line, not a fixed sentence. It
answers "what is happening right now", and appends the current session token
estimate when there is one:

| state | row text |
| --- | --- |
| idle | `Ready · 12.3k token` |
| waiting for earlier messages | `Queued · 12.3k token` |
| summarizer running | `Compacting · 12.3k token` |
| no measurable tokens | `Ready`, `Queued` or `Compacting` alone |

The token label uses one decimal place and a fixed `k` unit, Claude Code style:
`3.9k token`, `12.0k token`, `0.9k token`. It is omitted entirely when the
estimate is zero or no token meter is reachable, so the row never shows
`0.0k token`.

The `/compact-cancel` row mirrors the same state: `Cancel the next queued
compaction`, `Cancel the running compaction`, or `No queued or running
compaction to cancel`.

This is implemented at the command catalog boundary: the plugin replaces the
`compact` descriptor in `commands.list()`, dropping the built-in definition id
so the client cannot re-localize the description back to its generic copy, and
republishes `commands/change` whenever the state changes so the next menu open
refetches. The trade-off is that the row shows the raw command name and loses
the built-in localized label and icon; the live status is the point.

## How it works

- The command registry refuses two global registrations of one name, so the
  bundle layer disables the built-in `command-compact` row and this plugin
  registers its own `/compact` under that name. If a profile still mounts the
  built-in row, the duplicate registration is caught: the plugin logs a warning,
  keeps `/compact-cancel` mounted, and leaves the built-in command in place.
- The compaction seam is not reachable from the profile root: agent presets mount
  it inside an isolated per-agent group, and in practice `agent.ctx` does not
  expose it either. The plugin therefore runs whichever `compact` definition the
  agent resolves through `commands.find` — normally the preset-mounted command,
  whose handler closes over the isolated service. That handler runs in the
  background with the plugin's own `AbortSignal`. When no other definition
  exists, the plugin falls back to an engine reachable from its own context;
  when neither is reachable the command reports that compaction is unavailable
  instead of silently doing nothing.
- Agent presets also register their own scoped `/compact`, which shadows a
  global replacement for those agents. The plugin handles a `/compact` line at
  the command service boundary, so the queue applies whichever definition the
  catalog resolves, and restores the original `execute` method when the plugin
  unloads.
- Cancellation aborts the signal handed to the delegated handler (or to the
  engine directly), which reaches the summarizer request.
- A start that races a newly opened turn is retried after
  `retryDelayMs`, up to `maxQueueAttempts` times, before the failure is written
  to the row. Queue state is per agent and in memory.
- Each request records which native follow-ups precede it. One per-agent turn
  boundary follows the current request as the queue advances. The original
  compaction handler runs in maintenance and settles before later turns wake.
- The Web and Desktop client entry reuses DSH's queue component. The displayed
  compaction rows are derived from the session log and are consumed by the
  plugin's scheduler.

## Configuration

| key | default | meaning |
| --- | --- | --- |
| `retryDelayMs` | `250` | wait before retrying a start that raced a new turn |
| `maxQueueAttempts` | `40` | start attempts before the queued failure is reported |
| `cancelTimeoutMs` | `2000` | how long the cancel command waits for the aborted run to settle before reporting a pending request |

Configuration is optional; the bundle layer supplies no config at all.

## Requirements

- The bundle accepts DSH `0.2.1-rc.2` and later. The queue boundary depends on
  internal AgentLoop methods. See the verified Host versions above.
- Node.js `>=20.3`, which provides `AbortSignal.any`.

## Install

The package is a DSH bundle: `package.json` declares `dsh.bundle.patch`, so the
standard install also mounts the commands.

```bash
dsh plugin --profile web add github:iBobby-DSH-Plugins/dsh-compact-enhanced
```

Restart the profile afterwards; the composition is read at boot. The shipped
layer ([cordis.patch.yml](./cordis.patch.yml)) disables the built-in
`command-compact` row and inserts the plugin row, which is what frees the
`/compact` name.

### Install from a checkout

Install the checkout as a bundle so its manifest applies:

```bash
dsh plugin --profile web add /absolute/path/to/dsh-compact-enhanced
```

A plain `file:` dependency is also accepted, but then no bundle layer is
applied and the row from [example/cordis.patch.yml](./example/cordis.patch.yml)
has to be copied into the profile's `cordis.patch.yml` by hand.

## Limitations

- The queue's trash button is available in the browser and Desktop conversation
  surfaces. Use `/compact-cancel` on text-only surfaces or during an active
  compaction.
- The pending compaction is process-local. After a Host restart, DSH retains
  its durable message queue and the compaction request must be submitted again.
- Automatic pressure compaction is untouched; only the manual command is
  wrapped. A queued request still compacts if an automatic run already did the
  work, because the queue cannot know what the next idle check will find.
- Cancellation reporting is immediate, but the final row settles when the
  compaction engine returns from the aborted request.
- Disabling this plugin row while its bundle layer is still enabled leaves no
  `/compact` at all, because that layer already disabled the built-in command.
  Re-enable the `command-compact` row in Plugins to get the built-in command
  back.
- The command-service interception is a method replacement on the `commands`
  service, removed when the plugin unloads. A future harness release that wraps
  or freezes that method would need this approach revisited.
- The fallback cancellation relies on the session log ending in an unfinished
  `compaction/start` marker; a compaction that crashed without an end marker is
  reported as active until the next one completes.
- Delegation depends on the other handler honoring the signal it receives. The
  preset-mounted command does, because it passes the signal straight to the
  compaction engine.

## Development

Run `npm ci`, `npm run typecheck`, `npm run build:runtime` and `npm test`.
The package ships the generated runtime, so installation needs no build.

## License

MIT. Forked from [imrcpan/dsh-compact-enhanced](https://github.com/imrcpan/dsh-compact-enhanced).
