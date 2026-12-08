import { App, Modal, Notice, TFile, type EventRef } from "obsidian";
import type JevTaggerPlugin from "./main";
import { t, TranslationKey } from "./i18n";
import { isEligible, ModelError, validateProfile } from "./modelClient";
import { ProgressView } from "./progressView";
import { ScopePicker } from "./scopePicker";
import { planTagChanges, tagKey, type TagPlan } from "./tags";

/** Hidden paths and templates are never scanned, whatever the scope is. */
export function isScannablePath(path: string): boolean {
	return !path.startsWith(".") && !path.includes("/.") && !path.includes("\\.") && !/templates|模板/i.test(path);
}

export function inBatchScope(path: string, folder: string): boolean {
	if (folder && !path.startsWith(`${folder}/`)) return false;
	return isScannablePath(path);
}

/** Notes per folder, so the scope picker can show what each choice would scan. */
export function countNotesByFolder(paths: string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const path of paths) {
		if (!isScannablePath(path)) continue;
		const segments = path.split("/");
		let folder = "";
		for (let depth = 0; depth < segments.length - 1; depth++) {
			folder = depth ? `${folder}/${segments[depth]}` : segments[depth];
			counts.set(folder, (counts.get(folder) ?? 0) + 1);
		}
	}
	return counts;
}

interface BatchScanEntry {
	file: TFile;
	plan: TagPlan;
	probabilities: Map<string, number>;
}

interface PreparedNote {
	file: TFile;
	state?: Record<string, unknown>;
	error?: unknown;
}

export class BatchTagModal extends Modal {
	private running = false;
	private closed = false;
	private controller?: AbortController;
	private folder = "";
	private scanned: BatchScanEntry[] = [];
	private processed = 0;
	private modified = 0;
	private added = 0;
	private removed = 0;
	private failed = 0;
	private unchanged = 0;
	private total = 0;
	private applying = false;
	private applyProcessed = 0;
	private applyTotal = 0;
	private background = false;
	private reopenCompleted = false;
	private isOpen = false;
	private logEntries: { text: string; state: string }[] = [];
	private selectedTags = new Set<string>();
	private knownTags = new Set<string>();
	private selectionInitialized = false;
	private progress: ProgressView;
	private metrics: HTMLElement[];
	private metricLabels: HTMLElement[] = [];
	private thresholdLabel: HTMLElement;
	private currentFile: HTMLElement;
	private log: HTMLElement;
	private start: HTMLButtonElement;
	private stop: HTMLButtonElement;
	private applyBtn!: HTMLButtonElement;
	private backgroundBtn!: HTMLButtonElement;
	private tagSelectionEl!: HTMLElement;
	private selectionSummaryEl?: HTMLElement;
	private picker: ScopePicker;
	private resultsSection: HTMLElement;
	private logDetails: HTMLDetailsElement;
	private counts = new Map<string, number>();
	private countsStale = true;
	private refreshQueued = false;
	constructor(app: App, private plugin: JevTaggerPlugin) { super(app); }
	private invalidateCounts = () => { this.countsStale = true; };
	private countEvents: EventRef[] = [];
	private tr(key: TranslationKey, params?: Record<string, string | number>) { return t(this.plugin.settings.language, key, params); }
	private files(): TFile[] { return this.app.vault.getMarkdownFiles().filter(file => inBatchScope(file.path, this.folder)); }
	private countIn = (path: string): number => (path ? this.counts.get(path) ?? 0 : this.files().length);
	private classifiedCount(): number { return Math.max(0, this.processed - this.failed); }
	private appliedCount(): number { return Math.max(0, this.applyProcessed - this.failed); }

