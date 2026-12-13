import { canonicalBoundDocumentUrl } from "../background/tabs.js";

export interface BlobMediaCandidate {
  currentSrc: string;
  provider: string;
  mediaKey: string;
  durationMs?: number;
}

export type SourceDecision = "ready" | "confirm" | "blocked";

// Document admission stays exact. Only ownership of an already observed
// episode ignores its time link and trailing slash (never a part or CID).
function ownershipKey(currentUrl: string): string {
  const doc = canonicalBoundDocumentUrl(currentUrl);
  try {
    const url = new URL(doc);
    if (
      (url.hostname === "bilibili.com" || url.hostname.endsWith(".bilibili.com")) &&
      /^\/(?:bangumi\/play\/ep[1-9]\d*|video\/(?:av\d+|BV[\w]+))\/?$/iu.test(url.pathname)
    ) {
      url.pathname = url.pathname.replace(/\/$/u, "");
      for (const key of ["t", "start_progress", "start_time", "time_continue"])
        url.searchParams.delete(key);
      if (/^#t=[\d.]+s?$/iu.test(url.hash)) url.hash = "";
      return url.href;
    }
  } catch {
    return doc;
  }
  return doc;
}

/**
 * Local to one player document. A replacement with the same duration could
 * be either a quality change or the next episode before pushState. Neither
 * elapsed time, a probe, nor another init on the same URL resolves that.
 * Never publish the source URL: it may be a browser-local blob or a signed URL.
 */
export class BlobSourceGuard {
  readonly #sourceOwner = new Map<string, string>();
  readonly #knownDocs = new Set<string>();
  #document: string;

  constructor(initialUrl: string) {
    this.#document = canonicalBoundDocumentUrl(initialUrl);
  }

  wouldChangeDocument(currentUrl: string): boolean {
    return canonicalBoundDocumentUrl(currentUrl) !== this.#document;
  }

  decision(src: string, currentUrl: string): SourceDecision {
    if (!src) return "blocked";
    const doc = ownershipKey(currentUrl);
    const owner = this.#sourceOwner.get(src);
    if (owner !== undefined) return owner === doc ? "ready" : "blocked";
    return this.#knownDocs.has(doc) ? "confirm" : "ready";
  }

  isAmbiguousOrSuperseded(candidate: BlobMediaCandidate | null, currentUrl: string): boolean {
    return candidate !== null && this.decision(candidate.currentSrc, currentUrl) !== "ready";
  }

  #remember(src: string, currentUrl: string): void {
    const doc = ownershipKey(currentUrl);
    this.#sourceOwner.set(src, doc);
    this.#knownDocs.add(doc);
  }

  recordProbeAccepted(src: string, currentUrl: string): void {
    if (this.decision(src, currentUrl) === "ready") this.#remember(src, currentUrl);
  }

  recordBound(candidate: BlobMediaCandidate, currentUrl: string): void {
    this.recordProbeAccepted(candidate.currentSrc, currentUrl);
  }

  confirmReplacement(src: string, currentUrl: string): boolean {
    if (this.wouldChangeDocument(currentUrl) || this.decision(src, currentUrl) !== "confirm")
      return false;
    this.#remember(src, currentUrl);
    return true;
  }

  onPageInit(currentUrl: string): boolean {
    const next = canonicalBoundDocumentUrl(currentUrl);
    const changed = this.#document !== next;
    this.#document = next;
    return changed;
  }

  reset(currentUrl: string): void {
    this.#sourceOwner.clear();
    this.#knownDocs.clear();
    this.onPageInit(currentUrl);
  }
}
