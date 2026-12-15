import { useCallback, useEffect, useRef, useState } from "react";
import { createStoredChoice } from "./useStoredChoice";

export const promptSuggestions = createStoredChoice(
  "pi-web:prompt-suggestions",
  (raw) => raw === "on" ? "on" : "off",
  "off",
);

type Hint = "chat.suggestionPending" | "chat.suggestionNone" | "chat.suggestionTimeout" | "chat.suggestionFailed" | "chat.suggestionLimit";

function emptyHint(response: Response): Hint | null {
  if (!response.ok) return "chat.suggestionFailed";
  switch (response.headers.get("X-Pi-Suggestion")) {
    case "none": return "chat.suggestionNone";
    case "timeout": return "chat.suggestionTimeout";
    case "limit": return "chat.suggestionLimit";
    case "failed": return "chat.suggestionFailed";
    default: return null; // Skipped, cancelled or a server without outcome headers.
  }
}

// Store only the dismissed reply id, per tab. The suggestion itself lives only
// on the live server and in the mounted composer, not in browser storage.
function dismissed(sessionId: string, replyId: string, mark = false): boolean {
  const key = "pi-web:dismissed-suggestion:" + sessionId;
  try {
    if (mark) window.sessionStorage.setItem(key, replyId);
    return window.sessionStorage.getItem(key) === replyId;
  } catch {
    return false;
  }
}

/** Only a live reply gets a paid POST. All other reads are cache-only. */
export function usePromptSuggestion(sessionId: string | undefined, liveReplyId: string | undefined, empty: boolean, restoreId?: string, turn?: number) {
  const enabled = promptSuggestions.use() === "on";
  const replyId = liveReplyId ?? restoreId;
  const key = sessionId && replyId ? JSON.stringify([sessionId, replyId]) : null;
  const [result, setResult] = useState<{ key: string; text: string } | { key: string; hint: Hint } | null>(null);
  const consumed = useRef<string | null>(null);
  const ignored = useRef<string | null>(null);
  // The composer can become idle before the history read supplies an entry ID.
  // A draft or dismissal in that interval consumes this turn, not the next one.
  const blockedTurn = useRef<number | undefined>(undefined);
  const pending = useRef<AbortController | null>(null);
  const dismiss = useCallback(() => {
    pending.current?.abort();
    blockedTurn.current = turn;
    if (key && sessionId && replyId) {
      ignored.current = key;
      dismissed(sessionId, replyId, true);
    }
    setResult(null);
  }, [key, sessionId, replyId, turn]);

  useEffect(() => {
    setResult(null);
    if (turn === undefined || !empty || !enabled) blockedTurn.current = turn;
    if (!key || !sessionId || !replyId || ignored.current === key) return;
    if (!empty || !enabled || (liveReplyId && turn !== undefined && blockedTurn.current === turn)) {
      if (enabled || consumed.current === key) dismiss();
      consumed.current = key;
      return;
    }
    if (dismissed(sessionId, replyId)) return;
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/prompt-suggestion`;
    const controller = new AbortController();
    pending.current = controller;
    let clearHint: number | undefined;
    const finish = (hint: Hint | null) => {
      if (controller.signal.aborted) return;
      setResult(hint ? { key, hint } : null);
      if (hint) clearHint = window.setTimeout(() => setResult(null), 3_000);
    };
    const load = async (live: boolean) => {
      if (controller.signal.aborted || document.hidden) return;
      if (live) setResult({ key, hint: "chat.suggestionPending" });
      try {
        const response = live ? await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ replyId }),
          signal: controller.signal,
        }) : await fetch(`${url}?replyId=${encodeURIComponent(replyId)}`, {
          cache: "no-store", signal: controller.signal,
        });
        if (!response.ok || response.status === 204) return finish(live ? emptyHint(response) : null);
        const { suggestion } = await response.json();
        if (typeof suggestion !== "string" || !suggestion) return finish(live ? "chat.suggestionFailed" : null);
        if (!controller.signal.aborted) setResult({ key, text: suggestion });
      } catch {
        finish(live ? "chat.suggestionFailed" : null);
      }
    };
    const live = Boolean(liveReplyId && consumed.current !== key && !document.hidden);
    // Allow an immediate follow-up (and React's effect replay) to cancel before billing.
    const visible = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", visible);
      void load(false);
    };
    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      if (liveReplyId) consumed.current = key;
      if (document.hidden) document.addEventListener("visibilitychange", visible);
      else void load(live);
    }, live ? 200 : 0);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      clearTimeout(timer);
      window.clearTimeout(clearHint);
      controller.abort();
      pending.current = null;
    };
  }, [enabled, empty, key, sessionId, replyId, liveReplyId, turn, dismiss]);

  const visible = enabled && empty && result?.key === key ? result : null;
  return {
    suggestion: visible && "text" in visible ? visible.text : null,
    hint: visible && "hint" in visible ? visible.hint : null,
    dismiss,
  };
}