	onOpen() {
		this.closed = false;
		this.isOpen = true;
		this.countsStale = true;
		this.modalEl.addClass("jev-modal-shell");
		this.contentEl.addClass("jev-batch-modal");
		const header = this.contentEl.createDiv({ cls: "jev-tagger-header jev-batch-header" });
		header.createEl("h2", { text: this.tr("batch.title") });
		this.thresholdLabel = header.createDiv({ cls: "jev-model-label" });
		this.updateThresholdLabel();
		this.refreshFolderCounts();
		this.picker = new ScopePicker(
			this.app,
			this.contentEl,
			() => this.plugin.settings.language,
			path => { this.folder = path; this.ready(); },
			path => this.countIn(path),
		);
		this.tagSelectionEl = this.contentEl.createDiv({ cls: "jev-batch-tag-selection" });
		this.progress = new ProgressView(this.contentEl, this.plugin.settings.language);
		this.progress.el.addClass("is-hidden");
		this.currentFile = this.contentEl.createDiv({ cls: "jev-batch-current-file" });
		this.resultsSection = this.contentEl.createDiv({ cls: "jev-batch-results is-hidden" });
		const stats = this.resultsSection.createDiv({ cls: "jev-batch-stats" });
		// Three numbers: tags awaiting application, notes involved, and failures.
		// The labels switch to applied counts after the user applies the scan.
		this.metrics = [];
		this.metricLabels = [];
		for (const key of ["batch.statPendingTags", "batch.statNotes", "batch.statFailed"] as const) {
			const metric = stats.createDiv({ cls: "jev-stat-card" });
			const value = metric.createDiv({ cls: "jev-stat-num", text: "0" });
			const label = metric.createDiv({ cls: "jev-stat-label", text: this.tr(key) });
			this.metrics.push(value);
			this.metricLabels.push(label);
		}
		// The log stays folded until the first result arrives, so an unstarted run
		// does not show a 150px empty box under the controls.
		this.logDetails = this.resultsSection.createEl("details", { cls: "jev-batch-log-details" });
		this.logDetails.createEl("summary", { text: this.tr("batch.logHeader"), cls: "jev-log-heading" });
		this.log = this.logDetails.createDiv({ cls: "jev-batch-log", attr: { "aria-label": this.tr("batch.logHeader"), tabindex: "0" } });
		const footer = this.contentEl.createDiv({ cls: "jev-actions-footer" });
		this.backgroundBtn = footer.createEl("button", { cls: "jev-batch-background", text: this.tr("batch.backgroundButton") });
		this.backgroundBtn.onclick = () => this.startBackgroundScan();
		this.stop = footer.createEl("button", { text: this.tr("batch.close") });
		this.stop.onclick = () => { if (this.running) this.cancel(); else this.close(); };
		this.start = footer.createEl("button", { cls: "mod-cta", text: this.tr("batch.startButton") });
		this.start.onclick = () => void this.scan();
		this.applyBtn = footer.createEl("button", { cls: "mod-cta is-hidden", text: this.tr("batch.applyButton", { count: 0 }) });
		this.applyBtn.onclick = () => void this.applyScanned();
		if (this.running) {
			this.background = false;
			this.restoreRunningState();
		} else if (this.reopenCompleted) {
			this.reopenCompleted = false;
			this.showScannedResults();
		} else {
			this.ready();
		}
	}

	public isOpenPanel(): boolean {
		return this.isOpen;
	}

	private syncTagSelection() {
		const names = this.plugin.settings.tags.map(tag => tagKey(tag.name));
		const present = new Set(names);
		if (!this.selectionInitialized) {
			this.selectedTags = new Set(names);
			this.knownTags = present;
			this.selectionInitialized = true;
			return;
		}
		for (const key of [...this.selectedTags]) {
			if (!present.has(key)) this.selectedTags.delete(key);
		}
		for (const key of names) {
			if (!this.knownTags.has(key)) this.selectedTags.add(key);
		}
		this.knownTags = present;
	}

	private selectedTagDefinitions() {
		return this.plugin.settings.tags.filter(tag => this.selectedTags.has(tagKey(tag.name)));
	}

	private canStart(): boolean {
		return this.total > 0 && this.selectedTagDefinitions().length > 0;
	}

	private updateSelectionSummary() {
		const total = this.plugin.settings.tags.length;
		const selected = this.selectedTagDefinitions().length;
		this.selectionSummaryEl?.setText(this.tr("batch.tagSelectionCount", { selected, total }));
		this.start.disabled = !this.canStart();
	}

