import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import {
  calculateCost, createAssistantMessageEventStream, registerSessionResourceCleanup,
  type Model, type Api, type AssistantMessage, type SimpleStreamOptions, type TranscriptContext, type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { argumentsFor, ChatError, credentials, launchClaude } from "./cli";

const provider = "claude-code";
const incompatible = "Claude Code CLI failed or is incompatible. Check --bare authorization and support for --prompt-suggestions and stream-json.";
const suggestionTimeout = 30_000;
const idleTimeout = 5 * 60_000;

type Row = { role: "user" | "assistant"; text: string; timestamp: number; responseId?: string; provider?: string; model?: string };

function textRows(messages: TranscriptContext["messages"]): Row[] {
  const rows: Row[] = [];
  for (const message of messages) {
    const { role, content, timestamp } = message;
    if (typeof content !== "string" && content.some(block => block.type === "image")) {
      throw new ChatError("Claude Code text chat does not support images. Use a text-only session or choose an image-capable model.");
    }
    if (role === "system" || role === "toolResult") continue;
    const text = typeof content === "string" ? content : content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    if (role === "user") rows.push({ role, text, timestamp });
    else if (text && message.stopReason !== "error" && message.stopReason !== "aborted") {
      rows.push({ role, text, timestamp, responseId: message.responseId, provider: message.provider, model: message.model });
    }
  }
  return rows;
}

function fingerprint(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function suggestionsFor(sessionId: string, firstTurn: boolean, model: Model<Api>, options: SimpleStreamOptions) {
  const payload = { sessionId, firstTurn, promptSuggestions: false };
  const replacement = await options.onPayload?.(payload, model);
  const value = replacement === undefined ? payload : replacement;
  if (!record(value) || value.sessionId !== sessionId || value.firstTurn !== firstTurn ||
      Object.keys(value).some(key => !["sessionId", "firstTurn", "promptSuggestions"].includes(key))) {
    throw new ChatError("Unsupported Claude Code request override. Only promptSuggestions can be changed.");
  }
  const disabled = /^(?:false|0|off|no)$/i.test(process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION ?? "");
  return !disabled && Object.hasOwn(value, "promptSuggestions") && value.promptSuggestions === true;
}

function tokens(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function usageFor(model: Model<Api>, raw: unknown) {
  const data = record(raw) ? raw : {};
  const input = tokens(data.input_tokens);
  const output = tokens(data.output_tokens);
  const cacheRead = tokens(data.cache_read_input_tokens);
  const cacheWrite = tokens(data.cache_creation_input_tokens);
  const usage: Usage = {
    input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  if (record(data.cache_creation)) {
    usage.cacheWrite1h = Math.min(cacheWrite, tokens(data.cache_creation.ephemeral_1h_input_tokens));
  }
  if (record(raw)) calculateCost(model, usage);
  return usage;
}

type Turn = {
  receive: (event: Record<string, unknown>) => Promise<void>;
  fail: (error: ChatError) => void;
  detach: () => void;
};

// One reader owns the process. Capture the turn before awaiting any hook.
// A result closes Pi's stream while the same reader can still deliver its suggestion.
class Conversation {
  id: string;
  suggestions: boolean;
  owner: string | undefined;
  prefix?: string;
  waitingForSuggestion = false;
  private readonly received = new Set<string>();
  private turn?: Turn;
  closed = false;
  private child: ReturnType<typeof launchClaude>;
  private timer?: NodeJS.Timeout;
  private unregister: () => void;
  private onClose: () => void;

  constructor(child: ReturnType<typeof launchClaude>, id: string, suggestions: boolean, owner: string | undefined, onClose: () => void) {
    this.child = child;
    this.id = id;
    this.suggestions = suggestions;
    this.owner = owner;
    this.onClose = onClose;
    this.unregister = registerSessionResourceCleanup(session => {
      if (!session || session === owner) this.close();
    });
    const failed = () => this.close(new ChatError(incompatible));
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.once("close", () => {
      // A normal EOF can precede the final awaited observer. Let read() drain it.
      if (!child.stdout.readableEnded) failed();
    });
    this.read().catch(failed);
  }

  private async read() {
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      if (this.closed) break;
      const turn = this.turn;
      if (!turn || !line.trim()) continue;
      const event: unknown = JSON.parse(line);
      if (!record(event) || typeof event.type !== "string") throw new ChatError(incompatible);
      if (event.session_id !== undefined && event.session_id !== this.id) throw new ChatError(incompatible);
      if (event.type === "result" || event.type === "prompt_suggestion") {
        if (event.session_id !== this.id) throw new ChatError(incompatible);
        // Replayed events from an earlier turn must not complete the new one.
        if (typeof event.uuid === "string") {
          if (this.received.has(event.uuid)) continue;
          this.received.add(event.uuid);
        }
      }
      await turn.receive(event);
    }
    this.close(new ChatError(incompatible));
  }

  arm(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(new ChatError("Claude Code timed out.")), ms);
    this.timer.unref();
  }

  send(turn: Turn, content: string) {
    this.turn = turn;
    this.prefix = undefined;
    this.child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content }, parent_tool_use_id: null }) + "\n");
  }

  idle(prefix: string) {
    // Drop the callbacks (and their transcript) during the reuse window.
    this.turn?.detach();
    this.turn = undefined;
    this.waitingForSuggestion = false;
    this.prefix = prefix;
    this.arm(idleTimeout);
  }

  close(error = new ChatError("Claude Code conversation ended.")) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.unregister();
    this.turn?.detach();
    this.turn?.fail(error);
    this.turn = undefined;
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    if (this.child.exitCode === null && !this.child.killed) this.child.kill("SIGKILL");
    this.onClose();
  }
}

