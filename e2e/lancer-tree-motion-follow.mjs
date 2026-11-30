// Regression coverage for live tree flow and following. Real UI components,
// fixture graph only; no prompts or provider requests.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createJiti } from 'jiti';
import { chromium } from 'playwright';
const { buildTaskLane } = await createJiti(import.meta.url).import('../lib/workbench/graph.ts');
const base = process.env.LANCER_TEST_BASE ?? 'http://127.0.0.1:30143';
const phase = process.env.LANCER_TREE_PHASE ?? 'modified';
const out = resolve(process.env.LANCER_TEST_ARTIFACTS ?? `artifacts/lancer-tree-motion-follow/${phase}`);
mkdirSync(out, { recursive: true });
const id = 'remote-motion-parent';
const stamp = '2026-11-25T00:00:00.000Z';
const session = { id, name: 'Tree follow fixture', cwd: 'D:/coding/pi-web-c', created: stamp, modified: stamp };
const entries = [];
let parentId = null, time = 0;
function append(entryId, message) {
  entries.push({ type: 'message', id: entryId, parentId, timestamp: new Date(Date.parse(stamp) + ++time * 1000).toISOString(), message });
  parentId = entryId;
}
const user = entryId => append(entryId, { role: 'user', content: `Inspect ${entryId}` });
function tool(entryId, settled = false) {
  append(entryId, { role: 'assistant', content: [{ type: 'toolCall', id: `tool-${entryId}`, name: 'read', arguments: { path: 'components/workbench/TaskTreePanel.tsx' } }] });
  if (settled) append(`${entryId}-result`, { role: 'toolResult', toolCallId: `tool-${entryId}`, toolName: 'read', content: [{ type: 'text', text: 'Fixture read completed' }] });
}
for (let index = 0; index < 26; index++) {
  user(`u${index}`); tool(`call${index}`, true);
  append(`answer${index}`, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `Round ${index} complete` }] });
}
const lane = () => {
  const value = buildTaskLane(session, entries); value.nodes.forEach(node => { node.active = true; }); return value;
};
let graph = { sessionId: id, lanes: [lane()], running: [], edges: [], truncated: false };
const errors = [];
let promptRequests = 0;
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 720 }, serviceWorkers: 'block', reducedMotion: 'no-preference' });
await context.addInitScript(() => localStorage.setItem('pi-locale', 'en'));
await context.route('**/api/**', route => {
  const path = new URL(route.request().url()).pathname;
  if (path === '/api/workbench/graph') return route.fulfill({ json: graph });
  if (path.startsWith('/api/agent/') && route.request().method() === 'POST') promptRequests++;
  return route.fulfill({ json: { enabled: false, snapshots: [] } });
});
const page = await context.newPage();
page.on('pageerror', error => errors.push(error.message));
const report = { phase, passed: false, checks: [], failures: [], errors, fixtureBacked: true };
const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const target = nodeId => page.evaluate(nodeId => {
  const scroll = document.querySelector('.lancer-tree-scroll');
  const exact = scroll.querySelector(`[data-task-light-target="${CSS.escape(nodeId)}"]`);
  const mapped = scroll.querySelector(`[data-task-anchor-for="${CSS.escape(nodeId)}"]`)?.dataset.taskAnchorId;
  const element = exact ?? scroll.querySelector(`[data-task-light-target="${CSS.escape(mapped ?? nodeId)}"]`);
  if (!element) return { exists: false, visible: false };
  const dot = element.getBoundingClientRect(), clip = scroll.getBoundingClientRect();
  return { exists: true, visible: dot.top >= clip.top && dot.bottom <= clip.bottom && dot.left >= clip.left && dot.right <= clip.right, top: dot.top, left: dot.left, clip: { top: clip.top, bottom: clip.bottom, left: clip.left, right: clip.right }, scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft, follow: scroll.dataset.taskFollow, owner: element.dataset.taskLightTarget };
}, nodeId);
async function refresh(nodeId) {
  await page.getByRole('button', { name: 'Refresh graph', exact: true }).evaluate(button => button.click());
  if (nodeId) await page.locator(`[data-task-anchor-for="${nodeId}"]`).waitFor({ state: 'attached' });
  await frames();
}
async function check(name, body) {
  try { await body(); report.checks.push(name); console.log(`PASS ${name}`); }
  catch (error) { report.failures.push({ name, error: String(error) }); console.log(`FAIL ${name}: ${error.message}`); }
}
try {
  await page.goto(`${base}/motion-fixture`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.locator('[data-task-light-target]').first().waitFor(); await frames();
  await check('connection-highlights-move-along-the-path', async () => {
    const flow = page.locator('[data-task-flow]').first();
    await flow.waitFor({ state: 'attached', timeout: 6000 });
    const before = await flow.evaluate(path => ({ offset: getComputedStyle(path).strokeDashoffset, animations: path.getAnimations().length }));
    await page.waitForTimeout(150);
    const after = await flow.evaluate(path => getComputedStyle(path).strokeDashoffset);
    assert.ok(before.animations > 0); assert.notEqual(after, before.offset, 'the highlight must advance, not stay static');
    assert.equal(await page.locator('[data-task-connections]').evaluate(svg => getComputedStyle(svg).pointerEvents), 'none');
  });
  await check('hidden-page-pauses-connection-motion', async () => {
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
    const flow = page.locator('[data-task-flow]').first();
    await flow.waitFor({ state: 'attached', timeout: 6000 });
    assert.equal(await flow.evaluate(path => getComputedStyle(path).animationPlayState), 'paused');
    await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  });
  // Ensure the fixture is visible again even if the preceding assertion failed.
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await page.goto(`${base}/graph-motion`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.locator(`[data-task-anchor-for="${id}:answer25"]`).waitFor({ state: 'attached' }); await frames();
  await check('opening-tree-reveals-latest-history', async () => {
    report.initial = await target(`${id}:answer25`);
    assert.equal(report.initial.visible, true, JSON.stringify(report.initial));
    assert.ok(report.initial.scrollTop > 0);
    assert.equal(await page.locator('[data-curve-route]').count(), 0, 'opening history stays silent');
  });
  const chatTop = await page.locator('[data-workbench-chat-scroll]').evaluate(element => element.scrollTop);
  user('new-request'); graph = { ...graph, lanes: [lane()], running: [id] };
  await refresh(`${id}:new-request`);
  await check('user-request-follows-without-a-result-flight', async () => {
    report.request = await target(`${id}:new-request`);
    assert.equal(report.request.visible, true, JSON.stringify(report.request));
  });
  for (let index = 0; index < 12; index++) tool(`live-tool-${index}`, index < 11);
  graph = { ...graph, lanes: [lane()] }; await refresh(`${id}:live-tool-11`);
  await check('tool-progress-follows-without-an-answer', async () => {
    report.tool = await target(`${id}:live-tool-11`);
    assert.equal(report.tool.visible, true, JSON.stringify(report.tool));
    assert.equal(await page.locator('[data-workbench-chat-scroll]').evaluate(element => element.scrollTop), chatTop);
  });
  await check('expanding-current-process-keeps-following', async () => {
    const current = page.locator(`[data-task-turn="turn:${id}:new-request"]`);
    await current.locator('[data-task-process-toggle]').click(); await frames();
    assert.equal(await page.locator('.lancer-tree-scroll').getAttribute('data-task-follow'), 'true');
    assert.equal((await target(`${id}:live-tool-11`)).visible, true);
  });
  // Overflow the tree in both directions, then bring a newly active child into view.
  const children = ['follow-child-one', 'follow-child-two'].map((childId, index) => ({
    session: { ...session, id: childId, name: `Child ${index}`, relation: { kind: 'subagent', parentSessionId: id, status: 'running' } },
    truncated: false, nodes: [{ id: `${childId}:request`, entryId: 'request', sessionId: childId, parentId: null, active: true, turnId: `${childId}:request`, kind: 'user', text: 'Child investigation', timestamp: new Date(Date.parse(stamp) + (time + index + 1) * 1000).toISOString() }],
  }));
  const dispatch = { id: 'follow-dispatch', kind: 'dispatch', parentSessionId: id, childSessionId: 'follow-child-two', sourceEntryId: 'live-tool-11', targetEntryId: 'request' };
  graph = { ...graph, lanes: [lane(), ...children], running: ['follow-child-two'], edges: [dispatch] }; await refresh('follow-child-two:request');
  await check('new-child-is-followed-horizontally-and-vertically', async () => {
    report.child = await target('follow-child-two:request');
    assert.equal(report.child.visible, true, JSON.stringify(report.child)); assert.ok(report.child.scrollLeft > 0);
  });
  time += 3;
  append('return-report', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Child findings received and verified' }] });
  children[1].nodes.push({ ...children[1].nodes[0], id: 'follow-child-two:result', entryId: 'result', parentId: 'follow-child-two:request', kind: 'result', text: 'Child complete', timestamp: new Date(Date.parse(entries.at(-1).timestamp) - 1).toISOString() });
  const returned = { ...dispatch, id: 'follow-return', kind: 'return', sourceEntryId: 'result', targetEntryId: 'return-report' };
  graph = { ...graph, lanes: [lane(), ...children], running: [], edges: [dispatch, returned] }; await refresh(`${id}:return-report`);
  await check('parent-result-is-followed-back-to-its-lane', async () => {
    report.returned = await target(`${id}:return-report`);
    assert.equal(report.returned.visible, true, JSON.stringify(report.returned));
    assert.equal(await page.locator('[data-workbench-chat-scroll]').evaluate(element => element.scrollTop), chatTop);
  });
  await check('dispatch-and-return-connections-carry-flow', async () => {
    await page.locator('[data-task-flow="follow-dispatch"]').waitFor({ state: 'attached', timeout: 5000 });
    await page.locator('[data-task-flow="follow-return"]').waitFor({ state: 'attached', timeout: 5000 });
    for (const edge of ['follow-dispatch', 'follow-return']) {
      assert.equal(await page.locator(`[data-task-flow="${edge}"]`).getAttribute('d'), await page.locator(`[data-task-edge="${edge}"]`).getAttribute('d'));
    }
  });
  await check('expanding-older-history-pauses-tracking', async () => {
    await page.locator(`[data-task-turn="turn:${id}:u25"] [data-task-turn-toggle]`).evaluate(button => button.click()); await frames();
    assert.equal(await page.locator('.lancer-tree-scroll').getAttribute('data-task-follow'), 'false');
  });
  await page.locator('.lancer-tree-scroll').evaluate(element => { element.scrollTop = 0; element.scrollLeft = 0; element.dispatchEvent(new Event('scroll')); }); await frames();
  const reading = await page.locator('.lancer-tree-scroll').evaluate(element => element.scrollTop);
  user('request-while-reading'); tool('tool-while-reading'); graph = { ...graph, lanes: [lane(), ...children], running: [id] }; await refresh(`${id}:tool-while-reading`);
  await check('manual-history-reading-pauses-tracking', async () => {
    assert.equal(await page.locator('.lancer-tree-scroll').evaluate(element => element.scrollTop), reading);
    assert.equal(await page.locator('.lancer-tree-scroll').getAttribute('data-task-follow'), 'false');
  });
  await check('back-to-latest-targets-the-event-not-the-footer', async () => {
    await page.locator('[data-task-jump-latest]').click({ timeout: 3000 }); await frames();
    report.resumed = await target(`${id}:tool-while-reading`);
    assert.equal(report.resumed.visible, true, JSON.stringify(report.resumed)); assert.equal(report.resumed.follow, 'true');
  });
  await check('resize-keeps-the-followed-event-visible', async () => {
    await page.setViewportSize({ width: 390, height: 650 }); await frames();
    report.mobile = await target(`${id}:tool-while-reading`); assert.equal(report.mobile.visible, true, JSON.stringify(report.mobile));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: resolve(out, 'tree-follow-mobile.png') });
    await page.setViewportSize({ width: 1440, height: 720 }); await frames();
  });
  await check('reduced-motion-keeps-following-and-static-connections', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    user('reduced-motion-request'); graph = { ...graph, lanes: [lane(), ...children] }; await refresh(`${id}:reduced-motion-request`);
    assert.equal((await target(`${id}:reduced-motion-request`)).visible, true);
    const paths = await page.locator('[data-task-flow]').evaluateAll(paths => paths.map(path => ({ animation: getComputedStyle(path).animationName, display: getComputedStyle(path).display })));
    assert.ok(paths.length); assert.ok(paths.every(path => path.animation === 'none' && path.display === 'none'));
    assert.ok(await page.locator('[data-task-connections] path:not([data-task-flow])').count());
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  });
  await check('reopening-tree-follows-the-latest-event-without-replay', async () => {
    await page.getByRole('button', { name: 'Toggle tree', exact: true }).click();
    user('closed-period-request'); graph = { ...graph, lanes: [lane(), ...children] };
    await page.getByRole('button', { name: 'Toggle tree', exact: true }).click();
    await page.locator(`[data-task-anchor-for="${id}:closed-period-request"]`).waitFor({ state: 'attached' }); await frames();
    assert.equal((await target(`${id}:closed-period-request`)).visible, true);
    assert.equal(await page.locator('[data-curve-route]').count(), 0);
  });
  await check('idle-older-active-branch-remains-mounted-and-followable', async () => {
    await page.getByRole('button', { name: 'Toggle tree', exact: true }).click();
    const activeTurns = new Set([`${id}:u0`, `${id}:u1`, `${id}:u2`]);
    graph = { ...graph, running: [], lanes: [{ ...graph.lanes[0], nodes: graph.lanes[0].nodes.map(node => ({ ...node, active: activeTurns.has(node.turnId) })) }, ...children] };
    await page.getByRole('button', { name: 'Toggle tree', exact: true }).click();
    await page.locator(`[data-task-anchor-for="${id}:answer2"]`).waitFor({ state: 'attached', timeout: 5000 }); await frames();
    assert.equal((await target(`${id}:answer2`)).visible, true);
    await page.locator('.lancer-tree-scroll').evaluate(element => { element.scrollTop = element.scrollHeight; element.dispatchEvent(new Event('scroll')); }); await frames();
    await page.locator('[data-task-jump-latest]').click({ timeout: 3000 }); await frames();
    assert.equal((await target(`${id}:answer2`)).visible, true);
  });
  await page.screenshot({ path: resolve(out, 'tree-follow-desktop.png') });
  report.promptRequests = promptRequests;
  assert.equal(promptRequests, 0); assert.deepEqual(errors, []);
  report.passed = report.failures.length === 0;
  writeFileSync(resolve(out, 'TREE_MOTION_FOLLOW_RESULT.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`TREE_MOTION_FOLLOW ${report.passed ? 'PASS' : 'FAIL'} checks=${report.checks.length} failures=${report.failures.length} promptRequests=${promptRequests}`);
  if (!report.passed) process.exitCode = 1;
} catch (error) {
  report.error = String(error); writeFileSync(resolve(out, 'TREE_MOTION_FOLLOW_RESULT.json'), JSON.stringify(report, null, 2) + '\n'); throw error;
} finally { await browser.close(); }
