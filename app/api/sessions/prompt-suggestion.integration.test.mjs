import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-web-suggestion-"));
process.env.PI_CODING_AGENT_DIR = root;
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { AgentSessionWrapper } = await jiti.import("../../../lib/rpc-manager.ts");
const { GET, POST } = await jiti.import("./[id]/prompt-suggestion/route.ts");
const registry = globalThis.__piSessions = new Map();
test.after(() => rm(root, { recursive: true, force: true }));

function read(id, replyId) {
  const url = new URL("http://localhost/api/sessions/" + id + "/prompt-suggestion");
  if (replyId) url.searchParams.set("replyId", replyId);
  return GET(new Request(url), { params: Promise.resolve({ id }) });
}

function post(id, replyId, type = "application/json") {
  const request = new Request(`http://localhost/api/sessions/${id}/prompt-suggestion`, {
    method: "POST", body: JSON.stringify({ replyId }), headers: { "Content-Type": type },
  });
  return POST(request, { params: Promise.resolve({ id }) });
}

test("bad requests and inactive sessions never start a runtime", async () => {
  assert.equal((await read("absent")).status, 400);
  assert.equal((await read("absent", "a")).status, 204);
  assert.equal((await post("absent", "a", "text/plain")).status, 415);
  assert.equal((await post("absent", {})).status, 400);
  const inactive = await post("absent", "a");
  assert.equal(inactive.status, 204);
  assert.equal(inactive.headers.get("X-Pi-Suggestion"), "skipped");
  assert.equal(registry.size, 0);
});

async function liveSession(t, modelRuntime, model) {
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const sm = SessionManager.create(root, join(root, "sessions"));
  const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime, model,
    sessionManager: sm, settingsManager, resourceLoader });
  const wrapper = new AgentSessionWrapper(session);
  const id = sm.getSessionId();
  registry.set(id, wrapper);
  t.after(() => { registry.delete(id); wrapper.destroy(); });
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  async function ask(message, promptSuggestions = false) {
    const done = Promise.withResolvers();
    const off = wrapper.onEvent((event) => {
      if (event.type === "prompt_done") done.resolve();
      if (event.type === "prompt_error") done.reject(new Error(event.errorMessage));
    });
    await wrapper.send({ type: "prompt", message, promptSuggestions });
    await done.promise;
    off();
    const entry = sm.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
    assert.equal(entry?.message.stopReason, "stop", entry?.message.errorMessage);
    return entry.id;
  }
  return { ask, wrapper, session, sm, id, events };
}

test("one extra tool-free prediction per live reply updates usage for all tabs without a chat message", async (t) => {
  const faux = fauxProvider({ models: [{ id: "local-suggestion" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const { ask, session, sm, id, events } = await liveSession(t, modelRuntime, faux.getModel());
  let request;
  faux.setResponses([
    fauxAssistantMessage("Ready for testing."),
    (context, options, _state, model) => {
      request = { context, options, model };
      return fauxAssistantMessage("Run the tests please");
    },
    fauxAssistantMessage("Finished."), fauxAssistantMessage("NONE"),
  ]);
  const replyId = await ask("What is next?");
  assert.equal((await read(id, replyId)).status, 204);
  assert.equal(faux.state.callCount, 1);
  assert.equal((await post(id, "unknown")).status, 204);
  const before = session.getSessionStats();
  const messages = sm.buildSessionContext().messages;
  const contextTokens = session.getContextUsage()?.tokens;
  const results = await Promise.all([post(id, replyId), post(id, replyId)]);
  for (const response of results) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { suggestion: "Run the tests please" });
  }
  assert.equal(faux.state.callCount, 2);
  assert.equal(request.model.id, "local-suggestion");
  assert.equal(request.options.maxRetries, 0);
  assert.ok(request.options.signal);
  assert.ok(!request.context.tools?.length);
  assert.match(JSON.stringify(request.context.messages), /Ready for testing/);
  const usage = sm.getLeafEntry();
  assert.equal(usage.type, "usage");
  assert.equal(usage.kind, "prompt_suggestion");
  assert.ok(usage.usage.totalTokens > 0);
  const after = session.getSessionStats();
  assert.equal(after.tokens.total, before.tokens.total + usage.usage.totalTokens);
  assert.equal(after.totalMessages, before.totalMessages);
  assert.deepEqual(sm.buildSessionContext().messages, messages);
  assert.equal(session.getContextUsage()?.tokens, contextTokens);
  const updates = events.filter((event) => event.type === "suggestion_usage");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].stats.tokens.total, after.tokens.total);
  assert.equal(updates[0].leafId, usage.id);
  assert.equal((await post(id, replyId)).status, 200);
  const restored = await read(id, replyId);
  assert.match(restored.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await restored.json(), { suggestion: "Run the tests please" });
  assert.equal(faux.state.callCount, 2);
  const nextId = await ask("Thanks");
  assert.equal((await read(id, replyId)).status, 204);
  assert.equal((await read(id, nextId)).status, 204);
  assert.equal((await post(id, replyId)).status, 204);
  for (let i = 0; i < 2; i++) {
    const declined = await post(id, nextId);
    assert.equal(declined.status, 204);
    assert.equal(declined.headers.get("X-Pi-Suggestion"), "none");
    assert.equal(await declined.text(), "");
  }
  assert.equal((await read(id, nextId)).headers.get("X-Pi-Suggestion"), "skipped");
  assert.equal(faux.state.callCount, 4);
  assert.equal(sm.getEntries().filter((e) => e.type === "usage" && e.kind === "prompt_suggestion").length, 2);
  assert.doesNotMatch(await readFile(sm.getSessionFile(), "utf8"), /Run the tests please|NONE/);
});

