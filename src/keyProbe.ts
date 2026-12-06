import { ModelClient, ModelError, ModelProfile } from "./modelClient";
import { classifyStatus, KeyPool } from "./keyPool";

/**
 * Probes every key in the pool with the built-in detection question and records
 * the outcome, so the settings screen can show how many accounts are usable,
 * what share of the pool that is, and how fast they answer.
 *
 * Probing is bounded rather than serial: eight keys probed one after another
 * cost eight round trips, and a provider that rate limits on concurrency is
 * already guarded by the per-key cooldown the pool records. Two probes at a
 * time keeps a large pool responsive without firing a burst.
 *
 * Returns the model that answered, or an empty string when no key responded.
 */
const PROBE_CONCURRENCY = 2;

export async function probeKeys(profile: ModelProfile, pool: KeyPool, signal?: AbortSignal): Promise<string> {
	const answered: string[] = [];
	let next = 0;
	const worker = async () => {
		while (next < pool.keys.length && !signal?.aborted) {
			const key = pool.keys[next++];
			if (!key) continue;
			// A single key pool keeps a failing probe from rotating onto its neighbours.
			const started = Date.now();
			try {
				const detected = await new ModelClient(profile, new KeyPool([key])).detect(signal);
				pool.record(key, "healthy", Date.now() - started, 200);
				answered.push(detected.model);
			} catch (error) {
				const failure = error instanceof ModelError ? error : new ModelError("network");
				const status = failure.code === "http" ? classifyStatus(failure.status) : "unknown";
				pool.record(key, status, Date.now() - started, failure.status);
				if (failure.code === "cancelled") break;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, pool.keys.length) }, () => worker()));
	return answered.find(Boolean) ?? "";
}
