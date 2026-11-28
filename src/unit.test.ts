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
    expect(a).toBeLessThan(0x100000000);
    expect(Number.isInteger(a)).toBe(true);
  });

  test("matches the published FNV-1a 32-bit test vectors", () => {
    expect(fnv1a("")).toBe(0x811c9dc5);
    expect(fnv1a("a")).toBe(0xe40c292c);
    expect(fnv1a("foobar")).toBe(0xbf9cf968);
  });
});

describe("pickVariant", () => {
  test("an empty variant set throws (guarded precondition)", () => {
    expect(() => pickVariant([], "s", "u")).toThrow(/at least one variant/);
  });

  test("a single variant always wins (final-bucket path, no loop)", () => {
    const variants: Variant[] = [{ key: "only", weight: 1 }];
    for (let i = 0; i < 20; i++) {
      expect(pickVariant(variants, "s", `u${i}`)).toBe("only");
    }
  });

  test("is sticky — same (salt, subject) always maps to the same variant", () => {
    const variants: Variant[] = [
      { key: "a", weight: 1 },
      { key: "b", weight: 1 },
    ];
    const first = pickVariant(variants, "exp", "user_42");
    for (let i = 0; i < 10; i++) {
      expect(pickVariant(variants, "exp", "user_42")).toBe(first);
    }
  });

  test("changing the salt can re-randomize a subject's bucket", () => {
    const variants: Variant[] = [
      { key: "a", weight: 1 },
      { key: "b", weight: 1 },
    ];
    // Across many subjects, the two salts disagree at least once.
    let differs = false;
    for (let i = 0; i < 50 && !differs; i++) {
      differs =
        pickVariant(variants, "salt_1", `u${i}`) !==
        pickVariant(variants, "salt_2", `u${i}`);
    }
    expect(differs).toBe(true);
  });

  test("covers both the early-return and final-bucket branches across subjects", () => {
    const variants: Variant[] = [
      { key: "a", weight: 1 },
      { key: "b", weight: 1 },
    ];
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      seen.add(pickVariant(variants, "spread", `subject_${i}`));
    }
    expect(seen).toEqual(new Set(["a", "b"]));
  });

  test("respects weights — a dominant variant wins the vast majority", () => {
    const variants: Variant[] = [
      { key: "rare", weight: 1 },
      { key: "common", weight: 99 },
    ];
    let common = 0;
    const n = 1000;
    for (let i = 0; i < n; i++) {
      if (pickVariant(variants, "w", `s_${i}`) === "common") {
        common++;
      }
    }
    // ~99% expected; assert a wide, deterministic-safe band.
    expect(common).toBeGreaterThan(n * 0.9);
  });
});

/** Build `count` subject refs from an index, e.g. `u0..u199`. */
function refs(count: number, make: (i: number) => string): string[] {
  return Array.from({ length: count }, (_, i) => make(i));
}

/** How many of `subjects` land in each variant, in definition order. */
function split(variants: readonly Variant[], salt: string, subjects: readonly string[]): number[] {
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
 * salt for key `exp` in the default scope; a real backend put all of `u0..u199` in
 * the 90% variant and all of `u0..u19` in one side of a 1:1 split.
 */
describe("pickVariant keeps weights for sequential subject refs", () => {
  const shapes = [
    ["u<i>", (i: number) => `u${i}`],
    ["user-<i>", (i: number) => `user-${i}`],
    ["<i>", (i: number) => `${i}`],
  ] as const;

  for (const salt of ["global:exp", "global:checkout"]) {
    for (const [shape, make] of shapes) {
      test(`90:10 over 200 "${shape}" refs (salt ${salt}) gives the 10% variant 8..35 subjects`, () => {
        const [, small] = split(NINETY_TEN, salt, refs(200, make));
        expect(small).toBeGreaterThanOrEqual(8);
        expect(small).toBeLessThanOrEqual(35);
      });
    }
  }

  test("1:1 over u0..u19 puts subjects on both sides", () => {
    const [control, treatment] = split(EVEN, "global:exp", refs(20, (i) => `u${i}`));
    expect(control).toBeGreaterThan(0);
    expect(treatment).toBeGreaterThan(0);
  });

  for (const salt of ["global:exp", "global:checkout", "s:exp", "b:exp"]) {
    test(`1:1 over u0..u999 (salt ${salt}) keeps each side within 450..550`, () => {
      for (const side of split(EVEN, salt, refs(1000, (i) => `u${i}`))) {
        expect(side).toBeGreaterThanOrEqual(450);
        expect(side).toBeLessThanOrEqual(550);
      }
    });

    test(`1:1:2 over u0..u999 (salt ${salt}) stays within 60 of 250/250/500`, () => {
      const [a = 0, b = 0, c = 0] = split(ONE_ONE_TWO, salt, refs(1000, (i) => `u${i}`));
      expect(Math.abs(a - 250)).toBeLessThanOrEqual(60);
      expect(Math.abs(b - 250)).toBeLessThanOrEqual(60);
      expect(Math.abs(c - 500)).toBeLessThanOrEqual(60);
    });
  }

  test("two scopes pick differently for at least 30% of u0..u199", () => {
    let differ = 0;
    for (const subject of refs(200, (i) => `u${i}`)) {
      if (pickVariant(EVEN, "a:exp", subject) !== pickVariant(EVEN, "b:exp", subject)) {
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
    [NINETY_TEN, "tenant:banner", "550e8400-e29b-41d4-a716-446655440000", "treatment"],
    [ONE_ONE_TWO, "global:checkout", "carol", "a"],
    [ONE_ONE_TWO, "global:checkout", "user_2", "b"],
    [ONE_ONE_TWO, "global:checkout", "bob", "c"],
    [ONE_ONE_TWO, "tenant:banner", "u0", "b"],
  ];
  for (const [variants, salt, subjectRef, expected] of cases) {
    const weights = variants.map((variant) => `${variant.key}:${variant.weight}`).join(",");
    test(`${salt} / ${subjectRef} over ${weights} picks ${expected}`, () => {
      expect(pickVariant(variants, salt, subjectRef)).toBe(expected);
    });
  }
});
