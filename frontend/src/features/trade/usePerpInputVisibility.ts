import { useEffect, type RefObject } from "react";

/**
 * The fixed chart bar can cover an input which the mobile browser believes is
 * already onscreen. Scroll only the compact contract form's existing scroller
 * when the focused decimal field actually intersects a dock or visual edge.
 */
export function usePerpInputVisibility(
  workspace: RefObject<HTMLDivElement | null>,
  chartDock: RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    const viewport = window.visualViewport;
    const compact = window.matchMedia("(max-width: 1279px)");
    let frame = 0;
    let settle = 0;

    const ensureVisible = () => {
      const area = workspace.current;
      const input = document.activeElement;
      if (!compact.matches || !area || !(input instanceof HTMLInputElement) ||
          input.inputMode !== "decimal" || !area.contains(input) ||
          (viewport && Math.abs(viewport.scale - 1) > 0.01)) return;
      const scroller = area.closest("main");
      if (!scroller) return;

      const outer = scroller.getBoundingClientRect();
      const top = Math.max(outer.top, viewport?.offsetTop ?? 0);
      let bottom = Math.min(outer.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight));
      const rect = input.getBoundingClientRect();
      for (const overlay of [
        chartDock.current?.querySelector(".trade-drawer-panel"),
        document.querySelector(".bf-bottom-nav"),
      ]) {
        const dock = overlay?.getBoundingClientRect();
        if (dock && dock.height > 0 && dock.left < rect.right && dock.right > rect.left &&
            dock.top > top && dock.top < bottom) bottom = dock.top;
      }
      const gap = 6;
      if (bottom - top < rect.height + gap * 2) return;
      if (rect.bottom > bottom - gap) {
        scroller.scrollTop += Math.ceil(rect.bottom - bottom + gap);
      } else if (rect.top < top + gap) {
        scroller.scrollTop -= Math.ceil(top + gap - rect.top);
      }
    };
    const update = () => {
      if (!compact.matches || !workspace.current?.contains(document.activeElement)) return;
      window.cancelAnimationFrame(frame);
      window.clearTimeout(settle);
      frame = window.requestAnimationFrame(ensureVisible);
      settle = window.setTimeout(ensureVisible, 240);
    };
    document.addEventListener("focusin", update);
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    return () => {
      document.removeEventListener("focusin", update);
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", update);
      window.cancelAnimationFrame(frame);
      window.clearTimeout(settle);
    };
  }, [workspace, chartDock]);
}
