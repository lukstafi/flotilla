import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("HTTP sleep scheduling, cancellation, and delayed failure use the native route", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-power-test-"));
  const reserve = Bun.serve({ port: 0, fetch: () => new Response("reserved") });
  const port = reserve.port; reserve.stop(true);
  const config = join(dir, "config.json"), log = join(dir, "commands");
  writeFileSync(config, JSON.stringify({ port, poll_interval_s: 0.1, idle_after_s: 0.05, sleep_delay_s: 0.2, ssh_timeout_ms: 1000,
    machines: [{ name: "test", endpoints: [
      { id: "linux", kind: "unix", host: "native-test" },
      { id: "win", kind: "windows", host: "offline-test" },
      { id: "timeout", kind: "unix", host: "timeout-test" },
    ] }], watch: { counts: [], sessions: [] } }));
  writeFileSync(join(dir, "ssh"), `#!/bin/sh
case "$*" in *offline-test*) exit 255;; *timeout-test*) exec sleep 10;; esac
body=$(cat)
case "$body" in
  *'exec systemctl'*) echo native-suspend >> "$FLOTILLA_TEST_COMMANDS"; echo 'mock: authorization required' >&2; exit 1;;
  *) echo collect >> "$FLOTILLA_TEST_COMMANDS.polls"; printf '%s\\n' '{"os":"linux","is_wsl":false,"ncpu":1,"counts":{},"sessions":{}}';;
esac
`);
  chmodSync(join(dir, "ssh"), 0o755);
  const proc = Bun.spawn([process.execPath, "server.ts"], {
    cwd: join(import.meta.dir, ".."), env: { ...process.env, PATH: dir + ":" + process.env.PATH,
      FLOTILLA_CONFIG: config, FLOTILLA_TEST_COMMANDS: log }, stdout: "ignore", stderr: "pipe",
  });
  const stderr = new Response(proc.stderr).text();
  const base = `http://localhost:${port}`;
  async function until(check: () => Promise<boolean>) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try { if (await check()) return; } catch {}
      await Bun.sleep(20);
    }
    throw new Error("Timed out waiting for isolated test server");
  }
  const snapshot = async () => (await fetch(base + "/api/fleet")).json();
  const post = (path: string) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: '{"machine":"test"}' });
  try {
    await until(async () => (await snapshot()).machines[0].endpoints.linux.ok);
    const preparing = post("/api/sleep");
    await until(async () => (await snapshot()).sleep_preparing.includes("test"));
    expect((await (await post("/api/sleep-cancel")).json()).cancelled).toBe(true);
    expect((await preparing).status).toBe(409);
    expect((await snapshot()).sleep_status.test.state).toBe("cancelled");
    expect(existsSync(log)).toBe(false);
    const scheduled = await post("/api/sleep");
    expect(scheduled.status).toBe(200);
    const countdown = await scheduled.json();
    expect(await (await post("/api/sleep")).json()).toEqual(countdown);
    expect((await (await post("/api/sleep-cancel")).json()).cancelled).toBe(true);
    await Bun.sleep(250);
    expect(existsSync(log)).toBe(false);
    expect((await post("/api/sleep")).status).toBe(200);
    await until(async () => (await snapshot()).sleep_status.test?.state === "failed");
    const state = await snapshot();
    expect(state.sleep_status.test.endpoint).toBe("linux");
    expect(state.sleep_status.test.error).toContain("authorization required");
    expect(state.sleep_pending).toEqual({});
    const machine = await (await fetch(base + "/api/fleet/test")).json();
    expect(machine.sleep_status).toEqual(state.sleep_status.test);
    expect(readFileSync(log, "utf8")).toBe("native-suspend\n");
    await until(async () => (await snapshot()).machines[0].endpoints.timeout.error?.includes("timed out"));
    expect((await post("/api/wake")).status).toBe(400); // no fabricated WoL capability
    await Bun.sleep(1300); // Let the current round finish and client activity expire.
    const before = readFileSync(log + ".polls", "utf8");
    expect((await post("/api/sleep")).status).toBe(200); // No GET to wake polling first.
    expect(readFileSync(log + ".polls", "utf8").length).toBeGreaterThan(before.length);
    expect((await (await post("/api/sleep-cancel")).json()).cancelled).toBe(true);
  } finally {
    proc.kill(); await proc.exited; await stderr;
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("HTTP power off follows the machine's power caps and refuses a box a lab lock holds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-power-off-test-"));
  const reserve = Bun.serve({ port: 0, fetch: () => new Response("reserved") });
  const port = reserve.port; reserve.stop(true);
  const config = join(dir, "config.json"), log = join(dir, "commands"), lab = join(dir, "lab"), held = join(dir, "held");
  mkdirSync(join(dir, "state"), { recursive: true }); mkdirSync(lab);
  writeFileSync(join(dir, "state", "history.tsv"), "");
  writeFileSync(join(lab, "box.lock"), "ocannl sweep 20261201 (pid 1)\n");
  // Polls a second apart and a 0.3 s countdown: a power off requested right after
  // a round fires before the next one, so only its own fresh read can see a lock.
  writeFileSync(config, JSON.stringify({ port, poll_interval_s: 1, idle_after_s: 5, sleep_delay_s: 0.3, ssh_timeout_ms: 1000,
    waves: false,
    sweep: { state_dir: join(dir, "state"), run_lock: join(dir, "sweep.lock"), lab_lock_dir: lab,
      local_box_file: join(dir, "none"), lsof: join(dir, "lsof") },
    machines: [
      { name: "box", endpoints: [{ id: "linux", kind: "unix", host: "native-test" }],
        wol: { macs: ["00:11:22:33:44:55"], broadcast: "127.255.255.255" }, power: { sleep: false } },
      { name: "nowol", endpoints: [{ id: "linux", kind: "unix", host: "native-test" }], power: { off: true } },
    ], watch: { counts: [], sessions: [] } }));
  // The lab lock reads as held while the `held` flag file exists, and lsof
  // itself fails while `broken` does.
  const broken = join(dir, "broken");
  writeFileSync(join(dir, "lsof"), `#!/bin/sh
[ -e "${broken}" ] && { echo 'lsof: mock failure' >&2; exit 2; }
[ -e "${held}" ] && printf 'p1\\nn%s\\n' "$(cd "${lab}" && pwd -P)/box.lock"
exit 1
`);
  writeFileSync(join(dir, "ssh"), `#!/bin/sh
body=$(cat)
case "$body" in
  *'exec systemctl'*poweroff*) echo native-poweroff >> "$FLOTILLA_TEST_COMMANDS";;
  *'exec systemctl'*) echo native-suspend >> "$FLOTILLA_TEST_COMMANDS";;
  *) printf '%s\\n' '{"os":"linux","is_wsl":false,"ncpu":1,"counts":{},"sessions":{}}';;
esac
`);
  chmodSync(join(dir, "ssh"), 0o755); chmodSync(join(dir, "lsof"), 0o755);
  writeFileSync(held, "");
  const proc = Bun.spawn([process.execPath, "server.ts"], {
    cwd: join(import.meta.dir, ".."), env: { ...process.env, PATH: dir + ":" + process.env.PATH,
      FLOTILLA_CONFIG: config, FLOTILLA_TEST_COMMANDS: log }, stdout: "ignore", stderr: "pipe",
  });
  const stderr = new Response(proc.stderr).text();
  const base = `http://localhost:${port}`;
  async function until(check: () => Promise<boolean>) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try { if (await check()) return; } catch {}
      await Bun.sleep(20);
    }
    throw new Error("Timed out waiting for isolated test server");
  }
  const snapshot = async () => (await fetch(base + "/api/fleet")).json();
  const post = (path: string, machine = "box") => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ machine }) });
  try {
    await until(async () => (await snapshot()).machines[0].endpoints.linux.ok);
    const fleet = await snapshot();
    expect(fleet.machines.map((m: any) => m.power)).toEqual([{ sleep: false, off: true }, { sleep: true, off: false }]);
    const noSleep = await post("/api/sleep");
    expect(noSleep.status).toBe(409);
    expect((await noSleep.json()).error).toContain("power.sleep");
    // Nothing would power it back on, so `power.off: true` does not offer it.
    expect((await post("/api/power-off", "nowol")).status).toBe(409);
    const locked = await post("/api/power-off");
    expect(locked.status).toBe(409);
    expect((await locked.json()).error).toContain("wake-lab lane lock held by ocannl sweep 20261201");
    rmSync(held);
    await until(async () => !(await snapshot()).machines[0].sweep?.locks?.length);
    // Holders that cannot be read are not "no holders".
    writeFileSync(broken, "");
    await until(async () => !!(await snapshot()).sweep_status?.locks_error);
    const unread = await post("/api/power-off");
    expect(unread.status).toBe(409);
    expect((await unread.json()).error).toContain("wake-lab locks unknown");
    rmSync(broken);
    await until(async () => !(await snapshot()).sweep_status?.locks_error);
    // A lock taken during the countdown stops the command: it is read afresh just before.
    const last = (await snapshot()).machines[0].endpoints.linux.fetched_at;
    await until(async () => (await snapshot()).machines[0].endpoints.linux.fetched_at !== last);
    expect((await post("/api/power-off")).status).toBe(200);
    writeFileSync(held, "");
    await until(async () => (await snapshot()).sleep_status.box?.state === "failed");
    expect((await snapshot()).sleep_status.box.error).toContain("wake-lab lane lock held");
    expect(existsSync(log)).toBe(false);
    rmSync(held);
    await until(async () => !(await snapshot()).machines[0].sweep?.locks?.length);
    const scheduled = await post("/api/power-off");
    expect(scheduled.status).toBe(200);
    expect((await scheduled.json()).action).toBe("off");
    await until(async () => (await snapshot()).sleep_status.box?.state === "requested");
    expect((await snapshot()).sleep_status.box).toMatchObject({ action: "off", endpoint: "linux" });
    expect(readFileSync(log, "utf8")).toBe("native-poweroff\n");
  } finally {
    proc.kill(); await proc.exited; await stderr;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
