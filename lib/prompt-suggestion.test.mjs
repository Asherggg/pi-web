import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { suggestionContext, parsePromptSuggestion, suggestNextPrompt } = await createJiti(import.meta.url).import("./prompt-suggestion.ts");
const text = (value) => ({ type: "text", text: value });
const user = (content) => ({ type: "message", id: "u", message: { role: "user", content } });
const reply = (content, stopReason = "stop") => ({ type: "message", id: "a", message: { role: "assistant", content, stopReason } });
const turn = [user("question"), reply([text("answer")])];

test("prediction sees recent visible text only, with skills and references collapsed", () => {
  const branch = [
    user("older"), { type: "compaction", summary: "omitted" },
    user('<skill name="plan" location="here">\nReferences are relative to here.\n\nomitted\n</skill>\n\nhelp'),
    user([text('<session-reference title="Notes" id="s" path="a" messages="3">omitted</session-reference>'),
      { type: "image", data: "omitted" }]),
    { type: "message", message: { role: "system", content: "omitted" } },
    reply([text("omitted"), { type: "toolCall" }], "toolUse"),
    { type: "message", message: { role: "toolResult", content: [text("omitted")] } },
    { type: "custom_message", content: "omitted" },
    reply([{ type: "thinking", thinking: "omitted" }, text("done")]),
    { type: "session_info", name: "New title" },
  ];
  assert.deepEqual(JSON.parse(suggestionContext(branch, "a")), [
    { role: "user", text: "/skill:plan help" }, { role: "user", text: "#Notes" }, { role: "assistant", text: "done" },
  ]);
  const long = JSON.parse(suggestionContext([...Array(10).fill(user("x".repeat(2000))), reply([text("🐳".repeat(5000) + "More?")])], "a"));
  assert.equal(long.length, 6);
  assert.ok(long.every(({ text }, i) => text.length <= (i === 5 ? 1600 : 600) && text.isWellFormed()));
  assert.ok(long.at(-1).text.endsWith("More?"));
});

test("only the final successful reply of the requested branch qualifies", () => {
  assert.equal(suggestionContext(turn, "other"), null);
  for (const branch of [[], [turn[1]], [...turn, user("newer")], [...turn, { type: "usage", kind: "prompt_suggestion" }],
    [user("other"), { type: "custom_message", customType: "pi-web:side-boundary" }, turn[1]],
    [turn[0], reply([{ type: "thinking", thinking: "hidden" }])],
    ...["error", "aborted", "length", "toolUse"].map((reason) => [turn[0], reply([text("partial")], reason)]),
  ]) assert.equal(suggestionContext(branch, "a"), null);
});

test("suggestions allow wrapped prose, not structured replies or composer commands", () => {
  for (const raw of ["", " NONE ", "null", "#topic", " /clear", "!pwd", "@file", "{\"prompt\":1}", "[1]", "<tag>",
    "```hello```", "User: continue", "x".repeat(1001), "...", "“/clear”", '{"suggestion":null}', '["a"]']) {
    assert.equal(parsePromptSuggestion(raw), null, raw);
  }
  assert.equal(parsePromptSuggestion(" “请跑一下测试” \n"), "请跑一下测试");
  assert.equal(parsePromptSuggestion('"Can you show a diff?"'), "Can you show a diff?");
  assert.equal(parsePromptSuggestion("[docs] one\ntwo"), "[docs] one\ntwo");
  assert.equal(parsePromptSuggestion("你".repeat(1000)), "你".repeat(1000));
});

