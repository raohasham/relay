// Retry-After is a floor shared by the whole throttled cohort. Spread
// producers over a further 1s, then 2s, so they don't all hit the same
// admission limit when that floor expires. Lease sends need shorter waits.
export function retryDelay(
  attempt: number,
  retryAfterMs?: number,
  random = Math.random(),
) {
  if (retryAfterMs !== undefined)
    return retryAfterMs + random * 1000 * 2 ** attempt;
  return (25 + random * 25) * 2 ** attempt;
}
