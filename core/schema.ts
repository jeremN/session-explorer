// The version strings of the JSON files that the tools write for other programs: the viewer, a script, another tool.
// Rules for a format:
// - Add a field when you need one. Never remove or rename a field of a published version.
// - For a change that breaks a reader, add a new constant (v2). Keep the reader of the old version, and write the change in the README.
// The cache keys (eval-runner/cache.ts, eval-runner/grade.ts) have their own version strings: they are private.

// The output of `--json` and of session-explorer/out/index.json: context-tracer, hook-heartbeat, session-explorer.
export const HARNESS = 'harness/v1';
// eval.json of an eval and the index of the evals.
export const EVAL = 'eval-runner/v1';
// campaign.json of a campaign.
export const CAMPAIGN = 'eval-runner/campaign/v1';
// The index of the campaigns.
export const CAMPAIGNS = 'eval-runner/campaigns/v1';
// calibration.json of a grader calibration (eval-runner/calibrate.ts).
export const CALIBRATION = 'eval-runner/calibration/v1';
// labels.json of an eval: the labels that a person gives to the grader output (core/labels.ts).
export const LABELS = 'eval-runner/labels/v1';
// label-queue.json of an eval or a campaign: the runs that a person labels, in order (eval-runner/agreement.ts --pick).
export const LABEL_QUEUE = 'eval-runner/label-queue/v1';
// manifest.json of the log archive: the size and the change time of each archived file (log-archive/archive.ts).
export const ARCHIVE_MANIFEST = 'log-archive/manifest/v1';

export type HarnessTool = 'context-tracer' | 'hook-heartbeat' | 'session-explorer';

// The first fields of a harness/v1 file, in this order. Each tool adds its own fields after them.
export const harnessHead = (tool: HarnessTool, generatedAt: string, days: number) => ({ schema: HARNESS, tool, generatedAt, days });
