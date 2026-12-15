/**
 * Unforgeable symbol brand carrying verified original guest prompt text across translated dispatches.
 * Written by `ThreadTranslation.ts` (`buildDeliveredCommand`) and read by `orchestratorCustom.ts`.
 * JS symbols pass through server object spreads, whereas JSON-deserialized client commands cannot carry them.
 */
const translatedGuestSource = Symbol("translatedGuestSource");

export const verifiedGuestSource = (source: string) => ({ [translatedGuestSource]: source });

export function readVerifiedGuestSource(command: object) {
  if (translatedGuestSource in command && typeof command[translatedGuestSource] === "string") {
    return command[translatedGuestSource];
  }
  return undefined;
}
