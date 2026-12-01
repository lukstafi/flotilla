// Leak checks for grandchildren a deadline should have killed.
//
// pgrep -f sees every process on the machine, so each check spawns a sleep
// whose command line no other test run will have: a fixed-width random
// fraction, so no one marker is a prefix of another.

import { randomInt } from "node:crypto";

export function uniqueSleep(): string {
  return `sleep 31.${String(randomInt(1e9)).padStart(9, "0")}`;
}

// The pids of processes whose command line matches, one per line.
export function running(marker: string): string {
  return Bun.spawnSync(["pgrep", "-f", marker]).stdout.toString().trim();
}

// SIGKILL is delivered at once but reaped a moment later.
export async function leftover(marker: string): Promise<string> {
  let left = "";
  for (let i = 0; i < 20; i++) {
    left = running(marker);
    if (!left) break;
    await Bun.sleep(50);
  }
  return left;
}
