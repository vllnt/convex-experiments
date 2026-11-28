/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./component/_generated/api.js";
import schema from "./component/schema.js";

const modules = import.meta.glob("./component/**/*.ts");

const writes = vi.hoisted((): string[] => []);

vi.mock("./component/_generated/server.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./component/_generated/server.js")>();
  const WRITE_METHODS = new Set(["insert", "patch", "replace", "delete"]);
  function countingDb<T extends object>(db: T): T {
    return new Proxy(db, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") {
          return value;
        }
        return (...callArgs: unknown[]) => {
          if (typeof prop === "string" && WRITE_METHODS.has(prop)) {
            writes.push(`${prop}:${String(callArgs[0])}`);
          }
          return Reflect.apply(value, target, callArgs);
        };
      },
    });
  }
  const mutation: typeof original.mutation = (definition) => {
    if (typeof definition === "function") {
      return original.mutation((ctx, ...args) => definition({ ...ctx, db: countingDb(ctx.db) }, ...args));
    }
    return original.mutation({
      ...definition,
      handler: (ctx, ...args) => definition.handler({ ...ctx, db: countingDb(ctx.db) }, ...args),
    });
  };
  return { ...original, mutation };
});

function writesDuring<T>(run: () => Promise<T>): Promise<string[]> {
  writes.length = 0;
  return run().then(() => [...writes]);
}

const TWO_EVEN = [
  { key: "control", weight: 1 },
  { key: "treatment", weight: 1 },
];

function setup() {
  return convexTest(schema, modules);
}

