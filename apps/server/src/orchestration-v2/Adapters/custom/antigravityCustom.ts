import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { readAntigravityLatestStepTokenUsage } from "../../../provider/custom/antigravityStepUsage.ts";

const isSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));

export function makeAntigravityCustomFlavor(profileDirectory: string, path: Path.Path) {
  return {
    historyFilesFor: (nativeId: string) => {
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
