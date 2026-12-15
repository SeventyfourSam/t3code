/**
 * Compact Effect Schema DSL shared by custom contract modules (`orchestrationV2Custom.ts`,
 * `threadTranslation.ts`, `traffic.ts`) to keep fork schemas concise and merge-isolated.
 */
import * as Schema from "effect/Schema";
import {
  NonNegativeInt as NN,
  PositiveInt as Pos,
  TrimmedNonEmptyString as NonEmpty,
} from "../baseSchemas.ts";
export { NN, Pos, NonEmpty };

// Splits space-delimited literal strings at compile time into tuple/union keys so `lit` and `f`
// expand into strict Effect Schema literals and structs without repeating field schema definitions.
type Split<S extends string> = S extends `${infer H} ${infer T}` ? [H, ...Split<T>] : [S];
export type Words<S extends string> = Split<S>[number];
export const lit = <S extends string>(s: S) => Schema.Literals(s.split(" ") as Split<S>);
export const f = <V, const S extends readonly string[]>(value: V, ...lines: S) =>
  Object.fromEntries(lines.flatMap((l) => l.split(" ")).map((k) => [k, value])) as {
    readonly [K in Words<S[number]>]: V;
  };
export const { Struct: S, String: Str, Number: Num, Boolean: Bool, Int, Array: arr } = Schema;
export const { DateTimeUtc: Dt, optional: opt, optionalKey: optKey, NullOr: nul } = Schema;
export const [NStr, NNum, NNN, NPos, NDt] = [nul(Str), nul(Num), nul(NN), nul(Pos), nul(Dt)];
export const NNF = Num.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));
