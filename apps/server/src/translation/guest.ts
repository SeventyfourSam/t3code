// This marker passes through server object spreads. A deserialized client command cannot carry it.
const translatedGuestSource = Symbol("translatedGuestSource");

export const verifiedGuestSource = (source: string) => ({ [translatedGuestSource]: source });

export function readVerifiedGuestSource(command: object) {
  if (translatedGuestSource in command && typeof command[translatedGuestSource] === "string") {
    return command[translatedGuestSource];
  }
  return undefined;
}
