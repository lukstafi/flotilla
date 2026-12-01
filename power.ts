import { runBounded } from "./run";

// Sleep routes follow the currently observed OS, never the endpoint's nickname.
export interface Endpoint {
  id: string;
  kind: "unix" | "windows";
  host?: string;
  local?: boolean;
}
export interface Machine { name: string; endpoints: Endpoint[] }
export interface Observation {
  ok: boolean;
  fetched_at: string | null;
  data: { os?: string; is_wsl?: boolean } | null;
}
export interface SleepRoute { endpoint: Endpoint; platform: "linux" | "darwin" | "windows" }
// "off" is a full shutdown: worth having where Wake-on-LAN powers the box back
// on, and the only round trip on a box whose sleep it cannot wake from.
export type PowerAction = "sleep" | "off";
export interface Command { argv: string[]; stdin?: string }
export interface CommandResult { code: number; stdout: string; stderr: string; timedOut?: boolean }
export interface SleepStatus {
  state: "preparing" | "pending" | "executing" | "requested" | "failed" | "unconfirmed" | "cancelled";
  at: string;
  action?: PowerAction;
  endpoint?: string;
  error?: string;
}

export function selectSleepRoute(
  machine: Machine, observation: (ep: Endpoint) => Observation | undefined,
  now = Date.now(), maxAgeMs = 60_000, action: PowerAction = "sleep",
): SleepRoute {
  const routes: (SleepRoute & { stamp: number })[] = [];
  for (const ep of machine.endpoints) {
    const st = observation(ep);
    const stamp = Date.parse(st?.fetched_at ?? "");
    if (!st?.ok || !Number.isFinite(stamp) || now - stamp > maxAgeMs || !st.data) continue;
    if (ep.kind === "windows" && st.data.os === "windows") routes.push({ endpoint: ep, platform: "windows", stamp });
    if (ep.kind === "unix" && st.data.os === "darwin") routes.push({ endpoint: ep, platform: "darwin", stamp });
    if (ep.kind === "unix" && st.data.os === "linux" && st.data.is_wsl === false)
      routes.push({ endpoint: ep, platform: "linux", stamp });
  }
  // A WSL observation alone is never authority to suspend its host. Prefer
  // the freshest native observation across either direction of a dual boot.
  routes.sort((a, b) => b.stamp - a.stamp);
  const route = routes.find(r => r.endpoint.local) ?? routes[0];
  if (!route) throw new Error("No recently reachable native OS sleep route; refresh the fleet and check SSH access.");
  // Refused here, before a countdown is acknowledged, and not only when the
  // command is built: a Mac not yet polled when the request came in has no
  // darwin observation for the dashboard to hide the button by.
  if (action === "off" && route.platform === "darwin")
    throw new Error("Power off is not offered on macOS: it needs root, and a Mac does not power on from a network packet.");
  return route;
}

export const SLEEP_ACK = "FLOTILLA_SLEEP_COMMAND_STARTED";
// A requested `pmset sleepnow` overrides every assertion, so the script must
// refuse itself while a running fleet batch holds its caffeinate guard
// (lukstafi/ludics wake-lab.sh MAC_GUARD_ERE). Only caffeinate holders count:
// Electron apps hold PreventUserIdleSystemSleep permanently.
export const MAC_GUARD_ERE = String.raw`^[[:space:]]*pid [0-9]+\(caffeinate\):.*(PreventSystemSleep|PreventUserIdleSystemSleep)`;

