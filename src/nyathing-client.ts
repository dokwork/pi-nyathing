import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

type JsonPayload = Record<string, unknown>;
type JsonResponse = { ok?: boolean; error?: string; activity_id?: string };
type ClientOptions = {
  onKeepaliveError?: (error: Error) => void;
  requestTimeoutMs?: number;
  keepaliveIntervalSeconds?: number;
  activityTimeoutSeconds?: number;
  isInstalled?: () => boolean;
  startServer?: () => Promise<void>;
  serverStartTimeoutMs?: number;
  retryIntervalMs?: number;
};

const BINARY_PATH = "/usr/local/bin/nyathing";
const REQUEST_TIMEOUT_MS = 5_000;
const SERVER_RETRY_INTERVAL_MS = 100;
const SERVER_START_TIMEOUT_MS = 3_000;
export const DEFAULT_KEEPALIVE_INTERVAL_SECONDS = 2;
export const DEFAULT_ACTIVITY_TIMEOUT_SECONDS = 10;

/** Resolve Nyathing's per-user Unix socket from the current environment. */
export function getSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = process.getuid(),
): string {
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "nyathing.sock");
  return join(env.TMPDIR || tmpdir(), `nyathing-${uid}.sock`);
}

function request(socketPath: string, payload: JsonPayload, timeoutMs: number): Promise<JsonResponse> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(socketPath);
    let response = "";
    let settled = false;
    const timeout = setTimeout(() => fail(new Error("Nyathing request timed out")), timeoutMs);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      reject(error);
    };

    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk: string) => {
      response += chunk;
      const newline = response.indexOf("\n");
      if (newline === -1) return;
      settled = true;
      clearTimeout(timeout);
      socket.end();
      try {
        const result = JSON.parse(response.slice(0, newline)) as JsonResponse;
        if (result?.ok !== true) reject(new Error(result?.error || "Nyathing returned an unsuccessful response"));
        else resolve(result);
      } catch (error) {
        reject(new Error(`Invalid Nyathing response: ${(error as Error).message}`));
      }
    });
    socket.once("error", fail);
    socket.once("end", () => {
      if (!settled) fail(new Error("Nyathing closed the connection without a response"));
    });
  });
}

function launchServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(BINARY_PATH, ["server", "start"], {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const isServerUnavailable = (error: NodeJS.ErrnoException): boolean =>
  error.code === "ECONNREFUSED" || error.code === "ENOENT";

/** Client for Nyathing's JSON Lines Unix-socket API and activity lifecycle. */
export class NyathingClient {
  readonly socketPath: string;
  readonly requestTimeoutMs: number;
  readonly keepaliveIntervalSeconds: number;
  readonly activityTimeoutSeconds: number;
  readonly isInstalled: () => boolean;
  readonly startServer: () => Promise<void>;
  readonly serverStartTimeoutMs: number;
  readonly retryIntervalMs: number;
  onKeepaliveError?: (error: Error) => void;
  notificationContext?: unknown;
  activityId?: string;
  startPromise?: Promise<string>;
  keepaliveTimer?: ReturnType<typeof setInterval>;
  keepalivePromise?: Promise<void>;

  /** Configure socket, timeout values, startup behavior, and failure notification. */
  constructor(socketPath = getSocketPath(), {
    onKeepaliveError,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    keepaliveIntervalSeconds = DEFAULT_KEEPALIVE_INTERVAL_SECONDS,
    activityTimeoutSeconds = DEFAULT_ACTIVITY_TIMEOUT_SECONDS,
    isInstalled = () => existsSync(BINARY_PATH),
    startServer = launchServer,
    serverStartTimeoutMs = SERVER_START_TIMEOUT_MS,
    retryIntervalMs = SERVER_RETRY_INTERVAL_MS,
  }: ClientOptions = {}) {
    if (!(keepaliveIntervalSeconds > 0) || !(activityTimeoutSeconds > keepaliveIntervalSeconds)) {
      throw new RangeError("activityTimeoutSeconds must be greater than a positive keepaliveIntervalSeconds");
    }
    this.socketPath = socketPath;
    this.onKeepaliveError = onKeepaliveError;
    this.requestTimeoutMs = requestTimeoutMs;
    this.keepaliveIntervalSeconds = keepaliveIntervalSeconds;
    this.activityTimeoutSeconds = activityTimeoutSeconds;
    this.isInstalled = isInstalled;
    this.startServer = startServer;
    this.serverStartTimeoutMs = serverStartTimeoutMs;
    this.retryIntervalMs = retryIntervalMs;
  }

  async requestStart(payload: JsonPayload): Promise<JsonResponse> {
    try {
      return await request(this.socketPath, payload, this.requestTimeoutMs);
    } catch (initialError) {
      if (!isServerUnavailable(initialError as NodeJS.ErrnoException) || !this.isInstalled()) throw initialError;
      await this.startServer();
      const deadline = Date.now() + this.serverStartTimeoutMs;
      let lastError = initialError as Error;
      while (Date.now() < deadline) {
        await delay(Math.min(this.retryIntervalMs, Math.max(0, deadline - Date.now())));
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        try {
          return await request(this.socketPath, payload, Math.min(this.requestTimeoutMs, remainingMs));
        } catch (error) {
          if (!isServerUnavailable(error as NodeJS.ErrnoException)) throw error;
          lastError = error as Error;
        }
      }
      throw new Error(`Nyathing server did not become available: ${lastError.message}`);
    }
  }

  /** Start one activity, sharing in-flight requests and forwarding its optional description. */
  start(animation?: string, description?: string): Promise<string> {
    if (this.activityId) return Promise.resolve(this.activityId);
    if (this.startPromise) return this.startPromise;
    const promise = this.startActivity(animation, description);
    let wrappedPromise: Promise<string>;
    wrappedPromise = promise.finally(() => {
      if (this.startPromise === wrappedPromise) this.startPromise = undefined;
    });
    this.startPromise = wrappedPromise;
    return wrappedPromise;
  }

  /** Send the activity request with optional animation and description, then begin keepalives. */
  async startActivity(animation?: string, description?: string): Promise<string> {
    const payload: JsonPayload = {
      command: "start",
      keepalive_interval_seconds: this.keepaliveIntervalSeconds,
      activity_timeout_seconds: this.activityTimeoutSeconds,
    };
    if (animation !== undefined) payload.animation = animation;
    if (description !== undefined) payload.description = description;
    const result = await this.requestStart(payload);
    if (typeof result.activity_id !== "string" || !result.activity_id) {
      throw new Error("Nyathing start response did not include an activity_id");
    }
    this.activityId = result.activity_id;
    this.keepaliveTimer = setInterval(() => {
      if (this.keepalivePromise || !this.activityId) return;
      const id = this.activityId;
      this.keepalivePromise = request(this.socketPath,
        { command: "keepalive", activity_id: id }, this.requestTimeoutMs)
        .then(() => undefined)
        .catch((error: Error) => {
          this.stopKeepalive();
          this.activityId = undefined;
          try {
            this.onKeepaliveError?.(error);
          } catch {
            // A notification callback must not interrupt the host application.
          }
        })
        .finally(() => { this.keepalivePromise = undefined; });
    }, this.keepaliveIntervalSeconds * 1_000);
    return this.activityId;
  }

  /** Stop the current activity, clearing local state even if Nyathing is unavailable. */
  async stop(): Promise<void> {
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

  stopKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }
}
