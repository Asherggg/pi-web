// Run from a checkout that has a production build: node e2e/prompt-suggestions.mjs
// Only the model is simulated. Use a disposable Pi directory, real SDK, SSE and browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const out = resolve(process.env.LANCER_TEST_ARTIFACTS ?? "test-results/prompt-suggestions");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "pi-web-suggestions-"));
const cwd = join(dir, "project");
const sid = "suggestions-fixture";
const sessionDir = join(dir, "sessions", "examples");
const file = join(sessionDir, `2026-08-23T00-00-00-000Z_${sid}.jsonl`);
const suggestion = "请补充两个边界用例，再跑一遍测试。";
const report = { checks: [], requests: 0, predictions: 0, errors: [] };
let delayPrediction = 0;
let delayAnswer = 50;
let skip = false;
const model = createServer(async (req, res) => {
  let input = "";
  for await (const chunk of req) input += chunk;
  const body = JSON.parse(input);
  const prediction = body.messages.some((m) => (m.role === "system" || m.role === "developer") && m.content.includes("Predict the next message"));
  if (prediction) {
    report.predictions++;
    if (body.tools?.length || !body.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("已完成"))) {
      report.errors.push("unexpected prediction input");
    }
  } else report.requests++;
  const text = prediction ? (skip ? "NONE" : suggestion) : `已完成第 ${report.requests} 轮修改。要我再检查一下边界情况吗？`;
  await delay(prediction ? delayPrediction : delayAnswer);
  if (res.destroyed) return;
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (delta, finish, usage) => res.write(`data: ${JSON.stringify({
    id: "local", object: "chat.completion.chunk", created: 1, model: body.model,
    choices: [{ index: 0, delta, finish_reason: finish }], usage,
  })}\n\n`);
  send({ role: "assistant", content: text }, null);
  send({}, "stop", { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 });
  res.end("data: [DONE]\n\n");
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function until(check, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}
let browser, server, page;
const log = createWriteStream(join(out, "server.log"));
try {
  const modelPort = await listen(model);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const provider = "suggestion-fixture";
  const modelId = "test-local";
  mkdirSync(cwd);
  mkdirSync(sessionDir, { recursive: true });
  const timestamp = new Date().toISOString();
  writeFileSync(file, [
    { type: "session", version: 3, id: sid, timestamp, cwd },
    { type: "model_change", id: "initial", parentId: null, timestamp, provider, modelId },
    { type: "message", id: "question", parentId: "initial", timestamp, message: { role: "user", content: "检查翻页逻辑", timestamp: 1 } },
    { type: "message", id: "answer", parentId: "question", timestamp, message: {
      role: "assistant", content: [{ type: "text", text: "已有回复" }], timestamp: 2, provider, model: modelId, stopReason: "stop",
      api: "openai-completions", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [provider]: {
    baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: "fixture", api: "openai-completions",
    models: [{ id: modelId, name: "本机模拟模型", reasoning: false, input: ["text", "image"], contextWindow: 128000, maxTokens: 2048 }],
  } } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: modelId,
    enabledModels: [`${provider}/${modelId}`], retry: { enabled: false }, compaction: { enabled: false } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|home|userprofile|localappdata|appdata|systemroot|windir|comspec|pathext|temp|tmp|programfiles|programfiles\(x86\))$/i.test(key)));
  server = spawn(process.execPath, [resolve("node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port)], {
    env: { ...env, PI_CODING_AGENT_DIR: dir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1", NO_PROXY: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.pipe(log, { end: false });
  server.stderr.pipe(log, { end: false });
  await until(async () => {
    assert.equal(server.exitCode, null);
    return (await fetch(`${base}/api/sessions`).catch(() => null))?.ok;
  }, "the isolated server", 45_000);
  const catalog = await (await fetch(`${base}/api/models?cwd=${encodeURIComponent(cwd)}`)).json();
  assert.ok(catalog.modelList?.some((m) => m.provider === provider && m.id === modelId), "local model was not loaded");
  browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  const context = await browser.newContext({ viewport: { width: 1360, height: 820 }, serviceWorkers: "block", hasTouch: true });
  await context.addInitScript(() => localStorage.setItem("pi-locale", "zh-CN"));
  page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  const input = page.locator(".lancer-conversation .chat-input-textarea");
  const badge = page.getByRole("button", { name: "采纳建议（Tab）", exact: true });
  const toggle = page.getByRole("switch", { name: "建议的提示词", exact: true });
  const open = async () => {
    await page.goto(`${base}/?session=${sid}`, { waitUntil: "domcontentloaded" });
    await input.waitFor();
    await page.getByText("已有回复", { exact: true }).first().waitFor();
  };
  const settings = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await toggle.scrollIntoViewIfNeeded();
  };
  const ask = async () => {
    const seq = report.requests + 1;
    await input.fill(`请检查第 ${seq} 处修改`);
    await input.press("Enter");
    await until(() => report.requests === seq, `prompt ${seq}`);
  };
  const idle = async () => until(async () => (await input.getAttribute("placeholder"))?.startsWith("消息…"), "idle input");
  const expectSuggestion = async () => {
    await badge.waitFor();
    assert.equal(await input.inputValue(), "");
    assert.equal(await input.getAttribute("placeholder"), suggestion);
    assert.equal(await page.getByRole("button", { name: "发送", exact: true }).isDisabled(), true);
  };
  await open();
  await ask(); await idle(); await delay(450);
  assert.equal(report.predictions, 0);
  await settings();
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  assert.match(await page.locator("#prompt-suggestions-help").innerText(), /额外请求.*计入模型用量/);
  await toggle.click();
  await until(async () => await toggle.getAttribute("aria-checked") === "true", "switch on");
  await delay(200);
  await page.screenshot({ path: join(out, "settings.png") });
  await page.keyboard.press("Escape");
  await toggle.waitFor({ state: "hidden" });
  await delay(350);
  assert.equal(report.predictions, 0);
  report.checks.push("off by default", "enabling does not backfill history");
  await ask(); await expectSuggestion();
  assert.equal(report.predictions, 1);
  await page.screenshot({ path: join(out, "desktop.png") });
  assert.equal(await input.getAttribute("aria-keyshortcuts"), "Tab");
  await input.press("Shift+Tab");
  assert.equal(await input.inputValue(), "");
  await input.press("Tab");
  assert.equal(await input.inputValue(), suggestion);
  await input.press("Control+z");
  assert.equal(await input.inputValue(), "");
  await delay(350);
  assert.equal(report.predictions, 1);
  await ask(); await expectSuggestion(); await badge.click();
  await page.keyboard.insertText("只检查分页模块。");
  assert.equal(await input.inputValue(), `${suggestion}只检查分页模块。`);
  assert.equal(report.requests, 3);
  report.checks.push("placeholder only", "Shift+Tab", "Tab accepts without sending", "undo", "click to edit");
  delayAnswer = 600;
  const before = report.predictions;
  await ask(); await input.fill("  "); await idle(); await delay(350);
  assert.equal(await input.inputValue(), "  ");
  await input.fill(""); await delay(350);
  assert.equal(report.predictions, before);
  await ask();
  await page.locator('.chat-input-shell input[type="file"]').setInputFiles({ name: "pixel.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64") });
  const preview = page.locator('.chat-input-shell img[src^="blob:"]');
  await preview.waitFor(); await idle(); await delay(350);
  assert.equal(report.predictions, before);
  await preview.locator("xpath=../..").locator("button").last().click();
  await preview.waitFor({ state: "hidden" });
  report.checks.push("whitespace draft", "attached image");
  delayAnswer = 40;
  delayPrediction = 700;
  await ask(); await until(() => report.predictions === before + 1, "in-flight prediction");
  await input.fill("我自己来写"); await delay(900);
  assert.equal(await input.inputValue(), "我自己来写");
  await input.fill(""); await delay(300);
  assert.equal(await badge.count(), 0);
  assert.equal(report.predictions, before + 1);
  report.checks.push("late response discarded");
  delayPrediction = 0;
  await ask(); await expectSuggestion();
  await input.dispatchEvent("compositionstart");
  await badge.waitFor({ state: "hidden" });
  await input.press("Tab");
  assert.equal(await input.inputValue(), "");
  await input.dispatchEvent("compositionend");
  // Enter still belongs to the IME for 100 ms after compositionend.
  await delay(150);
  await ask(); await expectSuggestion(); await input.press("Escape");
  await badge.waitFor({ state: "hidden" });
  report.checks.push("IME", "Escape");
  skip = true;
  const nextPrediction = report.predictions + 1;
  await ask(); await until(() => report.predictions === nextPrediction, "model declines");
  await idle(); await delay(350); assert.equal(await badge.count(), 0);
  skip = false;
  await ask(); await expectSuggestion();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectSuggestion();
  await delay(350);
  assert.ok(await input.evaluate((el) => el.scrollHeight <= el.clientHeight + 1));
  await page.screenshot({ path: join(out, "mobile.png") });
  await badge.tap();
  assert.equal(await input.inputValue(), suggestion);
  await input.fill("");
  report.checks.push("model declines", "mobile layout", "tap accepts");
  await page.setViewportSize({ width: 1360, height: 820 });
  const count = report.predictions;
  await open(); await idle(); await delay(450);
  assert.equal(report.predictions, count);
  await settings(); assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await toggle.click(); await page.keyboard.press("Escape"); await toggle.waitFor({ state: "hidden" });
  await ask(); await idle(); await delay(400);
  assert.equal(report.predictions, count);
  const lines = readFileSync(file, "utf8");
  const entries = lines.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(!lines.includes(suggestion));
  const usages = entries.filter((row) => row.type === "usage" && row.kind === "prompt_suggestion");
  assert.equal(usages.length, count - 1, "one in-flight request cancelled before usage arrived");
  assert.ok(usages.every((row) => row.usage.totalTokens === 30));
  assert.deepEqual(report.errors, []);
  report.checks.push("no requests on reload", "saved preference", "disabled again", "usage only in history");
  console.log("PASS", report);
  writeFileSync(join(out, "result.json"), JSON.stringify(report, null, 2));
} catch (error) {
  console.error(report);
  if (page) await page.screenshot({ path: join(out, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    await exited;
  }
  model.closeAllConnections();
  model.close();
  log.end();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
