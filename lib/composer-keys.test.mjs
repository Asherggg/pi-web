import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { composerKeyAction } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./composer-keys.ts");

const closed = { open: false, index: 0, items: [] };
const open = { ...closed, open: true };
function action(key, state = {}, modifiers = {}) {
  return composerKeyAction({
    key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...modifiers,
  }, {
    now: 1000, lastCompositionEndAt: 0, isMobile: false, enterSendMode: "enter", isStreaming: false,
    extensionUiOpen: false, extensionUiWaiting: false, canSteer: false, canFollowUp: false, canAbort: false,
    argumentCompletionOwnsEscape: () => false, argumentCompletions: closed, history: closed,
    slash: { open: false }, at: closed, hash: closed, value: "", hasPromptSuggestion: true, ...state,
  }).type;
}

test("suggestion keys leave the IME, modifiers, extensions, runs and existing drafts alone", () => {
  for (const key of ["ArrowRight", "Tab", "Escape"]) {
    for (const flag of ["isComposing", "shiftKey", "altKey", "metaKey", "ctrlKey"]) {
      assert.equal(action(key, {}, { [flag]: true }), "native", `${flag} ${key}`);
    }
    for (const blocked of [{ value: " " }, { isStreaming: true }, { extensionUiOpen: true }, { extensionUiWaiting: true }]) {
      assert.equal(action(key, blocked), "native");
    }
  }
  assert.equal(action("ArrowLeft"), "native");
  assert.equal(action("ArrowRight", { isMobile: true }), "acceptSuggestion");
  assert.equal(action("Escape", { argumentCompletionOwnsEscape: () => true }), "dismissArgumentCompletion");
});

test("even a menu with no selected row blocks suggestion acceptance", () => {
  for (const menu of ["history", "at", "hash"]) {
    assert.equal(action("Tab", { [menu]: open }), "native");
    assert.equal(action("ArrowRight", { [menu]: { ...open, items: [{}] } }), "native");
  }
  assert.equal(action("ArrowRight", { argumentCompletions: { ...open, items: [{}] } }), "native");
  assert.equal(action("ArrowRight", { slash: open }), "moveSlash");
  assert.equal(action("Tab", { slash: open }), "native");
});
