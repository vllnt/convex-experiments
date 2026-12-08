/** Shared constants + pure deterministic assignment used by both `client/` and `component/`. */

export const COMPONENT_NAME = "experiments";

/** Default namespace when the host does not scope an experiment. */
export const DEFAULT_SCOPE = "global";

/** Lifecycle status the client applies to `define` when the caller omits one. */
export const DEFAULT_STATUS = "running";

/** Default page size for a `deleteExperiment` cascade pass before it self-reschedules. */
export const DEFAULT_DELETE_BATCH = 200;

/**
 * Longest identifier a mutation accepts for new data: `scope`, `key`, `salt`,
 * `subjectRef` and each variant key. Counted as JavaScript `string.length`, that
 * is UTF-16 code units (an emoji counts as 2), not characters and not UTF-8 bytes.
 */
export const MAX_ID_LENGTH = 512;

/** Most variants an experiment definition accepts when created or changed. */
export const MAX_VARIANTS = 100;

/** A weighted variant: an opaque variant key and its relative selection weight. */
export type Variant = {
  /** The host's opaque variant key (e.g. `"control"`, `"treatment"`). */
  key: string;
  /** Relative selection weight; the bucket width is `weight / sum(weights)`. */
  weight: number;
};

/** FNV-1a 32-bit offset basis, `0x811c9dc5`. */
const FNV_OFFSET_BASIS = 2_166_136_261;

/** FNV-1a 32-bit prime, `0x01000193`. */
const FNV_PRIME = 16_777_619;

/** The murmur3 `fmix32` multipliers, `0x85ebca6b` and `0xc2b2ae35`. */
const FMIX_FIRST = 2_246_822_507;
const FMIX_SECOND = 3_266_489_909;

/**
 * FNV-1a 32-bit hash of `input`, returned as an unsigned integer. Deterministic,
 * synchronous, and dependency-free — the component runs in a V8 isolate, so a
 * pure string hash (rather than async `crypto.subtle`) is what keeps variant
 * assignment a plain function callable inside a mutation.
 */
export function fnv1a(input: string): number {
  // One entry per UTF-16 code unit, as `charCodeAt` returns them.
  const codeUnits = Array.from({ length: input.length }, (_, index) =>
    // eslint-disable-next-line unicorn/prefer-code-point -- the hash is defined over UTF-16 code units; codePointAt would change every bucket for non-BMP input
    input.charCodeAt(index),
  );
  const hash = codeUnits.reduce(
    (accumulator, codeUnit) => Math.imul(accumulator ^ codeUnit, FNV_PRIME),
    FNV_OFFSET_BASIS,
  );
  return hash >>> 0;
}

/**
 * The murmur3 32-bit finalizer (`fmix32`): spreads every input bit across the
 * whole output. FNV-1a alone leaves inputs that differ only in their last
 * characters (`u1`, `u2`, …) close together, which skews a weighted split.
 */
function fmix32(input: number): number {
  let hash = input;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, FMIX_FIRST);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, FMIX_SECOND);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * Deterministically pick a variant for `subjectRef` from `variants`, weighted by
 * each variant's `weight`. The bucket is FNV-1a over the UTF-16 code units of
 * `"<salt>:<subjectRef>"`, then the murmur3 `fmix32` finalizer, mapped onto the
 * cumulative-weight line in definition order. The same `(salt, subjectRef)`
 * always maps to the same variant — sticky assignment with no storage — and each
 * variant's share is `weight / sum(weights)`, also for similar or sequential
 * `subjectRef`s. The component folds `scope` into the salt so the same subject
 * buckets independently per scope. Assumes a non-empty `variants` with positive
 * weights; the caller validates that upstream.
 */
export function pickVariant(
  variants: readonly Variant[],
  salt: string,
  subjectRef: string,
): string {
  const lastVariant = variants.at(-1);
  if (lastVariant === undefined) {
    throw new Error("pickVariant requires at least one variant");
  }
  const total = variants.reduce((sum, variant) => sum + variant.weight, 0);
  // Map the hash into [0, total): a point on the cumulative-weight line.
  let target = (fmix32(fnv1a(`${salt}:${subjectRef}`)) / 2 ** 32) * total;
  // Walk every variant but the last, subtracting its bucket width.
  const chosen = variants.slice(0, -1).find((variant) => {
    target -= variant.weight;
    return target < 0;
  });
  // The point fell in the final variant's bucket (also the single-variant case).
  return (chosen ?? lastVariant).key;
}
