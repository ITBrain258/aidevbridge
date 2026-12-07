// Delays for retry series (UX spec §5.3, §5.4): at most five attempts per
// outage, after 2, 5, 15, 30 and 60 s, each with +-20 % jitter. Without the
// jitter, several hosts that lost the network at the same moment would retry
// in lockstep and hit the VM and the ssh-agent all at once.

export const RETRY_DELAYS_MS: readonly number[] = [2000, 5000, 15000, 30000, 60000];
export const RETRY_JITTER = 0.2;

/** The delay before attempt `attempt` (0-based), or null after the last. */
export function retryDelay(attempt: number, random: () => number = Math.random): number | null {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= RETRY_DELAYS_MS.length) return null;
  // Whole milliseconds: in floating point, 2000 * 1.2 is not exactly 2400.
  return Math.round(RETRY_DELAYS_MS[attempt] * (1 + RETRY_JITTER * (2 * random() - 1)));
}
