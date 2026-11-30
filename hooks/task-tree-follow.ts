import type { TaskGraph, TaskNode } from "@/lib/workbench/graph";
import { revealTaskTarget, taskTargetSelector } from "./task-light-anchors";

/** Track every native event, including prompts and tool steps that emit no light. */
export function taskFollowNode(graph: TaskGraph, previous: TaskGraph | null): TaskNode | null {
  const latest = (nodes: TaskNode[]) => nodes.reduce<TaskNode | null>((last, node) =>
    !last || node.timestamp >= last.timestamp ? node : last, null);
  const active = graph.lanes.flatMap((lane) => lane.nodes.filter((node) => node.active !== false));
  const openingTarget = () => latest(active.filter((node) => graph.running.includes(node.sessionId)))
    ?? latest(active.filter((node) => node.sessionId === graph.sessionId))
    ?? latest(active);
  if (previous) {
    const known = new Map(previous.lanes.flatMap((lane) => lane.nodes.map((node) => [node.id, node.active !== false] as const)));
    const added = latest(active.filter((node) => !known.has(node.id)));
    if (added) return added;
    const branchChanged = graph.lanes.some((lane) => lane.nodes.some((node) => known.has(node.id) && known.get(node.id) !== (node.active !== false)));
    if (branchChanged) return openingTarget();
    const started = new Set(graph.running.filter((id) => !previous.running.includes(id)));
    return latest(active.filter((node) => started.has(node.sessionId)));
  }
  return openingTarget();
}

/** Own only the tree's scroll; a light's delayed source must never move the reader. */
export function createTaskTreeFollower(scroll: HTMLElement, onFollowing: (following: boolean) => void) {
  const doc = scroll.ownerDocument, win = doc.defaultView!;
  let previous: TaskGraph | null = null, nodeId: string | null = null;
  let following = true, destroyed = false, frame = 0;
  let expected: { top: number; left: number } | null = null;
  let marked: HTMLElement | null = null;
  const setFollowing = (value: boolean) => {
    scroll.dataset.taskFollow = String(value);
    if (following === value) return;
    following = value;
    onFollowing(value);
  };
  const target = () => nodeId ? scroll.querySelector<HTMLElement>(taskTargetSelector(scroll, nodeId)) : null;
  const visible = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect(), clip = scroll.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.top >= clip.top + 8 && rect.bottom <= clip.top + scroll.clientHeight - 8
      && rect.left >= clip.left + 8 && rect.right <= clip.left + scroll.clientWidth - 8;
  };
  const follow = () => {
    frame = 0;
    if (destroyed || !following || doc.hidden) return;
    const element = target();
    if (!element) return;
    if (marked !== element) {
      marked?.removeAttribute("data-task-follow-target");
      element.setAttribute("data-task-follow-target", "");
      marked = element;
    }
    revealTaskTarget(element);
    expected = { top: scroll.scrollTop, left: scroll.scrollLeft };
  };
  const schedule = () => { if (!destroyed && following && !doc.hidden && !frame) frame = win.requestAnimationFrame(follow); };
  const pause = () => { setFollowing(false); win.cancelAnimationFrame(frame); frame = 0; expected = null; };
  const onScroll = () => {
    if (following && frame) return;
    if (expected && Math.abs(scroll.scrollTop - expected.top) < 1 && Math.abs(scroll.scrollLeft - expected.left) < 1) return;
    expected = null;
    const element = target();
    setFollowing(Boolean(element && visible(element)));
  };
  const onWheel = (event: WheelEvent) => { if (event.deltaX || event.deltaY) pause(); };
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]"))) return;
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) pause();
  };
  const onClick = (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return;
    const toggle = event.target.closest("[data-task-turn-toggle], [data-task-process-toggle], [data-task-earlier], [data-task-files-toggle]");
    // Expanding the followed round is part of watching it execute. Only a
    // deliberate visit to older rounds/history pauses incoming progress.
    if (toggle && (!toggle.closest("[data-task-turn]") || toggle.closest("[data-task-turn]") !== target()?.closest("[data-task-turn]"))) pause();
  };
  // New rows and explicit fold mappings can arrive after the graph commit. SVG
  // measurements and animations are not content updates and cannot retrigger us.
  const mutations = new MutationObserver((records) => {
    if (records.some((record) => !(record.target instanceof Element ? record.target : record.target.parentElement)?.closest("svg"))) schedule();
  });
  mutations.observe(scroll, { childList: true, subtree: true, characterData: true });
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
  resize?.observe(scroll);
  const lanes = scroll.querySelector(".lancer-lanes");
  if (lanes) resize?.observe(lanes);
  scroll.dataset.taskFollow = "true";
  onFollowing(true);
  scroll.addEventListener("scroll", onScroll, { passive: true });
  scroll.addEventListener("wheel", onWheel, { passive: true });
  scroll.addEventListener("touchmove", pause, { passive: true });
  scroll.addEventListener("keydown", onKey);
  scroll.addEventListener("click", onClick, true);
  doc.addEventListener("visibilitychange", schedule);
  return {
    update(graph: TaskGraph) {
      const node = taskFollowNode(graph, previous);
      previous = graph;
      if (node) { nodeId = node.id; schedule(); }
    },
    resume() { setFollowing(true); follow(); },
    destroy() {
      destroyed = true; win.cancelAnimationFrame(frame); mutations.disconnect(); resize?.disconnect();
      marked?.removeAttribute("data-task-follow-target");
      scroll.removeEventListener("scroll", onScroll);
      scroll.removeEventListener("wheel", onWheel);
      scroll.removeEventListener("touchmove", pause);
      scroll.removeEventListener("keydown", onKey);
      scroll.removeEventListener("click", onClick, true);
      doc.removeEventListener("visibilitychange", schedule);
    },
  };
}
