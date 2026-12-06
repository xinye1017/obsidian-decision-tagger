import { App, Modal, Notice, TFile } from "obsidian";
import type JevTaggerPlugin from "./main";
import { t, TranslationKey } from "./i18n";
import { isEligible, ModelError, validateProfile } from "./modelClient";
import { duration, ProgressView } from "./progressView";
import { ScopePicker } from "./scopePicker";
import { planTagChanges, tagKey } from "./tags";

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
		for (let depth = segments.length - 1; depth > 0; depth--) {
			const folder = segments.slice(0, depth).join("/");
			counts.set(folder, (counts.get(folder) ?? 0) + 1);
		}
	}
	return counts;
}

export class BatchTagModal extends Modal {
	private running = false;
	private closed = false;
	private controller?: AbortController;
	private folder = "";
	/** false: append eligible tags. true: the note ends up carrying exactly this round's result. */
	private overwrite = false;
	private modeButtons: HTMLButtonElement[] = [];
	private processed = 0;
	private modified = 0;
	private added = 0;
	private removed = 0;
	private failed = 0;
	private unchanged = 0;
	private total = 0;
	private startedAt = 0;
	private progress: ProgressView;
	private metrics: HTMLElement[];
	private detail: HTMLElement;
	private modelLabel: HTMLElement;
	private currentFile: HTMLElement;
	private log: HTMLElement;
	private start: HTMLButtonElement;
	private stop: HTMLButtonElement;
	private picker: ScopePicker;
	private resultsSection: HTMLElement;
	private logDetails: HTMLDetailsElement;
	private counts = new Map<string, number>();
	private refreshQueued = false;
	constructor(app: App, private plugin: JevTaggerPlugin) { super(app); }
	private tr(key: TranslationKey, params?: Record<string, string | number>) { return t(this.plugin.settings.language, key, params); }
	private files(): TFile[] { return this.app.vault.getMarkdownFiles().filter(file => inBatchScope(file.path, this.folder)); }
	private countIn = (path: string): number => (path ? this.counts.get(path) ?? 0 : this.files().length);