export function sleepCommand(route: SleepRoute, action: PowerAction = "sleep"): Command {
  const { endpoint: ep, platform } = route;
  let script: string;
  if (action === "off") {
    if (platform === "darwin")
      throw new Error("Power off is not offered on macOS: it needs root, and a Mac does not power on from a network packet.");
    // /f: a shutdown no one is watching must not hang on an app's save prompt.
    // A full shutdown (S5), never hybrid: the state Wake-on-LAN powers on from.
    script = platform === "windows" ? `Write-Output "${SLEEP_ACK}"
shutdown.exe /s /f /t 0
if ($LASTEXITCODE -ne 0) { throw "shutdown exited $LASTEXITCODE" }`
      : `set -eu
[ "$(uname -s)" = Linux ] || { echo 'OS changed; refresh before requesting power off' >&2; exit 2; }
if grep -qi microsoft /proc/sys/kernel/osrelease; then echo 'Refusing to power off WSL; use its Windows host' >&2; exit 2; fi
printf '%s\\n' '${SLEEP_ACK}'
exec systemctl --no-ask-password --check-inhibitors=yes poweroff`;
  } else if (platform === "windows") {
    script = `Write-Output "${SLEEP_ACK}"
Add-Type -AssemblyName System.Windows.Forms
if (-not [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)) { throw 'SetSuspendState refused suspend' }`;
  } else if (platform === "linux") {
    script = `set -eu
[ "$(uname -s)" = Linux ] || { echo 'OS changed; refresh before requesting sleep' >&2; exit 2; }
if grep -qi microsoft /proc/sys/kernel/osrelease; then echo 'Refusing to suspend WSL; use its Windows host' >&2; exit 2; fi
printf '%s\\n' '${SLEEP_ACK}'
exec systemctl --no-ask-password --check-inhibitors=yes suspend`;
  } else {
    script = `set -eu
[ "$(uname -s)" = Darwin ] || { echo 'OS changed; refresh before requesting sleep' >&2; exit 2; }
a=$(pmset -g assertions) || { echo 'Cannot read the sleep assertions (pmset -g assertions failed); refusing to sleep' >&2; exit 2; }
g=$(printf '%s\\n' "$a" | grep -E '${MAC_GUARD_ERE}') || [ $? -eq 1 ] || { echo 'Cannot scan the sleep assertions; refusing to sleep' >&2; exit 2; }
if [ -n "$g" ]; then
  { echo 'Refusing to sleep: caffeinate holds a sleep assertion (a fleet batch may be running):'; printf '%s\\n' "$g" | sed 's/^[[:space:]]*//'; } >&2
  exit 3
fi
printf '%s\\n' '${SLEEP_ACK}'
exec pmset sleepnow`;
  }
  const shell = platform === "windows" ? ["powershell", "-NoProfile", "-NonInteractive", "-Command", "-"] : ["sh", "-s"];
  if (ep.local) return { argv: shell, stdin: script };
  if (!ep.host || ep.host.startsWith("-")) throw new Error("Sleep endpoint has no valid SSH host");
  return { argv: ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=2", ep.host, shell.join(" ")], stdin: script };
}

export async function runCommand(command: Command, timeoutMs = 30_000): Promise<CommandResult> {
  const run = await runBounded(command.argv, { stdin: command.stdin === undefined ? undefined : Buffer.from(command.stdin), timeoutMs });
  return { code: run.code ?? -1, stdout: run.out, stderr: run.err, timedOut: run.timedOut };
}

export const actionName = (action: PowerAction) => action === "off" ? "power off" : "sleep";

// An accepted command is not proof of sleeping. An SSH disconnect can mean it
// suspended successfully; retain that uncertainty instead of inventing success.
export class SleepController {
  readonly status = new Map<string, SleepStatus>();
  private pending = new Map<string, { at: string; timer: unknown; action: PowerAction }>();
  constructor(
    private choose: (machine: Machine, action: PowerAction) => SleepRoute,
    private execute: (route: SleepRoute, action: PowerAction) => Promise<CommandResult>,
    private delayMs: number,
    private clock = () => Date.now(),
    private startTimer: (fn: () => void, delay: number) => unknown = setTimeout,
    private stopTimer: (timer: any) => void = clearTimeout,
  ) {}
  schedule(machine: Machine, action: PowerAction = "sleep"): { sleep_at: string; action: PowerAction } {
    const existing = this.pending.get(machine.name);
    if (existing) {
      // A second click of the same button joins the countdown; the other button
      // must not quietly turn a pending sleep into a shutdown, or the reverse.
      if (existing.action !== action) throw new Error(`A ${actionName(existing.action)} is already pending; cancel it first.`);
      return { sleep_at: existing.at, action };
    }
    const running = this.status.get(machine.name);
    if (running?.state === "executing") throw new Error(`A ${actionName(running.action ?? "sleep")} request is already executing.`);
    const route = this.choose(machine, action); // Refuse unsupported/offline routes before acknowledging.
    const at = new Date(this.clock() + this.delayMs).toISOString();
    const timer = this.startTimer(() => { void this.fire(machine); }, this.delayMs);
    this.pending.set(machine.name, { at, timer, action });
    this.status.set(machine.name, { state: "pending", at, action, endpoint: route.endpoint.id });
    return { sleep_at: at, action };
  }
  cancel(name: string): boolean {
    const pending = this.pending.get(name);
    if (!pending) return false;
    this.stopTimer(pending.timer);
    this.pending.delete(name);
    this.status.set(name, { state: "cancelled", at: new Date(this.clock()).toISOString(), action: pending.action });
    return true;
  }
  pendingSnapshot() { return Object.fromEntries([...this.pending].map(([name, pending]) => [name, pending.at])); }
  async fire(machine: Machine): Promise<void> {
    const pending = this.pending.get(machine.name);
    if (!pending) return;
    this.pending.delete(machine.name);
    const { action } = pending;
    const at = new Date(this.clock()).toISOString();
    try {
      const route = this.choose(machine, action); // State can change during the cancellation window.
      this.status.set(machine.name, { state: "executing", at, action, endpoint: route.endpoint.id });
      const result = await this.execute(route, action);
      // SSH exit 255 alone says nothing about whether the remote script ran.
      // The marker precedes the suspend call and avoids guessing from localized diagnostics.
      const acknowledged = result.stdout.split(/\r?\n/).includes(SLEEP_ACK);
      const uncertain = result.timedOut || (result.code === 255 && !route.endpoint.local && acknowledged);
      this.status.set(machine.name, { state: uncertain ? "unconfirmed" : result.code === 0 ? "requested" : "failed",
        at, action, endpoint: route.endpoint.id,
        ...(uncertain || result.code !== 0 ? { error: (result.stderr.trim() ||
          (uncertain ? `Connection ended before the ${actionName(action)} could be confirmed; check reachability.`
            : `${action === "off" ? "Power-off" : "Sleep"} command exited ${result.code}`)).slice(0, 400) } : {}),
      });
    } catch (error) {
      this.status.set(machine.name, { state: "failed", at, action, error: String(error instanceof Error ? error.message : error).slice(0, 400) });
    }
  }
}
