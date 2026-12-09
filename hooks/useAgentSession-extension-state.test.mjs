import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deferred, renderSession, sessionRead } from "./__fixtures__/agent-session-harness.mjs";

const statuses = [{ key: "mcp", text: "MCP ready" }];
const widgets = [{ key: "work", lines: ["Working"], placement: "aboveEditor" }];

test("a session's extension displays load before its transcript", async (t) => {
  const history = deferred();
  const catalog = { servers: [{ name: "fixture", status: "ready", tools: ["search"] }], totalTools: 1 };
  const { hook, emit, step } = await renderSession(t, { server: {
    read: () => history.promise,
    state: () => ({ running: true, state: {
      extensionStatuses: statuses,
      extensionWidgets: widgets,
      extensionFooter: ["Footer"],
      extensionHeader: ["Header"],
    } }),
    commands: { get_mcp_tools: () => catalog },
  } });
  assert.equal(hook.result.loading, true);
  assert.deepEqual(hook.result.extensionStatuses, statuses);
  assert.deepEqual(hook.result.extensionWidgets, widgets);
  assert.deepEqual(hook.result.extensionFooter, ["Footer"]);
  assert.deepEqual(hook.result.extensionHeader, ["Header"]);
  assert.deepEqual(await hook.result.loadMcpToolCatalog(), catalog);

  await emit({ type: "extension_ui_request", id: "status", method: "setStatus", statusKey: "mcp", statusText: "MCP updated" });
  history.resolve(sessionRead("s1"));
  await step();
  assert.equal(hook.result.loading, false);
  assert.deepEqual(hook.result.extensionStatuses, [{ key: "mcp", text: "MCP updated" }]);
});

test("a parallel state read from an evicted wrapper cannot restore its old display", async (t) => {
  const history = deferred();
  const oldState = deferred();
  let reads = 0;
  const { hook, step } = await renderSession(t, { server: {
    read: () => history.promise,
    state: () => ++reads === 1 ? oldState.promise : { running: false },
  } });
  history.resolve(sessionRead("s1", { wrapperRebuilt: true }));
  await step();
  assert.equal(reads, 2);
  assert.equal(hook.result.loading, false);

  oldState.resolve({ running: true, state: { isStreaming: true, extensionStatuses: statuses } });
  await step();
  assert.equal(hook.result.agentRunning, false);
  assert.deepEqual(hook.result.extensionStatuses, []);
});

test("the transcript's loading screen renders the extension status bar", () => {
  const source = readFileSync(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
  const start = source.indexOf("  if (loading) {");
  const end = source.indexOf("  if (error) {", start);
  assert.ok(start >= 0 && end > start);
  const loadingSource = source.slice(start, end);
  assert.match(loadingSource, /<ExtensionStatusBar/);
  assert.match(loadingSource, /statuses=\{extensionStatuses\}/);
  assert.match(loadingSource, /loadMcpTools=\{loadMcpToolCatalog\}/);
});