test("Claude Code: Pi settles before a native suggestion, shares it without a generic call, then invalidates it", { timeout: 15_000 }, async t => {
  const { registerClaudeCode } = await jiti.import("../../../examples/pi-claude-code/extension.ts");
  const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const flags = [], prompts = [];
  let suggest;
  registerClaudeCode({
    on(name, handler) { if (name === "session_shutdown") t.after(handler); },
    registerProvider(id, config) { runtime.registerProvider(id, config); },
  }, args => {
    const session_id = args[args.indexOf("--session-id") + 1];
    flags.push(args[args.indexOf("--prompt-suggestions") + 1]);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, kill() {},
    });
    child.stdin.on("data", line => {
      prompts.push(JSON.parse(line).message.content);
      const n = prompts.length;
      const emit = event => child.stdout.write(JSON.stringify({ session_id, ...event }) + "\n");
      suggest = suggestion => emit({ type: "prompt_suggestion", uuid: "guess-" + n, suggestion });
      emit({ type: "result", uuid: "answer-" + n, subtype: "success", result: "reply " + n,
        usage: { input_tokens: 11, output_tokens: 5 } });
    });
    return child;
  });
  const [model] = await runtime.getAvailable("claude-code");
  const { ask, wrapper, session, sm, id, events } = await liveSession(t, runtime, model);
  const original = { stream: session.agent.streamFunction, payload: session.agent.onPayload, event: session.agent.onProviderStreamEvent };
  const first = await ask("one", true);
  assert.deepEqual(flags, ["true"]);
  assert.equal((await post(id, first)).headers.get("X-Pi-Suggestion"), "none");
  const second = await ask("two", true);
  assert.equal(wrapper.isRunning(), false);
  assert.equal(session.agent.streamFunction, original.stream);
  assert.equal(session.agent.onPayload, original.payload);
  assert.equal(session.agent.onProviderStreamEvent, original.event);
  assert.deepEqual(prompts, ["one", "two"]);
  assert.deepEqual(flags, ["true"]);
  assert.equal((await read(id, first)).status, 204);
  const pending = [post(id, second), read(id, second)];
  await tick();
  suggest("native only\nsecond line");
  suggest("duplicate");
  for (const response of await Promise.all(pending)) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { suggestion: "native only\nsecond line" });
  }
  assert.equal((await read(id, second)).status, 200);
  assert.equal(session.getSessionStats().tokens.total, 32);
  assert.equal(events.some(e => e.type === "suggestion_usage"), false);
  assert.doesNotMatch(await readFile(sm.getSessionFile(), "utf8"), /native only|duplicate|prompt_suggestion/);
  const third = await ask("three", true);
  const old = suggest;
  const stale = read(id, third);
  await tick();
  const fourth = await ask("four", false);
  old("late");
  assert.equal((await stale).status, 204);
  assert.equal((await post(id, fourth)).status, 204);
  assert.deepEqual(flags, ["true", "false"]);
  assert.equal(prompts.length, 4);
  await wrapper.send({ type: "navigate_tree", targetId: second, requireIdle: true });
  assert.equal((await read(id, second)).status, 204);
  assert.equal((await post(id, second)).status, 204);
  assert.equal(prompts.length, 4);
});
