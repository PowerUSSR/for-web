import { createEffect, on } from "solid-js";

import { useClient } from ".";

const GAME_PREFIX = "🎮 Играет в ";
const SAVED_KEY = "vortexia:status-before-game";

/**
 * VortexiaChat: the Windows app reports the running game, and we show it as
 * the user's status ("🎮 Играет в CS-2"). When the game closes, the status the
 * user had before is restored. Works only in the Windows app.
 */
export function GameActivityWorker() {
  const client = useClient();
  let latest: string | null = null;
  let applied: string | null | undefined;

  async function apply() {
    const user = client()?.user;
    if (!user || latest === applied) return;
    const status = user.status ?? {};
    const text = status.text ?? "";

    try {
      if (latest) {
        // remember the user's own status (not ours) to restore it later
        if (!text.startsWith(GAME_PREFIX)) {
          try {
            localStorage.setItem(SAVED_KEY, text);
          } catch {
            // storage is optional
          }
        }
        await user.edit({ status: { ...status, text: GAME_PREFIX + latest } });
      } else if (text.startsWith(GAME_PREFIX)) {
        let previous = "";
        try {
          previous = localStorage.getItem(SAVED_KEY) ?? "";
        } catch {
          // storage is optional
        }
        // an empty text is not enough to clear the status: it must be removed
        if (previous.length) {
          await user.edit({ status: { ...status, text: previous } });
        } else {
          await user.edit({ remove: ["StatusText"] });
        }
      }
      applied = latest;
    } catch {
      // try again on the next change
    }
  }

  if (window.native?.onGameActivity) {
    window.native.onGameActivity((game) => {
      latest = game;
      void apply();
    });
  }

  // re-apply once we are logged in / reconnected
  createEffect(
    on(
      () => client()?.user?.id,
      () => void apply(),
    ),
  );

  return null;
}