export function registerClaudeCode(pi: ExtensionAPI, launch = launchClaude) {
  let current: Conversation | undefined;
  let owner: string | undefined;
  const pending = new Set<() => void>();
  const conversations = new Set<Conversation>();
  function reset() {
    for (const abort of pending) abort();
    for (const conversation of conversations) conversation.close();
  }
  pi.on("session_start", (_event, ctx) => {
    reset();
    owner = ctx.sessionManager.getSessionId();
  });
  pi.on("session_shutdown", reset);
  pi.on("session_tree", reset);
  pi.on("session_compact", reset);
  pi.on("model_select", event => {
    if (event.model.provider !== provider || event.model.id !== "sonnet") reset();
  });

  function streamSimple(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions = {}) {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      timestamp: Date.now(), content: [], stopReason: "pending", usage: usageFor(model, undefined),
    };
    const session = options.sessionId;
    const reusable = !!session && (!owner || session === owner) && !options.disableContinuation;
    let conversation: Conversation | undefined;
    let responded = false;
    let suggested = false;
    const timeout = Math.min(options.timeoutMs || 600_000, 2_147_483_647);
    const setupTimer = setTimeout(() => fail(new ChatError("Claude Code request setup timed out.")), timeout);
    function detach() {
      clearTimeout(setupTimer);
      pending.delete(abort);
      options.signal?.removeEventListener("abort", abort);
    }
    function fail(error: ChatError, aborted = false) {
      if (message.stopReason !== "pending") return;
      detach();
      message.stopReason = aborted ? "aborted" : "error";
      message.errorMessage = error.message;
      stream.push({ type: "error", reason: message.stopReason, error: message });
      stream.end();
    }
    function abort() {
      fail(new ChatError("Claude Code request aborted."), true);
      conversation?.close();
    }

    async function start() {
      if (options.signal?.aborted) return abort();
      pending.add(abort);
      options.signal?.addEventListener("abort", abort, { once: true });
      if (model.api !== provider || model.provider !== provider || model.id !== "sonnet") {
        throw new ChatError("Select claude-code/sonnet for Claude Code text chat.");
      }
      const rows = textRows(context.messages);
      const last = rows.at(-1);
      if (last?.role !== "user" || !last.text.trim()) throw new ChatError("Claude Code text chat requires a new user message.");
      const history = rows.slice(0, -1);
      const auth = credentials(options.env);
      const authId = fingerprint(auth);
      let candidate = reusable ? current : undefined;
      if (candidate && candidate.owner === session && !candidate.prefix && !candidate.waitingForSuggestion) {
        throw new ChatError("Claude Code is already handling another turn.");
      }
      if (candidate && (candidate.owner !== session || candidate.prefix !== fingerprint([authId, history]))) {
        candidate.close();
        candidate = undefined;
      }
      let id = candidate?.id ?? randomUUID();
      let enabled = await suggestionsFor(id, !candidate, model, options);
      if (message.stopReason !== "pending") return;
      // The preference is known only after onPayload. Rebuild that payload if
      // the process has to change, before sending any user content.
      if (candidate && (candidate.closed || enabled !== candidate.suggestions)) {
        candidate.close();
        candidate = undefined;
        id = randomUUID();
        enabled = await suggestionsFor(id, true, model, options);
        if (message.stopReason !== "pending") return;
      }
      if (reusable && current && (current !== candidate || !current.prefix)) {
        throw new ChatError("Claude Code is already handling another turn.");
      }
      const first = !candidate;
      const chat = candidate ?? new Conversation(launch(argumentsFor(id, enabled), auth), id, enabled, session, () => {
        conversations.delete(chat);
        if (current === chat) current = undefined;
      });
      conversation = chat;
      conversations.add(chat);
      if (reusable) current = chat;
      pending.delete(abort);
      clearTimeout(setupTimer);
      chat.arm(timeout);

      function ready() {
        if (!reusable) return chat.close();
        chat.idle(fingerprint([authId, [...rows, ...textRows([message])]]));
      }
      async function receive(event: Record<string, unknown>) {
        const suggestion = event.type === "prompt_suggestion";
        if (suggestion && (!enabled || suggested || typeof event.suggestion !== "string")) return;
        if (message.stopReason !== "pending" && !suggestion) return;
        if (!responded) {
          responded = true;
          await options.onResponse?.({ status: 200, headers: {} }, model);
          if (chat.closed) return;
          stream.push({ type: "start", partial: message });
        }
        if (event.type === "system" && event.subtype === "init" &&
            [event.tools, event.mcp_servers].some(list => Array.isArray(list) && list.length)) {
          throw new ChatError(incompatible);
        }
        if (event.type === "result" && (event.is_error || event.subtype !== "success")) {
          // Native failures may contain credentials, request URLs or stderr.
          await options.onProviderStreamEvent?.({ type: "result", session_id: id, is_error: true, subtype: "error" }, model);
          chat.close(new ChatError("Claude Code request failed. Check authorization, model access and context length."));
          return;
        }
        if (event.type === "error" || event.error) throw new ChatError(incompatible);
        await options.onProviderStreamEvent?.(event, model);
        if (chat.closed) return;
        if (suggestion) {
          suggested = true;
          if (message.stopReason !== "pending") ready();
          return;
        }
        if (event.type !== "result") return;
        const text = event.result;
        if (typeof text !== "string" || !text.trim()) throw new ChatError(incompatible);
        message.usage = usageFor(model, event.usage);
        if (typeof event.uuid === "string") message.responseId = event.uuid;
        message.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        message.content[0] = { type: "text", text };
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        message.stopReason = event.stop_reason === "max_tokens" ? "length" : "stop";
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
        if (enabled && !first && !suggested) {
          chat.waitingForSuggestion = true;
          chat.arm(suggestionTimeout);
        } else ready();
      }
      const currentUser = last.text;
      const content = first && history.length
        ? JSON.stringify({ history: history.map(({ role, text }) => ({ role, text })), currentUser })
        : currentUser;
      chat.send({ receive, fail, detach }, content);
    }

    void start().catch(error => {
      fail(error instanceof ChatError ? error : new ChatError(incompatible));
      conversation?.close();
    });
    return stream;
  }

  pi.registerProvider(provider, {
    name: "Claude Code", api: provider, baseUrl: "cli://claude-code", apiKey: "local-cli",
    models: [{
      id: "sonnet", name: "Claude Code Sonnet (text chat)", reasoning: false, input: ["text"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 200_000, maxTokens: 64_000,
    }],
    streamSimple,
  });
}

export default function claudeCode(pi: ExtensionAPI) {
  registerClaudeCode(pi);
}
