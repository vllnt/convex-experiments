import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";

import {
  DEFAULT_DELETE_BATCH,
  DEFAULT_SCOPE,
  DEFAULT_STATUS,
} from "../shared.js";

import type {
  Assignment,
  AssignOutcome,
  DefineOptions,
  ExperimentDefinition,
  ExperimentsOptions,
  ExperimentStatus,
  ExposureOutcome,
  Variant,
  VariantResult,
} from "./types.js";

/**
 * The experiments component's function references, as exposed on the host via
 * `components.experiments`. All values are concrete (no opaque host data), so the
 * client is fully typed end to end — there is no generic to narrow.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface ExperimentsComponent {
  mutations: {
    assign: FunctionReference<
      "mutation",
      "internal",
      { key: string; scope: string; subjectRef: string },
      AssignOutcome
    >;
    define: FunctionReference<
      "mutation",
      "internal",
      {
        key: string;
        salt: string;
        scope: string;
        status: ExperimentStatus;
        variants: Variant[];
      },
      { created: boolean }
    >;
    deleteExperiment: FunctionReference<
      "mutation",
      "internal",
      { batch: number; key: string; scope: string },
      number
    >;
    forgetSubject: FunctionReference<
      "mutation",
      "internal",
      { key: string; scope: string; subjectRef: string },
      boolean
    >;
    logExposure: FunctionReference<
      "mutation",
      "internal",
      { key: string; scope: string; subjectRef: string },
      ExposureOutcome
    >;
    setStatus: FunctionReference<
      "mutation",
      "internal",
      { key: string; scope: string; status: ExperimentStatus },
      boolean
    >;
  };
  queries: {
    getAssignment: FunctionReference<
      "query",
      "internal",
      { key: string; scope: string; subjectRef: string },
      Assignment | null
    >;
    getExperiment: FunctionReference<
      "query",
      "internal",
      { key: string; scope: string },
      ExperimentDefinition | null
    >;
    listExperiments: FunctionReference<
      "query",
      "internal",
      { scope: string; status?: ExperimentStatus },
      ExperimentDefinition[]
    >;
    peek: FunctionReference<
      "query",
      "internal",
      { key: string; scope: string; subjectRef: string },
      ExposureOutcome
    >;
    results: FunctionReference<
      "query",
      "internal",
      { key: string; scope: string },
      VariantResult[]
    >;
  };
}

type RunQueryCtx = {
  runQuery<TQuery extends FunctionReference<"query", "internal">>(
    reference: TQuery,
    args: FunctionArgs<TQuery>,
  ): Promise<FunctionReturnType<TQuery>>;
};

type RunMutationCtx = {
  runMutation<TMutation extends FunctionReference<"mutation", "internal">>(
    reference: TMutation,
    args: FunctionArgs<TMutation>,
  ): Promise<FunctionReturnType<TMutation>>;
};

/**
 * Host-side client for the experiments component: define weighted experiments,
 * assign each `subjectRef` a sticky variant, log exposures and read per-variant
 * tallies. The host owns auth and passes opaque `subjectRef` and variant keys.
 * The component does no release control and stores no outcome metric.
 *
 * @see https://oss.vllnt.com/packages/convex-experiments
 * @example
 * ```ts
 * const experiments = new Experiments(components.experiments);
 * await experiments.define(ctx, "checkout_button", {
 *   variants: [
 *     { key: "control", weight: 1 },
 *     { key: "treatment", weight: 1 },
 *   ],
 * });
 * const { variant } = await experiments.logExposure(ctx, "checkout_button", userId);
 * if (variant === "treatment") renderNewButton();
 * // later: const tally = await experiments.results(ctx, "checkout_button");
 * ```
 */
export class Experiments {
  private readonly defaultScope: string;
  private readonly defaultStatus: ExperimentStatus;

  /**
   * Create a client for one mounted component.
   *
   * @param component - The mount's function references, e.g. `components.experiments`.
   * @param options - `defaultScope` (default `"global"`) and `defaultStatus` (default `"running"`).
   */
  constructor(
    private readonly component: ExperimentsComponent,
    options: ExperimentsOptions = {},
  ) {
    this.defaultScope = options.defaultScope ?? DEFAULT_SCOPE;
    this.defaultStatus = options.defaultStatus ?? DEFAULT_STATUS;
  }

  private scopeOf(scope: string | undefined): string {
    return scope ?? this.defaultScope;
  }

