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
export type AnnounceStrategy = "replace" | "queue";

export interface AnnounceOptions {
  readonly politeness?: LivePoliteness;
  readonly strategy?: AnnounceStrategy;
}

const ANNOUNCEMENT_CLEAR_DELAY_MS = 50;
const ANNOUNCEMENT_QUEUE_GAP_MS = 120;
const MAX_QUEUED_ANNOUNCEMENTS = 5;

interface RegionChannel {
  queue: string[];
  timerId: ReturnType<typeof setTimeout> | null;
  phase: "idle" | "clearing" | "gap";
  generation: number;
}

const announcementChannels = new Map<string, RegionChannel>();

function regionIdForPoliteness(politeness: LivePoliteness): string {
  return politeness === "assertive" ? "syncaction-live-error" : "syncaction-live-status";
}

function getChannel(regionId: string): RegionChannel {
  let channel = announcementChannels.get(regionId);
  if (channel === undefined) {
    channel = { queue: [], timerId: null, phase: "idle", generation: 0 };
    announcementChannels.set(regionId, channel);
  }
  return channel;
}

function resetChannel(channel: RegionChannel): void {
  if (channel.timerId !== null) {
    clearTimeout(channel.timerId);
    channel.timerId = null;
  }
  channel.generation += 1;
  channel.queue = [];
  channel.phase = "idle";
}

function scheduleFlush(regionId: string, channel: RegionChannel, generation: number): void {
  channel.timerId = setTimeout(() => {
    if (channel.generation !== generation) {
      return;
    }
    channel.timerId = null;
    const target = document.getElementById(regionId);
    if (target === null || !target.isConnected) {
      resetChannel(channel);
      return;
    }
    const next = channel.queue.shift();
    if (next === undefined) {
      channel.phase = "idle";
      return;
    }
    target.textContent = next;
    if (channel.queue.length === 0) {
      channel.phase = "idle";
      return;
    }
    channel.phase = "gap";
    channel.timerId = setTimeout(() => {
      if (channel.generation !== generation) {
        return;
      }
      channel.timerId = null;
      const nextTarget = document.getElementById(regionId);
      if (nextTarget === null || !nextTarget.isConnected || channel.queue.length === 0) {
        resetChannel(channel);
        return;
      }
      nextTarget.textContent = "";
      channel.phase = "clearing";
      scheduleFlush(regionId, channel, generation);
    }, ANNOUNCEMENT_QUEUE_GAP_MS);
  }, ANNOUNCEMENT_CLEAR_DELAY_MS);
}

/** Cancels pending live-region announcements (e.g. on shell unmount or view teardown). */
export function resetAnnouncements(politeness?: LivePoliteness): void {
  if (politeness !== undefined) {
    const channel = announcementChannels.get(regionIdForPoliteness(politeness));
    if (channel !== undefined) {
      resetChannel(channel);
    }
    return;
  }
  for (const channel of announcementChannels.values()) {
    resetChannel(channel);
  }
}

export function announce(
  message: string,
  politenessOrOptions: LivePoliteness | AnnounceOptions = "polite",
): void {
  if (message.trim() === "") {
    return;
  }
  const politeness: LivePoliteness =
    typeof politenessOrOptions === "string"
      ? politenessOrOptions
      : (politenessOrOptions.politeness ?? "polite");
  const strategy: AnnounceStrategy =
    typeof politenessOrOptions === "string"
      ? politeness === "assertive"
        ? "queue"
        : "replace"
      : (politenessOrOptions.strategy ?? (politeness === "assertive" ? "queue" : "replace"));

  const regionId = regionIdForPoliteness(politeness);
  const region = document.getElementById(regionId);
  if (region === null || !region.isConnected) {
    return;
  }

  const channel = getChannel(regionId);
  if (strategy === "replace") {
    resetChannel(channel);
    channel.queue.push(message);
    region.textContent = "";
    channel.phase = "clearing";
    scheduleFlush(regionId, channel, channel.generation);
    return;
  }

  if (channel.phase === "idle") {
    channel.queue.push(message);
    region.textContent = "";
    channel.phase = "clearing";
    scheduleFlush(regionId, channel, channel.generation);
    return;
  }

  if (channel.queue.at(-1) === message) {
    return;
  }
  if (channel.queue.length >= MAX_QUEUED_ANNOUNCEMENTS) {
    channel.queue[MAX_QUEUED_ANNOUNCEMENTS - 1] = message;
  } else {
    channel.queue.push(message);
  }
}