	private renderTagSelection() {
		this.tagSelectionEl.empty();
		const tags = this.plugin.settings.tags;
		const header = this.tagSelectionEl.createDiv({ cls: "jev-batch-tag-header" });
		header.createDiv({ cls: "jev-batch-tag-title", text: this.tr("batch.tagSelectionTitle") });
		this.selectionSummaryEl = header.createDiv({ cls: "jev-batch-tag-summary" });
		const actions = header.createDiv({ cls: "jev-batch-tag-actions" });
		const selectAll = actions.createEl("button", { text: this.tr("batch.selectAllTags") });
		selectAll.onclick = () => {
			this.selectedTags = new Set(tags.map(tag => tagKey(tag.name)));
			this.renderTagSelection();
		};
		const selectNone = actions.createEl("button", { text: this.tr("batch.deselectAllTags") });
		selectNone.onclick = () => {
			this.selectedTags.clear();
			this.renderTagSelection();
		};
		if (!tags.length) {
			this.tagSelectionEl.createDiv({ cls: "jev-batch-tag-empty", text: this.tr("batch.noTags") });
		} else {
			const list = this.tagSelectionEl.createDiv({ cls: "jev-batch-tag-list" });
			for (const tag of tags) {
				const key = tagKey(tag.name);
				const option = list.createEl("label", { cls: "jev-batch-tag-option" });
				const checkbox = option.createEl("input", { attr: { type: "checkbox" } });
				checkbox.checked = this.selectedTags.has(key);
				checkbox.onchange = () => {
					if (checkbox.checked) this.selectedTags.add(key);
					else this.selectedTags.delete(key);
					this.updateSelectionSummary();
				};
				option.createSpan({ cls: "jev-batch-tag-name", text: `#${tag.name}` });
			}
		}
		this.updateSelectionSummary();
	}

	private restoreRunningState() {
		this.picker.setPath(this.folder);
		this.picker.setDisabled(true);
		this.progress.el.removeClass("is-hidden");
		this.resultsSection.removeClass("is-hidden");
		this.logDetails.open = true;
		this.tagSelectionEl?.addClass("is-hidden");
		this.setStatLabels(false);
		this.start.disabled = true;
		this.start.setText(this.tr("batch.scanningButton"));
		this.start.removeClass("mod-cta");
		this.applyBtn.addClass("is-hidden");
		this.backgroundBtn.removeClass("is-hidden");
		this.stop.setText(this.tr("batch.stopScanButton"));
		this.stop.disabled = false;
		this.progress.update(this.processed, this.total);
		this.progress.status.setText(this.tr("batch.scanningStatus", { processed: this.classifiedCount(), total: this.total }));
		this.currentFile.setText("");
		this.currentFile.removeClass?.("is-summary");
		this.renderLog();
		this.refresh();
	}

	private updateThresholdLabel() {
		this.thresholdLabel.setText(this.tr("batch.thresholdLabel", {
			threshold: Math.round(this.plugin.settings.confidenceThreshold * 100),
		}));
	}

	private setStatLabels(applied: boolean) {
		const keys: TranslationKey[] = applied
			? ["batch.statAppliedTags", "batch.statNotes", "batch.statApplyFailed"]
			: ["batch.statPendingTags", "batch.statNotes", "batch.statFailed"];
		this.metricLabels.forEach((label, index) => label.setText(this.tr(keys[index])));
	}

	/** Returns the panel to its pre-scan state; a scan or apply starts from here. */
	private ready() {
		this.refreshFolderCounts();
		this.total = this.files().length;
		this.processed = this.modified = this.added = this.removed = this.failed = this.unchanged = 0;
		this.scanned = [];
		this.applying = false;
		this.applyProcessed = this.applyTotal = 0;
		this.setStatLabels(false);
		this.syncTagSelection();
		this.tagSelectionEl?.removeClass("is-hidden");
		if (this.tagSelectionEl) this.renderTagSelection();
		this.refresh();
		this.currentFile.setText("");
		this.currentFile.removeClass?.("is-summary");
		this.progress.el.addClass("is-hidden");
		this.progress.status.setText(this.tr("batch.readyCount", { count: this.total }));
		this.resultsSection.addClass("is-hidden");
		this.logEntries = [];
		this.log.empty();
		this.addLog(this.tr("batch.startHint"));
		this.applyBtn?.addClass("is-hidden");
		this.applyBtn?.removeAttribute("disabled");
		this.backgroundBtn?.addClass("is-hidden");
		this.backgroundBtn?.removeAttribute("disabled");
		this.start.setText(this.tr("batch.startButton"));
		this.start.addClass("mod-cta");
		this.start.disabled = !this.canStart();
		this.stop.setText(this.tr("batch.close"));
		this.stop.disabled = false;
		this.picker.setDisabled(false);
	}

