// A job queue with a concurrency limit. A job is an async function. A failed job runs again, up to `retries` times, with
// a delay that doubles.

export function createQueue({ concurrency = 2, retries = 2, delayMs = 100, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
	const waiting = [];
	let running = 0;

	async function attempt(job) {
		for (let tried = 0; ; tried++) {
			try {
				return await job();
			} catch (error) {
				if (tried >= retries) throw error;
				await sleep(delayMs * 2 ** tried);
			}
		}
	}

	function next() {
		if (running >= concurrency || !waiting.length) return;
		const { job, resolve, reject } = waiting.shift();
		running++;
		attempt(job)
			.then(resolve, reject)
			.finally(() => {
				running--;
				next();
			});
	}

	return {
		push(job) {
			return new Promise((resolve, reject) => {
				waiting.push({ job, resolve, reject });
				next();
			});
		},
		get running() {
			return running;
		},
		get waiting() {
			return waiting.length;
		}
	};
}

// Runs the jobs with the queue and gives their results in the order of the jobs, whatever order they end in.
export async function runAll(queue, jobs) {
	return Promise.all(jobs.map((job) => queue.push(job)));
}