	onOpen() {
		this.closed = false;
		this.modalEl.addClass("jev-modal-shell");
		this.contentEl.addClass("jev-batch-modal");
		const header = this.contentEl.createDiv({ cls: "jev-tagger-header" });
		header.createDiv({ cls: "jev-eyebrow", text: "DECISION TAGGER / BATCH" });
		header.createEl("h2", { text: this.tr("batch.title") });
		this.modelLabel = header.createDiv({ cls: "jev-model-label" });
		this.updateModelLabel();
		this.counts = countNotesByFolder(this.app.vault.getMarkdownFiles().map(file => file.path));
		this.picker = new ScopePicker(
			this.app,
			this.contentEl,
			() => this.plugin.settings.language,
			path => { this.folder = path; this.ready(); },
			path => this.countIn(path),
		);
		this.renderModeToggle();
		this.progress = new ProgressView(this.contentEl, this.plugin.settings.language);
		this.currentFile = this.contentEl.createDiv({ cls: "jev-batch-current-file" });
		this.resultsSection = this.contentEl.createDiv({ cls: "jev-batch-results is-hidden" });
		const stats = this.resultsSection.createDiv({ cls: "jev-batch-stats" });
		// Three numbers, not five: how far the run got is already the progress bar
		// and its percentage, and "notes updated" is the sum of the two tag
		// counters. What is left is the outcome that matters and the one that
		// signals trouble.
		this.metrics = (["batch.statAdded", "batch.statRemoved", "batch.statFailed"] as const).map(key => {
			const metric = stats.createDiv({ cls: "jev-stat-card" });
			const value = metric.createDiv({ cls: "jev-stat-num", text: "0" });
			metric.createDiv({ cls: "jev-stat-label", text: this.tr(key) }); return value;
		});
		this.detail = this.resultsSection.createDiv({ cls: "jev-batch-detail" });
		// The log stays folded until the first result arrives, so an unstarted run
		// does not show a 150px empty box under the controls.
		this.logDetails = this.resultsSection.createEl("details", { cls: "jev-batch-log-details" });
		this.logDetails.createEl("summary", { text: this.tr("batch.logHeader"), cls: "jev-log-heading" });
		this.log = this.logDetails.createDiv({ cls: "jev-batch-log", attr: { "aria-label": this.tr("batch.logHeader"), tabindex: "0" } });
		this.addLog(this.tr("batch.startHint"));
		const footer = this.contentEl.createDiv({ cls: "jev-actions-footer" });
		this.stop = footer.createEl("button", { text: this.tr("batch.close") });
		this.stop.onclick = () => { if (this.running) this.cancel(); else this.close(); };
		this.start = footer.createEl("button", { cls: "mod-cta", text: this.tr("batch.startButton") });
		this.start.onclick = () => this.run();
		this.ready();
	}
	/**
	 * Append or overwrite, chosen before the run starts. Overwrite is the mode
	 * the user asked for: a managed tag this round did not confirm is dropped,
	 * so a note carries the classification it actually earned this time.
	 */
	private renderModeToggle() {
		const row = this.contentEl.createDiv({ cls: "jev-mode" });
		row.createDiv({ cls: "jev-mode-label", text: this.tr("batch.modeLabel") });
		const group = row.createDiv({ cls: "jev-mode-group", attr: { role: "radiogroup", "aria-label": this.tr("batch.modeLabel") } });
		for (const mode of ["append", "overwrite"] as const) {
			const button = group.createEl("button", { cls: "jev-mode-btn", text: this.tr(`batch.mode.${mode}`) });
			button.setAttribute("role", "radio");
			button.onclick = () => { this.overwrite = mode === "overwrite"; this.updateModeToggle(); };
			this.modeButtons.push(button);
		}
		row.createDiv({ cls: "jev-mode-desc", text: this.tr(`batch.mode.${this.overwrite ? "overwrite" : "append"}.hint`) });
		this.updateModeToggle();
	}
	private updateModeToggle() {
		const modes = ["append", "overwrite"] as const;
		this.modeButtons.forEach((button, index) => {
			const active = (index === 1) === this.overwrite;
			button.toggleClass("is-active", active);
			button.setAttribute("aria-checked", String(active));
			button.disabled = this.running;
		});
		const desc = this.contentEl?.querySelector(".jev-mode-desc");
		if (desc) desc.setText(this.tr(`batch.mode.${this.overwrite ? "overwrite" : "append"}.hint`));
	}
	private updateModelLabel(concurrency = 1) {
		const base = `${this.plugin.activeModel.model} · ${Math.round(this.plugin.settings.confidenceThreshold * 100)}%`;
		this.modelLabel.setText(concurrency > 1 ? `${base} · ${this.tr("batch.concurrency", { count: concurrency })}` : base);
	}
	private ready() {
		this.counts = countNotesByFolder(this.app.vault.getMarkdownFiles().map(file => file.path));
		this.total = this.files().length;
		this.processed = this.modified = this.added = this.removed = this.failed = this.unchanged = 0;
		this.startedAt = 0;
		this.refresh(); this.currentFile.setText("");
		this.progress.status.setText(this.tr("batch.readyCount", { count: this.total }));
		this.start.disabled = this.total === 0;
	}
	private addLog(text: string, state = "neutral") {
		const atBottom = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40;
		this.log.createDiv({ cls: `jev-log-item is-${state}`, text });
		while (this.log.children.length > 100) this.log.firstElementChild?.remove();
		if (atBottom) this.log.scrollTop = this.log.scrollHeight;
	}
	private refresh() {
		if (this.closed) return;
		[this.added, this.removed, this.failed].forEach((value, index) => this.metrics[index].setText(String(value)));
		this.progress.update(this.processed, this.total);
		this.tickTiming();
	}
	/** The wall clock part of the panel: elapsed time, estimate, unchanged count. */
	private tickTiming() {
		if (this.closed) return;
		const elapsed = this.startedAt ? Date.now() - this.startedAt : 0;
		const eta = this.running && this.processed > 0 ? duration(elapsed / this.processed * (this.total - this.processed)) : "—";
		this.detail.setText(this.tr("batch.timing", { elapsed: duration(elapsed), eta, unchanged: this.unchanged }));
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
	private cancel() {
		this.controller?.abort();
		this.stop.disabled = true;
		this.progress.status.setText(this.tr("batch.stopping"));
	}
	private async run() {
		if (this.running) return;
		if (this.plugin.batchRunning) { this.progress.status.setText(this.tr("batch.busy")); return; }
		let session: ReturnType<JevTaggerPlugin["createEvaluationSession"]>;
		try { session = this.plugin.createEvaluationSession(); validateProfile(session.client.profile); }
		catch (error) { this.progress.status.setText(this.plugin.errorText(error)); return; }
		const files = this.files();
		if (!files.length) { this.ready(); return; }
		// Only tags this plugin owns can be overwritten; a tag the library never
		// carried is a hand written one and stays no matter what the model says.
		const managedKeys = new Set(session.tags.map(tag => tagKey(tag.name)));
		const availableKeys = session.client.pool ? session.client.pool.available().length : 1;
		const concurrency = Math.max(1, Math.min(availableKeys, files.length, 8));
		this.ready(); this.updateModelLabel(concurrency); this.log.empty();
		if (this.resultsSection) this.resultsSection.removeClass("is-hidden");
		// A run has begun, so the log is worth showing; the user can still fold it.
		if (this.logDetails) this.logDetails.open = true;
		this.running = this.plugin.batchRunning = true;
		this.controller = this.plugin.createController();
		const signal = this.controller.signal;
		this.startedAt = Date.now();
		this.start.disabled = true;
		this.picker.setDisabled(true);
		this.updateModeToggle();
		this.stop.setText(this.tr("batch.stopButton"));
		if (concurrency > 1) {
			const scopeName = this.folder || (this.app.vault.getName ? this.app.vault.getName() : "Vault");
			this.addLog(this.tr("batch.logStartParallel", { scope: scopeName, total: files.length, concurrency }));
		}
		// Only the elapsed and remaining time depend on the wall clock; the
		// counters repaint when a note finishes, so the timer no longer rewrites
		// five metric nodes and the progress bar every second for nothing.
		const timer = window.setInterval(() => this.tickTiming(), 1000);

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

		const runWorker = async () => {
			while (nextIndex < files.length && !signal.aborted) {
				const file = files[nextIndex++];
				if (!file || signal.aborted) break;

				activeFiles.add(file.path);
				updateActiveFilesDisplay();
				const addedNames: string[] = [];
				const removedNames: string[] = [];
				let finished = false;
				try {
					const results = await this.plugin.evaluateFile(file, session, signal, stage => {
						if (this.closed) return;
						if (concurrency === 1) this.progress.status.setText(this.tr(`progress.${stage}`));
					});
					if (signal.aborted) break;
					const eligible = results.filter(result => isEligible(result, session.threshold));
					if (concurrency === 1) this.progress.status.setText(this.tr("progress.writing"));
					// The plan is where the two modes differ: append writes only the
					// additions, overwrite also drops every managed tag this round did
					// not confirm. Tags the library does not own are never in it.
					const existing = await this.plugin.readFileTags(file);
					const plan = planTagChanges(existing, eligible.map(result => result.tagName), managedKeys, this.overwrite);
					// One read and one frontmatter transaction per note, instead of one
					// of each per tag. An abort before the write leaves the note alone.
					if (plan.add.length || plan.remove.length) {
						if (signal.aborted) break;
						const written = await this.plugin.applyTagPlan(file, plan);
						addedNames.push(...written.added);
						removedNames.push(...written.removed);
						this.added += written.added.length;
						this.removed += written.removed.length;
					}
					if (!signal.aborted) {
						finished = true;
						if (!addedNames.length && !removedNames.length) { this.unchanged++; this.addLog(this.tr("batch.unchanged", { name: file.basename })); }
					}
				} catch (error) {
					if (error instanceof ModelError && error.code === "cancelled") break;
					this.failed++; finished = true;
					this.addLog(this.tr("batch.logError", { name: file.basename, error: this.plugin.errorText(error) }), "error");
					// Stop the run when no key can serve the request any more: a dead
					// endpoint, a dead pool, or an entire pool that is limited or broke.
					if (error instanceof ModelError && (error.code === "config" || error.code === "quota" || (error.code === "http" && [401, 402, 403, 404, 429].includes(error.status)))) this.controller?.abort();
				} finally {
					activeFiles.delete(file.path);
					updateActiveFilesDisplay();
					if (addedNames.length) this.addLog(this.tr("batch.logAddedTags", { name: file.basename, tags: addedNames.map(name => `#${name}`).join(" · ") }), "success");
					if (removedNames.length) this.addLog(this.tr("batch.logRemovedTags", { name: file.basename, tags: removedNames.map(name => `#${name}`).join(" · ") }), "success");
					if (addedNames.length || removedNames.length) this.modified++;
					if (finished) this.processed++;
					this.scheduleRefresh();
				}
				if (signal.aborted) break;
				await new Promise(resolve => window.setTimeout(resolve, concurrency === 1 ? 80 : 30));
			}
		};

		try {
			await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
		} finally {
			window.clearInterval(timer);
			if (this.controller) this.plugin.releaseController(this.controller);
			this.running = this.plugin.batchRunning = false;
			if (!this.closed) {
				const key = signal.aborted ? "batch.cancelled" : this.failed ? "batch.withErrors" : "batch.allDone";
				this.progress.status.setText(this.tr(key, { failed: this.failed }));
				this.currentFile.setText(this.tr("batch.summary", { processed: this.processed, total: this.total, modified: this.modified, added: this.added, removed: this.removed }));
				this.refresh();
				this.start.disabled = this.stop.disabled = false;
				this.picker.setDisabled(false);
				this.updateModeToggle();
				this.start.setText(this.tr("batch.rescanButton")); this.stop.setText(this.tr("batch.close"));
				new Notice(this.tr(key, { failed: this.failed }));
			}
		}
	}
	onClose() { this.closed = true; this.controller?.abort(); this.picker?.close(); this.contentEl.empty(); }
}