async function define(t: ReturnType<typeof setup>, key: string, status: "draft" | "running" | "stopped" = "running") {
  return t.mutation(api.mutations.define, {
    scope: "s",
    key,
    variants: TWO_EVEN,
    salt: key,
    status,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("experiments component — write and call efficiency", () => {
  test("deleteExperiment drains a small experiment in one pass with no scheduled continuation", async () => {
    const t = setup();
    await define(t, "exp");
    for (let i = 0; i < 3; i++) {
      await t.mutation(api.mutations.logExposure, { scope: "s", key: "exp", subjectRef: `u${i}` });
    }
    const tallyRows = await t.run(async (ctx) => (await ctx.db.query("variantTallies").collect()).length);
    const removed = await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 10 });
    expect(removed).toBe(3 + 3 + tallyRows);
    const state = await t.run(async (ctx) => ({
      scheduled: await ctx.db.system.query("_scheduled_functions").collect(),
      experiments: await ctx.db.query("experiments").collect(),
    }));
    expect(state.scheduled).toHaveLength(0);
    expect(state.experiments).toHaveLength(0);
  });

  test("deleteExperiment schedules a continuation only while a table still fills the batch", async () => {
    const t = setup();
    await define(t, "exp");
    for (let i = 0; i < 4; i++) {
      await t.mutation(api.mutations.assign, { scope: "s", key: "exp", subjectRef: `u${i}` });
    }
    await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 2 });
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled).toHaveLength(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const left = await t.run(async (ctx) => ({
      experiments: await ctx.db.query("experiments").collect(),
      assignments: await ctx.db.query("assignments").collect(),
      tallies: await ctx.db.query("variantTallies").collect(),
    }));
    expect(left).toEqual({ experiments: [], assignments: [], tallies: [] });
  });

  test("first exposure writes one tally row per variant with assigned, subjects and exposures together", async () => {
    const t = setup();
    await define(t, "exp");
    const { variant } = await t.mutation(api.mutations.logExposure, { scope: "s", key: "exp", subjectRef: "u" });
    const tallies = await t.run((ctx) => ctx.db.query("variantTallies").collect());
    expect(tallies).toHaveLength(1);
    expect(tallies[0]).toMatchObject({ variant, assigned: 1, subjects: 1, exposures: 1 });
    await t.mutation(api.mutations.logExposure, { scope: "s", key: "exp", subjectRef: "u" });
    const again = await t.run((ctx) => ctx.db.query("variantTallies").collect());
    expect(again[0]).toMatchObject({ assigned: 1, subjects: 1, exposures: 2 });
  });

  test("exposure after a prior assign does not double count assigned", async () => {
    const t = setup();
    await define(t, "exp");
    await t.mutation(api.mutations.assign, { scope: "s", key: "exp", subjectRef: "u" });
    await t.mutation(api.mutations.logExposure, { scope: "s", key: "exp", subjectRef: "u" });
    const tallies = await t.run((ctx) => ctx.db.query("variantTallies").collect());
    expect(tallies[0]).toMatchObject({ assigned: 1, subjects: 1, exposures: 1 });
  });

  test("an orphaned exposure row still counts a fresh assignment once", async () => {
    const t = setup();
    await define(t, "exp");
    await t.run(async (ctx) => {
      await ctx.db.insert("exposures", {
        scope: "s",
        experimentKey: "exp",
        subjectRef: "u",
        variant: "control",
        firstExposedAt: 0,
        lastExposedAt: 0,
        count: 1,
      });
    });
    const { variant } = await t.mutation(api.mutations.logExposure, { scope: "s", key: "exp", subjectRef: "u" });
    const tally = await t.run((ctx) => ctx.db.query("variantTallies").unique());
    expect(tally).toMatchObject({ variant, assigned: 1, subjects: 0, exposures: 1 });
  });

  test("no-op define and setStatus perform zero writes; a status change patches once", async () => {
    const t = setup();
    await define(t, "exp");
    expect(await writesDuring(() => define(t, "exp"))).toEqual([]);
    expect(
      await writesDuring(() => t.mutation(api.mutations.setStatus, { scope: "s", key: "exp", status: "running" })),
    ).toEqual([]);
    expect(await writesDuring(() => define(t, "exp", "stopped"))).toEqual(["patch:experiments"]);
    expect(
      await writesDuring(() => t.mutation(api.mutations.setStatus, { scope: "s", key: "exp", status: "running" })),
    ).toEqual(["patch:experiments"]);
  });

  test("first exposure writes the tally row exactly once", async () => {
    const t = setup();
    await define(t, "exp");
    const first = await writesDuring(() =>
      t.mutation(api.mutations.logExposure, { scope: "s", key: "exp", subjectRef: "u" }),
    );
    expect(first.sort()).toEqual(["insert:assignments", "insert:exposures", "insert:variantTallies"]);
    const repeat = await writesDuring(() =>
      t.mutation(api.mutations.logExposure, { scope: "s", key: "exp", subjectRef: "u" }),
    );
    expect(repeat.sort()).toEqual(["patch:exposures", "patch:variantTallies"]);
  });

  test("re-defining an unchanged experiment and setting the same status keep the definition intact", async () => {
    const t = setup();
    await define(t, "exp");
    const before = await t.run((ctx) => ctx.db.query("experiments").unique());
    expect(await define(t, "exp")).toEqual({ created: false });
    expect(await t.mutation(api.mutations.setStatus, { scope: "s", key: "exp", status: "running" })).toBe(true);
    const after = await t.run((ctx) => ctx.db.query("experiments").unique());
    expect(after).toEqual(before);
    expect(await define(t, "exp", "stopped")).toEqual({ created: false });
    const stopped = await t.run((ctx) => ctx.db.query("experiments").unique());
    expect(stopped).toMatchObject({ status: "stopped", variants: TWO_EVEN, salt: "exp" });
  });
});

/** The `data` of the `ConvexError` a call rejects with; fails the test if it resolves. */
async function errorData(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ConvexError) {
      return error.data;
    }
    throw error;
  }
  throw new Error("expected the call to reject with a ConvexError");
}

/** Every row of the four component tables, for "wrote nothing" checks. */
function tables(t: ReturnType<typeof setup>) {
  return t.run(async (ctx) => ({
    experiments: await ctx.db.query("experiments").collect(),
    assignments: await ctx.db.query("assignments").collect(),
    exposures: await ctx.db.query("exposures").collect(),
    tallies: await ctx.db.query("variantTallies").collect(),
  }));
}