  /**
   * Create or update an experiment. `variants` are weighted (equal weights split
   * evenly). `salt` defaults to `key`; `status` to the client default (`running`).
   * Returns `{ created }` — `false` when an existing definition was updated. Status
   * transitions are always allowed; `variants`/`salt` are immutable once a subject
   * is assigned (throws `EXPERIMENT_LOCKED`). A new experiment needs `scope`, `key`
   * and `salt` of at most 512 UTF-16 code units (`INVALID_ARGUMENT`); a new or
   * changed variant set needs at most 100 variants (`INVALID_VARIANTS`, reason
   * `too_many`) with keys of at most 512 (`key_too_long`), and weights whose sum is
   * finite (`total_too_large`). Throws `EXPERIMENT_DELETING` while a multi-pass
   * `deleteExperiment` for the key is still running.
   */
  define(
    ctx: RunMutationCtx,
    key: string,
    options: DefineOptions & { variants: Variant[] },
  ): Promise<{ created: boolean }> {
    return ctx.runMutation(this.component.mutations.define, {
      key,
      salt: options.salt ?? key,
      scope: this.scopeOf(options.scope),
      status: options.status ?? this.defaultStatus,
      variants: options.variants,
    });
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- published TSDoc ships in the .d.ts; keep main's wording
  /** Move an experiment to a new lifecycle status. Returns `false` if it is absent. */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  setStatus(
    ctx: RunMutationCtx,
    key: string,
    status: ExperimentStatus,
    scope?: string,
  ): Promise<boolean> {
    return ctx.runMutation(this.component.mutations.setStatus, {
      key,
      scope: this.scopeOf(scope),
      status,
    });
  }

  /**
   * Enroll a subject and return the sticky variant. `{ variant: null }` when the
   * experiment is absent or not running; otherwise `{ variant, isNew }`, `isNew`
   * true only on the first persisting call. Throws `INVALID_ARGUMENT` for a new
   * subject whose `subjectRef` is over 512 UTF-16 code units; a stored one replays.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  assign(
    ctx: RunMutationCtx,
    key: string,
    subjectRef: string,
    scope?: string,
  ): Promise<AssignOutcome> {
    return ctx.runMutation(this.component.mutations.assign, {
      key,
      scope: this.scopeOf(scope),
      subjectRef,
    });
  }

  /**
   * Record an exposure (enrolling the subject if needed) and return their variant,
   * or `null` when the experiment is absent or not `running`. Repeated exposures
   * for one subject share one row; every call adds 1 to the variant's `exposures`.
   * Throws `INVALID_ARGUMENT` when enrolling a new subject whose `subjectRef` is
   * over 512 UTF-16 code units; a subject stored with a longer one still logs.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  logExposure(
    ctx: RunMutationCtx,
    key: string,
    subjectRef: string,
    scope?: string,
  ): Promise<ExposureOutcome> {
    return ctx.runMutation(this.component.mutations.logExposure, {
      key,
      scope: this.scopeOf(scope),
      subjectRef,
    });
  }

  /** The experiment definition, or `null` if none exists. */
  getExperiment(
    ctx: RunQueryCtx,
    key: string,
    scope?: string,
  ): Promise<ExperimentDefinition | null> {
    return ctx.runQuery(this.component.queries.getExperiment, {
      key,
      scope: this.scopeOf(scope),
    });
  }

  /** A subject's sticky assignment, or `null` if not enrolled. */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  getAssignment(
    ctx: RunQueryCtx,
    key: string,
    subjectRef: string,
    scope?: string,
  ): Promise<Assignment | null> {
    return ctx.runQuery(this.component.queries.getAssignment, {
      key,
      scope: this.scopeOf(scope),
      subjectRef,
    });
  }

  /**
   * Read-only deterministic variant for a subject — the sticky variant **without
   * persisting**. Returns the stored assignment if present, else the deterministic
   * pick; `null` when the experiment is absent or not `running`. Use for SSR / a
   * flicker-free first paint, then call `logExposure` to enroll + tally.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  peek(
    ctx: RunQueryCtx,
    key: string,
    subjectRef: string,
    scope?: string,
  ): Promise<ExposureOutcome> {
    return ctx.runQuery(this.component.queries.peek, {
      key,
      scope: this.scopeOf(scope),
      subjectRef,
    });
  }

  /** Every experiment in a scope, optionally filtered by `status`, in creation order. */
  listExperiments(
    ctx: RunQueryCtx,
    options: { scope?: string; status?: ExperimentStatus } = {},
  ): Promise<ExperimentDefinition[]> {
    return ctx.runQuery(this.component.queries.listExperiments, {
      scope: this.scopeOf(options.scope),
      ...(options.status === undefined ? {} : { status: options.status }),
    });
  }

  /**
   * Per-variant tallies — `assigned`, distinct `subjects` exposed, total
   * `exposures`, and the configured `weight` (for sample-ratio-mismatch). Reads
   * O(variants), not the exposure table.
   */
  results(
    ctx: RunQueryCtx,
    key: string,
    scope?: string,
  ): Promise<VariantResult[]> {
    return ctx.runQuery(this.component.queries.results, {
      key,
      scope: this.scopeOf(scope),
    });
  }

  /**
   * Erase a subject's assignment + exposure in one experiment (GDPR right-to-
   * erasure), decrementing tallies. Returns `true` if anything was deleted. Loop
   * over `listExperiments` to erase a subject across a whole scope.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  forgetSubject(
    ctx: RunMutationCtx,
    key: string,
    subjectRef: string,
    scope?: string,
  ): Promise<boolean> {
    return ctx.runMutation(this.component.mutations.forgetSubject, {
      key,
      scope: this.scopeOf(scope),
      subjectRef,
    });
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- published TSDoc ships in the .d.ts; keep main's wording
  /**
   * Delete an experiment and all of its data (definition, assignments, exposures,
   * tallies). Bounded + self-rescheduling; returns the rows removed by this first
   * pass (the definition row is not counted). While passes are left, `define`
   * for the key throws `EXPERIMENT_DELETING`.
   * Idempotent and safe on an absent experiment.
   */
  deleteExperiment(
    ctx: RunMutationCtx,
    key: string,
    options: { batch?: number; scope?: string } = {},
  ): Promise<number> {
    return ctx.runMutation(this.component.mutations.deleteExperiment, {
      batch: options.batch ?? DEFAULT_DELETE_BATCH,
      key,
      scope: this.scopeOf(options.scope),
    });
  }
}

export type {
  Assignment,
  AssignOutcome,
  DefineOptions,
  ExperimentDefinition,
  ExperimentsOptions,
  ExperimentStatus,
  ExposureOutcome,
  Variant,
  VariantResult,
} from "./types.js";
