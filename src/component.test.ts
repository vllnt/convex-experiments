/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./component/_generated/api.js";
import schema from "./component/schema.js";
import { MAX_ID_LENGTH, MAX_VARIANTS } from "./shared.js";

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
      "weights whose sum overflows",
      [
        { key: "a", weight: 1e308 },
        { key: "b", weight: 1e308 },
      ],
      { reason: "total_too_large" },
    ],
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

  test("define refuses a key whose multi-pass delete is still running, then works after it", async () => {
    const t = setup();
    await define(t, "exp");
    for (const s of ["u1", "u2"]) {
      await t.mutation(api.mutations.assign, subject(s));
    }
    await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 2 });
    const redefine = { scope: "s", key: "exp", variants: TWO_EVEN, salt: "exp-v2", status: "running" } as const;
    expect(await errorData(t.mutation(api.mutations.define, redefine))).toMatchObject({
      code: "EXPERIMENT_DELETING",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await tables(t)).toEqual(EMPTY);
    expect(await t.mutation(api.mutations.define, redefine)).toEqual({ created: true });
    await t.mutation(api.mutations.assign, subject("u3"));
    expect(await t.query(api.queries.getExperiment, { scope: "s", key: "exp" })).toMatchObject({ salt: "exp-v2" });
  });

  test("calling deleteExperiment again clears a key whose delete passes stopped", async () => {
    const t = setup();
    await define(t, "exp");
    await t.mutation(api.mutations.assign, subject("u1"));
    // A delete whose scheduled passes never ran: the definition is left marked.
    await t.run(async (ctx) => {
      const row = await ctx.db.query("experiments").first();
      await ctx.db.patch("experiments", row!._id, { deleting: true });
    });
    const redefine = { scope: "s", key: "exp", variants: TWO_EVEN, salt: "exp-v2", status: "running" } as const;
    expect(await errorData(t.mutation(api.mutations.define, redefine))).toMatchObject({
      code: "EXPERIMENT_DELETING",
    });
    await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 10 });
    expect(await tables(t)).toEqual(EMPTY);
    expect(await t.mutation(api.mutations.define, redefine)).toEqual({ created: true });
  });

  test("a delete that finishes in one pass lets define create the key again at once", async () => {
    const t = setup();
    await define(t, "exp");
    await t.mutation(api.mutations.assign, subject("u1"));
    await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 10 });
    expect(
      await t.mutation(api.mutations.define, {
        scope: "s", key: "exp", variants: TWO_EVEN, salt: "exp-v2", status: "running",
      }),
    ).toEqual({ created: true });
  });

  test("a second delete's leftover pass does not delete a definition created after the first finished", async () => {
    const t = setup();
    await define(t, "exp");
    for (const s of ["u1", "u2", "u3"]) {
      await t.mutation(api.mutations.assign, subject(s));
    }
    // Delete sent twice (a retry or a double click): each call starts its own chain of passes.
    await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 1 });
    await t.mutation(api.mutations.deleteExperiment, { scope: "s", key: "exp", batch: 1 });
    // One chain finishes and deletes the definition; the other still has a pass pending.
    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.queries.getExperiment, { scope: "s", key: "exp" })).toBeNull();
    const redefine = { scope: "s", key: "exp", variants: TWO_EVEN, salt: "exp-v2", status: "running" } as const;
    expect(await t.mutation(api.mutations.define, redefine)).toEqual({ created: true });
    await t.mutation(api.mutations.assign, subject("u4"));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.queries.getExperiment, { scope: "s", key: "exp" })).toMatchObject({ salt: "exp-v2" });
    expect(await t.query(api.queries.getAssignment, { scope: "s", key: "exp", subjectRef: "u4" })).not.toBeNull();
  });

  test("a pass pinned to another definition, or to none, leaves the current one and its data alone", async () => {
    const t = setup();
    await define(t, "old");
    const staleId = await t.run(async (ctx) => {
      const row = await ctx.db.query("experiments").first();
      await ctx.db.delete("experiments", row!._id);
      return row!._id;
    });
    await define(t, "exp");
    await t.mutation(api.mutations.assign, subject("u1"));
    for (const experimentId of [staleId, null]) {
      expect(
        await t.mutation(internal.mutations.deleteExperimentPass, { scope: "s", key: "exp", batch: 10, experimentId }),
      ).toBe(0);
    }
    expect(await t.query(api.queries.getExperiment, { scope: "s", key: "exp" })).not.toBeNull();
    expect(await t.query(api.queries.getAssignment, { scope: "s", key: "exp", subjectRef: "u1" })).not.toBeNull();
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

type Harness = ReturnType<typeof setup>;

/** The message a limit error carries; the limit is counted in UTF-16 code units (`string.length`). */
function tooLong(name: string) {
  return { code: "INVALID_ARGUMENT", message: `${name} must be at most 512 UTF-16 code units` };
}

/** Every capped string field, the call that exercises it, and the error one over the limit throws. */
const CAPPED_FIELDS: {
  field: string;
  prepare: (t: Harness) => Promise<unknown>;
  run: (t: Harness, value: string) => Promise<unknown>;
  error: Record<string, unknown>;
}[] = [
  ...(["scope", "key", "salt"] as const).map((field) => ({
    field: `define ${field}`,
    prepare: async () => undefined,
    run: (t: Harness, value: string) =>
      t.mutation(api.mutations.define, {
        scope: "s",
        key: "exp",
        salt: "exp",
        variants: TWO_EVEN,
        status: "running",
        [field]: value,
      }),
    error: tooLong(field),
  })),
  {
    field: "define variant key",
    prepare: async () => undefined,
    run: (t, value) =>
      t.mutation(api.mutations.define, {
        scope: "s",
        key: "exp",
        salt: "exp",
        variants: [{ key: value, weight: 1 }],
        status: "running",
      }),
    error: { code: "INVALID_VARIANTS", reason: "key_too_long" },
  },
  ...(["assign", "logExposure"] as const).map((mutation) => ({
    field: `${mutation} subjectRef`,
    prepare: (t: Harness) => define(t, "exp"),
    run: (t: Harness, value: string) => t.mutation(api.mutations[mutation], subject(value)),
    error: tooLong("subjectRef"),
  })),
];

describe("experiments component — size limits at the boundary", () => {
  const atLimit = "x".repeat(MAX_ID_LENGTH);
  const overLimit = "x".repeat(MAX_ID_LENGTH + 1);

  test("the documented limits are 512 and 100", () => {
    expect([MAX_ID_LENGTH, MAX_VARIANTS]).toEqual([512, 100]);
  });

  for (const { field, prepare, run, error } of CAPPED_FIELDS) {
    test(`${field}: exactly 512 passes, 513 throws and writes nothing`, async () => {
      const t = setup();
      await prepare(t);
      const before = await tables(t);
      expect(await errorData(run(t, overLimit))).toMatchObject(error);
      expect(await tables(t)).toEqual(before);
      await expect(run(t, atLimit)).resolves.toBeDefined();
    });

    test(`${field}: counts UTF-16 code units, not characters or UTF-8 bytes`, async () => {
      const t = setup();
      await prepare(t);
      // "😀" is one character, 2 UTF-16 code units and 4 UTF-8 bytes.
      expect("😀".length).toBe(2);
      // 256 emoji = 512 code units (1024 UTF-8 bytes): accepted, so bytes are not counted.
      await expect(run(t, "😀".repeat(MAX_ID_LENGTH / 2))).resolves.toBeDefined();
      // 256 emoji + "a" = 257 characters but 513 code units: rejected, so characters are not counted.
      expect(await errorData(run(t, `${"😀".repeat(MAX_ID_LENGTH / 2)}a`))).toMatchObject(error);
      // 512 two-byte characters = 1024 UTF-8 bytes, 512 code units: accepted.
      await expect(run(t, "é".repeat(MAX_ID_LENGTH))).resolves.toBeDefined();
    });
  }

  test("define: 100 variants pass, 101 throw too_many and write nothing", async () => {
    const t = setup();
    const make = (count: number) => Array.from({ length: count }, (_, i) => ({ key: `v${i}`, weight: 1 }));
    const call = (variants: { key: string; weight: number }[]) =>
      t.mutation(api.mutations.define, { scope: "s", key: "exp", salt: "exp", variants, status: "running" });
    const data = await errorData(call(make(MAX_VARIANTS + 1)));
    expect(data).toMatchObject({ code: "INVALID_VARIANTS", reason: "too_many" });
    expect(data).not.toHaveProperty("key");
    expect(await tables(t)).toEqual(EMPTY);
    await expect(call(make(MAX_VARIANTS))).resolves.toEqual({ created: true });
  });

  describe("changing an existing definition applies the same limits", () => {
    const redefine = (t: Harness, over: Record<string, unknown>) =>
      t.mutation(api.mutations.define, {
        scope: "s",
        key: "exp",
        salt: "exp",
        variants: [{ key: "a", weight: 1 }],
        status: "running",
        ...over,
      });
    const many = (count: number) => Array.from({ length: count }, (_, i) => ({ key: `v${i}`, weight: 1 }));

    test.each([
      ["salt at 512", { salt: atLimit }, "ok"],
      ["salt at 513", { salt: overLimit }, tooLong("salt")],
      ["variant key at 512", { variants: [{ key: atLimit, weight: 1 }] }, "ok"],
      [
        "variant key at 513",
        { variants: [{ key: overLimit, weight: 1 }] },
        { code: "INVALID_VARIANTS", reason: "key_too_long" },
      ],
      ["100 variants", { variants: many(MAX_VARIANTS) }, "ok"],
      ["101 variants", { variants: many(MAX_VARIANTS + 1) }, { code: "INVALID_VARIANTS", reason: "too_many" }],
    ] as const)("%s", async (_name, over, expected) => {
      const t = setup();
      await define(t, "exp");
      const before = await tables(t);
      if (expected === "ok") {
        await expect(redefine(t, over)).resolves.toEqual({ created: false });
      } else {
        expect(await errorData(redefine(t, over))).toMatchObject(expected);
        expect(await tables(t)).toEqual(before);
      }
    });
  });

  test("the empty-identifier check runs before the length check", async () => {
    const t = setup();
    const data = await errorData(
      t.mutation(api.mutations.define, {
        scope: "",
        key: overLimit,
        salt: overLimit,
        variants: TWO_EVEN,
        status: "running",
      }),
    );
    expect(data).toMatchObject({ code: "INVALID_ARGUMENT", message: "scope must be non-empty" });
    await define(t, "exp");
    expect(await errorData(t.mutation(api.mutations.assign, subject("")))).toMatchObject({
      code: "INVALID_ARGUMENT",
      message: "subjectRef must be non-empty",
    });
  });

  test("a scope or key over the limit finds nothing instead of throwing outside define", async () => {
    const t = setup();
    await define(t, "exp");
    const long = { scope: overLimit, key: overLimit };
    expect(await t.mutation(api.mutations.setStatus, { ...long, status: "stopped" })).toBe(false);
    expect(await t.mutation(api.mutations.assign, { ...long, subjectRef: "u1" })).toEqual({ variant: null });
    expect(await t.mutation(api.mutations.forgetSubject, { ...long, subjectRef: "u1" })).toBe(false);
    expect(await t.mutation(api.mutations.deleteExperiment, { ...long, batch: 1 })).toBe(0);
  });
});

describe("experiments component — rows stored before the limits stay usable", () => {
  const S = "S".repeat(600);
  const K = "K".repeat(700);
  const SALT = "L".repeat(800);
  const U = "U".repeat(900);
  const A = "A".repeat(600);
  const LONG_VARIANT = "V".repeat(600);
  // 101 variants, the first with an over-long key: invalid as new data.
  const variants = [
    { key: LONG_VARIANT, weight: 1 },
    ...Array.from({ length: MAX_VARIANTS }, (_, i) => ({ key: `v${i}`, weight: 1 })),
  ];
  const ref = { scope: S, key: K };

  /** Rows as 0.1.x could have stored them: U has an assignment and an exposure, A only an assignment. */
  async function seedLegacy(t: Harness, status: "draft" | "running" | "stopped" = "running") {
    await t.run(async (ctx) => {
      await ctx.db.insert("experiments", { scope: S, key: K, status, variants, salt: SALT, createdAt: 0 });
      for (const subjectRef of [U, A]) {
        await ctx.db.insert("assignments", {
          scope: S,
          experimentKey: K,
          subjectRef,
          variant: LONG_VARIANT,
          assignedAt: 0,
        });
      }
      await ctx.db.insert("exposures", {
        scope: S,
        experimentKey: K,
        subjectRef: U,
        variant: LONG_VARIANT,
        firstExposedAt: 0,
        lastExposedAt: 0,
        count: 1,
      });
      await ctx.db.insert("variantTallies", {
        scope: S,
        experimentKey: K,
        variant: LONG_VARIANT,
        assigned: 2,
        subjects: 1,
        exposures: 1,
      });
    });
  }

  test("queries read them", async () => {
    const t = setup();
    await seedLegacy(t);
    expect(await t.query(api.queries.getExperiment, ref)).toMatchObject({ scope: S, key: K, salt: SALT, variants });
    expect(await t.query(api.queries.listExperiments, { scope: S })).toHaveLength(1);
    expect(await t.query(api.queries.getAssignment, { ...ref, subjectRef: U })).toMatchObject({
      variant: LONG_VARIANT,
    });
    expect(await t.query(api.queries.peek, { ...ref, subjectRef: U })).toEqual({ variant: LONG_VARIANT });
    const results = await t.query(api.queries.results, ref);
    expect(results[0]).toMatchObject({ variant: LONG_VARIANT, assigned: 2, subjects: 1, exposures: 1 });
  });

  test("setStatus changes the status of an over-long experiment", async () => {
    const t = setup();
    await seedLegacy(t);
    expect(await t.mutation(api.mutations.setStatus, { ...ref, status: "stopped" })).toBe(true);
    expect(await t.query(api.queries.getExperiment, ref)).toMatchObject({ status: "stopped" });
    expect(await t.mutation(api.mutations.setStatus, { ...ref, status: "running" })).toBe(true);
  });

  test("define with the stored variants and salt updates only the status, and an identical define writes nothing", async () => {
    const t = setup();
    await seedLegacy(t);
    const same = { ...ref, variants, salt: SALT };
    await expect(t.mutation(api.mutations.define, { ...same, status: "stopped" })).resolves.toEqual({
      created: false,
    });
    expect(await t.query(api.queries.getExperiment, ref)).toMatchObject({ status: "stopped", salt: SALT, variants });
    expect(await writesDuring(() => t.mutation(api.mutations.define, { ...same, status: "stopped" }))).toEqual([]);
  });

  test("define that changes variants or salt must satisfy the limits, even when it keeps the old over-long values", async () => {
    const t = setup();
    await seedLegacy(t);
    const before = await tables(t);
    // Same over-long salt, one weight changed: the changed definition is validated as new data.
    const reweighted = variants.map((candidate, i) => (i === 1 ? { ...candidate, weight: 2 } : candidate));
    expect(
      await errorData(t.mutation(api.mutations.define, { ...ref, variants: reweighted, salt: SALT, status: "running" })),
    ).toMatchObject(tooLong("salt"));
    // A short salt but the 101 stored variants, one weight changed: too many variants.
    expect(
      await errorData(t.mutation(api.mutations.define, { ...ref, variants: reweighted, salt: "ok", status: "running" })),
    ).toMatchObject({ code: "INVALID_VARIANTS", reason: "too_many" });
    // 100 variants but the stored over-long first key: key too long.
    expect(
      await errorData(
        t.mutation(api.mutations.define, { ...ref, variants: variants.slice(0, MAX_VARIANTS), salt: "ok", status: "running" }),
      ),
    ).toMatchObject({ code: "INVALID_VARIANTS", reason: "key_too_long" });
    // Stored variants kept, salt changed to another over-long value.
    expect(
      await errorData(t.mutation(api.mutations.define, { ...ref, variants, salt: `${SALT}x`, status: "running" })),
    ).toMatchObject({ code: "INVALID_ARGUMENT" });
    // A valid new definition on an experiment with assignments is still locked.
    expect(
      await errorData(t.mutation(api.mutations.define, { ...ref, variants: TWO_EVEN, salt: "ok", status: "running" })),
    ).toMatchObject({ code: "EXPERIMENT_LOCKED" });
    expect(await tables(t)).toEqual(before);
  });

  test("an over-long experiment with no assignments can move to a valid definition", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("experiments", { scope: S, key: K, status: "draft", variants, salt: SALT, createdAt: 0 });
    });
    await expect(
      t.mutation(api.mutations.define, { ...ref, variants: TWO_EVEN, salt: "ok", status: "draft" }),
    ).resolves.toEqual({ created: false });
    expect(await t.query(api.queries.getExperiment, ref)).toMatchObject({ salt: "ok", variants: TWO_EVEN });
  });

  test("logExposure and assign work for subjects stored with an over-long subjectRef", async () => {
    const t = setup();
    await seedLegacy(t);
    // U has an assignment and an exposure: the count goes up.
    await expect(t.mutation(api.mutations.logExposure, { ...ref, subjectRef: U })).resolves.toEqual({
      variant: LONG_VARIANT,
    });
    // A has only an assignment: logging inserts its exposure row.
    await expect(t.mutation(api.mutations.logExposure, { ...ref, subjectRef: A })).resolves.toEqual({
      variant: LONG_VARIANT,
    });
    await expect(t.mutation(api.mutations.assign, { ...ref, subjectRef: A })).resolves.toEqual({
      variant: LONG_VARIANT,
      isNew: false,
    });
    const results = await t.query(api.queries.results, ref);
    expect(results[0]).toMatchObject({ assigned: 2, subjects: 2, exposures: 3 });
  });

  test("a new subject of an over-long experiment is held to the limit", async () => {
    const t = setup();
    await seedLegacy(t);
    const before = await tables(t);
    for (const mutation of ["assign", "logExposure"] as const) {
      expect(await errorData(t.mutation(api.mutations[mutation], { ...ref, subjectRef: `${U}z` }))).toMatchObject(
        tooLong("subjectRef"),
      );
    }
    expect(await tables(t)).toEqual(before);
    await expect(t.mutation(api.mutations.assign, { ...ref, subjectRef: "short" })).resolves.toMatchObject({
      isNew: true,
    });
  });

  test("forgetSubject erases an over-long subjectRef and lowers the tallies", async () => {
    const t = setup();
    await seedLegacy(t, "stopped");
    expect(await t.mutation(api.mutations.forgetSubject, { ...ref, subjectRef: U })).toBe(true);
    expect(await t.mutation(api.mutations.forgetSubject, { ...ref, subjectRef: A })).toBe(true);
    expect(await t.mutation(api.mutations.forgetSubject, { ...ref, subjectRef: A })).toBe(false);
    const left = await tables(t);
    expect(left.assignments).toEqual([]);
    expect(left.exposures).toEqual([]);
    expect(left.tallies).toMatchObject([{ assigned: 0, subjects: 0, exposures: 0 }]);
  });

  test("deleteExperiment removes an experiment stored with an over-long scope and key", async () => {
    const t = setup();
    await seedLegacy(t);
    await t.mutation(api.mutations.deleteExperiment, { ...ref, batch: 10 });
    expect(await tables(t)).toEqual(EMPTY);
  });

  test("the empty-identifier check still runs first on erase and delete", async () => {
    const t = setup();
    await seedLegacy(t);
    expect(await errorData(t.mutation(api.mutations.forgetSubject, { ...ref, subjectRef: "" }))).toMatchObject({
      code: "INVALID_ARGUMENT",
      message: "subjectRef must be non-empty",
    });
    expect(
      await errorData(t.mutation(api.mutations.deleteExperiment, { scope: "", key: K, batch: 10 })),
    ).toMatchObject({ code: "INVALID_ARGUMENT", message: "scope must be non-empty" });
  });
});
