import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { register } from "../../src/test";

import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}

/** `count` subject refs: `prefix` followed by 0, 1, … */
function subjectReferences(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index}`);
}

/** The `key` of each row, in order. */
function keys(rows: { key: string }[]): string[] {
  return rows.map((row) => row.key);
}

const TWO_EVEN = [
  { key: "control", weight: 1 },
  { key: "treatment", weight: 1 },
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("experiments — define", () => {
  test("first define inserts (created:true) with server-stamped createdAt", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.define, {
        key: "exp_1",
        variants: TWO_EVEN,
      }),
    ).toEqual({ created: true });
    const definition = await t.query(api.queries.getExperiment, {
      key: "exp_1",
    });
    expect(definition).toEqual({
      createdAt: 0,
      key: "exp_1",
      salt: "exp_1",
      scope: "global",
      status: "running",
      variants: TWO_EVEN,
    });
  });

  test("status-only re-define updates (created:false), no guard", async () => {
    const t = setup();
    await t.mutation(api.mutations.defineDefaults, {
      key: "exp_s",
      variants: TWO_EVEN,
    });
    expect(
      await t.mutation(api.mutations.define, {
        key: "exp_s",
        status: "stopped",
        variants: TWO_EVEN,
      }),
    ).toEqual({ created: false });
    const stopped = await t.query(api.queries.getExperiment, { key: "exp_s" });
    expect(stopped?.status).toBe("stopped");
  });

  test("salt change before enrollment is allowed", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_salt",
      salt: "s1",
      variants: TWO_EVEN,
    });
    expect(
      await t.mutation(api.mutations.define, {
        key: "exp_salt",
        salt: "s2",
        variants: TWO_EVEN,
      }),
    ).toEqual({ created: false });
    const resalted = await t.query(api.queries.getExperiment, {
      key: "exp_salt",
    });
    expect(resalted?.salt).toBe("s2");
  });

  test("variants change before enrollment is allowed", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_v",
      variants: TWO_EVEN,
    });
    expect(
      await t.mutation(api.mutations.define, {
        key: "exp_v",
        variants: [
          { key: "control", weight: 1 },
          { key: "variant_c", weight: 1 },
        ],
      }),
    ).toEqual({ created: false });
  });

  test("variants/salt change AFTER a subject is assigned throws EXPERIMENT_LOCKED", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_lock",
      variants: TWO_EVEN,
    });
    await t.mutation(api.mutations.assign, {
      key: "exp_lock",
      subjectRef: "u1",
    });
    await expect(
      t.mutation(api.mutations.define, {
        key: "exp_lock",
        salt: "different",
        variants: TWO_EVEN,
      }),
    ).rejects.toThrow(/EXPERIMENT_LOCKED|immutable/);
    // a status-only redefine is still allowed after enrollment
    expect(
      await t.mutation(api.mutations.define, {
        key: "exp_lock",
        status: "stopped",
        variants: TWO_EVEN,
      }),
    ).toEqual({ created: false });
  });
});

describe("experiments — define validation (INVALID_VARIANTS reasons)", () => {
  test("empty variant set is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.define, { key: "bad", variants: [] }),
    ).rejects.toThrow();
  });
  test("a zero weight is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.define, {
        key: "bad",
        variants: [{ key: "a", weight: 0 }],
      }),
    ).rejects.toThrow();
  });
  test("a non-finite weight is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.define, {
        key: "bad",
        variants: [{ key: "a", weight: Infinity }],
      }),
    ).rejects.toThrow();
  });
  test("a duplicate variant key is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.define, {
        key: "bad",
        variants: [
          { key: "a", weight: 1 },
          { key: "a", weight: 1 },
        ],
      }),
    ).rejects.toThrow();
  });
});

describe("experiments — assign (sticky, enrollment-gated)", () => {
  test("assign on an absent experiment returns variant:null", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.assign, {
        key: "ghost",
        subjectRef: "u1",
      }),
    ).toEqual({ variant: null });
  });

  test("assign on draft / stopped returns variant:null", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_draft",
      status: "draft",
      variants: TWO_EVEN,
    });
    expect(
      await t.mutation(api.mutations.assign, {
        key: "exp_draft",
        subjectRef: "u1",
      }),
    ).toEqual({ variant: null });
    await t.mutation(api.mutations.define, {
      key: "exp_stop",
      variants: TWO_EVEN,
    });
    await t.mutation(api.mutations.setStatus, {
      key: "exp_stop",
      status: "stopped",
    });
    expect(
      await t.mutation(api.mutations.assign, {
        key: "exp_stop",
        subjectRef: "u1",
      }),
    ).toEqual({ variant: null });
  });

  test("first assign enrolls (isNew:true), replays (isNew:false), bumps assigned tally", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_a",
      variants: TWO_EVEN,
    });
    // A transaction's time never falls behind the previous commit, so move the
    // clock forward to make the stamped assignment time deterministic.
    vi.setSystemTime(5000);
    const first = await t.mutation(api.mutations.assign, {
      key: "exp_a",
      subjectRef: "u1",
    });
    expect(first).toMatchObject({ isNew: true });
    expect(first.variant).not.toBeNull();
    vi.setSystemTime(9000);
    const second = await t.mutation(api.mutations.assign, {
      key: "exp_a",
      subjectRef: "u1",
    });
    expect(second).toEqual({ isNew: false, variant: first.variant });
    // The replay keeps the original assignment time.
    expect(
      await t.query(api.queries.getAssignment, {
        key: "exp_a",
        subjectRef: "u1",
      }),
    ).toEqual({ assignedAt: 5000, variant: first.variant });
    const tallies = await t.query(api.queries.results, { key: "exp_a" });
    const assignedRow = tallies.find((r) => r.variant === first.variant);
    expect(assignedRow).toMatchObject({
      assigned: 1,
      exposures: 0,
      subjects: 0,
      weight: 1,
    });
  });
});

describe("experiments — setStatus", () => {
  test("setStatus on an absent experiment returns false", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.setStatus, {
        key: "nope",
        status: "running",
      }),
    ).toBe(false);
  });
});

describe("experiments — logExposure (deduped tally)", () => {
  test("logExposure on a non-running experiment returns variant:null", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_off",
      status: "draft",
      variants: TWO_EVEN,
    });
    expect(
      await t.mutation(api.mutations.logExposure, {
        key: "exp_off",
        subjectRef: "u1",
      }),
    ).toEqual({ variant: null });
  });

  test("first exposure tallies subjects+exposures; repeats bump exposures only", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_e",
      variants: TWO_EVEN,
    });
    const e1 = await t.mutation(api.mutations.logExposure, {
      key: "exp_e",
      subjectRef: "u1",
    });
    expect(e1.variant).not.toBeNull();
    await t.mutation(api.mutations.logExposure, {
      key: "exp_e",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.logExposure, {
      key: "exp_e",
      subjectRef: "u1",
    });
    const tallies = await t.query(api.queries.results, { key: "exp_e" });
    const row = tallies.find((r) => r.variant === e1.variant);
    expect(row).toMatchObject({
      assigned: 1,
      exposures: 3,
      subjects: 1,
      weight: 1,
    });
  });
});

describe("experiments — results (O(variants), SRM-ready)", () => {
  test("results on an absent experiment returns []", async () => {
    const t = setup();
    expect(await t.query(api.queries.results, { key: "absent" })).toEqual([]);
  });

  test("a defined experiment with no enrollment returns a zero row per variant", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_z",
      variants: TWO_EVEN,
    });
    expect(await t.query(api.queries.results, { key: "exp_z" })).toEqual([
      { assigned: 0, exposures: 0, subjects: 0, variant: "control", weight: 1 },
      {
        assigned: 0,
        exposures: 0,
        subjects: 0,
        variant: "treatment",
        weight: 1,
      },
    ]);
  });

  test("tallies + weights enable a sample-ratio check", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_g",
      variants: TWO_EVEN,
    });
    for (const subjectRef of subjectReferences("s_", 30)) {
      await t.mutation(api.mutations.logExposure, { key: "exp_g", subjectRef });
    }
    const tallies = await t.query(api.queries.results, { key: "exp_g" });
    expect(tallies.reduce((sum, r) => sum + r.assigned, 0)).toBe(30);
    expect(tallies.reduce((sum, r) => sum + r.subjects, 0)).toBe(30);
    for (const r of tallies) {
      expect(r.weight).toBe(1);
      expect(r.assigned).toBe(r.subjects);
    }
  });
});

describe("experiments — getExperiment / getAssignment / listExperiments", () => {
  test("getExperiment + getAssignment return null when absent", async () => {
    const t = setup();
    expect(
      await t.query(api.queries.getExperiment, { key: "absent" }),
    ).toBeNull();
    await t.mutation(api.mutations.define, {
      key: "exp_p",
      variants: TWO_EVEN,
    });
    expect(
      await t.query(api.queries.getAssignment, {
        key: "exp_p",
        subjectRef: "nobody",
      }),
    ).toBeNull();
  });

  test("listExperiments returns all, then filtered by status", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, { key: "a", variants: TWO_EVEN });
    await t.mutation(api.mutations.define, {
      key: "b",
      status: "draft",
      variants: TWO_EVEN,
    });
    const all = await t.query(api.queries.listExperimentsDefaults, {});
    expect(all.map((e) => e.key).sort()).toEqual(["a", "b"]);
    const running = await t.query(api.queries.listExperiments, {
      status: "running",
    });
    expect(running.map((e) => e.key)).toEqual(["a"]);
  });
});

describe("experiments — peek (deterministic read-only)", () => {
  test("peek returns null when absent / not running", async () => {
    const t = setup();
    expect(
      await t.query(api.queries.peek, { key: "ghost", subjectRef: "u1" }),
    ).toEqual({ variant: null });
    await t.mutation(api.mutations.define, {
      key: "exp_d",
      status: "draft",
      variants: TWO_EVEN,
    });
    expect(
      await t.query(api.queries.peek, { key: "exp_d", subjectRef: "u1" }),
    ).toEqual({ variant: null });
  });

  test("peek is deterministic, matches a subsequent assign, and never writes", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_pk",
      variants: TWO_EVEN,
    });
    const peeked = await t.query(api.queries.peek, {
      key: "exp_pk",
      subjectRef: "u1",
    });
    expect(peeked.variant).not.toBeNull();
    expect(
      await t.query(api.queries.getAssignment, {
        key: "exp_pk",
        subjectRef: "u1",
      }),
    ).toBeNull();
    const assigned = await t.mutation(api.mutations.assign, {
      key: "exp_pk",
      subjectRef: "u1",
    });
    expect(assigned).toMatchObject({ variant: peeked.variant });
    expect(
      await t.query(api.queries.peek, { key: "exp_pk", subjectRef: "u1" }),
    ).toEqual({ variant: peeked.variant });
  });
});

describe("experiments — scopes are independent", () => {
  test("the same key in different scopes is fully independent", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "shared",
      scope: "a",
      variants: TWO_EVEN,
    });
    expect(
      await t.query(api.queries.getExperiment, { key: "shared", scope: "b" }),
    ).toBeNull();
    expect(
      await t.mutation(api.mutations.assign, {
        key: "shared",
        scope: "b",
        subjectRef: "u1",
      }),
    ).toEqual({ variant: null });
    const r = await t.mutation(api.mutations.assign, {
      key: "shared",
      scope: "a",
      subjectRef: "u1",
    });
    expect(r.variant).not.toBeNull();
  });
});

describe("experiments — scoped client (defaultScope + defaultStatus)", () => {
  test("scoped client defines into its default scope as draft, then enrolls", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.defineScoped, {
        key: "feat",
        variants: TWO_EVEN,
      }),
    ).toEqual({ created: true });
    expect(
      await t.query(api.queries.getExperiment, { key: "feat" }),
    ).toBeNull();
    const definition = await t.query(api.queries.getExperimentScoped, {
      key: "feat",
    });
    expect(definition?.scope).toBe("tenant");
    expect(definition?.status).toBe("draft");
    expect(
      await t.mutation(api.mutations.assignScoped, {
        key: "feat",
        subjectRef: "u1",
      }),
    ).toEqual({ variant: null });
    expect(
      await t.mutation(api.mutations.setStatusScoped, {
        key: "feat",
        status: "running",
      }),
    ).toBe(true);
    const r = await t.mutation(api.mutations.assignScoped, {
      key: "feat",
      subjectRef: "u1",
    });
    expect(r.variant).not.toBeNull();
    expect(
      await t.query(api.queries.getAssignmentScoped, {
        key: "feat",
        subjectRef: "u1",
      }),
    ).not.toBeNull();
    expect(
      await t.query(api.queries.resultsScoped, { key: "feat" }),
    ).toHaveLength(2);
  });
});

describe("experiments — forgetSubject (GDPR erasure)", () => {
  test("forgets an assigned + exposed subject and decrements tallies", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_f",
      variants: TWO_EVEN,
    });
    const e = await t.mutation(api.mutations.logExposure, {
      key: "exp_f",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.logExposure, {
      key: "exp_f",
      subjectRef: "u1",
    });
    expect(
      await t.mutation(api.mutations.forgetSubject, {
        key: "exp_f",
        subjectRef: "u1",
      }),
    ).toBe(true);
    expect(
      await t.query(api.queries.getAssignment, {
        key: "exp_f",
        subjectRef: "u1",
      }),
    ).toBeNull();
    const tallies = await t.query(api.queries.results, { key: "exp_f" });
    const row = tallies.find((r) => r.variant === e.variant);
    expect(row).toMatchObject({ assigned: 0, exposures: 0, subjects: 0 });
  });

  test("forgets an assigned-but-never-exposed subject", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_fa",
      variants: TWO_EVEN,
    });
    await t.mutation(api.mutations.assign, { key: "exp_fa", subjectRef: "u1" });
    expect(
      await t.mutation(api.mutations.forgetSubject, {
        key: "exp_fa",
        subjectRef: "u1",
      }),
    ).toBe(true);
    expect(
      await t.query(api.queries.getAssignment, {
        key: "exp_fa",
        subjectRef: "u1",
      }),
    ).toBeNull();
  });

  test("forgetting an unknown subject returns false", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_fn",
      variants: TWO_EVEN,
    });
    expect(
      await t.mutation(api.mutations.forgetSubject, {
        key: "exp_fn",
        subjectRef: "nobody",
      }),
    ).toBe(false);
  });
});

describe("experiments — deleteExperiment (cascade)", () => {
  test.each([Number.NaN, 0, -1, 1.5, 501])(
    "rejects invalid batch %s",
    async (batch) => {
      const t = setup();
      await expect(
        t.mutation(api.mutations.deleteExperiment, { batch, key: "exp" }),
      ).rejects.toThrow(/INVALID_BATCH|integer between/);
    },
  );

  test("deletes definition + assignments + exposures + tallies, batched", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_del",
      variants: TWO_EVEN,
    });
    for (const subjectRef of subjectReferences("s_", 5)) {
      await t.mutation(api.mutations.logExposure, {
        key: "exp_del",
        subjectRef,
      });
    }
    const firstPass = await t.mutation(api.mutations.deleteExperiment, {
      batch: 2,
      key: "exp_del",
    });
    expect(firstPass).toBeGreaterThan(0);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      await t.query(api.queries.getExperiment, { key: "exp_del" }),
    ).toBeNull();
    expect(await t.query(api.queries.results, { key: "exp_del" })).toEqual([]);
    expect(
      await t.query(api.queries.getAssignment, {
        key: "exp_del",
        subjectRef: "s_0",
      }),
    ).toBeNull();
  });

  test("deleting an experiment with no children removes the definition in one pass", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_empty",
      variants: TWO_EVEN,
    });
    expect(
      await t.mutation(api.mutations.deleteExperimentDefaults, {
        key: "exp_empty",
      }),
    ).toBe(0);
    expect(
      await t.query(api.queries.getExperiment, { key: "exp_empty" }),
    ).toBeNull();
  });

  test("deleting an absent experiment is a no-op (returns 0)", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.deleteExperiment, {
        batch: 200,
        key: "never",
      }),
    ).toBe(0);
  });
});

describe("experiments — empty identifiers are rejected", () => {
  // Valid inputs; each test spreads one first, then empties a single field.
  const defineInput = { key: "exp_i", variants: TWO_EVEN };
  const statusInput = { key: "exp_i", status: "stopped" as const };
  const subjectInput = { key: "exp_i", subjectRef: "u_1" };
  const deleteInput = { batch: 10, key: "exp_i" };
  test.each(["key", "scope"] as const)(
    "define rejects an empty %s and stores nothing",
    async (field) => {
      const t = setup();
      await expect(
        t.mutation(api.mutations.define, { ...defineInput, [field]: "" }),
      ).rejects.toThrow(/INVALID_ARGUMENT/);
      expect(await t.query(api.queries.listExperimentsDefaults, {})).toEqual(
        [],
      );
    },
  );

  test("define rejects an empty variant key", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.define, {
        key: "exp_i",
        variants: [
          { key: "control", weight: 1 },
          { key: "", weight: 1 },
        ],
      }),
    ).rejects.toThrow(/INVALID_VARIANTS/);
  });

  test.each(["key", "scope"] as const)(
    "setStatus rejects an empty %s",
    async (field) => {
      const t = setup();
      await expect(
        t.mutation(api.mutations.setStatus, { ...statusInput, [field]: "" }),
      ).rejects.toThrow(/INVALID_ARGUMENT/);
    },
  );

  test.each(["key", "subjectRef", "scope"] as const)(
    "assign, logExposure and forgetSubject reject an empty %s",
    async (field) => {
      const t = setup();
      await t.mutation(api.mutations.define, {
        key: "exp_i",
        variants: TWO_EVEN,
      });
      const args = { ...subjectInput, [field]: "" };
      await expect(t.mutation(api.mutations.assign, args)).rejects.toThrow(
        /INVALID_ARGUMENT/,
      );
      await expect(t.mutation(api.mutations.logExposure, args)).rejects.toThrow(
        /INVALID_ARGUMENT/,
      );
      await expect(
        t.mutation(api.mutations.forgetSubject, args),
      ).rejects.toThrow(/INVALID_ARGUMENT/);
      expect(
        await t.query(api.queries.getAssignment, {
          key: "exp_i",
          subjectRef: "u_1",
        }),
      ).toBeNull();
    },
  );

  test.each(["key", "scope"] as const)(
    "deleteExperiment rejects an empty %s",
    async (field) => {
      const t = setup();
      await expect(
        t.mutation(api.mutations.deleteExperiment, {
          ...deleteInput,
          [field]: "",
        }),
      ).rejects.toThrow(/INVALID_ARGUMENT/);
    },
  );
});

describe("experiments — define without status uses the client default", () => {
  test.each(["stopped", "draft"] as const)(
    "re-defining a %s experiment without status sets it back to running and enrolls",
    async (status) => {
      const t = setup();
      await t.mutation(api.mutations.define, {
        key: "exp_r",
        status,
        variants: TWO_EVEN,
      });
      expect(
        await t.mutation(api.mutations.assign, {
          key: "exp_r",
          subjectRef: "u1",
        }),
      ).toEqual({ variant: null });
      expect(
        await t.mutation(api.mutations.defineDefaults, {
          key: "exp_r",
          variants: TWO_EVEN,
        }),
      ).toEqual({ created: false });
      const restarted = await t.query(api.queries.getExperiment, {
        key: "exp_r",
      });
      expect(restarted?.status).toBe("running");
      const r = await t.mutation(api.mutations.assign, {
        key: "exp_r",
        subjectRef: "u1",
      });
      expect(r).toMatchObject({ isNew: true });
      expect(r.variant).not.toBeNull();
    },
  );
});

describe("experiments — listExperiments scope, status and order", () => {
  test("reads one scope, omitted scope means global, filters by status, keeps creation order", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, { key: "zeta", variants: TWO_EVEN });
    await t.mutation(api.mutations.define, {
      key: "alpha",
      status: "draft",
      variants: TWO_EVEN,
    });
    await t.mutation(api.mutations.define, {
      key: "mid",
      status: "stopped",
      variants: TWO_EVEN,
    });
    await t.mutation(api.mutations.define, {
      key: "other",
      scope: "tenant_b",
      variants: TWO_EVEN,
    });

    expect(
      keys(await t.query(api.queries.listExperimentsDefaults, {})),
    ).toEqual(["zeta", "alpha", "mid"]);
    expect(
      keys(await t.query(api.queries.listExperiments, { scope: "global" })),
    ).toEqual(["zeta", "alpha", "mid"]);
    expect(
      keys(await t.query(api.queries.listExperiments, { status: "draft" })),
    ).toEqual(["alpha"]);
    expect(
      keys(await t.query(api.queries.listExperiments, { status: "stopped" })),
    ).toEqual(["mid"]);
    expect(
      keys(await t.query(api.queries.listExperiments, { scope: "tenant_b" })),
    ).toEqual(["other"]);
  });
});

describe("experiments — deleteExperiment default batch", () => {
  test("without batch, the first pass deletes 200 rows per table and schedules one continuation", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_big",
      variants: TWO_EVEN,
    });
    for (const subjectRef of subjectReferences("u", 201)) {
      await t.mutation(api.mutations.assign, { key: "exp_big", subjectRef });
    }
    const bigTallies = await t.query(api.queries.results, { key: "exp_big" });
    const tallyRows = bigTallies.filter((row) => row.assigned > 0).length;
    const removed = await t.mutation(api.mutations.deleteExperimentDefaults, {
      key: "exp_big",
    });
    expect(removed).toBe(200 + tallyRows);
    expect(
      await t.query(api.queries.getExperiment, { key: "exp_big" }),
    ).not.toBeNull();
    expect(
      await t.query(api.queries.getAssignment, {
        key: "exp_big",
        subjectRef: "u99",
      }),
    ).not.toBeNull();
    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();
    expect(
      await t.query(api.queries.getExperiment, { key: "exp_big" }),
    ).toBeNull();
    expect(await t.query(api.queries.results, { key: "exp_big" })).toEqual([]);
    expect(
      await t.query(api.queries.getAssignment, {
        key: "exp_big",
        subjectRef: "u200",
      }),
    ).toBeNull();
  });
});

describe("experiments — client with an empty defaultScope", () => {
  test("mutations are rejected with INVALID_ARGUMENT", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.defineEmptyScope, {
        key: "exp",
        variants: TWO_EVEN,
      }),
    ).rejects.toThrow(/INVALID_ARGUMENT/);
    await expect(
      t.mutation(api.mutations.assignEmptyScope, {
        key: "exp",
        subjectRef: "u1",
      }),
    ).rejects.toThrow(/INVALID_ARGUMENT/);
  });
});

describe("experiments — host-side conversion measurement (boundary)", () => {
  test("the host records conversions in its own table, joined on the assigned variant", async () => {
    const t = setup();
    await t.mutation(api.mutations.define, {
      key: "exp_c",
      variants: TWO_EVEN,
    });
    const e = await t.mutation(api.mutations.logExposure, {
      key: "exp_c",
      subjectRef: "buyer",
    });
    const variant = await t.mutation(api.mutations.recordConversion, {
      key: "exp_c",
      subjectRef: "buyer",
    });
    expect(variant).toBe(e.variant);
    if (variant === null) {
      throw new Error("expected the enrolled buyer to record a conversion");
    }
    expect(await t.query(api.queries.conversionCount, { variant })).toBe(1);
    expect(
      await t.mutation(api.mutations.recordConversion, {
        key: "exp_c",
        subjectRef: "stranger",
      }),
    ).toBeNull();
  });
});