	private refreshFolderCounts() {
		if (!this.countsStale) return;
		this.counts = countNotesByFolder(this.app.vault.getMarkdownFiles().map(file => file.path));
		this.countsStale = false;
	}

	private showScannedResults() {
		this.picker.setPath(this.folder);
		this.progress.el.removeClass("is-hidden");
		this.resultsSection.removeClass("is-hidden");
		this.logDetails.open = true;
		this.tagSelectionEl?.addClass("is-hidden");
		this.setStatLabels(false);
		this.progress.update(this.processed, this.total);
		this.progress.status.setText(this.tr("batch.scanComplete", { processed: this.classifiedCount(), total: this.total }));
		this.currentFile.setText("");
		this.currentFile.removeClass?.("is-summary");
		const hasChanges = this.scanned.length > 0;
		this.applyBtn.toggleClass("is-hidden", !hasChanges);
		this.applyBtn.disabled = !hasChanges;
		this.applyBtn.setText(this.tr("batch.applyButton", { count: this.scanned.length }));
		this.start.setText(this.tr("batch.rescanButton"));
		this.start.toggleClass("mod-cta", !hasChanges);
		this.start.disabled = false;
		this.stop.setText(this.tr("batch.close"));
		this.stop.disabled = false;
		this.backgroundBtn.addClass("is-hidden");
		this.backgroundBtn.removeAttribute("disabled");
		this.renderLog();
		this.addLog(this.tr("batch.backgroundReopened", { processed: this.classifiedCount(), total: this.total, added: this.added }));
		this.refresh();
	}

	private startBackgroundScan() {
		if (!this.running || this.applying || this.closed) return;
		this.background = true;
		this.close();
	}

	private addLog(text: string, state = "neutral") {
		this.logEntries.push({ text, state });
		if (this.logEntries.length > 100) this.logEntries.shift();
		if (this.closed) return;
		const atBottom = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40;
		this.log.createDiv({ cls: `jev-log-item is-${state}`, text });
		while (this.log.children.length > 100) this.log.firstElementChild?.remove();
		if (atBottom) this.log.scrollTop = this.log.scrollHeight;
	}

	private renderLog() {
		this.log.empty();
		for (const entry of this.logEntries) {
			this.log.createDiv({ cls: `jev-log-item is-${entry.state}`, text: entry.text });
		}
		this.log.scrollTop = this.log.scrollHeight;
	}

	private refresh() {
		if (this.closed) return;
		[this.added, this.modified, this.failed].forEach((value, index) => this.metrics[index].setText(String(value)));
		if (this.applying) {
			this.progress.update(this.applyProcessed, this.applyTotal);
			this.progress.status.setText(this.tr("batch.applyingStatus", { processed: this.appliedCount(), total: this.applyTotal }));
		} else {
			this.progress.update(this.processed, this.total);
			if (this.running) this.progress.status.setText(this.tr("batch.scanningStatus", { processed: this.classifiedCount(), total: this.total }));
		}
	}

	/**
	 * Coalesces the refreshes a burst of finished workers would otherwise each
	 * trigger into one paint, so a parallel run repaints per frame instead of
	 * per note.
	 */
	private scheduleRefresh() {
		if (this.closed || this.refreshQueued) return;
		this.refreshQueued = true;
		const paint = () => { this.refreshQueued = false; this.refresh(); };
		if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(paint);
		else window.setTimeout(paint, 0);
	}

	registerCountInvalidation() {
		if (this.countEvents.length) return;
		this.countEvents = [
			this.app.vault.on("create", this.invalidateCounts),
			this.app.vault.on("delete", this.invalidateCounts),
			this.app.vault.on("rename", this.invalidateCounts),
		];
	}

