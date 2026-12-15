import { useLayoutEffect, useRef } from "react";

/** Bound only for the lifetime of one suggested reply. Keep the native field
 * in charge of taps, selection and scrolling; a swipe commits on release. */
export function bindSuggestionSwipe(surface: HTMLElement, accept: () => void) {
  const doc = surface.ownerDocument;
  let start: { id: number; x: number; y: number } | null = null;
  // Measure the release, not the entire gesture: a pause before the flick
  // should not dilute it, nor should a quick start followed by a hold count.
  const samples: { x: number; time: number }[] = [];
  let dragging = false;
  let atEdge = false;
  const reset = () => {
    atEdge = false;
    samples.length = 0;
    start = null;
    dragging = false;
    surface.style.removeProperty("--suggestion-shift");
    surface.style.removeProperty("--suggestion-progress");
  };
  // A second finger can land outside the composer and lift before the first.
  const begin = (event: TouchEvent) => {
    if (event.touches.length !== 1) return reset();
    if (!surface.contains(event.target as Node)) return;
    reset();
    const touch = event.touches[0];
    atEdge = touch.clientX < 20;
    if (atEdge) return; // Back navigation owns the screen edge.
    start = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
    samples.push({ x: 0, time: event.timeStamp });
  };
  const displacement = (touch: Touch | undefined) => {
    if (!start || !touch || touch.identifier !== start.id) return null;
    const x = touch.clientX - start.x;
    const y = Math.abs(touch.clientY - start.y);
    if (x <= -10 || (!dragging && y > 10) || (y > 10 && y >= x)) return null;
    return x;
  };
  const move = (event: TouchEvent) => {
    if (atEdge) return;
    const x = displacement(event.touches.length === 1 ? event.touches[0] : undefined);
    if (x === null) return reset();
    while (samples.length && samples[0].time < event.timeStamp - 80) samples.shift();
    samples.push({ x, time: event.timeStamp });
    if (!dragging && x < 12) return;
    dragging = true;
    const distance = Math.max(0, x);
    surface.style.setProperty("--suggestion-shift", `${Math.min(22, distance * 0.45)}px`);
    surface.style.setProperty("--suggestion-progress", String(Math.min(1, distance / 40)));
  };
  const end = (event: TouchEvent) => {
    if (atEdge) return reset();
    const touch = !event.touches.length && event.changedTouches.length === 1 ? event.changedTouches[0] : undefined;
    const x = displacement(touch);
    const recent = samples.find((sample) => sample.time >= event.timeStamp - 80);
    const elapsed = recent ? event.timeStamp - recent.time : 0;
    const flick = recent && x !== null && x >= 16 && elapsed > 0 && (x - recent.x) * 1000 >= 450 * elapsed;
    const commit = x !== null && (x >= 40 || flick);
    // Suppress the compatibility click after a drag (including a rejected one)
    // that started on the accept button. A real tap still uses its native click.
    if (event.cancelable && (dragging || x === null || Math.abs(x) >= 10)) event.preventDefault();
    reset();
    if (commit) accept();
  };
  doc.addEventListener("touchstart", begin, true);
  surface.addEventListener("touchmove", move, { passive: true });
  surface.addEventListener("touchend", end);
  surface.addEventListener("touchcancel", reset);
  return () => {
    doc.removeEventListener("touchstart", begin, true);
    surface.removeEventListener("touchmove", move);
    surface.removeEventListener("touchend", end);
    surface.removeEventListener("touchcancel", reset);
    reset();
  };
}

export function ComposerSuggestion({ text, mobile, label, onAccept }: {
  text: string;
  mobile: boolean;
  label: string;
  onAccept: () => void;
}) {
  const ghost = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const surface = ghost.current?.parentElement;
    if (!surface) return;
    surface.scrollTop = 0;
    if (mobile) return bindSuggestionSwipe(surface, onAccept);
  }, [mobile, onAccept]);

  const button = (
    <button
      type="button"
      data-suggestion-accept=""
      tabIndex={-1}
      aria-label={label}
      title={label}
      className="pointer-events-auto cursor-pointer text-text-muted hover:bg-bg-hover hover:text-text"
      style={mobile ? {
        position: "sticky", top: 0, gridArea: "1 / 2", alignSelf: "start",
        display: "grid", placeItems: "center", width: 44, height: 44, borderRadius: 8,
      } : {
        display: "inline-flex", verticalAlign: "middle", marginInlineStart: 6,
        border: "1px solid var(--border)", borderRadius: 5, fontSize: 12, lineHeight: "18px", padding: "0 5px",
      }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onAccept}
    >
      {mobile ? (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
          className="motion-safe:translate-x-[calc(var(--suggestion-progress,0)*6px)]"
          style={{ opacity: "calc(0.6 + var(--suggestion-progress, 0) * 0.4)" }}>
          <path d="m5 6 6 6-6 6m8-12 6 6-6 6" />
        </svg>
      ) : "Tab"}
    </button>
  );
  return (
    <>
      <div
        ref={ghost}
        data-suggestion-ghost=""
        dir="auto"
        className="pointer-events-none relative select-none text-text-dim"
        style={{
          gridArea: "1 / 1", minWidth: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere",
          fontSize: mobile ? "max(16px, var(--chat-content-font-size, 14px))" : "var(--chat-content-font-size, 14px)",
          lineHeight: 1.6,
        }}
      >
        <span data-suggestion-text="" aria-hidden="true" className={mobile ? "block motion-safe:translate-x-[var(--suggestion-shift,0px)]" : undefined}>
          {text}
        </span>
        {!mobile && button}
      </div>
      {mobile && button}
    </>
  );
}
