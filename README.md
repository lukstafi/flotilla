# Flotilla

A live view of the small fleet of machines your coding agents run on: which
sessions are alive and where, which machines are awake, and which processes are
still resident for work you already finished.

Nothing is installed on the machines it watches. Collectors are piped over SSH
and run from stdin, so a machine joins the fleet by accepting an SSH key.

```
mac-studio   cpu   8%  gpu  9%   dune 0  claude 5  codex 0
  claude pid 10601 up 01:54:35  Glob benchmarks/dune's Python test deps  idle 2h
  claude pid 63753 up 03:14:05  Add a drift check for .gitignore cache dirs
rog          cpu   0%  gpu  0%   dune 0  claude 6  codex 0
  claude pid 54013 up 3-01:24:17  Measure the gh-574 finer-fission prize  idle 94h
  claude pid 984239 up 01:36:33  Ahrefs/ocannl issues #648 and #663
```

## The gap it fills

Agent session managers know what a session *is* and when it last mattered. They
do not know what is still **resident**. A process scan knows what is resident but
not what any of it means.

Flotilla joins the two, and the disagreement is the interesting part: sessions
whose pull request merged days ago, still holding memory on the machine they ran
on, invisible to the tool that started them because it has already moved on.
That is what the close button is for.

The machine metrics are context for that, not the point. If you want history,
alerting, disks, network and temperatures, run [Beszel] or [Netdata] — they are
better at it than this will ever be.

[Beszel]: https://beszel.dev
[Ludics]: https://github.com/lukstafi/ludics
[Netdata]: https://www.netdata.cloud

## What it shows

- **CPU occupancy** — on dual-boot boxes the Windows counter is host-wide truth
  (it includes the WSL2 VM); the WSL number is shown separately.
- **GPU load** — macOS via `ioreg` (IOAccelerator), NVIDIA via `nvidia-smi`
  (whole-card, so it covers Windows load seen from WSL), and Windows GPU-engine
  perf counters where the card is invisible from WSL (an AMD iGPU has no
  `/dev/kfd`). Instantaneous readings are 1-second point samples, so each
  endpoint also carries 1/5/15-minute moving averages.
- **Watched process counts** — a tally per configured name (`dune`, `cargo`,
  `make`, …): how hard the box is being worked, not by whom.
- **Agent sessions** — title, uptime, working directory, and liveness per
  session. Sessions whose worktree was deleted out from under them are tagged
  **no worktree**; idle ones can be closed from the dashboard.
