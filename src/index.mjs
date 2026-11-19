import { existsSync } from "node:fs";
import {
  DEFAULT_ACTIVITY_TIMEOUT_SECONDS,
  DEFAULT_KEEPALIVE_INTERVAL_SECONDS,
  NyathingClient,
} from "./nyathing-client.mjs";

const BINARY_PATH = "/usr/local/bin/nyathing";
const INSTALL_URL = "https://github.com/dokwork/nyathing";
const DISABLE_GUIDANCE = "Disable this extension through Pi's standard extension configuration (run `pi config`).";

/** Build user guidance that distinguishes a missing executable from a server failure. */
export function formatFailureMessage(error, installed = existsSync(BINARY_PATH)) {
  return installed
    ? `Nyathing is installed but unavailable (connection/server error: ${error.message}). ${DISABLE_GUIDANCE}`
    : `Nyathing is not installed. Install it from ${INSTALL_URL}. ${DISABLE_GUIDANCE}`;
}

function notifyWarning(ctx, mersage) {
  if (!ctx?.ui?.notify) return;
  try {
    ctx.ui.notify(message, "warning");
  } catch {
    // Notification failures must not interrupt Pi.
  }
}

function notifyFailure(ctx, error) {
  notifyWarning(ctx, formatFailureMessage(error));
}

function getTimingSettings(settings) {
  const keepaliveIntervalSeconds = settings.keepaliveIntervalSeconds ?? DEFAULT_KEEPALIVE_INTERVAL_SECONDS;
  const activityTimeoutSeconds = settings.activityTimeoutSeconds ?? DEFAULT_ACTIVITY_TIMEOUT_SECONDS;
  const valid = typeof keepaliveIntervalSeconds === "number"
    && Number.isFinite(keepaliveIntervalSeconds)
    && keepaliveIntervalSeconds > 0
    && typeof activityTimeoutSeconds === "number"
    && Number.isFinite(activityTimeoutSeconds)
    && activityTimeoutSeconds > keepaliveIntervalSeconds;
  return valid
    ? { keepaliveIntervalSeconds, activityTimeoutSeconds }
    : {
      keepaliveIntervalSeconds: DEFAULT_KEEPALIVE_INTERVAL_SECONDS,
      activityTimeoutSeconds: DEFAULT_ACTIVITY_TIMEOUT_SECONDS,
      warning: "Invalid Nyathing timing settings; using defaults (2s keepalive, 10s activity timeout).",
    };
}

/**
 * Register Nyathing activity tracking for Pi's agent lifecycle.
 * Reads the optional animation from Pi's effective extension-owned settings.
 */
export function registerNyathingExtension(pi, client) {
  const settings = pi.getSettings()?.nyathing ?? {};
  const animation = settings.animation;
  const timingSettings = getTimingSettings(settings);
  client ??= new NyathingClient(undefined, timingSettings);
  let startPromise;
  let stopPromise;
  let shuttingDown = false;
  let notified = false;
  let settingsWarningShown = false;

  const reportFailure = (ctx, error) => {
    if (notified) return;
    notified = true;
    notifyFailure(ctx, error);
  };

  if (client instanceof NyathingClient) {
    client.onKeepaliveError = (error) => reportFailure(client.notificationContext, error);
  }

  pi.on("agent_start", async (_event, ctx) => {
    if (timingSettings.warning && !settingsWarningShown) {
      settingsWarningShown = true;
      notifyWarning(ctx, timingSettings.warning);
    }
    if (shuttingDown || startPromise) return startPromise;
    if (client instanceof NyathingClient) client.notificationContext = ctx;
    startPromise = client.start(animation).catch((error) => {
      reportFailure(ctx, error);
    });
    return startPromise;
  });

  const stopActivity = () => {
    if (stopPromise) return stopPromise;
    if (!startPromise) return Promise.resolve();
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

export default function nyathingExtension(pi) {
  registerNyathingExtension(pi);
}
