import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectSleepRoute, sleepCommand, SleepController, runCommand, SLEEP_ACK, MAC_GUARD_ERE, type Endpoint, type Observation, type PowerAction } from "../power";
const now = 100_000;
const linux: Endpoint = { id: "linux", kind: "unix", host: "test-linux" };
const wsl: Endpoint = { id: "wsl", kind: "unix", host: "test-wsl" };
const windows: Endpoint = { id: "win", kind: "windows", host: "test-win" };
const machine = { name: "test", endpoints: [windows, wsl, linux] };
const observed = (os: string, is_wsl?: boolean, age = 0): Observation =>
  ({ ok: true, fetched_at: new Date(now-age).toISOString(), data: { os, is_wsl } });

describe("physical OS routing", () => {
  test("native Linux takes the dual-boot route even with stale Windows success", () => {
    const records = { linux: observed("linux", false), win: observed("windows", undefined, 10_000), wsl: observed("linux", true) };
    expect(selectSleepRoute(machine, e => records[e.id], now).platform).toBe("linux");
  });
  test("new Windows observation wins over the previous Linux boot", () => {
    const records = { linux: observed("linux", false, 10_000), win: observed("windows") };
    expect(selectSleepRoute(machine, e => records[e.id], now).platform).toBe("windows");
  });
  test("WSL never becomes a Linux suspend route", () => {
    expect(() => selectSleepRoute({ name: "wsl", endpoints: [wsl] }, () => observed("linux", true), now)).toThrow();
    expect(() => selectSleepRoute({ name: "wsl", endpoints: [wsl] }, () => observed("linux"), now)).toThrow();
  });
  test("Windows handles the active Windows/WSL pair", () => {
    const route = selectSleepRoute(machine, e => e.id === "win" ? observed("windows") : e.id === "wsl" ? observed("linux", true) : undefined, now);
    expect(route.endpoint.id).toBe("win");
    expect(sleepCommand(route).stdin).toContain("throw 'SetSuspendState refused suspend'");
  });
  test("stale or failed observations do not authorize sleep", () => {
    for (const st of [observed("linux", false, 60_001), { ...observed("linux", false), ok: false }])
      expect(() => selectSleepRoute(machine, () => st, now)).toThrow();
  });
  test("local Linux uses systemctl; local macOS uses pmset", () => {
    const ep = { ...linux, local: true };
    expect(sleepCommand({ endpoint: ep, platform: "linux" }).stdin).toContain("--check-inhibitors=yes suspend");
    expect(sleepCommand({ endpoint: ep, platform: "darwin" }).stdin).toContain("pmset sleepnow");
    expect(sleepCommand({ endpoint: ep, platform: "linux" }).argv[0]).toBe("sh");
  });
  test("remote Linux command rechecks WSL and never bypasses authorization", () => {
    const command = sleepCommand({ endpoint: linux, platform: "linux" });
    expect(command.stdin).toContain("Refusing to suspend WSL");
    expect(command.stdin).toContain("--no-ask-password");
    expect(command.stdin).not.toContain("sudo");
    expect(command.argv).toContain("BatchMode=yes");
  });
});

describe("power off", () => {
  test("Windows shuts down fully and forcibly, after the acknowledgement", () => {
    const script = sleepCommand({ endpoint: windows, platform: "windows" }, "off").stdin!;
    expect(script.indexOf(SLEEP_ACK)).toBeLessThan(script.indexOf("shutdown.exe /s /f /t 0"));
    expect(script).not.toContain("/hybrid");
    expect(script).not.toContain("SetSuspendState");
  });
  test("Linux powers off through logind, rechecks WSL, and keeps inhibitors", () => {
    const script = sleepCommand({ endpoint: linux, platform: "linux" }, "off").stdin!;
    expect(script).toContain("exec systemctl --no-ask-password --check-inhibitors=yes poweroff");
    expect(script).toContain("Refusing to power off WSL");
    expect(script).not.toContain("suspend");
    expect(script).not.toContain("sudo");
  });
  test("macOS refuses power off rather than reaching for root", () => {
    expect(() => sleepCommand({ endpoint: { ...linux, local: true }, platform: "darwin" }, "off")).toThrow(/macOS/);
  });
  test("a Mac's power off is refused at route choice, before any countdown", () => {
    const mac = { name: "mac", endpoints: [{ id: "local", kind: "unix" as const, local: true }] };
    expect(selectSleepRoute(mac, () => observed("darwin"), now).platform).toBe("darwin");
    expect(() => selectSleepRoute(mac, () => observed("darwin"), now, 60_000, "off")).toThrow(/macOS/);
    expect(selectSleepRoute(machine, e => e.id === "win" ? observed("windows") : undefined, now, 60_000, "off").platform).toBe("windows");
  });
  test("sleep stays the default action", () => {
    expect(sleepCommand({ endpoint: linux, platform: "linux" }).stdin).toContain("suspend");
  });
});

