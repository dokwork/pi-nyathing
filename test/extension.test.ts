import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import {
  formatFailureMessage,
  registerNyathingExtension,
} from "../src/index.ts";
import { NyathingClient } from "../src/nyathing-client.ts";

function harness(settings = {}) {
  const handlers = new Map<
    string,
    (event?: unknown, ctx?: unknown) => unknown
  >();
  const calls: unknown[][] = [];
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

test("installation guidance is limited to a confirmed missing executable", () => {
  const missingError = Object.assign(new Error("spawn nyathing ENOENT"), {
    code: "ENOENT",
  });
  const missing = formatFailureMessage(missingError);
  assert.match(missing, /https:\/\/github\.com\/dokwork\/nyathing/);
  assert.match(missing, /Install it from/);
  assert.match(missing, /PATH/);
  assert.match(missing, /disable or remove it in Pi/);
  assert.doesNotMatch(missing, /Try to update/);
  const error = Object.assign(new Error("socket refused connection"), {
    code: "ECONNREFUSED",
  });
  const failedRequest = formatFailureMessage(error);
  assert.match(failedRequest, /Nyathing client/);
  assert.match(failedRequest, /socket refused connection/);
  assert.match(failedRequest, /Try to update the `pi-nyathing` extension/);
  assert.match(
    failedRequest,
    /To stop seeing this warning, disable or remove it in Pi/,
  );
  assert.doesNotMatch(failedRequest, /unavailable/);
  assert.doesNotMatch(failedRequest, /pi config/);
  assert.doesNotMatch(
    failedRequest,
    /https:\/\/github\.com\/dokwork\/nyathing/,
  );
});

test("uses the default animation unless overridden by Nyathing settings", async () => {
  const configured = harness({ nyathing: { animation: "sparkle.gif" } });
  await configured.handlers.get("before_agent_start")();
  await configured.handlers.get("agent_settled")();
  assert.deepEqual(configured.calls, [["start", "sparkle.gif"], ["stop"]]);

  for (const settings of [{}, { nyathing: {} }]) {
    const unconfigured = harness(settings);
    await unconfigured.handlers.get("before_agent_start")();
    await unconfigured.handlers.get("agent_settled")();
    assert.deepEqual(unconfigured.calls, [
      ["start", resolve("animations/pi-tetris_64x64.png")],
      ["stop"],
    ]);
  }
});

test("sends pi, abbreviated session ID, and the complete prompt description", async () => {
  let description;
  const handlers = new Map<
    string,
    (event?: unknown, ctx?: unknown) => unknown
  >();
  registerNyathingExtension(
    {
      getSettings: () => ({}),
      on: (event, handler) => handlers.set(event, handler),
    },
    {
      start: async (_animation, value) => {
        description = value;
      },
      stop: async () => {},
    },
  );
  await handlers.get("before_agent_start")(
    { prompt: `  ${"A".repeat(120)}  ` },
    {
      sessionManager: {
        getCwd: () => "/Users/dokwork/Projects/pi-nyathing",
        getSessionId: () => "abcdef123456",
      },
    },
  );
  assert.equal(description, `pi · abcd…3456 · ${"A".repeat(120)}`);
});

test("passes extension settings from Pi's effective settings into start requests", async () => {
  const originalStart = NyathingClient.prototype.start;
  const originalStop = NyathingClient.prototype.stop;
  const started = [];
  NyathingClient.prototype.start = async function (animation) {
    started.push({
      animation,
      keepaliveIntervalSeconds: this.keepaliveIntervalSeconds,
    });
    return "test-activity";
  };
  NyathingClient.prototype.stop = async function () {};
  const handlers = new Map<
    string,
    (event?: unknown, ctx?: unknown) => unknown
  >();
  try {
    registerNyathingExtension({
      getSettings: () => ({
        nyathing: {
          animation: "custom.png",
          keepaliveIntervalSeconds: 3,
        },
      }),
      on: (event, handler) => handlers.set(event, handler),
    });
    await handlers.get("before_agent_start")();
    await handlers.get("agent_settled")();
    assert.deepEqual(started, [
      {
        animation: "custom.png",
        keepaliveIntervalSeconds: 3,
      },
    ]);
  } finally {
    NyathingClient.prototype.start = originalStart;
    NyathingClient.prototype.stop = originalStop;
  }
});

test("invalid timing settings fall back without blocking extension registration", async () => {
  const originalStart = NyathingClient.prototype.start;
  const originalStop = NyathingClient.prototype.stop;
  const observed = [];
  NyathingClient.prototype.start = async function () {
    observed.push(this.keepaliveIntervalSeconds);
    return "fallback-activity";
  };
  NyathingClient.prototype.stop = async function () {};
  try {
    for (const nyathing of [
      { keepaliveIntervalSeconds: "3" },
      { keepaliveIntervalSeconds: 0 },
    ]) {
      const handlers = new Map<
        string,
        (event?: unknown, ctx?: unknown) => unknown
      >();
      const warnings = [];
      assert.doesNotThrow(() =>
        registerNyathingExtension({
          getSettings: () => ({ nyathing }),
          on: (event, handler) => handlers.set(event, handler),
        }),
      );
      await handlers.get("before_agent_start")(
        {},
        {
          ui: { notify: (message) => warnings.push(message) },
        },
      );
      await handlers.get("agent_settled")();
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /Invalid Nyathing timing settings/);
    }
    assert.deepEqual(observed, [60, 60]);
  } finally {
    NyathingClient.prototype.start = originalStart;
    NyathingClient.prototype.stop = originalStop;
  }
});

