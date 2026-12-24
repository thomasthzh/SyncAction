const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "details > summary",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

export function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => {
    if (element.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false;
    if (
      element.tabIndex < 0 &&
      !(element.matches("summary") && !element.hasAttribute("tabindex"))
    ) {
      return false;
    }
    for (
      let ancestor = element.parentElement;
      ancestor !== null;
      ancestor = ancestor.parentElement
    ) {
      if (ancestor.matches("details:not([open])")) {
        const summary = [...ancestor.children].find((child) => child.tagName === "SUMMARY");
        if (!summary?.contains(element)) return false;
      }
    }
    return true;
  });
}

export function installFocusTrap(dialog: HTMLElement, restoreTo: HTMLElement): () => void {
  function handleKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Tab") {
      return;
    }
    const focusable = getFocusableElements(dialog);
    if (focusable.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0]!;
    const last = focusable.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  dialog.addEventListener("keydown", handleKeyDown);
  (getFocusableElements(dialog)[0] ?? dialog).focus();
  return () => {
    dialog.removeEventListener("keydown", handleKeyDown);
    if (restoreTo.isConnected) {
      restoreTo.focus();
    }
  };
}

export type LivePoliteness = "polite" | "assertive";

const pendingAnnouncements = new Map<string, number>();

export function announce(message: string, politeness: LivePoliteness = "polite"): void {
  const regionId = politeness === "assertive" ? "syncaction-live-error" : "syncaction-live-status";
  const region = document.getElementById(regionId);
  if (region === null) {
    return;
  }
  const previousFrame = pendingAnnouncements.get(regionId);
  if (previousFrame !== undefined && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(previousFrame);
    pendingAnnouncements.delete(regionId);
  }
  region.textContent = "";
  if (typeof requestAnimationFrame === "function") {
    const frameId = requestAnimationFrame(() => {
      pendingAnnouncements.delete(regionId);
      if (region.isConnected) {
        region.textContent = message;
      }
    });
    pendingAnnouncements.set(regionId, frameId);
  } else {
    queueMicrotask(() => {
      if (region.isConnected) {
        region.textContent = message;
      }
    });
  }
}
