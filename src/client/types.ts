/** Public TypeScript surface for the experiments client. */

/** A weighted variant — an opaque variant key and its relative selection weight. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface Variant {
  /**
   * The host's opaque variant key (e.g. `"control"`, `"treatment"`). At most 512
   * UTF-16 code units (JavaScript `string.length`) in a new or changed variant set.
   */
  key: string;
  /** Relative selection weight; the bucket width is `weight / sum(weights)`. */
  weight: number;
}

/** Experiment lifecycle status. `running` is the only status that enrolls subjects. */
export type ExperimentStatus = "draft" | "running" | "stopped";

/** Construction options for the {@link Experiments} client. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface ExperimentsOptions {
  /** Namespace applied when a call omits `scope`. Default `"global"`. */
  defaultScope?: string;
  /** Status applied by `define` when a call omits `status`. Default `"running"`. */
  defaultStatus?: ExperimentStatus;
}

/** Per-call overrides for {@link Experiments.define}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface DefineOptions {
  /**
   * Hash salt for deterministic assignment. Defaults to the experiment `key`. At
   * most 512 UTF-16 code units (JavaScript `string.length`) in a new or changed definition.
   * Fixed once any subject is assigned (changing it after enrollment throws
   * `EXPERIMENT_LOCKED`); to re-randomize, define a new experiment key.
   */
  salt?: string;
  /** Namespace for this experiment. Defaults to the client `defaultScope`. */
  scope?: string;
  /**
   * Lifecycle status written on every `define` call, create or update. Defaults
   * to the client `defaultStatus`, so omitting it on a re-define resets the
   * status (a `stopped` experiment starts running again with the default client).
   */
  status?: ExperimentStatus;
}

/** An experiment definition, as returned by {@link Experiments.getExperiment}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface ExperimentDefinition {
  /** Absolute ms timestamp the experiment was first defined. */
  createdAt: number;
  key: string;
  salt: string;
  scope: string;
  status: ExperimentStatus;
  variants: Variant[];
}

/** A subject's sticky assignment, as returned by {@link Experiments.getAssignment}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface Assignment {
  /** Absolute ms timestamp the assignment was first persisted. */
  assignedAt: number;
  variant: string;
}

/**
 * Outcome of {@link Experiments.assign}. `{ variant: null }` — the experiment is
 * absent or not `running`, so nothing is written. `{ variant, isNew }` — the enrolled variant,
 * with `isNew` true only on the call that first persisted the assignment.
 */
export type AssignOutcome =
  { isNew: boolean; variant: string } | { variant: null };

/**
 * Outcome of {@link Experiments.logExposure} and {@link Experiments.peek}: the
 * variant, or `null` when the experiment is absent or not `running`.
 */
export type ExposureOutcome = { variant: null | string };

/** A per-variant tally, as returned by {@link Experiments.results}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface VariantResult {
  /** Subjects assigned to this variant (the realized split, for SRM). */
  assigned: number;
  /** Total exposure events recorded for this variant. */
  exposures: number;
  /** Distinct subjects exposed to this variant (the funnel denominator). */
  subjects: number;
  /** The variant key. */
  variant: string;
  /** The configured weight from the current definition. */
  weight: number;
}
