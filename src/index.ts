import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_KEEPALIVE_INTERVAL_SECONDS,
  NyathingClient,
} from "./nyathing-client.ts";

type NyathingSettings = {
  animation?: string;
  keepaliveIntervalSeconds?: number;
};

type ExtensionContext = {
  ui?: { notify?: (message: string, level: "warning") => void };
  sessionManager?: {
    getCwd: () => string;
    getSessionId: () => string;
  };
};

type AgentStartEvent = {
  prompt?: unknown;
  message?: { content?: unknown };
};

type ActivityClient = {
  start: (animation?: string, description?: string) => Promise<unknown>;
  stop: () => Promise<void>;
};

type ExtensionApi = {
  getSettings: () => { nyathing?: NyathingSettings } | undefined;
  on: (
    event: string,
    handler: (event: unknown, ctx: ExtensionContext) => unknown,
  ) => void;
};

const BINARY_PATH = "/usr/local/bin/nyathing";
const DEFAULT_ANIMATION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../animations/pi-tetris_64x64.png",
);
const INSTALL_URL = "https://github.com/dokwork/nyathing";
const UPDATE_EXTENSION_GUIDANCE = "Try to update the `pi-nyathing` extension.";
const DISABLE_EXTENSION_GUIDANCE =
  "To stop seeing this warning, disable or remove it in Pi.";

/** Build user guidance that distinguishes a missing executable from a server failure. */
export function formatFailureMessage(
  error: Error,
  installed = existsSync(BINARY_PATH),
): string {
  const detail = error.message;
  const command = error.name && error.name !== "Error" ? error.name : "unknown";
  const args = (error as Error & { commandArgs?: string }).commandArgs;
  const code = (error as Error & { code?: string }).code ?? "unknown";
  return installed
    ? `Nyathing client operation failed.\nCommand: ${command}\nArgs:\n${args || "   (none)"}\nError code: \`${code}\`\nDetails: ${detail}\n${UPDATE_EXTENSION_GUIDANCE}\n${DISABLE_EXTENSION_GUIDANCE}`
    : `Nyathing is not installed. Install it from ${INSTALL_URL}. ` +
        DISABLE_EXTENSION_GUIDANCE;
}

function notifyWarning(
  ctx: ExtensionContext | undefined,
  message: string,
): void {
  if (!ctx?.ui?.notify) return;
  try {
    ctx.ui.notify(message, "warning");
  } catch {
    // Notification failures must not interrupt Pi.
  }
}

function notifyFailure(ctx: ExtensionContext | undefined, error: Error): void {
  const code = (error as Error & { code?: string }).code;
  if (code === "animation_cancelled") {
    notifyWarning(
      ctx,
      `Nyathing animation was cancelled (\`${code}\`). The activity has stopped.`,
    );
    return;
  }
  notifyWarning(ctx, formatFailureMessage(error));
}

function getPromptText(event: AgentStartEvent): string {
  if (typeof event.prompt === "string") return event.prompt;
  if (typeof event.message?.content === "string") return event.message.content;
  if (Array.isArray(event.message?.content)) {
    return event.message.content
      .filter(
        (part): part is { type: "text"; text: string } =>
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string",
      )
      .map((part) => part.text)
      .join(" ");
  }
  return "";
}

function buildActivityDescription(
  event: AgentStartEvent,
  ctx?: ExtensionContext,
): string | undefined {
  const sessionManager = ctx?.sessionManager;
  if (!sessionManager) return undefined;
  const project = basename(sessionManager.getCwd()) || sessionManager.getCwd();
  const sessionId = sessionManager.getSessionId();
  const shortId =
    sessionId.length > 8
      ? `${sessionId.slice(0, 4)}…${sessionId.slice(-4)}`
      : sessionId;
  const prompt = getPromptText(event)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return ["pi", shortId, prompt].filter(Boolean).join(" · ");
}

function getTimingSettings(settings: NyathingSettings) {
  const keepaliveIntervalSeconds =
    settings.keepaliveIntervalSeconds ?? DEFAULT_KEEPALIVE_INTERVAL_SECONDS;
  const valid =
    typeof keepaliveIntervalSeconds === "number" &&
    Number.isFinite(keepaliveIntervalSeconds) &&
    keepaliveIntervalSeconds > 0;
  return valid
    ? { keepaliveIntervalSeconds, warning: undefined }
    : {
        keepaliveIntervalSeconds: DEFAULT_KEEPALIVE_INTERVAL_SECONDS,
        warning:
          "Invalid Nyathing timing settings; using defaults (2s keepalive).",
      };
}

/** Register Nyathing activity tracking for Pi's agent lifecycle. */
export function registerNyathingExtension(
  pi: ExtensionApi,
  suppliedClient?: ActivityClient,
): void {
  let client: (ActivityClient & Partial<NyathingClient>) | undefined =
    suppliedClient;
  let animation: string | undefined;
  let startPromise: Promise<unknown> | undefined;
  let stopPromise: Promise<void> | undefined;
  let shuttingDown = false;
  let notified = false;
  let settingsWarningShown = false;

  const reportFailure = (
    ctx: ExtensionContext | undefined,
    error: Error,
    operation: string,
  ) => {
    if (notified) return;
    notified = true;
    error.name = operation;
    notifyFailure(ctx, error);
  };

  pi.on("before_agent_start", async (rawEvent, ctx) => {
    if (shuttingDown || startPromise) return;
    const settings = pi.getSettings()?.nyathing ?? {};
    animation = settings.animation ?? DEFAULT_ANIMATION;
    const timingSettings = getTimingSettings(settings);
    if (timingSettings.warning && !settingsWarningShown) {
      settingsWarningShown = true;
      notifyWarning(ctx, timingSettings.warning);
    }
    client ??= new NyathingClient(undefined, {
      ...timingSettings,
      onKeepaliveError: (error) => reportFailure(ctx, error, "keepalive"),
    });
    const activeClient = client;
    const description = buildActivityDescription(
      rawEvent as AgentStartEvent,
      ctx,
    );
    startPromise = activeClient
      .start(animation, description)
      .catch((error: Error) => reportFailure(ctx, error, "start"));
    await startPromise;
  });

  const stopActivity = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    if (!startPromise || !client) return Promise.resolve();
    stopPromise = (async () => {
      try {
        await startPromise;
        await client.stop();
      } catch {
        // Nyathing failures must not interrupt Pi's lifecycle.
      } finally {
        startPromise = undefined;
        stopPromise = undefined;
      }
    })();
    return stopPromise;
  };

  pi.on("agent_settled", stopActivity);
  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    await stopActivity();
  });
}

export default function nyathingExtension(pi: ExtensionApi): void {
  registerNyathingExtension(pi);
}
