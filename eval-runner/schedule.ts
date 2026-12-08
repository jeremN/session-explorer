// The scheduler of a campaign: at most `concurrency` jobs at once, one shared budget, retries of transient failures,
// and an AbortSignal for Ctrl-C. It knows nothing about runs: a job is a function that reports its cost.
// Effect spike: Effect runs the pool, the waits and the cleanup of the reservation. The abort stays a plain
// AbortSignal given to the job, so an interrupted job still reports its cost: no fiber is interrupted.
import { Effect } from 'effect';

// `transient`: the attempt failed for a reason that a new attempt can fix. `interrupted`: the signal stopped the attempt.
export type Attempt = { costUsd: number; transient?: boolean; interrupted?: boolean };
// `estimateUsd` is read at each start. It gives the cost that the job reserves while it runs.
export type Job = { id: string; estimateUsd: () => number; run: (signal: AbortSignal, attempt: number) => Promise<Attempt> };
// `budget`: the job never started, or a retry never started, because the budget would pass.
// `interrupted`: the signal stopped the job, or the job never started because the signal came first.
export type JobRecord = { id: string; status: 'done' | 'budget' | 'interrupted'; costUsd: number; attempts: number };
export type ScheduleOptions = { concurrency: number; budgetUsd: number; retries: number; backoffMs: number; signal?: AbortSignal; onDone?: (record: JobRecord, index: number) => void };


// Wakes after `ms`, or at once when the signal aborts.
const sleep = (ms: number, signal: AbortSignal) =>
	Effect.callback<void>((resume) => {
		const timer = setTimeout(() => resume(Effect.void), ms);
		const wake = () => (clearTimeout(timer), resume(Effect.void));
		signal.addEventListener('abort', wake, { once: true });
		return Effect.sync(() => (clearTimeout(timer), signal.removeEventListener('abort', wake)));
	});

export const scheduleEffect = (jobs: Job[], { concurrency, budgetUsd, retries, backoffMs, signal = new AbortController().signal, onDone }: ScheduleOptions): Effect.Effect<JobRecord[]> =>
	Effect.gen(function* () {
		const records: JobRecord[] = jobs.map((job) => ({ id: job.id, status: 'interrupted', costUsd: 0, attempts: 0 }));
		let spent = 0;
		let reserved = 0;
		// Once one start does not fit, no later start does: the campaign stops spending and the samples stay balanced.
		let overBudget = false;

		const attemptOf = (job: Job, record: JobRecord, estimate: number) =>
			Effect.promise(() => job.run(signal, record.attempts).catch((): Attempt => ({ costUsd: 0 }))).pipe(Effect.ensuring(Effect.sync(() => (reserved -= estimate))));

		const runOne = (index: number) =>
			Effect.gen(function* () {
				const job = jobs[index];
				const record = records[index];
				while (!signal.aborted) {
					const estimate = job.estimateUsd();
					// Each attempt reserves its estimate, so parallel jobs cannot overrun the budget together.
					if (overBudget || spent + reserved + estimate > budgetUsd) {
						overBudget = true;
						// A job that failed once keeps its result. Only a job with no attempt stops on the budget.
						record.status = record.attempts === 0 ? 'budget' : 'done';
						return;
					}
					reserved += estimate;
					record.attempts += 1;
					const attempt = yield* attemptOf(job, record, estimate);
					spent += attempt.costUsd;
					record.costUsd += attempt.costUsd;
					if (attempt.interrupted) return void (record.status = 'interrupted');
					record.status = 'done';
					if (!attempt.transient || record.attempts > retries) return;
					yield* sleep(backoffMs * 2 ** (record.attempts - 1), signal);
					// The abort came during the wait: the job stops before a new attempt.
					if (signal.aborted) return void (record.status = 'interrupted');
				}
			});

		// A job that the abort finds in the queue never starts, and onDone does not see it.
		yield* Effect.forEach(
			jobs,
			(_, index) => (signal.aborted ? Effect.void : runOne(index).pipe(Effect.tap(() => Effect.sync(() => onDone?.(records[index], index))))),
			{ concurrency: Math.max(1, Math.min(concurrency, jobs.length)), discard: true }
		);
		return records;
	});

export const schedule = (jobs: Job[], options: ScheduleOptions): Promise<JobRecord[]> => Effect.runPromise(scheduleEffect(jobs, options));
