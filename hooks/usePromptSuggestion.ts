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

/** A reply gets one chance. Clearing a draft or enabling the setting later must not spend tokens. */
export function usePromptSuggestion(sessionId: string | undefined, replyId: string | undefined, empty: boolean) {
  const enabled = promptSuggestions.use() === "on";
  const key = sessionId && replyId ? JSON.stringify([sessionId, replyId]) : null;
  const [result, setResult] = useState<{ key: string; text: string } | { key: string; hint: Hint } | null>(null);
  const consumed = useRef<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const dismiss = useCallback(() => {
    pending.current?.abort();
    consumed.current = key;
    setResult(null);
  }, [key]);

  useEffect(() => {
    setResult(null);
    if (!key || !sessionId || !replyId || consumed.current === key) return;
    if (!enabled || !empty || document.hidden) {
      consumed.current = key;
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    let clearHint: number | undefined;
    const finish = (hint: Hint | null) => {
      if (controller.signal.aborted) return;
      setResult(hint ? { key, hint } : null);
      if (hint) clearHint = window.setTimeout(() => setResult(null), 3_000);
    };
    // Allow an immediate follow-up (and React's effect replay) to cancel before billing.
    const timer = setTimeout(async () => {
      if (consumed.current === key) return;
      consumed.current = key;
      if (document.hidden) return;
      setResult({ key, hint: "chat.suggestionPending" });
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/prompt-suggestion`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ replyId }),
          signal: controller.signal,
        });
        if (!response.ok || response.status === 204) return finish(emptyHint(response));
        const { suggestion } = await response.json();
        if (typeof suggestion !== "string" || !suggestion) return finish("chat.suggestionFailed");
        if (!controller.signal.aborted) setResult({ key, text: suggestion });
      } catch {
        finish("chat.suggestionFailed");
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      window.clearTimeout(clearHint);
      controller.abort();
      pending.current = null;
    };
  }, [enabled, empty, key, sessionId, replyId]);

  const visible = enabled && empty && result?.key === key ? result : null;
  return {
    suggestion: visible && "text" in visible ? visible.text : null,
    hint: visible && "hint" in visible ? visible.hint : null,
    dismiss,
  };
}