	private cancel() {
		this.controller?.abort();
		this.stop.disabled = true;
		this.progress.status.setText(this.tr(this.applying ? "batch.stoppingApply" : "batch.stoppingScan"));
	}

	/** Evaluates notes and keeps the proposed changes in memory; nothing is written. */
	private async scan() {
		if (this.running) return;
		if (this.plugin.batchRunning) {
			this.progress.el.removeClass("is-hidden");
			this.progress.status.setText(this.tr("batch.busy"));
			return;
		}
		this.syncTagSelection();
		const selectedTags = this.selectedTagDefinitions();
		if (!selectedTags.length) {
			this.progress.el.removeClass("is-hidden");
			this.progress.status.setText(this.tr("batch.noTags"));
			return;
		}
		let session: ReturnType<JevTaggerPlugin["createEvaluationSession"]>;
		try {
			session = this.plugin.createEvaluationSession(selectedTags);
			validateProfile(session.client.profile);
		} catch (error) {
			this.progress.el.removeClass("is-hidden");
			this.progress.status.setText(this.plugin.errorText(error));
			return;
		}
		const files = this.files();
		if (!files.length) { this.ready(); return; }
		const availableKeys = session.client.pool ? session.client.pool.available().length : 1;
		const concurrency = Math.max(1, Math.min(availableKeys, files.length, 8));
		this.ready(); this.updateThresholdLabel();
		this.progress.el.removeClass("is-hidden");
		this.resultsSection.removeClass("is-hidden");
		this.tagSelectionEl?.addClass("is-hidden");
		// A scan has begun, so the log is worth showing; the user can still fold it.
		this.logDetails.open = true;
		this.running = this.plugin.batchRunning = true;
		this.controller = this.plugin.createController();
		const signal = this.controller.signal;
		this.start.disabled = true;
		this.start.setText(this.tr("batch.scanningButton"));
		this.start.removeClass("mod-cta");
		this.applyBtn.addClass("is-hidden");
		this.backgroundBtn.removeClass("is-hidden");
		this.tagSelectionEl?.addClass("is-hidden");
		this.picker.setDisabled(true);
		this.stop.setText(this.tr("batch.stopScanButton"));
		this.stop.disabled = false;
		this.progress.status.setText(this.tr("batch.scanningStatus", { processed: 0, total: files.length }));
		const scopeName = this.folder || (this.app.vault.getName ? this.app.vault.getName() : "Vault");
		this.addLog(concurrency > 1
			? this.tr("batch.logStartParallel", { scope: scopeName, total: files.length, concurrency })
			: this.tr("batch.logStart", { scope: scopeName, total: files.length }));
		let nextIndex = 0;
		const activeFiles = new Set<string>();

		const updateActiveFilesDisplay = () => {
			if (this.closed) return;
			if (activeFiles.size === 0) {
				this.currentFile.setText("");
				this.currentFile.title = "";
			} else if (concurrency === 1) {
				const path = Array.from(activeFiles)[0];
				this.currentFile.setText(path);
				this.currentFile.title = path;
			} else {
				const names = Array.from(activeFiles).map(p => {
					const parts = p.split("/");
					return parts[parts.length - 1] || p;
				});
				this.currentFile.setText(this.tr("batch.activeParallel", { count: activeFiles.size, names: names.join(", ") }));
				this.currentFile.title = Array.from(activeFiles).join("\n");
				this.progress.status.setText(this.tr("progress.evaluating"));
			}
		};

		const prepared: PreparedNote[] = [];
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
				const state = await this.plugin.buildNoteState(file);
				if (signal.aborted) return;
				prepared.push({ file, state });
			} catch (error) {
				prepared.push({ file, error });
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
				updateActiveFilesDisplay();
				let probabilities = new Map<string, number>();
				let topScore: number | null = null;
				let finished = false;
				try {
					if (item.error) throw item.error;
					const results = await this.plugin.evaluateFile(file, session, signal, undefined, item.state);
					if (signal.aborted) break;
					probabilities = new Map(results.map(result => [tagKey(result.tagName), result.probability]));
					topScore = results.length ? Math.max(...results.map(result => result.probability)) : null;
					const eligible = results.filter(result => isEligible(result, session.threshold));
					const existing = await this.plugin.readFileTags(file);
					const plan = planTagChanges(existing, eligible.map(result => result.tagName), new Set<string>(), false);
					if (signal.aborted) break;
					finished = true;
					if (plan.add.length || plan.remove.length) {
						this.scanned.push({ file, plan, probabilities });
						this.added += plan.add.length;
						this.removed += plan.remove.length;
						this.modified++;
						const scored = (name: string) => {
							const probability = probabilities.get(tagKey(name));
							return probability === undefined ? `#${name}` : `#${name} ${Math.round(probability * 100)}%`;
						};
						if (plan.add.length) this.addLog(this.tr("batch.logSuggestedAddedTags", { name: file.basename, tags: plan.add.map(scored).join(" · ") }), "success");
						if (plan.remove.length) this.addLog(this.tr("batch.logSuggestedRemovedTags", { name: file.basename, tags: plan.remove.map(scored).join(" · ") }), "success");
					} else {
						this.unchanged++;
						this.addLog(topScore === null
							? this.tr("batch.unchanged", { name: file.basename })
							: this.tr("batch.unchangedScore", { name: file.basename, score: Math.round(topScore * 100) }));
					}
				} catch (error) {
					if (error instanceof ModelError && error.code === "cancelled") break;
					this.failed++; finished = true;
					this.addLog(this.tr("batch.logError", { name: file.basename, error: this.plugin.errorText(error) }), "error");
					// Stop the scan when no key can serve the request any more.
					if (error instanceof ModelError && (error.code === "config" || error.code === "quota" || (error.code === "http" && [401, 402, 403, 404, 429].includes(error.status)))) this.controller?.abort();
				} finally {
					activeFiles.delete(file.path);
					updateActiveFilesDisplay();
					if (finished) this.processed++;
					this.scheduleRefresh();
				}
				if (signal.aborted) break;
				await new Promise(resolve => window.setTimeout(resolve, concurrency === 1 ? 80 : 30));
			}
		};

		try {
			schedulePrefetch();
			signal.addEventListener("abort", notify, { once: true });
			await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
			while (pendingTasks.size) await Promise.all([...pendingTasks]);
		} finally {
			signal.removeEventListener("abort", notify);
			waiters.clear();
			if (this.controller) this.plugin.releaseController(this.controller);
			this.running = this.plugin.batchRunning = false;
			if (this.closed) {
				if (this.background) {
					this.background = false;
					this.reopenCompleted = true;
					if (signal.aborted) {
						new Notice(this.tr("batch.scanCancelled"));
					} else {
						const hasChanges = this.scanned.length > 0;
						const summary = this.tr(hasChanges ? "batch.backgroundDone" : "batch.backgroundNothing", {
							added: this.added,
							removed: this.removed,
							failed: this.failed,
						});
						let notice: Notice | undefined;
						if ((hasChanges || this.failed) && typeof document !== "undefined") {
							const fragment = document.createDocumentFragment();
							fragment.append(document.createTextNode(`${summary} `));
							const button = document.createElement("button");
							button.textContent = this.tr("batch.reopen");
							button.onclick = () => {
								notice?.hide();
								this.open();
							};
							fragment.append(button);
							notice = new Notice(fragment, 10000);
						} else {
							new Notice(summary, 10000);
						}
					}
				}
			} else {
				const aborted = signal.aborted;
				const hasChanges = this.scanned.length > 0;
				this.picker.setDisabled(false);
				this.start.disabled = false;
				this.stop.disabled = false;
				this.stop.setText(this.tr("batch.close"));
				this.start.setText(this.tr("batch.rescanButton"));
				this.currentFile.setText("");
				this.backgroundBtn.addClass("is-hidden");
				this.backgroundBtn.removeAttribute("disabled");
				if (aborted) {
					this.progress.status.setText(this.tr("batch.scanStopped", { processed: this.classifiedCount(), total: this.total }));
					this.applyBtn.addClass("is-hidden");
					this.start.addClass("mod-cta");
					new Notice(this.tr("batch.scanCancelled"));
				} else {
					this.progress.status.setText(this.tr("batch.scanComplete", { processed: this.classifiedCount(), total: this.total }));
					this.applyBtn.toggleClass("is-hidden", !hasChanges);
					this.applyBtn.disabled = !hasChanges;
					this.applyBtn.setText(this.tr("batch.applyButton", { count: this.scanned.length }));
					this.start.toggleClass("mod-cta", !hasChanges);
					new Notice(this.failed
						? this.tr("batch.withErrors", { failed: this.failed })
						: hasChanges ? this.tr("batch.scanDone") : this.tr("batch.nothingToApply"));
				}
				this.refresh();
			}
		}
	}

	/** Writes the scanned plans only after the user explicitly asks to apply them. */
	private async applyScanned() {
		if (this.running || this.closed || !this.scanned.length) return;
		if (this.plugin.batchRunning) {
			this.progress.status.setText(this.tr("batch.busy"));
			return;
		}
		const entries = this.scanned;
		this.running = this.plugin.batchRunning = true;
		this.applying = true;
		this.applyProcessed = 0;
		this.applyTotal = entries.length;
		this.controller = this.plugin.createController();
		const signal = this.controller.signal;
		this.added = this.removed = this.failed = this.modified = 0;
		this.setStatLabels(true);
		this.start.disabled = true;
		this.applyBtn.disabled = true;
		this.backgroundBtn.addClass("is-hidden");
		this.tagSelectionEl?.addClass("is-hidden");
		this.picker.setDisabled(true);
		this.stop.disabled = false;
		this.stop.setText(this.tr("batch.stopApplyButton"));
		this.progress.status.setText(this.tr("batch.applyingStatus", { processed: 0, total: this.applyTotal }));
		this.progress.update(0, this.applyTotal);
		try {
			for (const entry of entries) {
				if (signal.aborted) break;
				try {
					const written = await this.plugin.applyTagPlan(entry.file, entry.plan);
					this.added += written.added.length;
					this.removed += written.removed.length;
					if (written.modified) this.modified++;
					const scored = (name: string) => {
						const probability = entry.probabilities.get(tagKey(name));
						return probability === undefined ? `#${name}` : `#${name} ${Math.round(probability * 100)}%`;
					};
					if (written.added.length) this.addLog(this.tr("batch.logAddedTags", { name: entry.file.basename, tags: written.added.map(scored).join(" · ") }), "success");
					if (written.removed.length) this.addLog(this.tr("batch.logRemovedTags", { name: entry.file.basename, tags: written.removed.map(scored).join(" · ") }), "success");
				} catch (error) {
					this.failed++;
					this.addLog(this.tr("batch.logError", { name: entry.file.basename, error: this.plugin.errorText(error) }), "error");
				} finally {
					this.applyProcessed++;
					this.scheduleRefresh();
				}
				await new Promise(resolve => window.setTimeout(resolve, 20));
			}
		} finally {
			if (this.controller) this.plugin.releaseController(this.controller);
			this.running = this.plugin.batchRunning = false;
			this.applying = false;
			this.scanned = [];
			if (!this.closed) {
				const aborted = signal.aborted;
				const key = aborted ? "batch.applyCancelled" : this.failed ? "batch.withErrors" : "batch.applyDone";
				this.picker.setDisabled(false);
				this.start.disabled = false;
				this.stop.disabled = false;
				this.start.setText(this.tr("batch.rescanButton"));
				this.start.addClass("mod-cta");
				this.applyBtn.addClass("is-hidden");
				this.applyBtn.disabled = false;
				this.backgroundBtn.addClass("is-hidden");
				this.backgroundBtn.removeAttribute("disabled");
				this.stop.setText(this.tr("batch.close"));
				this.progress.status.setText(aborted
					? this.tr("batch.applyCancelled")
					: this.tr("batch.applyStatus", { processed: this.appliedCount(), total: this.applyTotal }));
				this.currentFile.setText("");
				this.refresh();
				new Notice(this.tr(key, { failed: this.failed }));
			}
		}
	}

	onClose() {
		this.closed = true;
		this.isOpen = false;
		if (this.running && !this.applying) this.background = true;
		else this.controller?.abort();
		this.picker?.close();
		this.contentEl.empty();
	}

	dispose() {
		for (const event of this.countEvents) this.app.vault.offref(event);
		this.countEvents = [];
	}
}
