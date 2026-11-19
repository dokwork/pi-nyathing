import { existsSync } from "node:fs";
import { NyathingClient } from "./nyathing-client.mjs";

const BINARY_PATH = "/usr/local/bin/nyathing";
const INSTALL_URL = "https://github.com/dokwork/nyathing";
const DISABLE_GUIDANCE = "Disable this extension through Pi's standard extension configuration (run `pi config`).";

/** Build user guidance that distinguishes a missing executable from a server failure. */
export function formatFailureMessage(error, installed = existsSync(BINARY_PATH)) {
  return installed
    ? `Nyathing is installed but unavailable (connection/server error: ${error.message}). ${DISABLE_GUIDANCE}`
    : `Nyathing is not installed. Install it from ${INSTALL_URL}. ${DISABLE_GUIDANCE}`;
}

function notifyFailure(ctx, error) {
  if (!ctx?.ui?.notify) return;
  const message = formatFailureMessage(error);
  try {
    ctx.ui.notify(message, "warning");
  } catch {
    // Notification failures must not interrupt Pi.
  }
}

/**
 * Register Nyathing activity tracking for Pi's agent lifecycle.
 * Reads the optional animation from Pi's effective extension-owned settings.
 */
export function registerNyathingExtension(pi, client = new NyathingClient()) {
  const animation = pi.getSettings()?.nyathing?.animation;
  let startPromise;
  let stopPromise;
  let shuttingDown = false;
  let notified = false;

  const reportFailure = (ctx, error) => {
    if (notified) return;
    notified = true;
    notifyFailure(ctx, error);
  };

  if (client instanceof NyathingClient) {
    client.onKeepaliveError = (error) => reportFailure(client.notificationContext, error);
  }

  pi.on("agent_start", async (_event, ctx) => {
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
