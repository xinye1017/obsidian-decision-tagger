import type { TFile } from "obsidian";
import type { NoteEvaluationResult, TagDefinition } from "./jevClient";
import type { TagPlan } from "./tags";

/**
 * The batch pipeline, without any UI or model client of its own.
 *
 * Everything the engine needs to know about notes, models and writing is
 * injected as dependencies, so the orchestration — bounded read prefetch,
 * capped worker concurrency, cancellation, per-note failure collection and
 * sequential application of approved plans — can be exercised with fakes.
 * The modal wires the real plugin methods in and only renders callbacks.
 */
export interface BatchScanEntry {
	file: TFile;
	existing: string[];
	plan: TagPlan;
	probabilities: Map<string, number>;
	approved: boolean;
	status: "pending" | "applied" | "failed";
	error?: string;
}

/** What `buildPlan` derived from one note's evaluation results. */
export interface BuiltPlan {
	existing: string[];
	plan: TagPlan;
	probabilities: Map<string, number>;
}

/** What one applied plan actually wrote, as opposed to what it planned. */
export interface AppliedPlan {
	added: string[];
	removed: string[];
	modified: boolean;
}

export interface BatchEngineDeps<Prepared> {
	prepare(file: TFile): Promise<Prepared>;
	evaluate(prepared: Prepared, tags: TagDefinition[], signal: AbortSignal): Promise<NoteEvaluationResult[]>;
	buildPlan(file: TFile, results: NoteEvaluationResult[]): Promise<BuiltPlan>;
	apply(file: TFile, plan: TagPlan): Promise<AppliedPlan>;
	errorText(error: unknown): string;
}

export interface BatchProgress {
	processed: number;
	total: number;
	/** Paths currently being analysed, in the order work started on them. */
	activeFiles: string[];
	unchanged: number;
}

export interface BatchScanOptions {
	files: TFile[];
	tags: TagDefinition[];
	concurrency: number;
	signal?: AbortSignal;
	onEntry?(entry: BatchScanEntry): void;
	onFailure?(file: TFile, error: string): void;
	onProgress?(progress: BatchProgress): void;
}

export interface BatchScanSummary {
	aborted: boolean;
	processed: number;
	unchanged: number;
	failures: number;
}

export interface BatchApplyOptions {
	signal?: AbortSignal;
	onEntry?(entry: BatchScanEntry, written: AppliedPlan | undefined): void;
}

interface PreparedItem<Prepared> {
	file: TFile;
	prepared?: Prepared;
	error?: unknown;
	hasError: boolean;
}

/**
 * Errors are classified by the shape the model client already reports, so
 * the engine does not need to depend on it: a cancelled request just stops
 * the scan, and an error no key can recover from (bad configuration, an
 * exhausted pool, or an auth/quota HTTP status) stops it too instead of
 * failing every remaining note one by one.
 */
function errorCode(error: unknown): string {
	return (error as { code?: unknown } | null)?.code as string ?? "";
}

function isCancelled(error: unknown): boolean {
	return errorCode(error) === "cancelled";
}

function isFatal(error: unknown): boolean {
	const code = errorCode(error);
	if (code === "config" || code === "quota") return true;
	const status = (error as { status?: unknown } | null)?.status;
	return code === "http" && typeof status === "number" && [401, 402, 403, 404, 429].includes(status);
}

export class BatchEngine<Prepared = unknown> {
	constructor(private deps: BatchEngineDeps<Prepared>) {}

