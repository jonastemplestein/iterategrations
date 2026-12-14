import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (process.env.VITEST) {
  const { test } = await import("vite-plus/test");
  test("slow address and subscription do not block the voice or announce a cancelled call", async () => {
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("./room-startup.mjs", import.meta.url))],
      { timeout: 5000 },
    );
  }, 6000);
  test("the call report separates an unopened room from a stalled socket", async () => {
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("./media-metrics.mjs", import.meta.url))],
      { timeout: 4_000 },
    );
  });
  test("a call on a default line is a phone in the caller's room", async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("./room-regression.ts", import.meta.url))],
      { timeout: 20_000 },
    );
    assert.match(stdout, /PASS: a call in a room/);
  }, 25_000);
} else {
  await import("./room-regression.ts");
}
