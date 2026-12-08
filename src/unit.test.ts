import { describe, expect, test } from "vitest";

import { fnv1a, pickVariant, type Variant } from "./shared";

describe("fnv1a", () => {
  test("is deterministic for the same input", () => {
    expect(fnv1a("abc")).toBe(fnv1a("abc"));
  });

  test("differs for different inputs and returns an unsigned 32-bit int", () => {
    const a = fnv1a("salt:user_1");
    const b = fnv1a("salt:user_2");
    expect(a).not.toBe(b);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(2 ** 32);
    expect(Number.isInteger(a)).toBe(true);
  });

  test("matches the published FNV-1a 32-bit test vectors", () => {
    // In hex: 0x811c9dc5, 0xe40c292c and 0xbf9cf968.
    expect(fnv1a("")).toBe(2_166_136_261);
    expect(fnv1a("a")).toBe(3_826_002_220);
    expect(fnv1a("foobar")).toBe(3_214_735_720);
  });
});

describe("pickVariant", () => {
  test("an empty variant set throws (guarded precondition)", () => {
    expect(() => pickVariant([], "s", "u")).toThrow(/at least one variant/);
  });

  test("a single variant always wins (final-bucket path, no loop)", () => {
    const variants: Variant[] = [{ key: "only", weight: 1 }];
    for (const subject of references(20, (index) => `u${index}`)) {
      expect(pickVariant(variants, "s", subject)).toBe("only");
    }
  });

  test("is sticky — same (salt, subject) always maps to the same variant", () => {
    const variants: Variant[] = [
      { key: "a", weight: 1 },
      { key: "b", weight: 1 },
    ];
    const first = pickVariant(variants, "exp", "user_42");
    for (const subject of Array.from({ length: 10 }, () => "user_42")) {
      expect(pickVariant(variants, "exp", subject)).toBe(first);
    }
  });

  test("changing the salt can re-randomize a subject's bucket", () => {
    const variants: Variant[] = [
      { key: "a", weight: 1 },
      { key: "b", weight: 1 },
    ];
    // Across 50 subjects, the two salts disagree at least once.
    const differs = references(50, (index) => `u${index}`).some(
      (subject) =>
        pickVariant(variants, "salt_1", subject) !==
        pickVariant(variants, "salt_2", subject),
    );
    expect(differs).toBe(true);
  });

  test("covers both the early-return and final-bucket branches across subjects", () => {
    const variants: Variant[] = [
      { key: "a", weight: 1 },
      { key: "b", weight: 1 },
    ];
    const seen = new Set(
      references(200, (index) => `subject_${index}`).map((subject) =>
        pickVariant(variants, "spread", subject),
      ),
    );
    expect(seen).toEqual(new Set(["a", "b"]));
  });

  test("respects weights — a dominant variant wins the vast majority", () => {
    const variants: Variant[] = [
      { key: "rare", weight: 1 },
      { key: "common", weight: 99 },
    ];
    const n = 1000;
    const common = references(n, (index) => `s_${index}`).filter(
      (subject) => pickVariant(variants, "w", subject) === "common",
    ).length;
    // ~99% expected; assert a wide, deterministic-safe band.
    expect(common).toBeGreaterThan(n * 0.9);
  });
});

/** Build `count` subject refs from an index, e.g. `u0..u199`. */
function references(count: number, make: (index: number) => string): string[] {
  return Array.from({ length: count }, (_, index) => make(index));
}

