import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { UiCommandResult } from "../ui/ui-protocol.js";
import { announce } from "./accessibility.js";
import { errorLabel } from "./components/actionable-status.js";

/**
 * Mutually exclusive error announcement modes:
 * - `"inline"` (default): errors are announced by a paired `<ActionableStatus live={feedback.inlineLive} />`.
 * - `"global"`: errors are announced assertively via `#syncaction-live-error` and `feedback.inlineLive` is `false` to prevent double announcements.
 */
export type ErrorAnnouncementMode = "inline" | "global";

export interface CommandFeedbackOptions {
  readonly errorAnnouncement?: ErrorAnnouncementMode;
}

export interface RunCommandOptions {
  /** Per-call override; only set to `true` when no `live={true}` `ActionableStatus` renders `feedback.errorCode`. */
  readonly announceError?: boolean;
}

/** Feedback for user-initiated commands; the ref also guards clicks in the same render. */
export function useCommandFeedback(feedbackOptions?: CommandFeedbackOptions) {
  const errorAnnouncement: ErrorAnnouncementMode = feedbackOptions?.errorAnnouncement ?? "inline";
  const inlineLive = errorAnnouncement !== "global";
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const [pending, setPending] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function run(
    label: string,
    action: () => Promise<UiCommandResult>,
    successMessage?: string | (() => string),
    options?: RunCommandOptions,
  ): Promise<UiCommandResult | null> {
    if (inFlight.current) return null;
    inFlight.current = true;
    setPending(label);
    setErrorCode(null);
    setMessage(null);
    const shouldAnnounceError = options?.announceError ?? errorAnnouncement === "global";
    try {
      const result = await action();
      if (!mounted.current) return null;
      if (result.ok && successMessage !== undefined) {
        const text = typeof successMessage === "function" ? successMessage() : successMessage;
        setMessage(text);
        announce(text);
      } else if (!result.ok) {
        setErrorCode(result.errorCode);
        if (shouldAnnounceError) {
          announce(errorLabel(result.errorCode), "assertive");
        }
      }
      return result;
    } catch {
      if (mounted.current) {
        setErrorCode("NETWORK_ERROR");
        if (shouldAnnounceError) {
          announce(errorLabel("NETWORK_ERROR"), "assertive");
        }
      }
      return null;
    } finally {
      inFlight.current = false;
      if (mounted.current) setPending(null);
    }
  }

  return { pending, errorCode, message, inlineLive, run, setErrorCode };
}