const EMPTY = { experiments: [], assignments: [], exposures: [], tallies: [] };

function subject(subjectRef: string) {
  return { scope: "s", key: "exp", subjectRef };
}

describe("experiments component — define updates", () => {
  test("a status re-define after time moves keeps createdAt", async () => {
    const t = setup();
    vi.setSystemTime(1_000);
    await define(t, "exp", "draft");
    vi.setSystemTime(50_000);
    expect(await define(t, "exp", "running")).toEqual({ created: false });
    const def = await t.query(api.queries.getExperiment, { scope: "s", key: "exp" });
    expect(def).toMatchObject({ status: "running", createdAt: 1_000 });
  });

  test("a variants re-define before enrollment keeps createdAt", async () => {
    const t = setup();
    vi.setSystemTime(1_000);
    await define(t, "exp");
    vi.setSystemTime(50_000);
    const variants = [
      { key: "control", weight: 3 },
      { key: "treatment", weight: 1 },
    ];
    await t.mutation(api.mutations.define, { scope: "s", key: "exp", variants, salt: "exp", status: "running" });
    const def = await t.query(api.queries.getExperiment, { scope: "s", key: "exp" });
    expect(def).toMatchObject({ variants, createdAt: 1_000 });
  });
});

describe("experiments component — EXPERIMENT_LOCKED", () => {
  const changes = {
    "a weight change": {
      variants: [
        { key: "control", weight: 2 },
        { key: "treatment", weight: 1 },
      ],
      salt: "exp",
    },
    "a renamed key": {
      variants: [
        { key: "control", weight: 1 },
        { key: "variant_b", weight: 1 },
      ],
      salt: "exp",
    },
    "a swapped variant order": {
      variants: [
        { key: "treatment", weight: 1 },
        { key: "control", weight: 1 },
      ],
      salt: "exp",
    },
    "a salt change": { variants: TWO_EVEN, salt: "other" },
  };

  for (const [name, change] of Object.entries(changes)) {
    for (const enroll of ["assign", "logExposure"] as const) {
      test(`${name} after one ${enroll} throws and leaves the definition unchanged`, async () => {
        const t = setup();
        await define(t, "exp");
        await t.mutation(api.mutations[enroll], subject("u1"));
        const before = await t.query(api.queries.getExperiment, { scope: "s", key: "exp" });
        const data = await errorData(
          t.mutation(api.mutations.define, { scope: "s", key: "exp", status: "running", ...change }),
        );
        expect(data).toMatchObject({ code: "EXPERIMENT_LOCKED" });
        expect(await t.query(api.queries.getExperiment, { scope: "s", key: "exp" })).toEqual(before);
      });
    }
  }

  test("identical variants written with swapped property order are not a change", async () => {
    const t = setup();
    await define(t, "exp");
    await t.mutation(api.mutations.assign, subject("u1"));
    const reordered = [
      { weight: 1, key: "control" },
      { weight: 1, key: "treatment" },
    ];
    expect(
      await t.mutation(api.mutations.define, {
        scope: "s",
        key: "exp",
        variants: reordered,
        salt: "exp",
        status: "running",
      }),
    ).toEqual({ created: false });
  });
});

describe("experiments component — INVALID_VARIANTS data", () => {
  const cases: [string, { key: string; weight: number }[], Record<string, unknown>][] = [
    ["no variants", [], { reason: "empty" }],
    ["an empty key", [{ key: "", weight: 1 }], { reason: "empty_key" }],
    ["weight 0", [{ key: "a", weight: 0 }], { reason: "non_positive_weight", key: "a" }],
    ["weight -1", [{ key: "a", weight: -1 }], { reason: "non_positive_weight", key: "a" }],
    ["weight NaN", [{ key: "a", weight: Number.NaN }], { reason: "non_positive_weight", key: "a" }],
    ["weight Infinity", [{ key: "a", weight: Infinity }], { reason: "non_positive_weight", key: "a" }],
    [
      "a duplicate key",
      [
        { key: "a", weight: 1 },
        { key: "a", weight: 1 },
      ],
      { reason: "duplicate_key", key: "a" },
    ],
  ];
  for (const [name, variants, expected] of cases) {
    test(`${name} is rejected with code, reason and key, and writes nothing`, async () => {
      const t = setup();
      const data = await errorData(
        t.mutation(api.mutations.define, { scope: "s", key: "exp", variants, salt: "exp", status: "running" }),
      );
      expect(data).toMatchObject({ code: "INVALID_VARIANTS", ...expected });
      if (!("key" in expected)) {
        expect(data).not.toHaveProperty("key");
      }
      expect((await tables(t)).experiments).toEqual([]);
    });
  }
});

