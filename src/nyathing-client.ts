import { spawn } from "node:child_process";

/**
 * Nyathing activity adapter used by the extension.
 *
 * All communication is delegated to Nyathing's supported `client` CLI rather
 * than implementing its socket protocol. `start` launches `nyathing client
 * start`, passing animation, description, and the keepalive interval; the CLI
 * starts the server if needed and prints the activity ID. This class retains
 * that ID and periodically invokes `client keepalive <id>`. On keepalive
 * failure it stops the timer, clears local activity state, and reports the
 * error through `onKeepaliveError` without allowing callback exceptions to
 * escape. `stop` cancels the timer, clears local state, then best-effort runs
 * `client stop <id>`.
 *
 * The interval defaults to 5 seconds, matching Nyathing's documented client
 * default. `NYATHING_BIN` selects a non-standard executable path; callers can
 * override it per instance with `binaryPath`.
 */
type ClientOptions = {
  onKeepaliveError?: (error: Error) => void;
  keepaliveIntervalSeconds?: number;
  binaryPath?: string;
};

const BINARY_PATH = process.env.NYATHING_BIN || "nyathing";
export const DEFAULT_KEEPALIVE_INTERVAL_SECONDS = 5;

function runClient(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["client", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(stdout.trim())
      : reject(new Error(stderr.trim() || `nyathing client exited with status ${code}`)));
  });
}

/** Controls a Nyathing activity using the supported `nyathing client` CLI. */
export class NyathingClient {
  readonly binaryPath: string;
  readonly keepaliveIntervalSeconds: number;
  onKeepaliveError?: (error: Error) => void;
  activityId?: string;
  startPromise?: Promise<string>;
  keepaliveTimer?: ReturnType<typeof setInterval>;

  /** Configure the CLI path, keepalive interval, and optional error callback. */
  constructor(_socketPath?: string, options: ClientOptions = {}) {
    this.binaryPath = options.binaryPath ?? BINARY_PATH;
    this.keepaliveIntervalSeconds = options.keepaliveIntervalSeconds ?? DEFAULT_KEEPALIVE_INTERVAL_SECONDS;
    if (!(this.keepaliveIntervalSeconds > 0)) throw new RangeError("keepaliveIntervalSeconds must be positive");
    this.onKeepaliveError = options.onKeepaliveError;
  }

  start(animation?: string, description?: string): Promise<string> {
    if (this.activityId) return Promise.resolve(this.activityId);
    if (this.startPromise) return this.startPromise;
    const promise = this.startActivity(animation, description);
    this.startPromise = promise.finally(() => { this.startPromise = undefined; });
    return this.startPromise;
  }

  async startActivity(animation?: string, description?: string): Promise<string> {
    const args = ["start", "--keepalive-interval", String(this.keepaliveIntervalSeconds)];
    if (animation !== undefined) args.push("--animation", animation);
    if (description !== undefined) args.push("--description", description);
    const id = await runClient(this.binaryPath, args);
    if (!id) throw new Error("Nyathing client start did not return an activity ID");
    this.activityId = id;
    this.keepaliveTimer = setInterval(() => {
      const currentId = this.activityId;
      if (!currentId) return;
      void runClient(this.binaryPath, ["keepalive", currentId]).catch((error: Error) => {
        this.stopKeepalive();
        this.activityId = undefined;
        try { this.onKeepaliveError?.(error); } catch { /* best-effort notification */ }
      });
    }, this.keepaliveIntervalSeconds * 1000);
    return id;
  }

  async stop(): Promise<void> {
    const id = this.activityId;
    this.stopKeepalive();
    this.activityId = undefined;
    if (id) await runClient(this.binaryPath, ["stop", id]).catch(() => {});
  }

  stopKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }
}
