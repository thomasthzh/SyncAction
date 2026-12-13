import type { Browser } from "wxt/browser";

declare global {
  const chrome: typeof Browser;
  namespace chrome {
    namespace runtime {
      type Port = Browser.runtime.Port;
    }
  }
}

export {};