describe("experiments component — stopped and absent experiments", () => {
  test("stopping keeps stored data readable and freezes enrollment; restarting replays", async () => {
    const t = setup();
    await define(t, "exp");
    const first = await t.mutation(api.mutations.logExposure, subject("u1"));
    const stored = await t.query(api.queries.getAssignment, subject("u1"));
    const tallied = await t.query(api.queries.results, { scope: "s", key: "exp" });
    await t.mutation(api.mutations.setStatus, { scope: "s", key: "exp", status: "stopped" });

    expect(await t.query(api.queries.getAssignment, subject("u1"))).toEqual(stored);
    expect(await t.mutation(api.mutations.logExposure, subject("u1"))).toEqual({ variant: null });
    expect(await t.query(api.queries.peek, subject("u1"))).toEqual({ variant: null });
    expect(await t.query(api.queries.peek, subject("u2"))).toEqual({ variant: null });
    expect(await t.query(api.queries.results, { scope: "s", key: "exp" })).toEqual(tallied);

    await t.mutation(api.mutations.setStatus, { scope: "s", key: "exp", status: "running" });
    expect(await t.mutation(api.mutations.assign, subject("u1"))).toEqual({ variant: first.variant, isNew: false });
  });

  test("logExposure on an absent or stopped experiment returns null and writes nothing", async () => {
    const t = setup();
    expect(await writesDuring(() => t.mutation(api.mutations.logExposure, subject("u1")))).toEqual([]);
    expect(await t.mutation(api.mutations.logExposure, subject("u1"))).toEqual({ variant: null });
    await define(t, "exp", "stopped");
    expect(await writesDuring(() => t.mutation(api.mutations.logExposure, subject("u1")))).toEqual([]);
    expect(await t.mutation(api.mutations.logExposure, subject("u1"))).toEqual({ variant: null });
    const { experiments, ...children } = await tables(t);
    expect(experiments).toHaveLength(1);
    expect(children).toEqual({ assignments: [], exposures: [], tallies: [] });
  });

  test.each(["draft", "stopped"] as const)("assign on a %s experiment writes nothing", async (status) => {
    const t = setup();
    await define(t, "exp", status);
    expect(await writesDuring(() => t.mutation(api.mutations.assign, subject("u1")))).toEqual([]);
    expect(await t.query(api.queries.getAssignment, subject("u1"))).toBeNull();
    const results = await t.query(api.queries.results, { scope: "s", key: "exp" });
    expect(results.map((row) => row.assigned)).toEqual([0, 0]);
    expect((await tables(t)).tallies).toEqual([]);
  });

  test("peek with an empty subjectRef on a running experiment returns a real variant", async () => {
    const t = setup();
    await define(t, "exp");
    const { variant } = await t.query(api.queries.peek, subject(""));
    expect(["control", "treatment"]).toContain(variant);
  });
});

describe("experiments component — queries with empty identifiers", () => {
  test('getExperiment with key "" is null; results and listExperiments with scope "" are []', async () => {
    const t = setup();
    await define(t, "exp");
    expect(await t.query(api.queries.getExperiment, { scope: "s", key: "" })).toBeNull();
    expect(await t.query(api.queries.results, { scope: "", key: "exp" })).toEqual([]);
    expect(await t.query(api.queries.listExperiments, { scope: "" })).toEqual([]);
  });
});

