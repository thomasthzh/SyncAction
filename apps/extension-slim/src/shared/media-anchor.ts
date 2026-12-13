import type { MediaIdentity, PointerAnchor, PointerPathSegment } from "@syncaction/protocol";

const MEDIA_MARKER_PREFIX = "syncaction-media";
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Encodes a MediaIdentity into the reserved 12-segment PointerAnchor format so mixed
 * v0.9.x + v2.0 rooms align video cursors on the main <video> element box.
 */
export function buildMediaPointerAnchor(
  identity: MediaIdentity,
  x: number,
  y: number,
): PointerAnchor | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    return null;
  }
  let encoded = "";
  let buffer = 0;
  let bits = 0;
  for (const ch of identity.mediaKey) {
    buffer = (buffer << 8) | ch.charCodeAt(0);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) encoded += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];

  const path: PointerPathSegment[] = [
    { tagName: `${MEDIA_MARKER_PREFIX}-v1-${identity.provider.toLowerCase()}`, nthOfType: 2 },
  ];
  for (let i = 0; i < encoded.length; i += 31) {
    path.push({ tagName: `m${encoded.slice(i, i + 31)}`, nthOfType: 1 });
  }
  return path.length <= 12 ? { path, x, y } : null;
}

export function isReservedMediaPointerAnchor(path: readonly PointerPathSegment[]): boolean {
  return path[0]?.tagName.startsWith(MEDIA_MARKER_PREFIX) === true;
}

export function decodeMediaPointerAnchor(
  path: readonly PointerPathSegment[],
): { provider: string; mediaKey: string } | null {
  const head = path[0]?.tagName;
  if (!head || !head.startsWith(`${MEDIA_MARKER_PREFIX}-v1-`)) return null;
  const provider = head.slice(`${MEDIA_MARKER_PREFIX}-v1-`.length).toUpperCase();
  let encoded = "";
  for (let i = 1; i < path.length; i += 1) {
    const seg = path[i]?.tagName;
    if (!seg || !seg.startsWith("m")) return null;
    encoded += seg.slice(1);
  }
  let buffer = 0;
  let bits = 0;
  let mediaKey = "";
  for (const ch of encoded) {
    const val = BASE32_ALPHABET.indexOf(ch);
    if (val === -1) return null;
    buffer = (buffer << 5) | val;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      mediaKey += String.fromCharCode((buffer >>> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return mediaKey.length > 0 ? { provider, mediaKey } : null;
}

/** Fail-closed receiver gate: media-anchored annotations MUST carry a matching mediaKey. */
export function matchesMediaAnnotation(
  isMediaRect: boolean,
  incomingMediaKey: string | undefined,
  localMediaKey: string | undefined,
): boolean {
  if (!isMediaRect) return true;
  return (
    typeof incomingMediaKey === "string" &&
    incomingMediaKey.length > 0 &&
    localMediaKey === incomingMediaKey
  );
}
