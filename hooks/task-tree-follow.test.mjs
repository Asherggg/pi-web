import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';
const { taskFollowNode } = await createJiti(import.meta.url).import('./task-tree-follow.ts');
const node = (sessionId, entryId, kind = 'answer', time = 1, active = true) => ({
  id: `${sessionId}:${entryId}`, sessionId, entryId, kind, parentId: null, timestamp: new Date(time * 1000).toISOString(), active,
});
const graph = (lanes, running = []) => ({ sessionId: 'parent', lanes: Object.entries(lanes).map(([id, nodes]) => ({ session: { id }, nodes })), running, edges: [], truncated: false });
test('opening a tree starts at the selected conversation rather than an unrelated newer project lane', () => {
  const own = node('parent', 'latest');
  const value = graph({ parent: [node('parent', 'old', 'user', 0), own], peer: [node('peer', 'later', 'answer', 100)] });
  assert.equal(taskFollowNode(value, null), own);
});
test('opening during a child run locates its most recent active native event', () => {
  const child = node('child', 'reading', 'tools', 2);
  assert.equal(taskFollowNode(graph({ parent: [node('parent', 'latest')], child: [child] }, ['child']), null), child);
});
test('prompts and tool calls trigger following even though they do not emit result flights', () => {
  const initial = graph({ parent: [node('parent', 'old')] });
  const prompt = node('parent', 'prompt', 'user', 2);
  const requested = graph({ parent: [...initial.lanes[0].nodes, prompt] });
  assert.equal(taskFollowNode(requested, initial), prompt);
  const tool = node('parent', 'tool', 'tools', 3);
  assert.equal(taskFollowNode(graph({ parent: [...requested.lanes[0].nodes, tool] }), requested), tool);
});
test('a result returning after a child run returns following to its parent lane', () => {
  const initial = graph({ parent: [node('parent', 'old')], child: [node('child', 'working', 'tools', 2)] }, ['child']);
  const report = node('parent', 'report', 'report', 3);
  assert.equal(taskFollowNode(graph({ parent: [...initial.lanes[0].nodes, report], child: initial.lanes[1].nodes }), initial), report);
});
test('unchanged polling and a historical inactive branch leave the followed node alone', () => {
  const initial = graph({ parent: [node('parent', 'old')] });
  assert.equal(taskFollowNode(structuredClone(initial), initial), null);
  assert.equal(taskFollowNode(graph({ parent: [...initial.lanes[0].nodes, node('parent', 'branch', 'answer', 100, false)] }), initial), null);
});
test('navigating back to an older branch retargets its active leaf without new entry IDs', () => {
  const earlier = node('parent', 'earlier', 'answer', 1), later = node('parent', 'later', 'answer', 2);
  const initial = graph({ parent: [earlier, later] });
  assert.equal(taskFollowNode(graph({ parent: [earlier, { ...later, active: false }] }), initial), earlier);
});
test('a resumed child without a new entry yet is followed when its run starts', () => {
  const child = node('child', 'latest', 'result', 2);
  const initial = graph({ parent: [node('parent', 'old')], child: [child] });
  assert.equal(taskFollowNode({ ...initial, running: ['child'] }, initial), child);
});
test('native timestamps decide between simultaneous arrivals and equal timestamps retain native order', () => {
  const initial = graph({ parent: [node('parent', 'old')], child: [] });
  const parent = node('parent', 'new', 'tools', 4), child = node('child', 'new', 'tools', 3);
  assert.equal(taskFollowNode(graph({ parent: [...initial.lanes[0].nodes, parent], child: [child] }), initial), parent);
  child.timestamp = parent.timestamp;
  assert.equal(taskFollowNode(graph({ parent: [...initial.lanes[0].nodes, parent], child: [child] }), initial), child);
});
test('an empty graph has no target and target selection preserves transcript objects', () => {
  assert.equal(taskFollowNode(graph({}), null), null);
  const value = graph({ parent: [node('parent', 'old')] });
  const before = JSON.stringify(value); taskFollowNode(value, null); assert.equal(JSON.stringify(value), before);
});
