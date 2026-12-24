export type IdentityRevocationEvent =
  | {
      readonly type: "USER_REVOKED";
      readonly userId: string;
    }
  | {
      readonly type: "USER_SESSIONS_REVOKED";
      readonly userId: string;
      readonly deviceId?: string;
      readonly sessionId?: string;
    };

export interface IdentityRevocationEventSink {
  publish(event: IdentityRevocationEvent): void;
}

export class IdentityRevocationEventBus implements IdentityRevocationEventSink {
  readonly #subscribers = new Set<(event: IdentityRevocationEvent) => void>();
  readonly #onSubscriberError: (cause: unknown) => void;

  public constructor(
    options: {
      onSubscriberError?: (cause: unknown) => void;
    } = {},
  ) {
    this.#onSubscriberError = options.onSubscriberError ?? (() => undefined);
  }

  public subscribe(subscriber: (event: IdentityRevocationEvent) => void): () => void {
    this.#subscribers.add(subscriber);
    return () => {
      this.#subscribers.delete(subscriber);
    };
  }

  public publish(event: IdentityRevocationEvent): void {
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber(structuredClone(event));
      } catch (cause) {
        try {
          this.#onSubscriberError(cause);
        } catch {
          // A diagnostic callback cannot turn an already-committed revocation into a failure.
        }
      }
    }
  }
}

export const NULL_IDENTITY_REVOCATION_EVENT_SINK: IdentityRevocationEventSink = Object.freeze({
  publish: () => undefined,
});
