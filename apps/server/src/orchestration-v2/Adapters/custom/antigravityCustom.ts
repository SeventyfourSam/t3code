/**
 * Custom Antigravity adapter flavor plugged into `Adapters/AntigravityAdapter.ts`.
 * Maps validated UUIDv4 native session IDs to their `antigravity-acp` SQLite DB, WAL/SHM companions,
 * brain directory, and annotations for native deletion/history profiling, and delegates live token-usage
 * reads to `provider/custom/antigravityStepUsage.ts`.
 */
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { readAntigravityLatestStepTokenUsage } from "../../../provider/custom/antigravityStepUsage.ts";

const isSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));

export function makeAntigravityCustomFlavor(profileDirectory: string, path: Path.Path) {
  return {
    historyFilesFor: (nativeId: string) => {
      // Reject non-UUIDv4 IDs before building paths under profileDirectory to prevent unsafe deletions.
      if (!isSessionId(nativeId)) return;
      const root = path.join(profileDirectory, "antigravity-acp");
      const base = path.join(root, "conversations", nativeId);
      return {
        transcript: `${base}.db`,
        companions: [
          `${base}.meta`,
          `${base}.db-wal`,
          `${base}.db-shm`,
          `${base}.db-journal`,
          path.join(root, "brain", nativeId),
          path.join(root, "annotations", `${nativeId}.pbtxt`),
        ],
      };
    },
    readLiveTokenUsage: (input: {
      readonly sessionId: string;
      readonly contextUsage: ThreadTokenUsageSnapshot | null | undefined;
      readonly minTimestampMs: number;
      readonly updatedAt: string;
    }) => readAntigravityLatestStepTokenUsage({ profileDirectory, ...input }),
  };
}