test("a model that requires thinking uses its cheapest level and a later switch invalidates the result", async () => {
  const calls = [];
  const session = {
    model: { id: "reasoning", reasoning: true, thinkingLevelMap: { off: null, minimal: null } }, isIdle: true,
    sessionManager: { getLeafId: () => "a", getBranch: () => turn },
    modelRuntime: { completeSimple: async (_model, _context, options) => {
      calls.push(options.reasoning);
      return { stopReason: "stop", content: [text("next")] };
    } },
  };
  const request = { current: () => true, signal: new AbortController().signal, onUsage: assert.fail };
  const read = () => suggestNextPrompt(session, "a", { ...request, readOnly: true });
  assert.deepEqual(await read(), { reason: "skipped" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await suggestNextPrompt(session, "a", request), { suggestion: "next" });
  assert.deepEqual(await read(), { suggestion: "next" });
  session.model = { id: "another" };
  assert.deepEqual(await read(), { reason: "skipped" });
  assert.deepEqual(await suggestNextPrompt(session, "a", request), { reason: "skipped" });
  assert.deepEqual(calls, ["low"]);
});

test("Responses uses an explicit low-cost effort within the chat level and an independent bounded budget", async () => {
  const ids = new Set();
  const mapped = { max: "max", xhigh: "xhigh", high: "high", medium: "medium" };
  for (const [thinkingLevel, thinkingLevelMap, expected, budget, overrides] of [
    ["max", mapped, "medium", 1024],
    ["high", { ...mapped, low: "low" }, "low", 1024],
    ["max", { medium: "medium", off: "none" }, undefined, 1024],
    ["max", { max: "max", xhigh: "xhigh" }, undefined, 1024],
    ["low", mapped, undefined, 1024],
    ["off", mapped, undefined, 1024],
    ["max", { off: null, minimal: null, low: null }, "medium", 1024],
    ["medium", mapped, "medium", 512, { maxTokens: 512 }],
    ["max", mapped, undefined, 1024, { reasoning: false }],
    ["max", mapped, undefined, 1024, { api: "openai-completions" }],
  ]) {
    let sent;
    const session = {
      model: { id: "test", api: "openai-responses", reasoning: true, maxTokens: 2048, thinkingLevelMap, ...overrides },
      thinkingLevel, isIdle: true, sessionId: "chat",
      sessionManager: { getLeafId: () => "a", getBranch: () => turn },
      modelRuntime: { completeSimple: async (_model, _context, options) => {
        sent = options;
        return { stopReason: "stop", content: [text("next")] };
      } },
    };
    const request = { current: () => true, signal: new AbortController().signal, onUsage: assert.fail };
    assert.deepEqual(await suggestNextPrompt(session, "a", request), { suggestion: "next" });
    assert.equal(sent.reasoning, expected);
    assert.equal(sent.maxTokens, budget);
    assert.equal(sent.maxRetries, 0);
    assert.equal(sent.cacheRetention, "none");
    assert.ok(sent.sessionId && sent.sessionId !== session.sessionId && !ids.has(sent.sessionId));
    ids.add(sent.sessionId);
    assert.equal(session.thinkingLevel, thinkingLevel);
  }
});

test("shared failures retain only a category, time and validated status, never the provider payload", async () => {
  for (const [status, message, kind] of [
    [400, "unsupported reasoning.effort", "reasoning"], [422, "max_output_tokens", "output-budget"],
    [400, "MissingSessionID", "session"], [401, "denied", "auth"], [429, "busy", "rate-limit"],
    [503, "unavailable", "http"], [200, "terminated", "stream"],
    [null, "fetch failed", "transport"], ["private", "unexpected", "runtime"],
  ]) {
    const failures = [];
    const session = {
      model: {}, isIdle: true, sessionManager: { getLeafId: () => "a", getBranch: () => turn },
      modelRuntime: { completeSimple: async (_model, _context, options) => {
        if (status === null) throw new Error(message + " private");
        options.onResponse({ status, headers: { authorization: "private" } });
        return { stopReason: "error", errorMessage: message + " private", content: [text("private")] };
      } },
    };
    const predict = () => suggestNextPrompt(session, "a", {
      current: () => true, signal: new AbortController().signal, onUsage: assert.fail,
      onFailure: (failure) => failures.push(failure),
    });
    const started = Date.now();
    assert.deepEqual(await Promise.all([predict(), predict()]), [{ reason: "failed" }, { reason: "failed" }]);
    assert.deepEqual(await predict(), { reason: "failed" });
    assert.ok(failures[0].at >= started && failures[0].at <= Date.now());
    assert.deepEqual(failures, [{ at: failures[0].at, status: typeof status === "number" ? status : null, kind }]);
  }
});

function pendingPrediction() {
  const failures = [];
  let active = true;
  let calls = 0;
  let signal;
  const deferred = Promise.withResolvers();
  const session = {
    model: {}, isIdle: true,
    sessionManager: { getLeafId: () => "a", getBranch: () => turn },
    modelRuntime: { completeSimple: (_model, _context, options) => { signal = options.signal; calls++; return deferred.promise; } },
  };
  const request = (controller = new AbortController()) => suggestNextPrompt(session, "a", {
    current: () => active, signal: controller.signal, onUsage: assert.fail,
    onFailure: (failure) => failures.push(failure),
  });
  return { request, failures, end: () => { active = false; }, signal: () => signal, calls: () => calls,
    finish: (stopReason = "stop") => deferred.resolve({ stopReason, content: [text("next")] }),
    fail: () => deferred.reject(new Error("private provider details")) };
}

test("a shared prediction is cancelled only after its last reader leaves", async () => {
  const run = pendingPrediction();
  const controller = new AbortController();
  const a = run.request(controller);
  const b = run.request();
  controller.abort();
  assert.equal(run.signal().aborted, false);
  run.finish();
  assert.deepEqual(await Promise.all([a, b]), [{ reason: "cancelled" }, { suggestion: "next" }]);
  assert.equal(run.calls(), 1);
  const single = pendingPrediction();
  const last = new AbortController();
  const c = single.request(last);
  last.abort();
  assert.equal(single.signal().aborted, true);
  single.finish();
  assert.deepEqual(await c, { reason: "cancelled" });
  assert.deepEqual(single.failures, []);
});

test("failed and superseded predictions neither surface nor retry", async () => {
  for (const stale of [false, true]) {
    const run = pendingPrediction();
    const request = run.request();
    if (stale) { run.end(); run.finish(); } else run.fail();
    const expected = { reason: stale ? "skipped" : "failed" };
    assert.deepEqual(await request, expected);
    assert.deepEqual(await run.request(), expected);
    assert.equal(run.calls(), 1);
  }
});

test("timeout, provider error and output cap are distinct and never expose partial text or retry", async (t) => {
  const clock = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => clock.signal);
  for (const [stop, reason] of [["length", "limit"], ["error", "failed"], ["aborted", "timeout"]]) {
    const run = pendingPrediction();
    const prediction = run.request();
    if (reason === "timeout") clock.abort(new DOMException("timed out", "TimeoutError"));
    run.finish(stop);
    assert.deepEqual(await prediction, { reason });
    assert.deepEqual(await run.request(), { reason });
    assert.equal(run.failures.length, reason === "failed" ? 1 : 0);
    assert.equal(run.calls(), 1);
  }
  assert.equal(timeout.mock.calls[0].arguments[0], 30_000);
});
