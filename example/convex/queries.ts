import { v } from "convex/values";

import { query } from "./_generated/server";
import { experiments, scoped } from "./clients";
import {
  assignmentProjection,
  experimentDefinition,
  experimentList,
  exposureResult,
  statusArgument,
  variantResults,
} from "./validators";

export const getExperiment = query({
  args: { key: v.string(), scope: v.optional(v.string()) },
  handler: (ctx, a) => experiments.getExperiment(ctx, a.key, a.scope),
  returns: experimentDefinition,
});

export const getAssignment = query({
  args: {
    key: v.string(),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    experiments.getAssignment(ctx, a.key, a.subjectRef, a.scope),
  returns: assignmentProjection,
});

export const results = query({
  args: { key: v.string(), scope: v.optional(v.string()) },
  handler: (ctx, a) => experiments.results(ctx, a.key, a.scope),
  returns: variantResults,
});

export const peek = query({
  args: {
    key: v.string(),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) => experiments.peek(ctx, a.key, a.subjectRef, a.scope),
  returns: exposureResult,
});

/** Full-options listExperiments — exercises explicit scope + status filter. */
export const listExperiments = query({
  args: { scope: v.optional(v.string()), status: v.optional(statusArgument) },
  handler: (ctx, a) =>
    experiments.listExperiments(ctx, {
      ...(a.scope === undefined ? {} : { scope: a.scope }),
      ...(a.status === undefined ? {} : { status: a.status }),
    }),
  returns: experimentList,
});

/** Minimal listExperiments — omits scope + status to exercise client defaults. */
export const listExperimentsDefaults = query({
  args: {},
  handler: (ctx) => experiments.listExperiments(ctx),
  returns: experimentList,
});

export const getExperimentScoped = query({
  args: { key: v.string() },
  handler: (ctx, a) => scoped.getExperiment(ctx, a.key),
  returns: experimentDefinition,
});

export const getAssignmentScoped = query({
  args: { key: v.string(), subjectRef: v.string() },
  handler: (ctx, a) => scoped.getAssignment(ctx, a.key, a.subjectRef),
  returns: assignmentProjection,
});

export const resultsScoped = query({
  args: { key: v.string() },
  handler: (ctx, a) => scoped.results(ctx, a.key),
  returns: variantResults,
});

export const conversionCount = query({
  args: { variant: v.string() },
  handler: async (ctx, a) => {
    const rows = await ctx.db
      .query("conversions")
      .withIndex("by_variant", (q) => q.eq("variant", a.variant))
      .collect();
    return rows.length;
  },
  returns: v.number(),
});
