import assert from "node:assert/strict";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { getSocketPath, NyathingClient } from "../src/nyathing-client.ts";

async function withSocket(
  handler: (payload: Record<string, unknown>, respond: (response: unknown) => void) => void,
  run: (path: string) => Promise<void>,
): Promise<void> {
  const unixServer = createServer((socket) => {
    let input = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline !== -1) handler(JSON.parse(input.slice(0, newline)), (response) => {
        socket.end(`${JSON.stringify(response)}\n`);
      });
    });
  });
  const path = join(tmpdir(), `nyathing-test-${randomUUID()}.sock`);
  unixServer.listen(path);
  await once(unixServer, "listening");
  try {
    await run(path);
  } finally {
    await new Promise((resolve) => unixServer.close(resolve));
  }
}

test("selects the documented socket path", () => {
  assert.equal(getSocketPath({ XDG_RUNTIME_DIR: "/run/user/7", TMPDIR: "/tmp" }, 7),
    "/run/user/7/nyathing.sock");
  assert.equal(getSocketPath({ TMPDIR: "/private/tmp" }, 7), "/private/tmp/nyathing-7.sock");
  assert.equal(getSocketPath({}, 7), join(tmpdir(), "nyathing-7.sock"));
});

test("starts without an animation field and stops with the returned activity ID", async () => {
  const requests: Record<string, unknown>[] = [];
  await withSocket((payload, respond) => {
    requests.push(payload);
    respond(payload.command === "start" ? { ok: true, activity_id: "activity-1" } : { ok: true });
  }, async (path) => {
    const client = new NyathingClient(path, { isInstalled: () => false });
    assert.equal(await client.start(), "activity-1");
    await client.stop();
    assert.deepEqual(requests, [
      { command: "start", keepalive_interval_seconds: 2 },
      { command: "stop", activity_id: "activity-1" },
    ]);
    assert.equal(client.activityId, undefined);
  });
});

test("coalesces concurrent starts into one activity request", async () => {
  let startCount = 0;
  await withSocket((payload, respond) => {
    if (payload.command === "start") {
      startCount += 1;
      setTimeout(() => respond({ ok: true, activity_id: "shared-activity" }), 20);
    } else {
      respond({ ok: true });
    }
  }, async (path) => {
    const client = new NyathingClient(path, { isInstalled: () => false });
    const [firstId, secondId] = await Promise.all([client.start(), client.start()]);
    assert.equal(firstId, "shared-activity");
    assert.equal(secondId, "shared-activity");
    assert.equal(startCount, 1);
    await client.stop();
  });
});

