import assert from "node:assert/strict";
import test from "node:test";
import { deferred, renderSession, sessionRead } from "./__fixtures__/agent-session-harness.mjs";

const user = { role: "user", content: "go", timestamp: 100 };
const reply = { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 200 };
const failed = { ...reply, stopReason: "error", errorMessage: "overloaded" };
const messageEnd = (message) => ({ type: "message_end", message });
const start = { type: "agent_start" };
const end = { type: "agent_end" };
const settled = { type: "agent_settled" };
const done = { type: "prompt_done" };

function saved(message = reply) {
  return sessionRead("s1", { context: { messages: [user, message], entryIds: ["u1", "a1"] } });
}

async function prompt(t, message = reply) {
  const session = await renderSession(t);
  session.server.read = () => saved(message);
  await session.hook.result.handleSend(user.content);
  await session.emit(start, messageEnd(user), messageEnd(message));
  return session;
}

test("opening a session on a saved reply does not invite a suggestion", async (t) => {
  const { hook } = await renderSession(t, { server: { read: () => saved() } });
  assert.equal(hook.result.entryIds.at(-1), "a1");
  assert.equal(hook.result.suggestionReplyId, undefined);
  assert.equal(hook.result.restoreSuggestionId, "a1");
});

test("the browser opts in to native suggestions at prompt submission, never on history reads", async (t) => {
  const { hook, commands } = await renderSession(t, { props: { promptSuggestions: true } });
  assert.ok(!commands().some((command) => command.promptSuggestions));
  await hook.result.handleSend("go");
  assert.equal(commands().findLast((command) => command.type === "prompt").promptSuggestions, true);
});

test("a saved live reply waits for prompt_done and the next prompt gets its own reply id", async (t) => {
  const { hook, server, emit, step } = await prompt(t);
  await emit(end, settled);
  assert.equal(hook.result.entryIds.at(-1), "a1");
  assert.equal(hook.result.suggestionReplyId, undefined);
  await emit(done);
  assert.equal(hook.result.suggestionReplyId, "a1");
  assert.equal(hook.result.restoreSuggestionId, undefined);
  await emit(done);
  assert.equal(hook.result.suggestionReplyId, "a1");

  const next = { ...user, content: "again", timestamp: 300 };
  const answer = { ...reply, timestamp: 400 };
  await hook.result.handleSend(next.content);
  await step();
  assert.equal(hook.result.suggestionReplyId, undefined);
  server.read = (sid) => sessionRead(sid, {
    context: { messages: [user, reply, next, answer], entryIds: ["u1", "a1", "u2", "a2"] },
  });
  await emit(start, messageEnd(next), messageEnd(answer), end, settled, done);
  assert.equal(hook.result.suggestionReplyId, "a2");
});

for (const poll of [false, true]) {
  test(`prompt_done waits for the saved reply id${poll ? " when an idle poll also awaits the read" : ""}`, async (t) => {
    const { hook, server, emit, step } = await prompt(t);
    const read = deferred();
    server.read = () => read.promise;
    await emit(end);
    if (poll) {
      window.dispatchEvent(new Event("online"));
      await step();
    }
    await emit(settled, done);
    assert.equal(hook.result.agentRunning, false);
    assert.equal(hook.result.suggestionTurn, reply.timestamp);
    assert.equal(hook.result.suggestionReplyId, undefined);
    assert.equal(hook.result.restoreSuggestionId, undefined);
    read.resolve(saved());
    await step();
    assert.equal(hook.result.entryIds.at(-1), "a1");
    assert.equal(hook.result.suggestionTurn, reply.timestamp);
    assert.equal(hook.result.suggestionReplyId, "a1");
  });
}

test("a prompt sent elsewhere keeps its settled reply id when prompt_done follows", async (t) => {
  const { hook, server, emit } = await renderSession(t);
  server.read = () => saved();
  await emit(start, messageEnd(user), messageEnd(reply), end, settled);
  assert.equal(hook.result.suggestionReplyId, "a1");
  await emit(done);
  assert.equal(hook.result.suggestionReplyId, "a1");
});