test("uses one activity across consecutive before_agent_start events", async () => {
  const { calls, handlers } = harness();
  await handlers.get("before_agent_start")();
  await handlers.get("before_agent_start")();
  await handlers.get("agent_settled")();
  assert.deepEqual(calls, [
    ["start", resolve("animations/pi-tetris_64x64.png")],
    ["stop"],
  ]);
});

test("stops a late activity if settled while start is pending", async () => {
  const calls = [];
  let resolveStart;
  const client = {
    start: () =>
      new Promise((resolve) => {
        calls.push("start");
        resolveStart = resolve;
      }),
    stop: async () => calls.push("stop"),
  };
  const handlers = new Map<
    string,
    (event?: unknown, ctx?: unknown) => unknown
  >();
  registerNyathingExtension(
    {
      getSettings: () => ({}),
      on: (event, handler) => handlers.set(event, handler),
    },
    client,
  );

  const starting = handlers.get("before_agent_start")();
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
  await active.handlers.get("before_agent_start")();
  await active.handlers.get("session_shutdown")();
  assert.deepEqual(active.calls, [
    ["start", resolve("animations/pi-tetris_64x64.png")],
    ["stop"],
  ]);
  await active.handlers.get("before_agent_start")();
  assert.deepEqual(active.calls, [
    ["start", resolve("animations/pi-tetris_64x64.png")],
    ["stop"],
  ]);
});

test("does not warn when keepalive fails after activity startup", async () => {
  const client = new NyathingClient("/tmp/nyathing-test.sock");
  client.start = async () => "activity-id";
  client.stop = async () => {};
  const handlers = new Map<
    string,
    (event?: unknown, ctx?: unknown) => unknown
  >();
  const warnings: string[] = [];
  registerNyathingExtension(
    {
      getSettings: () => ({}),
      on: (event, handler) => handlers.set(event, handler),
    },
    client,
  );
  const ctx = { ui: { notify: (message: string) => warnings.push(message) } };

  await handlers.get("before_agent_start")({}, ctx);
  client.onKeepaliveError?.(new Error("server disconnected"));
  assert.deepEqual(warnings, []);
  await handlers.get("agent_settled")();
});

test("client failures do not escape lifecycle handlers", async () => {
  const handlers = new Map<
    string,
    (event?: unknown, ctx?: unknown) => unknown
  >();
  const client = {
    start: async () => {
      throw new Error("offline");
    },
    stop: async () => {
      throw new Error("offline");
    },
  };
  registerNyathingExtension(
    {
      getSettings: () => ({}),
      on: (event, handler) => handlers.set(event, handler),
    },
    client,
  );
  await handlers.get("before_agent_start")();
  await handlers.get("agent_settled")();
  await handlers.get("session_shutdown")();
});
