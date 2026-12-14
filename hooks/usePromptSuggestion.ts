import { useCallback, useEffect, useRef, useState } from "react";
import { createStoredChoice } from "./useStoredChoice";

export const promptSuggestions = createStoredChoice(
  "pi-web:prompt-suggestions",
  (raw) => raw === "on" ? "on" : "off",
  "off",
);

/** A reply gets one chance. Clearing a draft or enabling the setting later must not spend tokens. */
export function usePromptSuggestion(sessionId: string | undefined, replyId: string | undefined, empty: boolean) {
  const enabled = promptSuggestions.use() === "on";
  const key = sessionId && replyId ? JSON.stringify([sessionId, replyId]) : null;
  const [result, setResult] = useState<{ key: string; text: string } | null>(null);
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
    // Allow an immediate follow-up (and React's effect replay) to cancel before billing.
    const timer = setTimeout(async () => {
      if (consumed.current === key) return;
      consumed.current = key;
      if (document.hidden) return;
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/prompt-suggestion`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ replyId }),
          signal: controller.signal,
        });
        if (!response.ok || response.status === 204) return;
        const { suggestion } = await response.json();
        if (!controller.signal.aborted && typeof suggestion === "string" && suggestion) {
          setResult({ key, text: suggestion });
        }
      } catch {
        // A failed guess leaves the normal composer available. Never retry a paid request.
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
      pending.current = null;
    };
  }, [enabled, empty, key, sessionId, replyId]);

  return { suggestion: enabled && empty && result?.key === key ? result.text : null, dismiss };
}
