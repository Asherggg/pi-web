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
const shortSuggestion = "请补充两个边界用例，再跑一遍测试。";
let suggestion = shortSuggestion;
// --responses also exercises a slow reasoning provider and the full prediction deadline.
const responses = process.argv.includes("--responses");
const api = responses ? "openai-responses" : "openai-completions";
const report = { api, checks: [], requests: 0, predictions: 0, errors: [] };
let delayPrediction = 0;
let expectCancellation = false;
let cancellations = 0;
let holdAnswer;
let skip = false;
let rejectPrediction = false;

function sendResponses(res, modelId, text) {
  const response = { id: "resp_fixture", model: modelId };
  const part = { type: "output_text", text: "", annotations: [] };
  const item = { type: "message", id: "msg_fixture", role: "assistant" };
  const done = { ...item, status: "completed", content: [{ ...part, text }] };
  const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  send("response.created", { response: { ...response, status: "in_progress" } });
  send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
  send("response.content_part.added", { output_index: 0, content_index: 0, part });
  send("response.output_text.delta", { output_index: 0, content_index: 0, delta: text });
  send("response.output_item.done", { output_index: 0, item: done });
  send("response.completed", { response: { ...response, status: "completed", output: [done],
    usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } } });
  res.end();
}

const model = createServer(async (req, res) => {
  let input = "";
  for await (const chunk of req) input += chunk;
  const body = JSON.parse(input);
  const messages = responses ? body.input : body.messages;
  const prediction = messages.some((m) => (m.role === "system" || m.role === "developer") && JSON.stringify(m.content).includes("Predict the next message"));
  if (prediction) {
    report.predictions++;
    if (body.tools?.length || !messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("已完成"))) {
      report.errors.push("unexpected prediction input");
    }
    if (responses && (body.reasoning?.effort !== "medium" || body.max_output_tokens !== 1024)) {
      report.errors.push("unexpected Responses prediction budget");
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unsupported reasoning.effort or max_output_tokens" } }));
      return;
    }
    if (expectCancellation) {
      // Do not race the browser against a timed reply that already reports usage.
      res.once("close", () => { if (!res.writableEnded) cancellations++; });
      return;
    }
    if (rejectPrediction) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid reasoning.effort: private fixture details" } }));
      return;
    }
  } else {
    report.requests++;
    if (responses && body.reasoning?.effort !== "max") report.errors.push("unexpected chat effort");
  }
  const text = prediction ? (skip ? "NONE" : suggestion) : `已完成第 ${report.requests} 轮修改。要我再检查一下边界情况吗？`;
  if (!prediction && holdAnswer) await holdAnswer.promise;
  await delay(prediction ? delayPrediction : 50);
  if (res.destroyed) return;
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  if (responses) return sendResponses(res, body.model, text);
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
    { type: "thinking_level_change", id: "level", parentId: "initial", timestamp, thinkingLevel: responses ? "max" : "off" },
    { type: "message", id: "question", parentId: "level", timestamp, message: { role: "user", content: "检查翻页逻辑", timestamp: 1 } },
    { type: "message", id: "answer", parentId: "question", timestamp, message: {
      role: "assistant", content: [{ type: "text", text: "已有回复" }], timestamp: 2, provider, model: modelId, stopReason: "stop",
      api, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [provider]: {
    baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: "fixture", api,
    models: [{ id: modelId, name: "本机模拟模型", reasoning: responses, input: ["text", "image"], contextWindow: 128000, maxTokens: 2048,
      thinkingLevelMap: responses ? { medium: "medium", high: "high", xhigh: "xhigh", max: "max" } : undefined }],
  } } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: modelId,
    defaultThinkingLevel: "off",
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
  const badge = page.locator("[data-suggestion-accept]");
  const ghost = page.locator("[data-suggestion-text]");
  const surface = page.locator("[data-composer-suggestion]");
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
    if (page.viewportSize().width < 768) await page.getByRole("button", { name: "发送", exact: true }).tap();
    else await input.press("Enter");
    await until(() => report.requests === seq, `prompt ${seq}`);
  };
  const idle = async () => until(async () => (await input.getAttribute("placeholder"))?.startsWith("消息…"), "idle input");
  const expectHint = async (hint, timeout) => {
    await until(async () => (await input.getAttribute("placeholder")) === hint, hint, timeout);
    assert.equal(await input.inputValue(), "");
    assert.equal(await input.getAttribute("aria-keyshortcuts"), null);
    assert.equal(await badge.count(), 0);
  };
  const expectSuggestion = async () => {
    await badge.waitFor();
    assert.equal(await input.inputValue(), "");
    assert.equal(await ghost.textContent(), suggestion);
    assert.equal(await input.getAttribute("aria-keyshortcuts"), "Tab ArrowRight");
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
  assert.equal(await badge.innerText(), "Tab");
  const textBox = await ghost.boundingBox();
  const keyBox = await badge.boundingBox();
  assert.ok(Math.abs(keyBox.x - textBox.x - textBox.width) < 12 && Math.abs(keyBox.y - textBox.y) < 8);
  const restoreMethods = [];
  const observe = (req) => {
    if (new URL(req.url()).pathname.endsWith("/prompt-suggestion")) restoreMethods.push(req.method());
  };
  page.on("request", observe);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expectSuggestion();
  const other = await context.newPage();
  other.on("request", observe);
  await other.goto(page.url(), { waitUntil: "domcontentloaded" });
  await other.locator("[data-suggestion-accept]").waitFor({ timeout: 15_000 });
  assert.equal(await other.locator("[data-suggestion-text]").textContent(), suggestion);
  assert.ok(restoreMethods.length >= 2 && restoreMethods.every(method => method === "GET"));
  assert.equal(report.predictions, 1);
  await other.close();
  await page.bringToFront();
  page.off("request", observe);
  report.checks.push("inline Tab keycap", "reload and second tab restore via GET only");
  await input.press("Shift+Tab");
  assert.equal(await input.inputValue(), "");
  await input.press("Tab");
  assert.equal(await input.inputValue(), suggestion);
  await input.press("Control+z");
  assert.equal(await input.inputValue(), "");
  await delay(350);
  assert.equal(report.predictions, 1);
  await open(); await idle(); await delay(350);
  assert.equal(await badge.count(), 0);
  assert.equal(report.predictions, 1);
  await ask(); await expectSuggestion(); await badge.click();
  await page.keyboard.insertText("只检查分页模块。");
  assert.equal(await input.inputValue(), `${suggestion}只检查分页模块。`);
  assert.equal(report.requests, 3);
  report.checks.push("ghost is not a draft", "Shift+Tab", "Tab accepts without sending", "undo and reload", "click to edit");
  holdAnswer = Promise.withResolvers();
  const before = report.predictions;
  await ask(); await input.fill("  ");
  // An idle composer can precede the read that supplies the reply's entry id.
  // Clearing an existing draft in that gap must not invite a paid prediction.
  const history = (url) => url.pathname === "/api/sessions/" + sid && url.searchParams.get("tree") === "summary";
  const releaseRead = Promise.withResolvers();
  const blocked = page.waitForRequest(request => history(new URL(request.url())));
  await page.route(history, async route => {
    await releaseRead.promise;
    await route.continue();
  });
  try {
    holdAnswer.resolve(); await blocked; await idle();
    assert.equal(await input.inputValue(), "  ");
    await input.fill("");
    const loaded = page.waitForResponse(response => history(new URL(response.url())));
    releaseRead.resolve(); await loaded;
  } finally {
    releaseRead.resolve(); await page.unroute(history);
  }
  await delay(550);
  assert.equal(report.predictions, before);
  report.checks.push("clearing a draft before the reply id arrives never starts a prediction");
  holdAnswer = Promise.withResolvers();
  await ask();
  await page.locator('.chat-input-shell input[type="file"]').setInputFiles({ name: "pixel.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64") });
  const preview = page.locator('.chat-input-shell img[src^="blob:"]');
  await preview.waitFor(); holdAnswer.resolve(); await idle(); await delay(350);
  assert.equal(report.predictions, before);
  await preview.locator("xpath=../..").locator("button").last().click();
  await preview.waitFor({ state: "hidden" });
  report.checks.push("whitespace draft", "attached image");
  holdAnswer = undefined;
  expectCancellation = true;
  await ask(); await until(() => report.predictions === before + 1, "in-flight prediction");
  await expectHint("正在生成建议…");
  await input.fill("我自己来写");
  await until(() => cancellations === 1, "upstream cancellation after typing");
  assert.equal(await input.inputValue(), "我自己来写");
  await input.fill(""); await delay(300);
  assert.equal(await badge.count(), 0);
  assert.equal(report.predictions, before + 1);
  report.checks.push("pending placeholder", "typing cancels the upstream prediction");
  await ask(); await until(() => report.predictions === before + 2, "cancellable prediction");
  await expectHint("正在生成建议…");
  await input.press("Escape"); await idle();
  await until(() => cancellations === 2, "upstream cancellation after Escape");
  assert.equal(await badge.count(), 0);
  assert.equal(report.predictions, before + 2);
  report.checks.push("Escape cancels a pending prediction");
  expectCancellation = false;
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
  await open(); await idle(); await delay(350);
  assert.equal(await badge.count(), 0);
  report.checks.push("IME", "Escape");
  skip = true;
  const nextPrediction = report.predictions + 1;
  await ask(); await until(() => report.predictions === nextPrediction, "model declines");
  await expectHint("本轮暂无建议");
  await idle(); await delay(350); assert.equal(await badge.count(), 0);
  skip = false;
  rejectPrediction = true;
  const rejection = page.waitForResponse((response) => response.url().endsWith("/prompt-suggestion"));
  await ask(); await expectHint("建议请求失败");
  const rejected = await rejection;
  assert.equal(rejected.status(), 204);
  assert.equal(rejected.headers()["x-pi-suggestion"], "failed");
  const readFailure = async () => {
    const debug = await (await fetch(base + "/api/agent/debug?session=" + sid)).json();
    assert.doesNotMatch(JSON.stringify(debug), /private fixture details/);
    return debug.session.wrapper.lastSuggestionFailure;
  };
  const failure = await readFailure();
  assert.ok(Number.isFinite(failure.at));
  assert.deepEqual(failure, { at: failure.at, kind: "reasoning", status: 400 });
  assert.equal(report.predictions, nextPrediction + 1);
  await input.press("Escape"); await idle();
  rejectPrediction = false;
  report.checks.push("decline hint clears automatically", "redacted provider failure without retry");
  if (responses) {
    delayPrediction = 16_000;
    await ask(); await expectHint("正在生成建议…");
    await page.screenshot({ path: join(out, "pending.png") });
    await input.press("Tab");
    assert.equal(await input.inputValue(), "");
    assert.equal(await input.evaluate((el) => document.activeElement === el), false);
    await badge.waitFor({ timeout: 25_000 });
    await expectSuggestion(); await input.press("Escape");
    delayPrediction = 32_000;
    await ask(); await expectHint("正在生成建议…");
    await expectHint("生成建议超时", 40_000);
    await idle();
    assert.equal(report.predictions, nextPrediction + 3);
    delayPrediction = 0;
    report.checks.push("Tab moves focus while pending", "16s response accepted", "timeout without retry");
  }
  await ask(); await expectSuggestion();
  assert.deepEqual(await readFailure(), failure);
  report.checks.push("redacted diagnostic survives a new turn");
  await page.setViewportSize({ width: 390, height: 844 });
  await expectSuggestion();
  await delay(350);
  assert.ok(await input.evaluate((el) => el.scrollHeight <= el.clientHeight + 1));
  await page.screenshot({ path: join(out, "mobile.png") });
  await badge.tap();
  assert.equal(await input.inputValue(), suggestion);
  await input.fill("");
  report.checks.push("model declines", "mobile layout", "tap accepts");
  await ask(); await expectSuggestion();
  const cdp = await context.newCDPSession(page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: x === undefined ? [] : [{ x, y, id: 1 }],
  });
  const swipe = async (dx, cancel = false, reduced = false) => {
    const box = await surface.boundingBox();
    const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
    await touch("touchStart", x, y);
    await touch("touchMove", x + dx, y);
    if (dx > 0) {
      await until(() => surface.evaluate(el => parseFloat(el.style.getPropertyValue("--suggestion-shift")) > 0), "swipe feedback");
      const shift = await ghost.evaluate(el => el.getBoundingClientRect().left - el.parentElement.getBoundingClientRect().left);
      assert.ok(reduced ? Math.abs(shift) < 1 : shift > 5, `unexpected swipe displacement: ${shift}`);
    }
    await touch(cancel ? "touchCancel" : "touchEnd");
  };
  await swipe(-50); await expectSuggestion();
  await swipe(60, true); await expectSuggestion();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await swipe(60, true, true); await expectSuggestion();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await swipe(60); await badge.waitFor({ state: "hidden" });
  assert.equal(await input.inputValue(), suggestion);
  await cdp.detach();
  report.checks.push("left swipe ignored", "swipe follows touch and cancels", "reduced motion", "right swipe accepts");
  suggestion = "补充测试\n" + "文".repeat(995);
  assert.equal(suggestion.length, 1000);
  await ask(); await expectSuggestion();
  for (const width of [390, 1360]) {
    await page.setViewportSize({ width, height: 844 });
    await until(() => surface.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth + 1), "wrapped, scrollable suggestion");
    await surface.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.screenshot({ path: join(out, `multiline-${width}.png`) });
  }
  await input.press("Shift+ArrowRight");
  assert.equal(await input.inputValue(), "");
  const priorRequests = report.requests;
  await input.press("ArrowRight");
  assert.equal(await input.inputValue(), suggestion);
  assert.equal(report.requests, priorRequests);
  await input.press("Control+z");
  assert.equal(await input.inputValue(), "");
  await delay(300);
  assert.equal(await badge.count(), 0);
  report.checks.push("1000-character multiline mobile and desktop", "Right Arrow accepts", "multiline undo");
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
  assert.ok(!lines.includes(shortSuggestion) && !lines.includes("文".repeat(995)));
  assert.ok(!lines.includes("private fixture details"));
  const usages = entries.filter((row) => row.type === "usage" && row.kind === "prompt_suggestion");
  // Two cancellations, one provider rejection and (Responses only) a timeout have no usage.
  assert.equal(usages.length, count - (responses ? 4 : 3));
  assert.ok(usages.every((row) => row.usage.totalTokens === 30));
  assert.deepEqual(report.errors, []);
  if (responses) report.checks.push("restored chat stays at max while predictions use medium");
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