describe("macOS sleep guard", () => {
  const script = sleepCommand({ endpoint: { ...linux, local: true }, platform: "darwin" }).stdin!;
  const header = `Listed by owning process:
   pid 651(Claude): [0x0002d71b0001a705] 01:30:27 NoIdleSleepAssertion named: "Electron"
   pid 412(runningboardd): [0x0002e1c400018a01] 00:05:12 PreventUserIdleSystemSleep named: "app<application.com.example>:Background"
   pid 358(powerd): [0x00023dd700018bb1] 12:24:22 PreventUserIdleSystemSleep named: "Powerd - Prevent sleep while display is on"
`;
  const caffeinate = "   pid 90210(caffeinate): [0x0002f00000018c00] 00:42:00 PreventSystemSleep named: \"caffeinate command-line tool\"\n";
  async function run(listing: string, pmsetCode = 0) {
    const dir = mkdtempSync(join(tmpdir(), "flotilla-pmset-"));
    try {
      writeFileSync(join(dir, "listing"), listing);
      writeFileSync(join(dir, "uname"), "#!/bin/sh\necho Darwin\n");
      writeFileSync(join(dir, "pmset"), `#!/bin/sh
if [ "$1" = -g ]; then cat "${join(dir, "listing")}"; exit ${pmsetCode}; fi
echo "fake pmset $*"
`);
      for (const tool of ["uname", "pmset"]) chmodSync(join(dir, tool), 0o755);
      const proc = Bun.spawn(["sh", "-s"], { stdin: Buffer.from(script), stdout: "pipe", stderr: "pipe",
        env: { PATH: `${dir}:/usr/bin:/bin` } });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout, stderr };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  test("the check reads caffeinate assertions and refuses before the ack", () => {
    expect(script).toContain("pmset -g assertions");
    expect(script).toContain(MAC_GUARD_ERE);
    expect(script.indexOf("exit 3")).toBeGreaterThan(-1);
    expect(script.indexOf("exit 3")).toBeLessThan(script.indexOf(SLEEP_ACK));
    expect(script.indexOf(SLEEP_ACK)).toBeLessThan(script.indexOf("pmset sleepnow"));
  });
  test("Electron and runningboardd assertions do not block sleep", async () => {
    const r = await run(header);
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n")).toEqual([SLEEP_ACK, "fake pmset sleepnow", ""]);
  });
  test("a caffeinate PreventSystemSleep refuses and names the holder", async () => {
    const r = await run(header + caffeinate);
    expect(r.code).toBe(3);
    expect(r.stdout).not.toContain(SLEEP_ACK);
    expect(r.stdout).not.toContain("sleepnow");
    expect(r.stderr).toContain("Refusing to sleep");
    expect(r.stderr).toContain("pid 90210(caffeinate): [0x0002f00000018c00] 00:42:00 PreventSystemSleep");
    expect(r.stderr).not.toContain("runningboardd");
  });
  test("unreadable assertions refuse", async () => {
    const r = await run("", 1);
    expect(r.code).toBe(2);
    expect(r.stdout).not.toContain(SLEEP_ACK);
    expect(r.stderr).toContain("Cannot read the sleep assertions");
  });
  test("the refusal surfaces as a failed sleep_status with the holder lines", async () => {
    const result = await run(header + caffeinate);
    const controller = new SleepController(() => ({ endpoint: { ...linux, local: true }, platform: "darwin" }),
      async () => result, 0, () => now, () => 1, () => {});
    controller.schedule(machine); await controller.fire(machine);
    const status = controller.status.get(machine.name);
    expect(status?.state).toBe("failed");
    expect(status?.error).toContain("pid 90210(caffeinate)");
  });
});

describe("delayed sleep lifecycle", () => {
  function fixture(result = { code: 0, stdout: "", stderr: "" }) {
    let executions = 0, timerCount = 0, blocked = false;
    const controller = new SleepController(
      () => { if (blocked) throw new Error("endpoint disappeared"); return { endpoint: linux, platform: "linux" }; },
      async () => { executions++; return result; }, 15_000, () => now,
      () => { timerCount++; return timerCount; }, () => {},
    );
    return { controller, count: () => executions, timers: () => timerCount, block: () => { blocked = true; } };
  }
  test("duplicate schedules share a timer and cancellation prevents execution", async () => {
    const f = fixture();
    const a = f.controller.schedule(machine);
    expect(f.controller.schedule(machine)).toEqual(a);
    expect(f.timers()).toBe(1);
    expect(f.controller.cancel(machine.name)).toBe(true);
    await f.controller.fire(machine);
    expect(f.count()).toBe(0);
    expect(f.controller.status.get(machine.name)?.state).toBe("cancelled");
  });
  test("route revalidated at execution; no command on disappeared endpoint", async () => {
    const f = fixture(); f.controller.schedule(machine); f.block(); await f.controller.fire(machine);
    expect(f.count()).toBe(0);
    expect(f.controller.status.get(machine.name)?.error).toBe("endpoint disappeared");
    expect(f.controller.pendingSnapshot()).toEqual({});
  });
  test("successful command means requested, not proven asleep", async () => {
    const f = fixture(); f.controller.schedule(machine); await f.controller.fire(machine);
    expect(f.controller.status.get(machine.name)?.state).toBe("requested");
  });
  test("permission failures remain visible after countdown finishes", async () => {
    const f = fixture({ code: 1, stdout: "", stderr: "Interactive authentication required" });
    f.controller.schedule(machine); await f.controller.fire(machine);
    expect(f.controller.status.get(machine.name)?.state).toBe("failed");
    expect(f.controller.status.get(machine.name)?.error).toContain("authentication");
  });
  test("definite SSH setup errors are failures", async () => {
    for (const stderr of ["Permission denied (publickey).", "Host key verification failed.", "Connection timed out during banner exchange", "Unrecognized SSH setup diagnostic", "ssh: connect to host box port 22: Connection refused"]) {
      const f = fixture({ code: 255, stdout: "", stderr });
      f.controller.schedule(machine); await f.controller.fire(machine);
      expect(f.controller.status.get(machine.name)?.state).toBe("failed");
    }
  });
  test("the action reaches route choice and execution, and is kept in every status", async () => {
    const seen: string[] = [];
    const controller = new SleepController(
      (_m, action) => { seen.push("choose " + action); return { endpoint: windows, platform: "windows" }; },
      async (_r, action) => { seen.push("execute " + action); return { code: 0, stdout: "", stderr: "" }; },
      15_000, () => now, () => 1, () => {},
    );
    expect(controller.schedule(machine, "off").action).toBe("off");
    expect(controller.status.get(machine.name)).toMatchObject({ state: "pending", action: "off" });
    await controller.fire(machine);
    expect(seen).toEqual(["choose off", "choose off", "execute off"]);
    expect(controller.status.get(machine.name)).toMatchObject({ state: "requested", action: "off" });
  });
  test("the other button cannot turn a pending sleep into a power off, or back", () => {
    for (const [first, second] of [["sleep", "off"], ["off", "sleep"]] as [PowerAction, PowerAction][]) {
      const f = fixture();
      const a = f.controller.schedule(machine, first);
      expect(() => f.controller.schedule(machine, second)).toThrow(/already pending/);
      expect(f.controller.schedule(machine, first)).toEqual(a);
      expect(f.timers()).toBe(1);
      expect(f.controller.cancel(machine.name)).toBe(true);
      expect(f.controller.status.get(machine.name)).toMatchObject({ state: "cancelled", action: first });
    }
  });
  test("SSH loss is unconfirmed rather than a fabricated success/failure", async () => {
    const f = fixture({ code: 255, stdout: SLEEP_ACK + "\n", stderr: "Connection closed" });
    f.controller.schedule(machine); await f.controller.fire(machine);
    expect(f.controller.status.get(machine.name)?.state).toBe("unconfirmed");
  });
});

test("command runner captures errors and enforces its deadline", async () => {
  const error = await runCommand({ argv: ["sh", "-c", "echo refused >&2; exit 7"] });
  expect(error.code).toBe(7); expect(error.stderr).toContain("refused");
  const timeout = await runCommand({ argv: [process.execPath, "-e", "setTimeout(() => {}, 10000)"] }, 50);
  expect(timeout.timedOut).toBe(true);
});
