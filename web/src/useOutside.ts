import { type RefObject, useEffect, useRef } from "react";

/** Calls `leave` on a click outside, or on Escape. */
export function useOutside(box: RefObject<HTMLElement | null>, leave: () => void): void {
  const latest = useRef(leave);
  latest.current = leave;
  useEffect(() => {
    const click = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) latest.current(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") latest.current(); };
    addEventListener("pointerdown", click);
    addEventListener("keydown", key);
    return () => {
      removeEventListener("pointerdown", click);
      removeEventListener("keydown", key);
    };
  }, [box]);
}
