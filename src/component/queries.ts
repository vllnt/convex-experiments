import { v } from "convex/values";

import { pickVariant } from "../shared.js";

import { query } from "./_generated/server.js";
import {
  assignmentProjection,
  experimentDefinition,
  experimentStatus,
  exposureResult,
  variantResult,
} from "./validators.js";

/** The experiment definition for `(scope, key)`, or `null` if none exists. */
export const getExperiment = query({
  args: { key: v.string(), scope: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("experiments")
      .withIndex("by_scope_key", (q) =>
        q.eq("scope", args.scope).eq("key", args.key),
      )
      .unique();
    if (row === null) {
      return null;
    }
    return {
      createdAt: row.createdAt,
      key: row.key,
      salt: row.salt,
      scope: row.scope,
      status: row.status,
      variants: row.variants,
    };
  },
  returns: v.union(v.null(), experimentDefinition),
});

/**
 * Every experiment in a scope, optionally filtered by `status`, in creation order
 * (the `by_scope` index breaks ties on `_creationTime`).
 */
export const listExperiments = query({
  args: { scope: v.string(), status: v.optional(experimentStatus) },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("experiments")
      .withIndex("by_scope", (q) => q.eq("scope", args.scope))
      .collect();
    const filtered =
      args.status === undefined
        ? rows
        : rows.filter((row) => row.status === args.status);
    return filtered.map((row) => ({
      createdAt: row.createdAt,
      key: row.key,
      salt: row.salt,
      scope: row.scope,
      status: row.status,
      variants: row.variants,
    }));
  },
  returns: v.array(experimentDefinition),
});

/** A subject's sticky assignment for an experiment, or `null` if not enrolled. */
export const getAssignment = query({
  args: { key: v.string(), scope: v.string(), subjectRef: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("assignments")
      .withIndex("by_scope_experiment_subject", (q) =>
        q
          .eq("scope", args.scope)
          .eq("experimentKey", args.key)
          .eq("subjectRef", args.subjectRef),
      )
      .unique();
    if (row === null) {
      return null;
    }
    return { assignedAt: row.assignedAt, variant: row.variant };
  },
  returns: v.union(v.null(), assignmentProjection),
});

/**
 * Read-only deterministic variant for a subject — the sticky variant **without
 * persisting** anything. Returns the stored assignment if one exists, otherwise
 * the deterministic `pickVariant` result; `{ variant: null }` when the experiment
 * is absent or not `running`. Use this for SSR / server-component render and as a
 * flicker-free first paint; call the `logExposure` mutation to enroll + tally.
 */
export const peek = query({
  args: { key: v.string(), scope: v.string(), subjectRef: v.string() },
  handler: async (ctx, args) => {
    const experiment = await ctx.db
      .query("experiments")
      .withIndex("by_scope_key", (q) =>
        q.eq("scope", args.scope).eq("key", args.key),
      )
      .unique();
    if (experiment?.status !== "running") {
      return { variant: null };
    }
    const assignment = await ctx.db
      .query("assignments")
      .withIndex("by_scope_experiment_subject", (q) =>
        q
          .eq("scope", args.scope)
          .eq("experimentKey", args.key)
          .eq("subjectRef", args.subjectRef),
      )
      .unique();
    if (assignment !== null) {
      return { variant: assignment.variant };
    }
    return {
      variant: pickVariant(
        experiment.variants,
        `${experiment.scope}:${experiment.salt}`,
        args.subjectRef,
      ),
    };
  },
  returns: exposureResult,
});

/**
 * Per-variant tallies for an experiment — `assigned`, distinct `subjects` exposed,
 * total `exposures`, and the configured `weight` (for sample-ratio-mismatch).
 * Reads the maintained `variantTallies` rows (O(variants)), never scanning the
 * exposure table. An absent experiment returns `[]`; a defined one returns a
 * row per variant, zeroed until subjects enroll.
 */
export const results = query({
  args: { key: v.string(), scope: v.string() },
  handler: async (ctx, args) => {
    const experiment = await ctx.db
      .query("experiments")
      .withIndex("by_scope_key", (q) =>
        q.eq("scope", args.scope).eq("key", args.key),
      )
      .unique();
    if (experiment === null) {
      return [];
    }
    const tallies = await ctx.db
      .query("variantTallies")
      .withIndex("by_scope_experiment", (q) =>
        q.eq("scope", args.scope).eq("experimentKey", args.key),
      )
      .collect();
    const byVariant = new Map(tallies.map((tally) => [tally.variant, tally]));
    return experiment.variants.map((variant) => {
      const tally = byVariant.get(variant.key);
      return {
        assigned: tally?.assigned ?? 0,
        exposures: tally?.exposures ?? 0,
        subjects: tally?.subjects ?? 0,
        variant: variant.key,
        weight: variant.weight,
      };
    });
  },
  returns: v.array(variantResult),
});
