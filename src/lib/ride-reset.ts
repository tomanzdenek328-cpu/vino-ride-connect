/** Rides removed when the dispatcher clears a driver's earnings; marked rides stay. */
export function ridesToClear(rideIds: string[], keepIds: Iterable<string>): string[] {
  const keep = new Set(keepIds);
  return rideIds.filter((id) => !keep.has(id));
}
