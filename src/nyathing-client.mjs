import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEEPALIVE_INTERVAL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 5_000;

/** Resolve Nyathing's per-user Unix socket from the current environment. */
export function getSocketPath(env = process.env, uid = process.getuid()) {
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "nyathing.sock");
  return join(env.TMPDIR || tmpdir(), `nyathing-${uid}.sock`);
}

function request(socketPath, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let response = "";
    let settled = false;
    const timeout = setTimeout(() => fail(new Error("Nyathing request timed out")), timeoutMs);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      reject(error);
    };

    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => {
      response += chunk;
      const newline = response.indexOf("\n");
      if (newline === -1) return;
      settled = true;
      clearTimeout(timeout);
      socket.end();
      try {
        const result = JSON.parse(response.slice(0, newline));
        if (result?.ok !== true) {
          reject(new Error(result?.error || "Nyathing returned an unsuccessful response"));
        } else {
          resolve(result);
        }
      } catch (error) {
        reject(new Error(`Invalid Nyathing response: ${error.message}`));
      }
    });
    socket.once("error", fail);
    socket.once("end", () => {
      if (!settled) fail(new Error("Nyathing closed the connection without a response"));
    });
  });
}

/**
 * Client for Nyathing's JSON Lines Unix-socket API.
 * Owns one activity, refreshes it every five seconds, and reports refresh failures via callback.
 */
export class NyathingClient {
  /** Configure the socket path, request deadline, and optional keepalive-failure callback. */
  constructor(socketPath = getSocketPath(), {
    onKeepaliveError,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
  } = {}) {
    this.socketPath = socketPath;
    this.onKeepaliveError = onKeepaliveError;
    this.requestTimeoutMs = requestTimeoutMs;
    this.activityId = undefined;
    this.keepaliveTimer = undefined;
    this.keepalivePromise = undefined;
  }

  /** Start an activity and return its ID; omit animation to use Nyathing's default. */
  async start(animation) {
    if (this.activityId) return this.activityId;
    const payload = { command: "start" };
    if (animation !== undefined) payload.animation = animation;
    const result = await request(this.socketPath, payload, this.requestTimeoutMs);
    if (typeof result.activity_id !== "string" || !result.activity_id) {
      throw new Error("Nyathing start response did not include an activity_id");
    }
    this.activityId = result.activity_id;
    this.keepaliveTimer = setInterval(() => {
      if (this.keepalivePromise || !this.activityId) return;
      const id = this.activityId;
      this.keepalivePromise = request(this.socketPath,
        { command: "keepalive", activity_id: id }, this.requestTimeoutMs)
        .catch((error) => {
          this.stopKeepalive();
          this.activityId = undefined;
          try {
            this.onKeepaliveError?.(error);
          } catch {
            // A notification callback must not interrupt the host application.
          }
        })
        .finally(() => { this.keepalivePromise = undefined; });
    }, KEEPALIVE_INTERVAL_MS);
    return this.activityId;
  }

  /** Stop the current activity, clearing local state even if Nyathing is unavailable. */
  async stop() {
    const id = this.activityId;
    this.stopKeepalive();
    this.activityId = undefined;
    if (!id) return;
    try {
      await this.keepalivePromise?.catch(() => {});
    } catch {
      // A failed keepalive must not prevent the best-effort stop request.
    }
    try {
      await request(this.socketPath, { command: "stop", activity_id: id }, this.requestTimeoutMs);
    } catch {
      // Stopping is best-effort; callers must still be able to continue their work.
    }
  }

  stopKeepalive() {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }
}