- **Issue-wave status** — with a [Ludics] coordinator anchor on the hub, each
  machine lists the wave tasks whose agents run there and the execution
  reservations held on it, and each session is tagged with the wave task its
  worktree belongs to. See [Issue waves](#issue-waves).
- **Cross-machine sweep** — the latest run of OCANNL's test sweep, one lane
  per box: each unit's outcome on the card of the machine it ran on, units
  still running, new failures and fixes against the previous run, and the lab
  locks held on each box. See [Cross-machine sweep](#cross-machine-sweep).
- **Reachability** — a machine whose endpoints all time out renders as
  "unreachable — asleep?" rather than as an error, and its sleep and power-off
  buttons become a wake (or power-on) button.

## Quick start

Needs [Bun] on the hub and `sshd` on everything else.

```bash
git clone https://github.com/lukstafi/flotilla && cd flotilla
cp flotilla.config.example.json flotilla.config.json   # then edit it
bun server.ts
```

[Bun]: https://bun.sh

The hub polls every endpoint over SSH, so it needs passwordless SSH to each
machine, and `bash` (macOS/Linux/WSL) or `powershell` (Windows) on the far end.
Adding a machine is an entry in the config; nothing else.

For autostart on macOS, adapt `launchd/com.lukstafi.flotilla.plist.example`.
After editing `server.ts` or `flotilla.config.json`, or pulling a new version,
restart it — the collectors and the dashboard page are re-read per request, but
the server and its config are read once, at startup. Under that launchd agent:

```bash
launchctl kickstart -k gui/$(id -u)/com.lukstafi.flotilla
```

`-k` kills the running server and starts it again, picking up whatever the
checkout now holds; its log is wherever the plist's `StandardOutPath` points.

## Configuration

`flotilla.config.json` (or `$FLOTILLA_CONFIG`). See
`flotilla.config.example.json` for a commented copy.

| key | meaning |
| --- | --- |
| `port` | what the hub listens on (default 7799) |
| `server_url` | what clients elsewhere should call; defaults to `localhost:<port>` |
| `poll_interval_s` | seconds between rounds (default 15) |
| `idle_after_s` | stop measuring after this long without a client (default 90) |
| `sleep_delay_s` | cancellable delay before a machine suspends (default 15) |
| `power_log` | where dashboard power clicks are appended (default `~/.local/state/flotilla/power-clicks.jsonl`) |
| `session_idle_s` | how quiet a session must be to be closable (default 3600) |
| `watch.counts` | process names to tally — one `pgrep` each, so a long list is fine |
| `watch.sessions` | process names to list — a `ps` and a cwd lookup per match, so keep it short |
| `desktop_store` | Claude Desktop's session directory, if not the macOS default |
| `waves` | issue-wave status from a Ludics anchor; `false` turns it off (see [Issue waves](#issue-waves)) |
| `sweep` | cross-machine sweep activity; `false` turns it off (see [Cross-machine sweep](#cross-machine-sweep)) |
| `machines[]` | one entry per physical machine, each with one or more endpoints |
| `machines[].wol` | MACs and LAN broadcast for Wake-on-LAN (see [Sleep, power off and wake](#sleep-power-off-and-wake)) |
| `machines[].power` | which power buttons it gets: `sleep` (default on) and `off` (default on; never without `wol`) |

The machine carrying a `local` endpoint is the one running the server. Defaults
name what the author runs (`dune`, `claude`, `codex`, `agy`); a config listing `cargo`
and `aider` instead is a first-class setup.

Some agents do not run from a binary named after them — Claude Code's remote CLI
lives at `~/.claude/remote/ccd-cli/<version>`, so its executable is named after
the version and a name match alone misses every remote session. The collector
carries that knowledge for the agents it knows, so the config does not have to.

On macOS, Codex backends bundled in `ChatGPT.app` or `Codex.app` are discovered
by executable path and shown as **Codex App (shared server)**. Each row counts
one resident backend process, which can host multiple app threads; its uptime
and working directory belong to that server, not an individual thread. App
helpers and VS Code extension servers remain excluded. Codex activity is unknown
and these rows have no close button.

## Closing idle sessions

Idle sessions carry a close button: `×`, then `kill?` to confirm. Two taps,
because a stray click should not end a session. Working sessions show a lit dot
and no button.

"Idle" comes from **Claude Desktop's own session records**, which the server
reads off disk — it is co-located with the desktop, and the desktop tracks
sessions running on remote machines too. `quiet_s` is the age of that record's
last activity, and a session becomes closable past `session_idle_s`.

Process CPU was tried first as the liveness signal and does not work: an idle
session and a working one both sit near 1%, because a session's real work happens
in child processes, not in the agent process itself. The desktop's own notion of
activity separates cleanly — live sessions read minutes quiet, abandoned ones
read days. The threshold defaults to an hour because that record moves at turn
boundaries rather than continuously, so a single long turn looks quiet; an hour
sits far above the longest plausible turn and far below anything abandoned.

Every gate is re-checked server-side — the button is a convenience, not the
authority — and the far end re-reads the process's command line and kills only if
it still matches the session the dashboard offered, so a pid recycled between
poll and click is a no-op. Termination is SIGTERM, so the session can shut down
its transport and flush its transcript.

```bash
curl -X POST $FLOTILLA_URL/api/session/close \
  -H 'content-type: application/json' \
  -d '{"machine":"rog","endpoint":"wsl","pid":1257}'
```

Refusals are explicit: `409` with `quiet_s`/`threshold_s` for a session that is
not idle, `409` for an identity mismatch or an already-dead process, `404` for a
pid that is not a known Claude session on that endpoint. Only Claude sessions are
closable, and only on unix endpoints. Without the desktop store — any hub not
running Claude Desktop — nothing is closable, which is a safe default rather than
a fallback guess.

## Sleep, power off and wake

Each machine has a **sleep** button (`flotilla sleep <machine>`, or
`POST /api/sleep`), and a machine with `wol` also a **power off** button
(`flotilla off <machine>`, or `POST /api/power-off`). The suspend fires after `sleep_delay_s` — a window to power
off input devices that would otherwise interrupt going to sleep — and is
cancellable until it fires. A recent successful collector observation selects the
currently running native OS: Linux uses `systemctl suspend`, macOS uses
`pmset sleepnow`, and Windows uses `SetSuspendState`. WSL alone never authorizes
host suspension. The route is checked again when the countdown expires.

A requested `pmset sleepnow` overrides every macOS sleep assertion, so the macOS
script checks first: it refuses (exit 3, before acknowledging startup) while any
`caffeinate` process holds `PreventSystemSleep` or `PreventUserIdleSystemSleep` —
the guard a running fleet-worker batch takes — and names the holders in the
`failed` status. It also refuses when `pmset -g assertions` cannot be read. Other
holders, such as Electron apps' permanent idle-sleep assertions, do not count.

Linux suspend preserves systemd sleep inhibitors and never prompts over SSH.
For a dedicated fleet account, run the interactive helper **on each Linux box**:

```bash
bash scripts/setup-linux-power.sh          # suspend permission; manual wake
bash scripts/setup-linux-power.sh eno1     # also enable Ethernet Wake-on-LAN
```

Use the Ethernet interface reported by `ip route`, such as `eno1` or `enp130s0`.
Install `ethtool` and NetworkManager first when configuring Ethernet wake.
The helper requests your sudo password and installs a narrow polkit rule allowing
the current user to suspend, including with other login sessions present. It does
not permit ignoring sleep inhibitors. The optional interface argument enables
magic-packet wake in its NetworkManager profile and applies it immediately with
`ethtool`; it does not bounce the connection or reboot. Firmware must also support
and enable network wake. Wi-Fi-only machines can use manual wake.

**Power off** is a full shutdown — `shutdown /s /f` on Windows, never hybrid, and
`systemctl poweroff` on Linux, inhibitors respected — and comes back by the same
Wake-on-LAN packet, which powers a machine on as well as waking it, where its
firmware arms the NIC in the off state (S5). It is offered only on machines with
`wol`, since nothing else brings them back remotely, and never on a Mac: it
needs root there, and a Mac does not power on from a magic packet. It takes two
taps (`power off`, then `power off?`), runs through the same cancellable delay
as sleep, and the setup helper above grants it alongside suspend. A box that
cannot come back from sleep — a Modern Standby PC whose Wake-on-LAN covers
power-off alone — sets `"power": { "sleep": false }` and gets power off and on
only:

```json
{ "name": "elite", "endpoints": [ … ],
  "wol": { "macs": ["5c:60:ba:00:00:00"], "broadcast": "192.168.1.255" },
  "power": { "sleep": false } }
```

Both are refused while something else holds the box, as the hub reads it: a
[Ludics] wake-lab lane or hold lock (see [Cross-machine sweep](#cross-machine-sweep)),
or a measurement reservation in the fleet's execution registry (see
[Issue waves](#issue-waves)). They are read when the request comes in and again
right before the command goes out, and a source that is on but could not be read
(`lsof` failing, the registry verb failing) refuses as well, since holders
unknown is not no holders. The locks are read, never taken, so a holder arriving
in the instant between that last read and the command is not seen. The refusal
names the holder; there is no override from the dashboard — `wake-lab.sh
--force` is where that decision belongs.

The API's `sleep_status` map retains `preparing`, `pending`, `executing`, `requested`,
`failed`, `unconfirmed`, or `cancelled` per machine, with the `action` (`sleep`
or `off`) it was for, until the next request or server restart. `requested` means the command succeeded, not proof that the
machine stayed asleep. A disconnect after the remote script acknowledges startup, or an execution
timeout, is unconfirmed; SSH failures without that acknowledgement and explicit
command errors remain visible in the dashboard and fleet CLI. Unreachability alone
cannot distinguish sleep from a network outage. Wake reports packet delivery
errors, and a successful send still requires the machine to become reachable.

That map holds only each machine's latest request, and a click that never
reached the server leaves nothing in it. So the dashboard logs every sleep,
cancel and wake click in the browser **before** sending it, then again with the
outcome: the **power clicks** panel under the grid shows this browser's last 20.
Each entry is also mirrored to `POST /api/power-log`, which appends it to
`power_log` with the client address, so "did that button press ever happen?"
can be answered on the hub across browsers:

```bash
tail ~/.local/state/flotilla/power-clicks.jsonl
```

An unreachable machine's button becomes **wake** — **power on** when it was
powered off or cannot sleep, the same request either way: `POST /api/wake` sends
Wake-on-LAN magic packets to the MACs in its `wol` config over the LAN
broadcast. Waking the hub itself cannot go through the server — it is down with
its host — so `flotilla wake <machine>` (or `flotilla on`) relays the packet send through the first
awake machine over SSH whenever the server is unreachable.

Magic packets reliably wake Macs over **Ethernet only**, even with "Wake for
network access" enabled. A Wi-Fi-only Mac hub is worth pairing with a scheduled
`pmset` wake.

## Issue waves

[Ludics]' `issue-wave` skill runs one coordinator over a backlog, launching a
worker per issue on some box, each in its own worktree. Its anchor state knows
which issue every worker is for, where it runs and whether its PR merged; this
dashboard knows what is resident. The join adds:

- **A wave strip** over the grid — each wave with active tasks, its `gate*`
  notes (a box blocked on a login, say), the coordinator lease, and a red
  **HALTED** while launches are halted.
- **A wave section per machine** — the board's unfinished tasks whose agent
  runs there (state, issue or PR link), tasks whose checks only execute there,
  and the open execution reservations: `measuring` (exclusive), `check`, or a
  worker's standing `iterate` slot.
- **A tag per session** — the task of the worktree the session runs in. A
  **warm** tag means the task merged, was dropped or closed, and the process is
  still resident: the same disagreement the close button exists for.

It is read-only, and reads only surfaces Ludics documents: the boards
(`<state>/boards/<wave>.json`), the `COORDINATOR` and `HALT` files, and
`fleet-worker.sh execution list --active --compact` once per poll round (the
registry locks its records, so the verb rather than the files). Ludics boxes
map to machines whose name or endpoint `host` they equal — `rog-nv-linux` is
`rog`'s endpoint — and a task on a box no machine answers to is shown in the
strip rather than dropped.

It turns on by itself when the hub holds anchor state at the default path, the
author's setup. Elsewhere:

```json
"waves": {
  "state_dir": "~/.local/state/issue-wave",
  "fleet_worker": "~/ludics/issue-wave/scripts/fleet-worker.sh",
  "recent_h": 24
}
```

`recent_h` bounds which boards count as current: older boards keep rows that
never got a final state, so only boards written within it list active tasks.
Session tags use every board.

## Cross-machine sweep

OCANNL's `tools/sweep.sh`, run daily by Ludics' `ocannl-cross-machine-sweep`
routine, is the only coverage its non-CI backends get: cc and metal on the Mac,
cuda on rog, hip and multidev_cc on minix, and hip again on tuf. Each box's
units run as one **lane**, the lanes concurrently, so a run is hours of
activity spread over the fleet. Everything the sweep leaves is on the machine
that launched it (the hub, in the author's fleet), and the dashboard reads it
there:

- **A sweep line** in the strip: the latest run, running for how long or when it
  ran, the revision, a tally of outcomes, and every **new** failure by name.
- **A sweep section per machine**: each unit of that run on the box it ran on —
  its outcome and duration, `new` where a pass turned into a failure, `fixed`
  for the reverse, or `running` with how long its log has been **quiet**, the
  one sign of a stalled unit there is. A unit whose run ended without recording
  it reads `died`.
- **Lab locks**: wake-lab's lane lock (a remote lane using the box) and hold
  lock (`wake-lab --hold`, a VM that must not be destroyed), with the holder's
  own description, while someone has them open.

The sources are the sweep's `history.tsv` (read by column name), its log names
(a log with no row is a unit in flight), and its flocks: the run lock beside the
sweep worktree and the lane and hold locks in wake-lab's lock directory. The
locks are never taken, not even shared for an instant — a sweep starting in that
instant would refuse to run. Whether one is held is asked of `lsof`, once per
poll round, so "held" also covers a lane waiting for it.

A box maps to the machine of the same name or endpoint host stem (`rog-nv` is
`rog`), and the hub's own box id is read from the sweep's `local-box` file. A
unit under a name the history has never recorded shows only once its row is
written, since the history is what tells a unit's log from a diagnostic leg's.

It turns on by itself when `~/.ocannl-sweep/history.tsv` exists. Elsewhere:

```json
"sweep": {
  "state_dir": "~/.ocannl-sweep",
  "run_lock": "~/ocannl-staging-worktrees/sweep.lock",
  "lab_lock_dir": "~/.local/state/wake-lab",
  "local_box_file": "~/.config/ocannl-sweep/local-box",
  "lsof": "lsof"
}
```

A hub without `lsof` still shows each run's results, with "lock holders
unknown" in place of activity: units with no row then read as `died`.

## Agent access

Any agent on any machine can query the JSON directly:

```bash
curl -s $FLOTILLA_URL/api/fleet          # everything
curl -s $FLOTILLA_URL/api/fleet/rog      # one machine
```

Or use the CLI, which prints a compact table (`--json` for the raw payload):

```bash
./bin/flotilla
./bin/flotilla rog
```

Payload shape: `machines[].endpoints.<id>` each carry `ok`/`error`/`fetched_at`
plus `data` with `cpu_pct`, `load1`, `ncpu`, `gpu`
(`kind`/`name`/`util_pct`/`mem_used_mb`/`mem_total_mb`), `counts` (a map of
name → count) and `sessions` (a map of name → array of
`pid`/`etime`/`cwd`/`cwd_deleted`/`cmd` (Unix also supplies `kind`: `process` or
`app-server`), plus `title`/`branch`/`archived`/
`quiet_s`/`closable` where Claude Desktop knows the session). Each endpoint also
carries `avg.{m1,m5,m15}` moving averages of `cpu_pct` and `gpu_util_pct`, with
the contributing sample count. History is in memory and resets on restart.

Each machine carries `power` (`sleep`/`off`): the power buttons it offers.
Both routes carry the view settings at the top level: `watch` (the `counts` and
`sessions` names to tally, as configured) and `session_idle_s` (the quiet time
after which a Claude session is `closable`). `/api/fleet/<machine>` is that
machine's entry of `machines[]` plus `updated_at` and these two fields.

With wave status on, the top-level `waves` carries `coordinator`, `halt`,
`waves[]` (per board: `wave`/`updated_at`/`tasks`/`active`/`notes`), the active
`tasks[]`, the open `executions[]`, `unplaced` tasks, and `error`/
`executions_error`. Each machine carries `wave` (`tasks`/`visiting`/
`executions`, or `null`), and each session a `wave` of
`wave`/`task`/`issue`/`pr`/`state`/`terminal`, or `null`.

With sweep activity on, the top-level `sweep_status` carries `run` (`stamp`,
`started_at`, `active`, `ref`, `slow`, `units[]`), the held `locks[]`, and
`error`/`locks_error`. Each unit has `box`/`backend`/`machine`, `state`
(`done`, `running`, `died`), `outcome` and its `class`, `seconds`,
`last_output_at`, the `previous` run's outcome and a `change` (`new-fail`,
`fixed`, or `null`). Each machine carries `sweep` (`run`/`active`/`units`/
`locks`, or `null`) — the same units, those that ran on it.

**Polling pauses when nobody is watching**: after `idle_after_s` without any
request, measurement stops. Any request — dashboard or agent curl — resumes it;
the first response after a pause serves the stale cache (check `fetched_at`)
while a fresh round starts, or pass `?fresh=1` to wait for that round. The
`polling` field reports `active`/`paused`.

## What this is not

No history beyond the in-memory averages, no alerting, no disks, no network, no
temperatures, no authentication. The hub holds passwordless SSH to every machine
it watches and exposes unauthenticated `POST /api/sleep`, `/api/power-off` and
`/api/session/close` on its port. Bind it to a trusted network — a tailnet, a
home LAN — and not to the open internet.

## Layout

- `server.ts` — the hub: SSH poller, cache, HTML and JSON routes.
- `power.ts` — native OS routing and cancellable sleep and power-off execution.
- `waves.ts` — read-only issue-wave status from a Ludics anchor.
- `sweep.ts` — read-only cross-machine sweep activity.
- `scripts/setup-linux-power.sh` — optional Linux suspend/Wake-on-LAN setup.
- `collect/unix.sh` — macOS/Linux/WSL collector (one JSON object on stdout).
- `collect/windows.ps1` — Windows collector (perf counters).
- `collect/close-session.sh` — identity-checked session terminator.
- `public/index.html` — the dashboard page.
- `bin/flotilla` — CLI client.
- `launchd/` — autostart template for a macOS hub.

## License

Apache-2.0.