	/** Evaluates notes and reports proposed changes; nothing is written. */
	async scan(options: BatchScanOptions): Promise<BatchScanSummary> {
		const { files, tags, onEntry, onFailure, onProgress } = options;
		const concurrency = Math.max(1, Math.min(files.length || 1, options.concurrency || 1, 8));
		let processed = 0;
		let unchanged = 0;
		let failures = 0;
		if (!files.length) {
			return { aborted: !!options.signal?.aborted, processed, unchanged, failures };
		}

		// The engine owns its signal so a fatal error can stop the run without
		// aborting a controller the caller still reads for its own UI state.
		const controller = new AbortController();
		const external = options.signal;
		const linkAbort = () => controller.abort();
		if (external) {
			if (external.aborted) controller.abort();
			else external.addEventListener("abort", linkAbort, { once: true });
		}
		const signal = controller.signal;

		const activeFiles = new Set<string>();
		const report = () => onProgress?.({ processed, total: files.length, activeFiles: [...activeFiles], unchanged });

		const prepared: PreparedItem<Prepared>[] = [];
		const waiters = new Set<() => void>();
		const pendingTasks = new Set<Promise<void>>();
		let nextReadIndex = 0;
		let pendingReads = 0;
		let readingComplete = false;
		const notify = () => { for (const wake of [...waiters]) wake(); };
		const waitFor = (ready: () => boolean) => ready() ? Promise.resolve() : new Promise<void>(resolve => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				waiters.delete(wake);
				resolve();
			};
			const onAbort = () => finish();
			const wake = () => { if (ready()) finish(); };
			waiters.add(wake);
			signal.addEventListener("abort", onAbort, { once: true });
		});
		const prepareNext = async (): Promise<void> => {
			if (signal.aborted || readingComplete || nextReadIndex >= files.length) return;
			const file = files[nextReadIndex++];
			if (!file) return;
			pendingReads++;
			try {
				const value = await this.deps.prepare(file);
				if (signal.aborted) return;
				prepared.push({ file, prepared: value, hasError: false });
			} catch (error) {
				prepared.push({ file, error, hasError: true });
			} finally {
				pendingReads--;
			}
			notify();
		};
		const schedulePrefetch = () => {
			if (signal.aborted || readingComplete) return;
			while (prepared.length + pendingReads < concurrency * 2 && nextReadIndex < files.length) {
				const task = prepareNext();
				pendingTasks.add(task);
				void task.finally(() => pendingTasks.delete(task));
			}
			if (nextReadIndex >= files.length && pendingReads === 0) {
				readingComplete = true;
				notify();
			}
		};

		const runWorker = async () => {
			while (!signal.aborted) {
				await waitFor(() => signal.aborted || prepared.length > 0 || readingComplete);
				if (signal.aborted || (!prepared.length && readingComplete)) break;
				const item = prepared.shift();
				if (!item) continue;
				notify();
				schedulePrefetch();
				const { file } = item;

				activeFiles.add(file.path);
				report();
				let finished = false;
				try {
					if (item.hasError) throw item.error;
					const results = await this.deps.evaluate(item.prepared!, tags, signal);
					if (signal.aborted) break;
					const built = await this.deps.buildPlan(file, results);
					if (signal.aborted) break;
					finished = true;
					if (built.plan.add.length || built.plan.remove.length) {
						onEntry?.({
							file,
							existing: built.existing,
							plan: built.plan,
							probabilities: built.probabilities,
							approved: true,
							status: "pending",
						});
					} else {
						unchanged++;
					}
				} catch (error) {
					if (isCancelled(error)) break;
					failures++;
					finished = true;
					onFailure?.(file, this.deps.errorText(error));
					// Stop the scan when no key can serve the request any more.
					if (isFatal(error)) controller.abort();
				} finally {
					activeFiles.delete(file.path);
					if (finished) processed++;
					report();
				}
			}
		};

		try {
			schedulePrefetch();
			await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
			while (pendingTasks.size) await Promise.all([...pendingTasks]);
		} finally {
			if (external) external.removeEventListener("abort", linkAbort);
			waiters.clear();
		}
		return { aborted: signal.aborted, processed, unchanged, failures };
	}

	/** Applies the given entries in order, reporting each outcome; a failure never stops the rest. */
	async applyEntries(entries: BatchScanEntry[], options: BatchApplyOptions = {}): Promise<{ aborted: boolean }> {
		const { signal, onEntry } = options;
		for (const entry of entries) {
			if (signal?.aborted) break;
			try {
				const written = await this.deps.apply(entry.file, entry.plan);
				entry.status = "applied";
				entry.approved = false;
				entry.error = undefined;
				onEntry?.(entry, written);
			} catch (error) {
				entry.status = "failed";
				entry.error = this.deps.errorText(error);
				onEntry?.(entry, undefined);
			}
		}
		return { aborted: !!signal?.aborted };
	}
}
