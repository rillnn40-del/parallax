import { useLayoutEffect } from "react";

/** The form key owns identity. A refetch must not become the comparison
 * baseline until its fields and write version can be applied together. */
export function useDraftRefresh<T extends { readonly version: number } | null>(
  baseline: T,
  incoming: T,
  blocked: boolean,
  apply: (snapshot: T, keepEdits: boolean) => void,
) {
  const expectedVersion = baseline?.version ?? 1;
  const latest = incoming && incoming.version > expectedVersion ? incoming : baseline;

  useLayoutEffect(() => {
    if (latest !== baseline && !blocked) apply(latest, false);
  }, [apply, baseline, blocked, latest]);

  return {
    expectedVersion,
    discard: () => apply(latest, false),
    // An explicit conflict choice retains only fields the user edited.
    keepDraft: () => apply(latest, true),
  };
}
