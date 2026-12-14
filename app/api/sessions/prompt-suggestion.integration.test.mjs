import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-web-suggestion-"));
process.env.PI_CODING_AGENT_DIR = root;
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { AgentSessionWrapper } = await jiti.import("../../../lib/rpc-manager.ts");
const { POST } = await jiti.import("./[id]/prompt-suggestion/route.ts");
const registry = globalThis.__piSessions = new Map();
test.after(() => rm(root, { recursive: true, force: true }));

function post(id, replyId, type = "application/json") {
  const request = new Request(`http://localhost/api/sessions/${id}/prompt-suggestion`, {
    method: "POST", body: JSON.stringify({ replyId }), headers: { "Content-Type": type },
  });
  return POST(request, { params: Promise.resolve({ id }) });
}

test("bad requests and inactive sessions never start a runtime", async () => {
  assert.equal((await post("absent", "a", "text/plain")).status, 415);
  assert.equal((await post("absent", {})).status, 400);
  const inactive = await post("absent", "a");
  assert.equal(inactive.status, 204);
  assert.equal(inactive.headers.get("X-Pi-Suggestion"), "skipped");
  assert.equal(registry.size, 0);
});

test("one extra tool-free prediction per live reply updates usage for all tabs without a chat message", async (t) => {
  const faux = fauxProvider({ models: [{ id: "local-suggestion" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const sm = SessionManager.create(root, join(root, "sessions"));
  const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime, model: faux.getModel(),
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
  let request;
  faux.setResponses([
    fauxAssistantMessage("Ready for testing."),
    (context, options, _state, model) => {
      request = { context, options, model };
      return fauxAssistantMessage("Run the tests please");
    },
    fauxAssistantMessage("Finished."), fauxAssistantMessage("NONE"),
  ]);
  async function ask(text) {
    const done = Promise.withResolvers();
    const off = wrapper.onEvent((event) => { if (event.type === "prompt_done") done.resolve(); });
    await wrapper.send({ type: "prompt", message: text });
    await done.promise;
    off();
    return sm.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant").id;
  }
  const replyId = await ask("What is next?");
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
  assert.equal(faux.state.callCount, 2);
  const nextId = await ask("Thanks");
  assert.equal((await post(id, replyId)).status, 204);
  for (let i = 0; i < 2; i++) {
    const declined = await post(id, nextId);
    assert.equal(declined.status, 204);
    assert.equal(declined.headers.get("X-Pi-Suggestion"), "none");
    assert.equal(await declined.text(), "");
  }
  assert.equal(faux.state.callCount, 4);
  assert.equal(sm.getEntries().filter((e) => e.type === "usage" && e.kind === "prompt_suggestion").length, 2);
  assert.doesNotMatch(await readFile(sm.getSessionFile(), "utf8"), /Run the tests please|NONE/);
});
