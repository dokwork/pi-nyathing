import { NyathingClient } from "./nyathing-client.mjs";

/**
 * Register Nyathing activity tracking for Pi's agent lifecycle.
 * Reads the optional animation from Pi's effective extension-owned settings.
 */
export function registerNyathingExtension(pi, client = new NyathingClient()) {
  const animation = pi.getSettings()?.nyathing?.animation;
  let startPromise;
  let stopPromise;
  let shuttingDown = false;

  pi.on("agent_start", async () => {
    if (shuttingDown || startPromise) return startPromise;
    startPromise = client.start(animation).catch(() => undefined);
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
