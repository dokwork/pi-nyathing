import { existsSync } from "node:fs";
import { basename } from "node:path";
import {
  DEFAULT_ACTIVITY_TIMEOUT_SECONDS,
  DEFAULT_KEEPALIVE_INTERVAL_SECONDS,
  NyathingClient,
} from "./nyathing-client.ts";

type NyathingSettings = {
  animation?: string;
  keepaliveIntervalSeconds?: number;
  activityTimeoutSeconds?: number;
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
  on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => void;
};

const BINARY_PATH = "/usr/local/bin/nyathing";
const INSTALL_URL = "https://github.com/dokwork/nyathing";
const DISABLE_GUIDANCE =
  "Disable this extension through Pi's standard extension configuration (run `pi config`).";

/** Build user guidance that distinguishes a missing executable from a server failure. */
export function formatFailureMessage(error: Error, installed = existsSync(BINARY_PATH)): string {
  return installed
    ? `Nyathing is installed but unavailable (connection/server error: ${error.message}). `
      + DISABLE_GUIDANCE
    : `Nyathing is not installed. Install it from ${INSTALL_URL}. ${DISABLE_GUIDANCE}`;
}

function notifyWarning(ctx: ExtensionContext | undefined, message: string): void {
  if (!ctx?.ui?.notify) return;
  try {
    ctx.ui.notify(message, "warning");
  } catch {
    // Notification failures must not interrupt Pi.
  }
}

function notifyFailure(ctx: ExtensionContext | undefined, error: Error): void {
  notifyWarning(ctx, formatFailureMessage(error));
}

function getPromptText(event: AgentStartEvent): string {
  if (typeof event.prompt === "string") return event.prompt;
  if (typeof event.message?.content === "string") return event.message.content;
  if (Array.isArray(event.message?.content)) {
    return event.message.content
      .filter((part): part is { type: "text"; text: string } =>
        typeof part === "object" && part !== null && "type" in part
        && part.type === "text" && "text" in part && typeof part.text === "string")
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
  const shortId = sessionManager.getSessionId().slice(0, 6);
  const prompt = getPromptText(event).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const description = [project, shortId && `#${shortId}`, prompt].filter(Boolean).join(" · ");
  const characters = Array.from(description);
  return characters.length <= 100
    ? description
    : `${characters.slice(0, 99).join("")}…`;
}

function getTimingSettings(settings: NyathingSettings) {
  const keepaliveIntervalSeconds = settings.keepaliveIntervalSeconds
    ?? DEFAULT_KEEPALIVE_INTERVAL_SECONDS;
  const activityTimeoutSeconds = settings.activityTimeoutSeconds
    ?? DEFAULT_ACTIVITY_TIMEOUT_SECONDS;
  const valid = typeof keepaliveIntervalSeconds === "number"
    && Number.isFinite(keepaliveIntervalSeconds)
    && keepaliveIntervalSeconds > 0
    && typeof activityTimeoutSeconds === "number"
    && Number.isFinite(activityTimeoutSeconds)
    && activityTimeoutSeconds > keepaliveIntervalSeconds;
  return valid
    ? { keepaliveIntervalSeconds, activityTimeoutSeconds, warning: undefined }
    : {
      keepaliveIntervalSeconds: DEFAULT_KEEPALIVE_INTERVAL_SECONDS,
      activityTimeoutSeconds: DEFAULT_ACTIVITY_TIMEOUT_SECONDS,
      warning: "Invalid Nyathing timing settings; using defaults "
        + "(2s keepalive, 10s activity timeout).",
    };
}

/** Register Nyathing activity tracking for Pi's agent lifecycle. */
export function registerNyathingExtension(pi: ExtensionApi, suppliedClient?: ActivityClient): void {
  let client: ActivityClient & Partial<NyathingClient> | undefined = suppliedClient;
  let animation: string | undefined;
  let startPromise: Promise<unknown> | undefined;
  let stopPromise: Promise<void> | undefined;
  let shuttingDown = false;
  let notified = false;
  let settingsWarningShown = false;

  const reportFailure = (ctx: ExtensionContext | undefined, error: Error) => {
    if (notified) return;
    notified = true;
    notifyFailure(ctx, error);
  };

  pi.on("before_agent_start", async (rawEvent, ctx) => {
    if (shuttingDown || startPromise) return;
    const settings = pi.getSettings()?.nyathing ?? {};
    animation = settings.animation;
    const timingSettings = getTimingSettings(settings);
    if (timingSettings.warning && !settingsWarningShown) {
      settingsWarningShown = true;
      notifyWarning(ctx, timingSettings.warning);
    }
    client ??= new NyathingClient(undefined, timingSettings);
    if (client instanceof NyathingClient) {
      client.onKeepaliveError = (error) => reportFailure(client?.notificationContext, error);
      client.notificationContext = ctx;
    }
    const activeClient = client;
    const description = buildActivityDescription(rawEvent as AgentStartEvent, ctx);
    startPromise = activeClient.start(animation, description)
      .catch((error: Error) => reportFailure(ctx, error));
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
