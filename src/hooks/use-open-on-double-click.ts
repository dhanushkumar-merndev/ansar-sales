"use client";

import { useRef } from "react";

/**
 * File-manager clicks for a folder button: a mouse click only selects (focuses) it, a double-click opens it.
 * Enter/Space and a tap on a touch screen (no double-click there) open it straight away.
 */
export function useOpenOnDoubleClick(onOpen: () => void) {
  const pointer = useRef("");
  return {
    title: "Double-click to open",
    onPointerDown: (e: React.PointerEvent) => { pointer.current = e.pointerType; },
    onClick: (e: React.MouseEvent) => {
      if (e.detail === 0 || pointer.current === "touch" || pointer.current === "pen") onOpen();
    },
    onDoubleClick: () => onOpen(),
  };
}
