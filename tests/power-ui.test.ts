import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Exercise the actual renderer without starting its polling or countdown timers.
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
const render = new Function("setInterval", script.slice(0, script.lastIndexOf("\nrefresh();")) +
  ";return (machine, pending, status = {}, armed = {}) => { sleepPending = pending; sleepStatus = status;" +
  " for (const k in offArmed) delete offArmed[k]; Object.assign(offArmed, armed); return renderMachine(machine); };")(() => 0);

test("an offline machine keeps its cancellation control throughout a pending countdown", () => {
  for (const wol of [true, false]) {
    const machine = { name: "test", wol, endpoints: {
      linux: { ok: false, data: null, error: "Connection timed out", fetched_at: null },
    } };
    const pending = render(machine, { test: new Date(Date.now() + 15000).toISOString() });
    expect(pending).toContain("postSleep('cancel'");
    expect(pending).not.toContain("postWake(");
    expect(pending).not.toContain("Wake manually");
    const idle = render(machine, {});
    expect(idle).toContain(wol ? "postWake(" : "Wake manually");
  }
});

test("a collector timeout stays visible without claiming the machine is asleep", () => {
  const result = render({ name: "test", wol: false, endpoints: {
    linux: { ok: false, data: null, error: "Collector connection or command timed out", fetched_at: null },
  } }, {});
  expect(result).toContain("Collector connection or command timed out");
  expect(result).not.toContain("unreachable — asleep?");
});

const awake = (name: string, power?: { sleep: boolean; off: boolean }) => ({ name, wol: true, ...(power ? { power } : {}), endpoints: {
  win: { ok: true, data: { os: "windows", cpu_pct: 1, counts: {}, sessions: {} }, error: null, fetched_at: new Date().toISOString() },
} });
const asleep = (name: string, power: { sleep: boolean; off: boolean }) => ({ name, wol: true, power, endpoints: {
  win: { ok: false, data: null, error: "Operation timed out", fetched_at: null },
} });

test("each power button appears only where the machine offers it", () => {
  const both = render(awake("rog", { sleep: true, off: true }), {});
  expect(both).toContain("postSleep('sleep','rog')");
  expect(both).toContain("armOff('rog')");
  const offOnly = render(awake("elite", { sleep: false, off: true }), {});
  expect(offOnly).not.toContain("postSleep('sleep'");
  expect(offOnly).toContain("armOff('elite')");
  const sleepOnly = render(awake("mac", { sleep: true, off: false }), {});
  expect(sleepOnly).toContain("postSleep('sleep','mac')");
  expect(sleepOnly).not.toContain("armOff(");
  // A server from before power caps: sleep alone, as it always was.
  expect(render(awake("old"), {})).toContain("postSleep('sleep','old')");
  expect(render(awake("old"), {})).not.toContain("armOff(");
});

test("power off takes two taps, and only the second one sends", () => {
  const machine = awake("rog", { sleep: true, off: true });
  expect(render(machine, {})).not.toContain("postSleep('off'");
  const armed = render(machine, {}, {}, { rog: Date.now() + 5000 });
  expect(armed).toContain("postSleep('off','rog')");
  expect(armed).toContain("power off?");
  expect(render(machine, {}, {}, { rog: Date.now() - 1 })).not.toContain("postSleep('off'");
});

test("a pending power off counts down as one, with its cancel", () => {
  const at = new Date(Date.now() + 15000).toISOString();
  const html = render(awake("rog", { sleep: true, off: true }), { rog: at }, { rog: { state: "pending", at, action: "off" } });
  expect(html).toContain('data-action="off"');
  expect(html).toContain("powering off soon");
  expect(html).toContain("postSleep('cancel','rog')");
});

test("a machine that is off, or cannot sleep, is powered on rather than woken", () => {
  const at = new Date().toISOString();
  expect(render(asleep("rog", { sleep: true, off: true }), {}, { rog: { state: "requested", at, action: "off" } })).toContain(">power on</button>");
  expect(render(asleep("elite", { sleep: false, off: true }), {})).toContain(">power on</button>");
  expect(render(asleep("rog", { sleep: true, off: true }), {}, { rog: { state: "requested", at, action: "sleep" } })).toContain(">wake</button>");
});

test("a failed power off says so, not that sleep failed", () => {
  const html = render(awake("rog", { sleep: true, off: true }), {},
    { rog: { state: "failed", at: new Date().toISOString(), action: "off", error: "Refusing to power off rog: wake-lab lane lock held" } });
  expect(html).toContain("Power off failed");
  expect(html).not.toContain("Sleep failed");
});