for (const [reason, message, flags, error] of [
  ["a stopped run", reply, { aborted: true }],
  ["a parent awaiting subagents", reply, { subagentsActive: true }],
  ["a failed reply", failed],
  ["a prompt error after a reply", reply, {}, { type: "prompt_error", errorMessage: "command failed" }],
]) {
  test(`${reason} does not invite a suggestion`, async (t) => {
    const { hook, emit } = await prompt(t, message);
    await emit(end, { ...settled, ...flags });
    if (error) await emit(error);
    await emit({ ...done, ...flags });
    assert.equal(hook.result.agentRunning, false);
    assert.equal(hook.result.entryIds.at(-1), "a1");
    assert.equal(hook.result.suggestionReplyId, undefined);
  });
}

test("usage events replace cumulative totals without adding rows or changing context usage", async (t) => {
  const { hook, emit } = await prompt(t);
  await emit(end, settled, done);
  const { sessionStats, messages, contextUsage } = hook.result;
  const stats = { ...sessionStats, tokens: { ...sessionStats.tokens, input: 10, output: 3, total: 13 } };
  const event = { type: "suggestion_usage", replyId: "a1", leafId: "usage", stats };
  await emit(event, event);
  assert.equal(hook.result.sessionStats.tokens.total, 13);
  assert.equal(hook.result.messages, messages);
  assert.equal(hook.result.contextUsage, contextUsage);
  assert.equal(hook.result.suggestionReplyId, "a1");
});

test("suggestion usage preserves the history cursor and advances the leaf used by /clone", async (t) => {
  const { hook, emit, server, commands } = await prompt(t);
  server.read = () => sessionRead("s1", { leafId: "a1", context: {
    messages: [user, reply], entryIds: ["u1", "a1"], oldestEntryId: "u1", hasMore: true, turnsBefore: 30,
  } });
  server.commands.clone = () => ({ cancelled: true, byExtension: true });
  await emit(end, settled, done);
  const stats = hook.result.sessionStats;
  await emit({ type: "suggestion_usage", replyId: "a1", leafId: "usage", stats },
    { type: "suggestion_usage", replyId: "another", leafId: "stale", stats });
  assert.equal(hook.result.historyCursor, "u1");
  assert.equal(hook.result.earlierTurnCount, 30);
  assert.equal(hook.result.hasEarlierMessages, true);
  assert.equal(hook.result.activeLeafId, "a1");
  await hook.result.handleBuiltinSlashCommand("/clone");
  assert.equal(commands().findLast((command) => command.type === "clone").leafId, "usage");
});

test("only the successful final attempt invites a suggestion", async (t) => {
  const { hook, server, emit } = await prompt(t, failed);
  await emit({ ...end, willRetry: true });
  assert.equal(hook.result.suggestionReplyId, undefined);
  const retry = { ...reply, timestamp: 300 };
  server.read = (sid) => sessionRead(sid, { context: { messages: [user, failed, retry], entryIds: ["u1", "a1", "a2"] } });
  await emit(start, messageEnd(retry), { type: "auto_retry_end", success: true, attempt: 1 }, end, settled, done);
  assert.equal(hook.result.suggestionReplyId, "a2");
});

for (const [name, tail, expected] of [
  ["exposes the matching live reply id", reply, "a1"],
  ["ignores a different saved reply", { ...reply, timestamp: 300 }, undefined],
]) {
  test(`an idle poll after a missed completion ${name}`, async (t) => {
    const { hook, server, step } = await prompt(t);
    server.read = () => saved(tail);
    window.dispatchEvent(new Event("online"));
    await step();
    assert.equal(hook.result.agentRunning, false);
    assert.equal(hook.result.suggestionReplyId, expected);
  });
}
