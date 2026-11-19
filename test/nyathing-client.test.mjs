import assert from "node:assert/strict";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { getSocketPath, NyathingClient } from "../src/nyathing-client.mjs";

async function withSocket(handler, run) {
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
  const requests = [];
  await withSocket((payload, respond) => {
    requests.push(payload);
    respond(payload.command === "start" ? { ok: true, activity_id: "activity-1" } : { ok: true });
  }, async (path) => {
    const client = new NyathingClient(path);
    assert.equal(await client.start(), "activity-1");
    await client.stop();
    assert.deepEqual(requests, [
      { command: "start" },
      { command: "stop", activity_id: "activity-1" },
    ]);
    assert.equal(client.activityId, undefined);
  });
});

test("bounds requests when the peer never responds", async () => {
  await withSocket(() => {}, async (path) => {
    const client = new NyathingClient(path, { requestTimeoutMs: 20 });
    await assert.rejects(client.start(), /Nyathing request timed out/);
    assert.equal(client.activityId, undefined);
  });
});

test("still sends stop when an in-flight keepalive rejects", async () => {
  const requests = [];
  await withSocket((payload, respond) => {
    requests.push(payload);
    respond({ ok: true, activity_id: "activity-3" });
  }, async (path) => {
    const client = new NyathingClient(path);
    await client.start();
    client.keepalivePromise = Promise.reject(new Error("keepalive failed"));
    await client.stop();
    assert.deepEqual(requests, [
      { command: "start" },
      { command: "stop", activity_id: "activity-3" },
    ]);
    assert.equal(client.activityId, undefined);
  });
});

test("includes a configured animation and treats stop failures as best-effort", async () => {
  const requests = [];
  await withSocket((payload, respond) => {
    requests.push(payload);
    respond(payload.command === "start"
      ? { ok: true, activity_id: "activity-2" }
      : { ok: false, error: "unknown activity" });
  }, async (path) => {
    const client = new NyathingClient(path);
    assert.equal(await client.start("nyan_54x36.png"), "activity-2");
    await client.stop();
    assert.deepEqual(requests, [
      { command: "start", animation: "nyan_54x36.png" },
      { command: "stop", activity_id: "activity-2" },
    ]);
    assert.equal(client.activityId, undefined);
  });
});
