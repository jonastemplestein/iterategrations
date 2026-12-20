import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import { bridgeConnected, phoneGreetings, phoneLines } from "../bridge.ts";

test("a missing or mismatched writer rejects pending and future calls before registration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-launch-"));
  const binary = join(dir, "writer");
  const env = process.env;
  try {
    process.env = { ...env, PHONE_CALLS_BIN: binary, PHONE_SIP_NUMBERS: "", PHONE_SIP_NUMBER: "" };
    for (const error of [/could not start/, /rebuild/]) {
      const { lines, startLines } = phoneLines(
        () => assert.fail("unexpected registration"),
        () => {},
      );
      const line = lines[0]!;
      startLines();
      await assert.rejects(bridgeConnected(line), error);
      assert.equal(line.ready, false);
      assert.equal(line.child, null);
      await assert.rejects(bridgeConnected(line), error);
      writeFileSync(binary, "#!/bin/sh\nexit 2\n", { mode: 0o700 });
    }
  } finally {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the phone's own setting greets a phone caller", () => {
  const env = process.env;
  try {
    process.env = {
      ...env,
      PHONE_CALLS_ANSWER_WITH: "",
      WHATSAPP_CALLS_ANSWER_WITH: JSON.stringify({
        "447700900001": "WhatsApp only.",
        test: "WhatsApp test.",
        default: "WhatsApp default.",
      }),
    };
    const unset = phoneGreetings();
    assert.equal(unset("447700900001"), "Hello.");
    assert.equal(unset("", true), "Hello.");

    process.env.PHONE_CALLS_ANSWER_WITH = JSON.stringify({
      "447700900001": "Hello Sam.",
      test: "Hello, this is the test line.",
      default: "Who is calling?",
    });
    const set = phoneGreetings();
    assert.equal(set("447700900001"), "Hello Sam.");
    assert.equal(set("447700900002"), "Who is calling?");
    assert.equal(set("447700900001", true), "Hello, this is the test line.");
    assert.equal(set("toString"), "Who is calling?");
  } finally {
    process.env = env;
  }
});
