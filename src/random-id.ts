// Random identifiers in the form of a UUID v4 (RFC 9562 §5.4).

/** A new UUID v4 in lower case. `crypto.randomUUID` exists only from Safari
 * 15.4 and Chrome 92 on, and only in a secure context. Without it the same
 * form comes from `crypto.getRandomValues`, which exists everywhere, so a
 * WebView below the minimum (macOS 12.4, Android System WebView 105) still
 * opens terminals. */
export function randomId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  // Version 4 in the high nibble of byte 6, variant 10xx in byte 8.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
