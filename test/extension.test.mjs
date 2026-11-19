import assert from "node:assert/strict";
import test from "node:test";
import { formatFailureMessage, registerNyathingExtension } from "../src/index.mjs";

function harness(settings = {}) {
  const handlers = new Map();
  const calls = [];
  const client = {
    start: async (animation) => calls.push(["start", animation]),
    stop: async () => calls.push(["stop"]),
  };
  const pi = {
    getSettings: () => settings,
    on: (event, handler) => handlers.set(event, handler),
  };
  registerNyathingExtension(pi, client);
  return { calls, handlers };
}

test("failure guidance only offers installation when the executable is absent", () => {
  const error = new Error("socket refused connection");
  const missing = formatFailureMessage(error, false);
  assert.match(missing, /https:\/\/github\.com\/dokwork\/nyathing/);
  assert.match(missing, /pi config/);
  const unavailable = formatFailureMessage(error, true);
  assert.match(unavailable, /socket refused connection/);
  assert.match(unavailable, /pi config/);
  assert.doesNotMatch(unavailable, /https:\/\/github\.com\/dokwork\/nyathing/);
});

test("reads optional animation from the nyathing settings block", async () => {
  const configured = harness({ nyathing: { animation: "sparkle.gif" } });
  await configured.handlers.get("agent_start")();
  await configured.handlers.get("agent_settled")();
  assert.deepEqual(configured.calls, [["start", "sparkle.gif"], ["stop"]]);

  for (const settings of [{}, { nyathing: {} }]) {
    const unconfigured = harness(settings);
    await unconfigured.handlers.get("agent_start")();
    await unconfigured.handlers.get("agent_settled")();
    assert.deepEqual(unconfigured.calls, [["start", undefined], ["stop"]]);
  }
});

test("uses one activity across consecutive agent_start events", async () => {
  const { calls, handlers } = harness();
  await handlers.get("agent_start")();
  await handlers.get("agent_start")();
  await handlers.get("agent_settled")();
  assert.deepEqual(calls, [["start", undefined], ["stop"]]);
});

test("stops a late activity if settled while start is pending", async () => {
  const calls = [];
  let resolveStart;
  const client = {
    start: () => new Promise((resolve) => {
      calls.push("start");
      resolveStart = resolve;
    }),
    stop: async () => calls.push("stop"),
  };
  const handlers = new Map();
  registerNyathingExtension({
    getSettings: () => ({}),
    on: (event, handler) => handlers.set(event, handler),
  }, client);

  const starting = handlers.get("agent_start")();
  const settling = handlers.get("agent_settled")();
  resolveStart("activity-id");
  await Promise.all([starting, settling]);
  assert.deepEqual(calls, ["start", "stop"]);
});

test("shutdown cleans up and is safe without an active activity", async () => {
  const idle = harness();
  await idle.handlers.get("session_shutdown")();
  assert.deepEqual(idle.calls, []);

  const active = harness();
  await active.handlers.get("agent_start")();
  await active.handlers.get("session_shutdown")();
  assert.deepEqual(active.calls, [["start", undefined], ["stop"]]);
  await active.handlers.get("agent_start")();
  assert.deepEqual(active.calls, [["start", undefined], ["stop"]]);
});

test("client failures do not escape lifecycle handlers", async () => {
  const handlers = new Map();
  const client = {
    start: async () => { throw new Error("offline"); },
    stop: async () => { throw new Error("offline"); },
  };
  registerNyathingExtension({
    getSettings: () => ({}),
    on: (event, handler) => handlers.set(event, handler),
  }, client);
  await handlers.get("agent_start")();
  await handlers.get("agent_settled")();
  await handlers.get("session_shutdown")();
});