test("starts the documented server command after a failed initial connection", async () => {
  const path = join(tmpdir(), `ny-${randomUUID().slice(0, 8)}.sock`);
  let server;
  let launchCount = 0;
  const client = new NyathingClient(path, {
    isInstalled: () => true,
    retryIntervalMs: 5,
    serverStartTimeoutMs: 200,
    startServer: async () => {
      launchCount += 1;
      server = createServer((socket) => {
        let input = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          input += chunk;
          const newline = input.indexOf("\n");
          if (newline !== -1) {
            const payload = JSON.parse(input.slice(0, newline));
            socket.end(`${JSON.stringify(payload.command === "start"
              ? { ok: true, activity_id: "launched" } : { ok: true })}\n`);
          }
        });
      });
      server.listen(path);
      await once(server, "listening");
    },
  });
  try {
    assert.equal(await client.start(), "launched");
    assert.equal(launchCount, 1);
  } finally {
    await client.stop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("does not retry start after server rejects the first post-launch request", async () => {
  const path = join(tmpdir(), `ny-${randomUUID().slice(0, 8)}.sock`);
  let server;
  let launchCount = 0;
  let startCount = 0;
  const client = new NyathingClient(path, {
    isInstalled: () => true,
    retryIntervalMs: 5,
    serverStartTimeoutMs: 200,
    startServer: async () => {
      launchCount += 1;
      server = createServer((socket) => {
        let input = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          input += chunk;
          const newline = input.indexOf("\n");
          if (newline === -1) return;
          const payload = JSON.parse(input.slice(0, newline));
          if (payload.command === "start") startCount += 1;
          socket.end(`${JSON.stringify({ ok: false, error: "start rejected" })}\n`);
        });
      });
      server.listen(path);
      await once(server, "listening");
    },
  });
  try {
    await assert.rejects(client.start(), /start rejected/);
    assert.equal(launchCount, 1);
    assert.equal(startCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("bounds a stalled retry request by the remaining server-start window", async () => {
  const path = join(tmpdir(), `ny-${randomUUID().slice(0, 8)}.sock`);
  let server;
  let startCount = 0;
  const client = new NyathingClient(path, {
    isInstalled: () => true,
    requestTimeoutMs: 2_000,
    retryIntervalMs: 5,
    serverStartTimeoutMs: 80,
    startServer: async () => {
      server = createServer((socket) => {
        let input = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          input += chunk;
          const newline = input.indexOf("\n");
          if (newline !== -1 && JSON.parse(input.slice(0, newline)).command === "start") startCount += 1;
        });
      });
      server.listen(path);
      await once(server, "listening");
    },
  });
  const startedAt = Date.now();
  try {
    await assert.rejects(client.start(), /Nyathing request timed out/);
    assert.ok(Date.now() - startedAt < 500, "retry should respect the short startup deadline");
    assert.equal(startCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("requires a positive keepalive interval", () => {
  assert.throws(() => new NyathingClient("/tmp/socket", {
    keepaliveIntervalSeconds: 0,
  }), /must be positive/);
});

test("does not launch or retry when a start request times out", async () => {
  await withSocket(() => {}, async (path) => {
    let launchCount = 0;
    const client = new NyathingClient(path, {
      requestTimeoutMs: 20,
      isInstalled: () => true,
      startServer: async () => { launchCount += 1; },
    });
    await assert.rejects(client.start(), /Nyathing request timed out/);
    assert.equal(launchCount, 0);
    assert.equal(client.activityId, undefined);
  });
});

test("surfaces a server-side start rejection without launching or retrying", async () => {
  await withSocket((_payload, respond) => {
    respond({ ok: false, error: "invalid animation settings" });
  }, async (path) => {
    let launchCount = 0;
    const client = new NyathingClient(path, {
      isInstalled: () => true,
      startServer: async () => { launchCount += 1; },
    });
    await assert.rejects(client.start(), /invalid animation settings/);
    assert.equal(launchCount, 0);
    assert.equal(client.activityId, undefined);
  });
});

test("still sends stop when an in-flight keepalive rejects", async () => {
  const requests: Record<string, unknown>[] = [];
  await withSocket((payload, respond) => {
    requests.push(payload);
    respond({ ok: true, activity_id: "activity-3" });
  }, async (path) => {
    const client = new NyathingClient(path, { isInstalled: () => false });
    await client.start();
    client.keepalivePromise = Promise.reject(new Error("keepalive failed"));
    await client.stop();
    assert.deepEqual(requests, [
      { command: "start", keepalive_interval_seconds: 2 },
      { command: "stop", activity_id: "activity-3" },
    ]);
    assert.equal(client.activityId, undefined);
  });
});

test("sends animation descriptions and treats stop failures as best-effort", async () => {
  const requests: Record<string, unknown>[] = [];
  await withSocket((payload, respond) => {
    requests.push(payload);
    respond(payload.command === "start"
      ? { ok: true, activity_id: "activity-2" }
      : { ok: false, error: "unknown activity" });
  }, async (path) => {
    const client = new NyathingClient(path, {
      isInstalled: () => false,
      keepaliveIntervalSeconds: 1.5,
    });
    assert.equal(await client.start(
      "@animations/pi-tetris_64x64.png", "pi · abcd…3456 · Fix startup"), "activity-2");
    await client.stop();
    assert.deepEqual(requests, [
      { command: "start", keepalive_interval_seconds: 1.5,
        animation: "@animations/pi-tetris_64x64.png",
        description: "pi · abcd…3456 · Fix startup" },
      { command: "stop", activity_id: "activity-2" },
    ]);
    assert.equal(client.activityId, undefined);
  });
});
