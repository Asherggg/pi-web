import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { bindSuggestionSwipe } = await createJiti(import.meta.url, { jsx: { runtime: "automatic" } }).import("./ComposerSuggestion.tsx");

function fixture(t) {
  const surface = new EventTarget();
  const doc = new EventTarget();
  const styles = new Map();
  surface.style = { setProperty: (k, v) => styles.set(k, v), removeProperty: (k) => styles.delete(k) };
  surface.ownerDocument = doc;
  surface.contains = (target) => target === surface;
  const accepted = [];
  let dispose = bindSuggestionSwipe(surface, () => accepted.push("first"));
  t.after(() => dispose());
  const fire = (type, x, y = 0, time = 0, { id = 1, multi = false, outside = false } = {}) => {
    const touch = { identifier: id, clientX: x, clientY: y };
    const event = new Event(`touch${type}`, { cancelable: true });
    Object.defineProperties(event, {
      target: { value: outside ? doc : surface },
      timeStamp: { value: time },
      touches: { value: multi ? [touch, { identifier: 2 }] : type === "end" ? [] : [touch] },
      changedTouches: { value: [touch] },
    });
    (type === "start" ? doc : surface).dispatchEvent(event);
    return event.defaultPrevented;
  };
  return {
    styles, accepted, fire,
    replace() {
      dispose();
      dispose = bindSuggestionSwipe(surface, () => accepted.push("next"));
    },
  };
}

test("swipe tracks a finger, clamps its shift and commits only on release", (t) => {
  const { fire, styles, accepted } = fixture(t);
  fire("start", 20);
  fire("move", 27);
  assert.equal(styles.size, 0);
  fire("move", 40);
  assert.equal(styles.get("--suggestion-shift"), "9px");
  assert.equal(styles.get("--suggestion-progress"), "0.5");
  fire("move", 120);
  assert.equal(styles.get("--suggestion-shift"), "22px");
  assert.equal(styles.get("--suggestion-progress"), "1");
  assert.deepEqual(accepted, []);
  assert.equal(fire("end", 60, 0, 500), true);
  assert.deepEqual(accepted, ["first"]);
  assert.equal(styles.size, 0);
});

test("inclusive distance and flick thresholds; a tap keeps its native click", (t) => {
  const { fire, accepted } = fixture(t);
  for (const [dx, ms, count] of [[39, 200, 0], [40, 300, 1], [15, 10, 1], [16, 35, 2], [18, 40, 3], [18, 41, 3], [16, 0, 3]]) {
    fire("start", 100);
    assert.equal(fire("end", 100 + dx, 0, ms), true);
    assert.equal(accepted.length, count, `${dx} px in ${ms} ms`);
  }
  fire("start", 100);
  assert.equal(fire("end", 101, 2, 100), false);
  assert.equal(accepted.length, 3);
});

test("flick speed uses recent horizontal movement, not a pause or an early burst", (t) => {
  const { fire, accepted } = fixture(t);
  fire("start", 100);
  fire("move", 120, 0, 20);
  fire("end", 120, 0, 300);
  assert.deepEqual(accepted, []);
  fire("start", 100);
  fire("move", 103, 0, 300);
  fire("move", 116, 0, 320);
  fire("end", 121, 0, 340);
  assert.deepEqual(accepted, ["first"]);
});

test("the first 20 screen pixels stay free for native back navigation", (t) => {
  const { fire, accepted, styles } = fixture(t);
  assert.equal(fire("start", 19), false);
  assert.equal(fire("move", 100), false);
  assert.equal(styles.size, 0);
  assert.equal(fire("end", 100, 0, 100), false);
  assert.deepEqual(accepted, []);
});

test("left, vertical, multitouch, mismatched and cancelled gestures cannot recover", (t) => {
  const { fire, accepted, styles } = fixture(t);
  for (const interrupt of [
    () => fire("move", 40),
    () => fire("move", 102, 20),
    () => fire("move", 130, -50),
    () => fire("move", 150, 0, 10, { multi: true }),
    () => fire("start", 150, 0, 10, { multi: true, outside: true }),
    () => fire("move", 150, 0, 10, { id: 2 }),
    () => fire("cancel", 150),
  ]) {
    fire("start", 100);
    interrupt();
    fire("move", 155);
    fire("end", 155, 0, 100);
    assert.equal(styles.size, 0);
    assert.deepEqual(accepted, []);
  }
});

test("replacing the suggested reply clears the drag and ignores the original touchend", (t) => {
  const { fire, accepted, styles, replace } = fixture(t);
  fire("start", 100);
  fire("move", 145);
  replace();
  assert.equal(styles.size, 0);
  fire("end", 155, 0, 100);
  assert.deepEqual(accepted, []);
  fire("start", 100);
  fire("end", 155, 0, 100);
  assert.deepEqual(accepted, ["next"]);
});
