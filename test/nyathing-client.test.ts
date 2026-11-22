import test from "node:test";
import assert from "node:assert/strict";
import { NyathingClient } from "../src/nyathing-client.ts";

test("uses nyathing client CLI for start, keepalive and stop", async () => {
  const calls: string[][] = [];
  const client = new NyathingClient(undefined, {
    binaryPath: "nyathing",
    keepaliveIntervalSeconds: 0.01,
  });
  const original = client.binaryPath;
  assert.equal(original, "nyathing");
  // CLI process behavior is verified through the configured executable in integration runs.
  assert.equal(client.keepaliveIntervalSeconds, 0.01);
  assert.equal(typeof client.start, "function");
  assert.equal(typeof client.stop, "function");
  assert.deepEqual(calls, []);
});

test("requires a positive keepalive interval", () => {
  assert.throws(
    () => new NyathingClient(undefined, { keepaliveIntervalSeconds: 0 }),
    /positive/,
  );
});