/** The number of `subjects` that land in each variant, in definition order. */
function split(
  variants: readonly Variant[],
  salt: string,
  subjects: readonly string[],
): number[] {
  const counts = new Map<string, number>();
  for (const subject of subjects) {
    const key = pickVariant(variants, salt, subject);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return variants.map((variant) => counts.get(variant.key) ?? 0);
}

const NINETY_TEN: Variant[] = [
  { key: "control", weight: 9 },
  { key: "treatment", weight: 1 },
];
const EVEN: Variant[] = [
  { key: "control", weight: 1 },
  { key: "treatment", weight: 1 },
];
const ONE_ONE_TWO: Variant[] = [
  { key: "a", weight: 1 },
  { key: "b", weight: 1 },
  { key: "c", weight: 2 },
];

/**
 * Regression: the bucket hash had no final mixing, so similar or sequential
 * `subjectRef`s landed next to each other on the weight line. `"global:exp"` is the
 * salt for key `exp` in the default scope; a real backend put every one of `u0..u199`
 * in the 90% variant and every one of `u0..u19` in one side of a 1:1 split.
 */
describe("pickVariant keeps weights for sequential subject refs", () => {
  const shapes = [
    ["u<i>", (index: number) => `u${index}`],
    ["user-<i>", (index: number) => `user-${index}`],
    ["<i>", (index: number) => `${index}`],
  ] as const;

  for (const salt of ["global:exp", "global:checkout"]) {
    for (const [shape, make] of shapes) {
      test(`90:10 over 200 "${shape}" refs (salt ${salt}) gives the 10% variant 8..35 subjects`, () => {
        const [, small] = split(NINETY_TEN, salt, references(200, make));
        expect(small).toBeGreaterThanOrEqual(8);
        expect(small).toBeLessThanOrEqual(35);
      });
    }
  }

  test("1:1 over u0..u19 puts subjects on both sides", () => {
    const [control, treatment] = split(
      EVEN,
      "global:exp",
      references(20, (index) => `u${index}`),
    );
    expect(control).toBeGreaterThan(0);
    expect(treatment).toBeGreaterThan(0);
  });

  for (const salt of ["global:exp", "global:checkout", "s:exp", "b:exp"]) {
    test(`1:1 over u0..u999 (salt ${salt}) keeps each side within 450..550`, () => {
      for (const side of split(
        EVEN,
        salt,
        references(1000, (index) => `u${index}`),
      )) {
        expect(side).toBeGreaterThanOrEqual(450);
        expect(side).toBeLessThanOrEqual(550);
      }
    });

    test(`1:1:2 over u0..u999 (salt ${salt}) stays within 60 of 250/250/500`, () => {
      const [a = 0, b = 0, c = 0] = split(
        ONE_ONE_TWO,
        salt,
        references(1000, (index) => `u${index}`),
      );
      expect(Math.abs(a - 250)).toBeLessThanOrEqual(60);
      expect(Math.abs(b - 250)).toBeLessThanOrEqual(60);
      expect(Math.abs(c - 500)).toBeLessThanOrEqual(60);
    });
  }

  test("two scopes pick differently for at least 30% of u0..u199", () => {
    let differ = 0;
    for (const subject of references(200, (index) => `u${index}`)) {
      if (
        pickVariant(EVEN, "a:exp", subject) !==
        pickVariant(EVEN, "b:exp", subject)
      ) {
        differ++;
      }
    }
    expect(differ).toBeGreaterThanOrEqual(60);
  });
});

/**
 * Pinned assignments. A change to the hash input, its `:` separator, FNV-1a or the
 * `fmix32` finalizer moves running experiments' unassigned subjects, so it must
 * show up here as a deliberate, documented break.
 */
describe("pickVariant pinned vectors", () => {
  const cases: [Variant[], string, string, string][] = [
    [EVEN, "global:checkout", "user_1", "treatment"],
    [EVEN, "global:checkout", "user_2", "control"],
    [NINETY_TEN, "global:checkout", "user_1", "treatment"],
    [NINETY_TEN, "global:checkout", "u0", "treatment"],
    [NINETY_TEN, "global:checkout", "u7", "control"],
    [NINETY_TEN, "tenant:banner", "dave", "treatment"],
    [ONE_ONE_TWO, "global:checkout", "carol", "a"],
    [ONE_ONE_TWO, "global:checkout", "user_2", "b"],
    [ONE_ONE_TWO, "global:checkout", "bob", "c"],
    [ONE_ONE_TWO, "tenant:banner", "u0", "b"],
  ];
  for (const [variants, salt, subjectRef, expected] of cases) {
    const weights = variants
      .map((variant) => `${variant.key}:${variant.weight}`)
      .join(",");
    test(`${salt} / ${subjectRef} over ${weights} picks ${expected}`, () => {
      expect(pickVariant(variants, salt, subjectRef)).toBe(expected);
    });
  }
});