describe("experiments component — forgetSubject", () => {
  test("works on a stopped experiment and lowers its tallies", async () => {
    const t = setup();
    await define(t, "exp");
    const { variant } = await t.mutation(api.mutations.logExposure, subject("u1"));
    await t.mutation(api.mutations.setStatus, { scope: "s", key: "exp", status: "stopped" });
    expect(await t.mutation(api.mutations.forgetSubject, subject("u1"))).toBe(true);
    const results = await t.query(api.queries.results, { scope: "s", key: "exp" });
    expect(results.find((row) => row.variant === variant)).toMatchObject({ assigned: 0, subjects: 0, exposures: 0 });
  });

  test("a later assign re-enrolls the same variant as new", async () => {
    const t = setup();
    await define(t, "exp");
    const first = await t.mutation(api.mutations.assign, subject("u1"));
    await t.mutation(api.mutations.forgetSubject, subject("u1"));
    expect(await t.mutation(api.mutations.assign, subject("u1"))).toEqual({ variant: first.variant, isNew: true });
    const results = await t.query(api.queries.results, { scope: "s", key: "exp" });
    expect(results.find((row) => row.variant === first.variant)?.assigned).toBe(1);
  });

  test("returns false for an absent experiment", async () => {
    const t = setup();
    expect(await t.mutation(api.mutations.forgetSubject, subject("u1"))).toBe(false);
  });
});

describe("experiments component — deleteExperiment passes", () => {
  test.each([1, 500])("accepts batch %s", async (batch) => {
    const t = setup();
    await define(t, "exp");
    await t.mutation(api.mutations.assign, subject("u1"));
    await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await tables(t)).toEqual(EMPTY);
  });

  test("a multi-pass delete returns exactly the first pass's child rows", async () => {
    const t = setup();
    await define(t, "exp");
    for (let i = 0; i < 5; i++) {
      await t.mutation(api.mutations.logExposure, subject(`u${i}`));
    }
    const tallyRows = (await tables(t)).tallies.length;
    const removed = await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 2 });
    expect(removed).toBe(2 + 2 + Math.min(tallyRows, 2));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await tables(t)).toEqual(EMPTY);
  });

  test("a running experiment keeps enrolling until the last pass", async () => {
    const t = setup();
    await define(t, "exp");
    for (let i = 0; i < 3; i++) {
      await t.mutation(api.mutations.assign, subject(`u${i}`));
    }
    await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 1 });
    const late = await t.mutation(api.mutations.assign, subject("late"));
    expect(late.variant).not.toBeNull();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await tables(t)).toEqual(EMPTY);
  });

  test("deleting a key in one scope leaves the same key in another scope", async () => {
    const t = setup();
    for (const scope of ["a", "b"]) {
      await t.mutation(api.mutations.define, { scope, key: "k", variants: TWO_EVEN, salt: "k", status: "running" });
      await t.mutation(api.mutations.assign, { scope, key: "k", subjectRef: "u1" });
    }
    await t.mutation(api.mutations.deleteExperiment, { scope: "a", key: "k", batch: 10 });
    expect(await t.query(api.queries.getExperiment, { scope: "a", key: "k" })).toBeNull();
    expect(await t.query(api.queries.getExperiment, { scope: "b", key: "k" })).not.toBeNull();
    expect(await t.query(api.queries.getAssignment, { scope: "b", key: "k", subjectRef: "u1" })).not.toBeNull();
  });
});

describe("experiments component — results shape", () => {
  test("keeps definition order and passes weights through", async () => {
    const t = setup();
    const variants = [
      { key: "treatment", weight: 9 },
      { key: "control", weight: 1 },
      { key: "holdout", weight: 0.5 },
    ];
    await t.mutation(api.mutations.define, { scope: "s", key: "exp", variants, salt: "exp", status: "running" });
    const results = await t.query(api.queries.results, { scope: "s", key: "exp" });
    expect(results.map((row) => [row.variant, row.weight])).toEqual([
      ["treatment", 9],
      ["control", 1],
      ["holdout", 0.5],
    ]);
  });
});
