import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { parsePromptSuggestion, type Prediction } from "./prompt-suggestion";

export function isClaudeCode(model: { provider: string; api?: string } | undefined) {
  return model?.provider === "claude-code" && model.api === "claude-code";
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Claude Code sends at most one suggestion after the normal result. Its UUID
// identifies the event, not the reply. Keep a distinct callback per request,
// even when successive turns share the same Claude process and session_id.
class ClaudeTurn {
  readonly outcome = Promise.withResolvers<Prediction>();
  private timer?: ReturnType<typeof setTimeout>;
  private done = false;
  private resultId?: string;
  private early?: Prediction;

  constructor(readonly id: string, readonly first: boolean) {}

  receive(event: unknown) {
    if (this.done || !record(event) || event.session_id !== this.id) return;
    if (event.type === "result" && !this.resultId) {
      if (event.is_error || event.subtype !== "success" || typeof event.uuid !== "string") return this.finish({ reason: "skipped" });
      this.resultId = event.uuid;
      if (this.early) return this.finish(this.early);
      // Claude Code suppresses suggestions on the first turn of a process.
      if (this.first) return this.finish({ reason: "none" });
      this.timer = setTimeout(() => this.finish({ reason: "timeout" }), 30_000);
      this.timer.unref?.();
    } else if (event.type === "prompt_suggestion" && !this.early) {
      const suggestion = typeof event.suggestion === "string" && parsePromptSuggestion(event.suggestion);
      this.early = suggestion ? { suggestion } : { reason: "none" };
      if (this.resultId) this.finish(this.early);
    }
  }

  finish(result: Prediction) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    this.outcome.resolve(result);
  }

  read(responseId: string | undefined) {
    // A provider that never emitted a Claude result cannot leave readers hanging.
    return this.resultId && this.resultId === responseId ? this.outcome.promise : Promise.resolve({ reason: "skipped" } as const);
  }
}

/** Per live Pi wrapper. A title, compaction or standalone completion is not a chat turn. */
export class ClaudeCodeSuggestions {
  private turn?: ClaudeTurn;
  private restore?: () => void;

  settled() {
    this.restore?.();
    this.restore = undefined;
  }

  reset() {
    this.settled();
    this.turn?.finish({ reason: "skipped" });
    this.turn = undefined;
  }

  async read(responseId: string | undefined): Promise<Prediction> {
    const turn = this.turn;
    if (!turn) return { reason: "skipped" };
    const answer = await turn.read(responseId);
    return this.turn === turn ? answer : { reason: "skipped" };
  }

  // Pi snapshots these hooks at loop start. Do not replace agent.streamFunction:
  // the SDK uses its identity to decide how to authenticate summary requests.
  begin(agent: Pick<SimpleStreamOptions, "onPayload" | "onProviderStreamEvent">, enabled: boolean) {
    this.reset();
    if (!enabled) return;
    const { onPayload, onProviderStreamEvent } = agent;
    let turn: ClaudeTurn | undefined;
    const payloadHook: typeof onPayload = async (input, target) => {
      const payload = (await onPayload?.(input, target)) ?? input;
      if (agent.onPayload !== payloadHook || !isClaudeCode(target) || !record(payload)
        || typeof payload.sessionId !== "string" || typeof payload.promptSuggestions !== "boolean") return payload;
      turn?.finish({ reason: "skipped" });
      this.turn = turn = new ClaudeTurn(payload.sessionId, payload.firstTurn === true);
      return { ...payload, promptSuggestions: true };
    };
    const eventHook: typeof onProviderStreamEvent = async (event, target) => {
      if (turn && this.turn === turn && isClaudeCode(target)) turn.receive(event);
      await onProviderStreamEvent?.(event, target);
    };
    agent.onPayload = payloadHook;
    agent.onProviderStreamEvent = eventHook;
    this.restore = () => {
      if (agent.onPayload === payloadHook) agent.onPayload = onPayload;
      if (agent.onProviderStreamEvent === eventHook) agent.onProviderStreamEvent = onProviderStreamEvent;
    };
  }
}
