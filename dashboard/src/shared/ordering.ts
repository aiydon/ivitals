/** Shared host ordering: online first, offline/stale next, inventory last. */
export function hostStatusRank(status: string): number {
  if (status === "online") return 0;
  if (status === "inventory") return 2;
  return 1;
}

export function orderHosts<T extends { status: string; alias: string }>(
  hosts: T[],
  flops: (host: T) => number | null | undefined,
): T[] {
  return [...hosts].sort((a, b) => {
    const rank = hostStatusRank(a.status) - hostStatusRank(b.status);
    if (rank !== 0) return rank;
    const fa = flops(a) ?? -1;
    const fb = flops(b) ?? -1;
    if (fa !== fb) return fb - fa;
    return a.alias.localeCompare(b.alias);
  });
}
