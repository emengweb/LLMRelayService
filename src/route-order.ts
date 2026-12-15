export function uniqueInOrder<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  onDuplicate?: (item: T) => void,
  initialKeys: readonly string[] = [],
): T[] {
  const seen = new Set(initialKeys);
  return items.filter((item) => {
    const key = keyOf(item);
    if (seen.has(key)) {
      onDuplicate?.(item);
      return false;
    }
    seen.add(key);
    return true;
  });
}

export function orderFallbackRoutes<T>(
  primary: T,
  aliasBackups: readonly T[],
  customRoutes: readonly T[],
  sitePolicyRoutes: readonly T[],
  keyOf: (route: T) => string,
  onDuplicate?: (route: T) => void,
): T[] {
  return uniqueInOrder([...aliasBackups, ...customRoutes, ...sitePolicyRoutes], keyOf, onDuplicate, [keyOf(primary)]);
}

export function sortProvidersByRoutingPriority<T extends { channelName: string; priority?: number }>(providers: readonly T[]): T[] {
  return [...providers].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.channelName.localeCompare(b.channelName));
}
