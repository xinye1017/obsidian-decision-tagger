import { App, Modal, Notice, TFile, type EventRef } from "obsidian";
import type JevTaggerPlugin from "./main";
import { t, TranslationKey } from "./i18n";
import { isEligible, ModelError, validateProfile } from "./modelClient";
import { ProgressView } from "./progressView";
import { ScopePicker } from "./scopePicker";
import type { BatchTagLayout } from "./settings";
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

export interface BatchScanEntry {
	file: TFile;
	existing: string[];
	plan: TagPlan;
	probabilities: Map<string, number>;
	approved: boolean;
	status: "pending" | "applied" | "failed";
	error?: string;
}

interface BatchFailedEntry {
	file: TFile;
	error: string;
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
	private failedEntries: BatchFailedEntry[] = [];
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
	private showingAppliedStats = false;
	private background = false;
	private reopenCompleted = false;
	private isOpen = false;
	private selectedTags = new Set<string>();
	private knownTags = new Set<string>();
	private selectionInitialized = false;
	private progress!: ProgressView;
	private metrics!: HTMLElement[];
	private metricLabels: HTMLElement[] = [];
	private thresholdLabel!: HTMLElement;
	private thresholdTriggerEl?: HTMLButtonElement;
	private thresholdValueEl?: HTMLSpanElement;
	private thresholdPanelEl?: HTMLElement;
	private thresholdSliderEl?: HTMLInputElement;
	private thresholdSliderBadge?: HTMLSpanElement;
	private thresholdSaveTimer = 0;
	private thresholdExpanded = false;
	private currentFile!: HTMLElement;
	private start!: HTMLButtonElement;
	private stop!: HTMLButtonElement;
	private applyBtn!: HTMLButtonElement;
	private backgroundBtn!: HTMLButtonElement;
	private scopeSectionEl?: HTMLElement;
	private tagSelectionEl!: HTMLElement;
	private selectionSummaryEl?: HTMLElement;
	private tagListEl?: HTMLElement;
	private layoutButtons = new Map<BatchTagLayout, HTMLButtonElement>();
	private picker!: ScopePicker;
	private resultsSection!: HTMLElement;
	private reviewToolbarEl?: HTMLElement;
	private reviewSummaryEl?: HTMLElement;
	private reviewSelectAllBtn?: HTMLButtonElement;
	private reviewSelectNoneBtn?: HTMLButtonElement;
	private reviewListEl?: HTMLElement;
	private errorDetailsEl?: HTMLDetailsElement;
	private errorSummaryEl?: HTMLElement;
	private errorListEl?: HTMLElement;
	private renderedScannedCount = -1;
	private renderedFailedCount = -1;
	private rowByEntry = new Map<BatchScanEntry, HTMLElement>();
	private counts = new Map<string, number>();
	private rootCount = 0;
	private countsStale = true;
	private refreshQueued = false;
	constructor(app: App, private plugin: JevTaggerPlugin) { super(app); }
	private invalidateCounts = () => { this.countsStale = true; };
	private countEvents: EventRef[] = [];
	private tr(key: TranslationKey, params?: Record<string, string | number>) { return t(this.plugin.settings.language, key, params); }
	private files(): TFile[] { return this.app.vault.getMarkdownFiles().filter(file => inBatchScope(file.path, this.folder)); }
	private countIn = (path: string): number => (path ? this.counts.get(path) ?? 0 : this.rootCount);
	private classifiedCount(): number { return Math.max(0, this.processed - this.failed); }
	private appliedCount(): number { return Math.max(0, this.applyProcessed - this.failed); }
	private pendingEntries(): BatchScanEntry[] { return this.scanned.filter(entry => entry.status !== "applied"); }
	private approvedPendingEntries(): BatchScanEntry[] { return this.scanned.filter(entry => entry.status !== "applied" && entry.approved); }
	private selectedPendingTagCount(): number {
		return this.approvedPendingEntries().reduce((sum, entry) => sum + entry.plan.add.length + entry.plan.remove.length, 0);
	}

	onOpen() {
		this.closed = false;
		this.isOpen = true;
		this.countsStale = true;
		this.thresholdExpanded = false;
		this.renderedScannedCount = -1;
		this.renderedFailedCount = -1;
		this.modalEl.addClass("jev-modal-shell");
		this.contentEl.addClass("jev-batch-modal");
		const header = this.contentEl.createDiv({ cls: "jev-tagger-header jev-batch-header" });
		header.createEl("h2", { text: this.tr("batch.title") });
		this.thresholdTriggerEl = header.createEl("button", {
			cls: "jev-batch-threshold-trigger",
			attr: {
				type: "button",
				title: this.tr("batch.thresholdTooltip"),
				"aria-expanded": "false",
			},
		});
		this.thresholdTriggerEl.createSpan({ cls: "jev-batch-threshold-text", text: this.tr("settings.threshold.name") });
		this.thresholdValueEl = this.thresholdTriggerEl.createSpan({ cls: "jev-batch-threshold-value" });
		this.thresholdLabel = this.thresholdTriggerEl;
		this.thresholdTriggerEl.onclick = () => this.toggleThresholdPanel();

		this.thresholdPanelEl = this.contentEl.createDiv({ cls: "jev-batch-threshold-panel is-hidden" });
		this.thresholdPanelEl.createSpan({ cls: "jev-batch-threshold-panel-label", text: this.tr("settings.threshold.name") });
		const initialPct = Math.round(this.clampThreshold(Number(this.plugin.settings.confidenceThreshold)) * 100);
		this.thresholdSliderEl = this.thresholdPanelEl.createEl("input", {
			cls: "jev-batch-threshold-slider",
			attr: {
				type: "range",
				min: "10",
				max: "95",
				step: "1",
				value: String(initialPct),
			},
		});
		this.thresholdSliderBadge = this.thresholdPanelEl.createSpan({
			cls: "jev-threshold-badge",
			text: `${initialPct}%`,
		});
		this.thresholdSliderEl.oninput = () => this.setThreshold(Number(this.thresholdSliderEl!.value) / 100);
		this.thresholdSliderEl.onchange = () => this.flushThresholdSave();

		this.updateThresholdLabel();
		this.refreshFolderCounts();
		this.scopeSectionEl = this.contentEl.createDiv({ cls: "jev-batch-section" });
		this.scopeSectionEl.createDiv({ cls: "jev-batch-section-label", text: this.tr("batch.scopeTitle") });
		this.picker = new ScopePicker(
			this.app,
			this.scopeSectionEl,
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
		// Three numbers: tags awaiting application, notes pending approval, and failures.
		// The labels switch to applied counts after batch apply runs.
		this.metrics = [];
		this.metricLabels = [];
		for (const key of ["batch.statPendingTags", "batch.statNotes", "batch.statFailed"] as const) {
			const metric = stats.createDiv({ cls: "jev-stat-card" });
			const value = metric.createDiv({ cls: "jev-stat-num", text: "0" });
			const label = metric.createDiv({ cls: "jev-stat-label", text: this.tr(key) });
			this.metrics.push(value);
			this.metricLabels.push(label);
		}
		this.reviewToolbarEl = this.resultsSection.createDiv({ cls: "jev-review-toolbar is-hidden" });
		this.reviewSummaryEl = this.reviewToolbarEl.createDiv({ cls: "jev-review-summary" });
		const reviewActions = this.reviewToolbarEl.createDiv({ cls: "jev-review-actions" });
		this.reviewSelectAllBtn = reviewActions.createEl("button", { text: this.tr("batch.reviewSelectAll") });
		this.reviewSelectAllBtn.onclick = () => this.setAllApproved(true);
		this.reviewSelectNoneBtn = reviewActions.createEl("button", { text: this.tr("batch.reviewSelectNone") });
		this.reviewSelectNoneBtn.onclick = () => this.setAllApproved(false);
		this.reviewListEl = this.resultsSection.createDiv({ cls: "jev-review-list" });
		this.errorDetailsEl = this.resultsSection.createEl("details", { cls: "jev-batch-errors is-hidden" });
		this.errorSummaryEl = this.errorDetailsEl.createEl("summary");
		this.errorListEl = this.errorDetailsEl.createDiv({ cls: "jev-batch-error-list" });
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

	private batchTagLayout(): BatchTagLayout {
		const layout = this.plugin.settings.batchTagLayout;
		return layout === "list" || layout === "grid-2" || layout === "grid-3" ? layout : "grid-3";
	}

	private setBatchTagLayout(layout: BatchTagLayout) {
		if (this.plugin.settings.batchTagLayout !== layout) {
			this.plugin.settings.batchTagLayout = layout;
			void this.plugin.saveSettings?.();
		}
		if (this.tagListEl) {
			this.tagListEl.removeClass("is-list");
			this.tagListEl.removeClass("is-grid-2");
			this.tagListEl.removeClass("is-grid-3");
			this.tagListEl.addClass(`is-${layout}`);
		}
		for (const [key, btn] of this.layoutButtons) {
			const active = key === layout;
			btn.toggleClass("is-active", active);
			btn.setAttribute("aria-pressed", String(active));
		}
	}

	private renderTagSelection() {
		this.tagSelectionEl.empty();
		this.layoutButtons.clear();
		this.tagListEl = undefined;
		const tags = this.plugin.settings.tags;
		const layout = this.batchTagLayout();

		const header = this.tagSelectionEl.createDiv({ cls: "jev-batch-tag-header" });
		const meta = header.createDiv({ cls: "jev-batch-tag-meta" });
		meta.createDiv({ cls: "jev-batch-section-label", text: this.tr("batch.tagSelectionTitle") });
		this.selectionSummaryEl = meta.createDiv({ cls: "jev-batch-tag-summary" });

		const tools = header.createDiv({ cls: "jev-batch-tag-tools" });
		const selectAll = tools.createEl("button", {
			cls: "jev-text-action",
			text: this.tr("batch.selectAllTags"),
			attr: { type: "button" },
		});
		selectAll.onclick = () => {
			this.selectedTags = new Set(tags.map(tag => tagKey(tag.name)));
			this.renderTagSelection();
		};
		const selectNone = tools.createEl("button", {
			cls: "jev-text-action",
			text: this.tr("batch.deselectAllTags"),
			attr: { type: "button" },
		});
		selectNone.onclick = () => {
			this.selectedTags.clear();
			this.renderTagSelection();
		};
		tools.createSpan({ cls: "jev-tool-divider" });

		const switcher = tools.createDiv({ cls: "jev-layout-switcher" });
		const layouts: { id: BatchTagLayout; label: TranslationKey; bars: number }[] = [
			{ id: "list", label: "batch.layoutList", bars: 3 },
			{ id: "grid-2", label: "batch.layoutGrid2", bars: 2 },
			{ id: "grid-3", label: "batch.layoutGrid3", bars: 3 },
		];
		for (const item of layouts) {
			const active = item.id === layout;
			const btn = switcher.createEl("button", {
				cls: `jev-layout-btn${active ? " is-active" : ""}`,
				attr: {
					type: "button",
					title: this.tr(item.label),
					"aria-label": this.tr(item.label),
					"aria-pressed": String(active),
				},
			});
			const glyph = btn.createSpan({ cls: `jev-layout-glyph is-${item.id}` });
			for (let i = 0; i < item.bars; i++) glyph.createSpan();
			btn.onclick = () => this.setBatchTagLayout(item.id);
			this.layoutButtons.set(item.id, btn);
		}

		const box = this.tagSelectionEl.createDiv({ cls: "jev-batch-tag-box" });
		if (!tags.length) {
			box.createDiv({ cls: "jev-batch-tag-empty", text: this.tr("batch.noTags") });
		} else {
			const tagCounts = this.plugin.countNotesByTag?.() ?? new Map<string, number>();
			const list = box.createDiv({ cls: `jev-batch-tag-list is-${layout}` });
			this.tagListEl = list;
			for (const tag of tags) {
				const key = tagKey(tag.name);
				const selected = this.selectedTags.has(key);
				const card = list.createEl("button", {
					cls: `jev-batch-tag-card${selected ? " is-selected" : ""}`,
					attr: {
						type: "button",
						"aria-pressed": String(selected),
						title: tag.name,
					},
				});
				card.createSpan({ cls: "jev-tag-check-dot", text: selected ? "✓" : "" });
				const label = card.createSpan({ cls: "jev-batch-tag-label" });
				label.createSpan({ cls: "jev-batch-tag-hash", text: "#" });
				label.createSpan({ cls: "jev-batch-tag-name", text: tag.name });
				card.createSpan({ cls: "jev-batch-tag-count", text: String(tagCounts.get(key) ?? 0) });
				card.onclick = () => {
					const next = !this.selectedTags.has(key);
					if (next) this.selectedTags.add(key);
					else this.selectedTags.delete(key);
					card.toggleClass("is-selected", next);
					card.setAttribute("aria-pressed", String(next));
					const dot = card.querySelector(".jev-tag-check-dot");
					if (dot) dot.textContent = next ? "✓" : "";
					this.updateSelectionSummary();
				};
			}
		}
		this.updateSelectionSummary();
	}

	private setAllApproved(approved: boolean) {
		if (this.running || this.applying) return;
		for (const entry of this.scanned) {
			if (entry.status !== "applied") entry.approved = approved;
		}
		this.renderReview();
		this.updateReviewState();
		this.refreshMetricsOnly();
	}

	private updateReviewState() {
		const total = this.scanned.length;
		const pending = this.pendingEntries();
		const selected = this.approvedPendingEntries();
		this.reviewToolbarEl?.toggleClass("is-hidden", total === 0);
		if (this.reviewSummaryEl) {
			this.reviewSummaryEl.setText(
				pending.length === 0 && total > 0
					? this.tr("batch.reviewAllApplied", { count: total })
					: this.tr("batch.reviewSummary", { selected: selected.length, total: pending.length }),
			);
		}
		const disableBulkSelect = this.running || this.applying || pending.length === 0;
		if (this.reviewSelectAllBtn) this.reviewSelectAllBtn.disabled = disableBulkSelect;
		if (this.reviewSelectNoneBtn) this.reviewSelectNoneBtn.disabled = disableBulkSelect;
		if (!this.running && !this.applying) {
			const hasPending = pending.length > 0;
			const hasSelected = selected.length > 0;
			this.applyBtn.toggleClass("is-hidden", !hasPending);
			this.applyBtn.disabled = !hasSelected;
			this.applyBtn.setText(this.tr("batch.applyButton", { count: selected.length }));
			this.start.toggleClass("mod-cta", !hasPending);
		}
	}

	private populateReviewRow(row: HTMLElement, entry: BatchScanEntry) {
		row.empty();
		row.removeClass("is-applied");
		row.removeClass("is-skipped");
		row.removeClass("is-failed");
		if (entry.status === "applied") row.addClass("is-applied");
		else if (!entry.approved) row.addClass("is-skipped");
		if (entry.status === "failed") row.addClass("is-failed");

		const checkbox = row.createEl("input", { cls: "jev-review-check", attr: { type: "checkbox" } });
		checkbox.checked = entry.approved;
		checkbox.disabled = this.running || this.applying || entry.status === "applied";
		checkbox.onchange = () => {
			entry.approved = checkbox.checked;
			row.toggleClass("is-skipped", entry.status !== "applied" && !entry.approved);
			this.updateReviewState();
			this.refreshMetricsOnly();
		};

		const body = row.createDiv({ cls: "jev-review-body" });
		const head = body.createDiv({ cls: "jev-review-head" });
		head.createSpan({ cls: "jev-review-title", text: entry.file.basename });
		const slash = entry.file.path.lastIndexOf("/");
		if (slash > 0) {
			head.createSpan({ cls: "jev-review-path", text: entry.file.path.slice(0, slash) });
		}

		const diff = body.createDiv({ cls: "jev-review-diff" });
		const removedKeys = new Set(entry.plan.remove.map(tagKey));
		const kept = entry.existing.filter(name => !removedKeys.has(tagKey(name)));
		if (kept.length > 0) {
			for (const name of kept) {
				diff.createSpan({ cls: "jev-diff-chip is-existing", text: `#${name}` });
			}
		} else if (entry.existing.length === 0) {
			diff.createSpan({ cls: "jev-diff-empty", text: this.tr("batch.reviewNoExisting") });
		}
		diff.createSpan({ cls: "jev-diff-arrow", text: "→" });
		for (const name of entry.plan.remove) {
			diff.createSpan({ cls: "jev-diff-chip is-removed", text: `− #${name}` });
		}
		for (const name of entry.plan.add) {
			const chip = diff.createSpan({ cls: "jev-diff-chip is-added", text: `+ #${name}` });
			const probability = entry.probabilities.get(tagKey(name));
			if (probability !== undefined) {
				chip.createSpan({ cls: "jev-diff-score", text: `${Math.round(probability * 100)}%` });
			}
		}

		if (entry.status === "failed" && entry.error) {
			body.createDiv({ cls: "jev-review-error", text: entry.error });
		}

		const action = row.createDiv({ cls: "jev-review-action" });
		if (entry.status === "applied") {
			action.createSpan({ cls: "jev-review-status is-applied", text: this.tr("batch.reviewApplied") });
		} else {
			const applyOne = action.createEl("button", {
				cls: "jev-review-apply-btn",
				text: this.tr(entry.status === "failed" ? "batch.reviewRetryOne" : "batch.reviewApplyOne"),
			});
			applyOne.disabled = this.running || this.applying;
			applyOne.onclick = () => void this.applyEntry(entry);
		}
	}

	private renderReview() {
		if (!this.reviewListEl) return;
		const prevScroll = this.reviewListEl.scrollTop;
		this.reviewListEl.empty();
		this.rowByEntry.clear();
		this.renderedScannedCount = this.scanned.length;
		if (!this.scanned.length) {
			this.reviewListEl.createDiv({
				cls: "jev-review-empty",
				text: this.running ? this.tr("batch.reviewScanningHint") : this.tr("batch.reviewEmpty"),
			});
			this.updateReviewState();
			return;
		}
		for (const entry of this.scanned) {
			const row = this.reviewListEl.createDiv({ cls: "jev-review-item" });
			this.populateReviewRow(row, entry);
			this.rowByEntry.set(entry, row);
		}
		this.reviewListEl.scrollTop = prevScroll;
		this.updateReviewState();
	}

	private appendNewReviewItems() {
		if (!this.reviewListEl) return;
		if (this.renderedScannedCount < 0) {
			this.renderReview();
			return;
		}
		if (this.scanned.length <= this.renderedScannedCount) return;
		if (this.renderedScannedCount === 0) {
			this.reviewListEl.empty();
			this.rowByEntry.clear();
		}
		for (let i = this.renderedScannedCount; i < this.scanned.length; i++) {
			const entry = this.scanned[i];
			const row = this.reviewListEl.createDiv({ cls: "jev-review-item" });
			this.populateReviewRow(row, entry);
			this.rowByEntry.set(entry, row);
		}
		this.renderedScannedCount = this.scanned.length;
		this.updateReviewState();
	}

	private syncReviewItem(entry: BatchScanEntry) {
		const row = this.rowByEntry.get(entry);
		if (row) {
			this.populateReviewRow(row, entry);
			this.updateReviewState();
		} else {
			this.renderReview();
		}
	}

	private renderErrors() {
		if (!this.errorDetailsEl || !this.errorSummaryEl || !this.errorListEl) return;
		this.renderedFailedCount = this.failedEntries.length;
		if (!this.failedEntries.length) {
			this.errorDetailsEl.addClass("is-hidden");
			this.errorListEl.empty();
			return;
		}
		this.errorDetailsEl.removeClass("is-hidden");
		this.errorSummaryEl.setText(this.tr("batch.errorsHeader", { count: this.failedEntries.length }));
		this.errorListEl.empty();
		for (const item of this.failedEntries) {
			this.errorListEl.createDiv({
				cls: "jev-batch-error-item",
				text: `${item.file.basename}: ${item.error}`,
			});
		}
	}

	private appendNewErrorItems() {
		if (!this.errorDetailsEl || !this.errorSummaryEl || !this.errorListEl) return;
		if (this.renderedFailedCount < 0) {
			this.renderErrors();
			return;
		}
		if (this.failedEntries.length <= this.renderedFailedCount) return;
		this.errorDetailsEl.removeClass("is-hidden");
		this.errorSummaryEl.setText(this.tr("batch.errorsHeader", { count: this.failedEntries.length }));
		for (let i = this.renderedFailedCount; i < this.failedEntries.length; i++) {
			const item = this.failedEntries[i];
			this.errorListEl.createDiv({
				cls: "jev-batch-error-item",
				text: `${item.file.basename}: ${item.error}`,
			});
		}
		this.renderedFailedCount = this.failedEntries.length;
	}

	private restoreRunningState() {
		this.picker.setPath(this.folder);
		this.picker.setDisabled(true);
		this.toggleThresholdPanel(false);
		if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = true;
		this.progress.el.removeClass("is-hidden");
		this.resultsSection.removeClass("is-hidden");
		this.tagSelectionEl?.addClass("is-hidden");
		this.setStatLabels(this.showingAppliedStats);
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
		this.renderReview();
		this.renderErrors();
		this.refresh();
	}

	private clampThreshold(value: number): number {
		return Number.isFinite(value) ? Math.min(0.95, Math.max(0.1, value)) : 0.7;
	}

	private setThreshold(value: number, persist = true) {
		const clamped = Math.round(this.clampThreshold(value) * 100) / 100;
		this.plugin.settings.confidenceThreshold = clamped;
		this.updateThresholdLabel();
		if (persist) this.scheduleThresholdSave();
	}

	private scheduleThresholdSave() {
		window.clearTimeout(this.thresholdSaveTimer);
		this.thresholdSaveTimer = window.setTimeout(() => {
			this.thresholdSaveTimer = 0;
			void this.plugin.saveSettings?.();
		}, 300);
	}

	private flushThresholdSave() {
		if (!this.thresholdSaveTimer) return;
		window.clearTimeout(this.thresholdSaveTimer);
		this.thresholdSaveTimer = 0;
		void this.plugin.saveSettings?.();
	}

	private toggleThresholdPanel(open?: boolean) {
		if ((this.running || this.applying) && open !== false) return;
		this.thresholdExpanded = open ?? !this.thresholdExpanded;
		this.thresholdPanelEl?.toggleClass("is-hidden", !this.thresholdExpanded);
		this.thresholdTriggerEl?.toggleClass("is-active", this.thresholdExpanded);
		this.thresholdTriggerEl?.setAttribute("aria-expanded", String(this.thresholdExpanded));
	}

	private updateThresholdLabel() {
		const pct = Math.round(this.clampThreshold(Number(this.plugin.settings.confidenceThreshold)) * 100);
		if (this.thresholdValueEl) {
			this.thresholdValueEl.setText(`${pct}%`);
		} else {
			this.thresholdLabel.setText(this.tr("batch.thresholdLabel", { threshold: pct }));
		}
		if (this.thresholdSliderEl) this.thresholdSliderEl.value = String(pct);
		this.thresholdSliderBadge?.setText(`${pct}%`);
	}

	private setStatLabels(applied: boolean) {
		const keys: TranslationKey[] = applied
			? ["batch.statAppliedTags", "batch.statAppliedNotes", "batch.statApplyFailed"]
			: ["batch.statPendingTags", "batch.statNotes", "batch.statFailed"];
		this.metricLabels.forEach((label, index) => label.setText(this.tr(keys[index])));
	}

	/** Returns the panel to its pre-scan state; a scan or apply starts from here. */
	private ready() {
		this.refreshFolderCounts();
		this.total = this.files().length;
		this.processed = this.modified = this.added = this.removed = this.failed = this.unchanged = 0;
		this.scanned = [];
		this.failedEntries = [];
		this.applying = false;
		this.showingAppliedStats = false;
		this.applyProcessed = this.applyTotal = 0;
		this.renderedScannedCount = -1;
		this.renderedFailedCount = -1;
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
		this.renderReview();
		this.renderErrors();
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
		if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = false;
	}

	private refreshFolderCounts() {
		if (!this.countsStale) return;
		const paths = this.app.vault.getMarkdownFiles().map(file => file.path);
		this.counts = countNotesByFolder(paths);
		let root = 0;
		for (const path of paths) if (isScannablePath(path)) root++;
		this.rootCount = root;
		this.countsStale = false;
	}

	private showScannedResults() {
		this.picker.setPath(this.folder);
		this.progress.el.removeClass("is-hidden");
		this.resultsSection.removeClass("is-hidden");
		this.tagSelectionEl?.addClass("is-hidden");
		this.showingAppliedStats = false;
		this.setStatLabels(false);
		this.progress.update(this.processed, this.total);
		this.progress.status.setText(this.tr("batch.scanComplete", { processed: this.classifiedCount(), total: this.total }));
		this.currentFile.setText("");
		this.currentFile.removeClass?.("is-summary");
		this.start.setText(this.tr("batch.rescanButton"));
		this.start.disabled = false;
		this.stop.setText(this.tr("batch.close"));
		this.stop.disabled = false;
		if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = false;
		this.backgroundBtn.addClass("is-hidden");
		this.backgroundBtn.removeAttribute("disabled");
		this.renderReview();
		this.renderErrors();
		this.refresh();
	}

	private startBackgroundScan() {
		if (!this.running || this.applying || this.closed) return;
		this.background = true;
		this.close();
	}

	private refreshMetricsOnly() {
		if (this.closed) return;
		const values = this.showingAppliedStats
			? [this.added + this.removed, this.modified, this.failed]
			: this.running
				? [this.added + this.removed, this.modified, this.failed]
				: [this.selectedPendingTagCount(), this.approvedPendingEntries().length, this.failed];
		values.forEach((value, index) => this.metrics[index].setText(String(value)));
	}

	private refresh() {
		if (this.closed) return;
		this.refreshMetricsOnly();
		if (!this.applying) {
			if (this.renderedScannedCount !== this.scanned.length) this.appendNewReviewItems();
			if (this.renderedFailedCount !== this.failedEntries.length) this.appendNewErrorItems();
		}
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
		this.toggleThresholdPanel(false);
		if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = true;
		this.progress.el.removeClass("is-hidden");
		this.resultsSection.removeClass("is-hidden");
		this.tagSelectionEl?.addClass("is-hidden");
		this.running = this.plugin.batchRunning = true;
		this.controller = this.plugin.createController();
		const signal = this.controller.signal;
		this.start.disabled = true;
		this.start.setText(this.tr("batch.scanningButton"));
		this.start.removeClass("mod-cta");
		this.applyBtn.addClass("is-hidden");
		this.backgroundBtn.removeClass("is-hidden");
		this.picker.setDisabled(true);
		this.stop.setText(this.tr("batch.stopScanButton"));
		this.stop.disabled = false;
		this.progress.status.setText(this.tr("batch.scanningStatus", { processed: 0, total: files.length }));
		this.renderReview();
		this.renderErrors();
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
				let finished = false;
				try {
					if (item.error) throw item.error;
					const results = await this.plugin.evaluateFile(file, session, signal, undefined, item.state);
					if (signal.aborted) break;
					const probabilities = new Map(results.map(result => [tagKey(result.tagName), result.probability]));
					const eligible = results.filter(result => isEligible(result, session.threshold));
					const existing = await this.plugin.readFileTags(file);
					const plan = planTagChanges(existing, eligible.map(result => result.tagName), new Set<string>(), false);
					if (signal.aborted) break;
					finished = true;
					if (plan.add.length || plan.remove.length) {
						this.scanned.push({ file, existing, plan, probabilities, approved: true, status: "pending" });
						this.added += plan.add.length;
						this.removed += plan.remove.length;
						this.modified++;
					} else {
						this.unchanged++;
					}
				} catch (error) {
					if (error instanceof ModelError && error.code === "cancelled") break;
					this.failed++;
					finished = true;
					this.failedEntries.push({ file, error: this.plugin.errorText(error) });
					// Stop the scan when no key can serve the request any more.
					if (error instanceof ModelError && (error.code === "config" || error.code === "quota" || (error.code === "http" && [401, 402, 403, 404, 429].includes(error.status)))) this.controller?.abort();
				} finally {
					activeFiles.delete(file.path);
					updateActiveFilesDisplay();
					if (finished) this.processed++;
					this.scheduleRefresh();
				}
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
						const summary = this.formatBackgroundNotice();
						let notice: Notice | undefined;
						if ((hasChanges || this.failed > 0) && typeof document !== "undefined") {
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
				if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = false;
				this.start.disabled = false;
				this.stop.disabled = false;
				this.stop.setText(this.tr("batch.close"));
				this.start.setText(this.tr("batch.rescanButton"));
				this.currentFile.setText("");
				this.backgroundBtn.addClass("is-hidden");
				this.backgroundBtn.removeAttribute("disabled");
				if (aborted) {
					this.progress.status.setText(this.tr("batch.scanStopped", { processed: this.classifiedCount(), total: this.total }));
					new Notice(this.tr("batch.scanCancelled"));
				} else {
					this.progress.status.setText(this.tr("batch.scanComplete", { processed: this.classifiedCount(), total: this.total }));
					new Notice(this.failed
						? this.tr("batch.withErrors", { failed: this.failed })
						: hasChanges ? this.tr("batch.scanDone") : this.tr("batch.nothingToApply"));
				}
				this.renderReview();
				this.renderErrors();
				this.refresh();
			}
		}
	}

	private formatBackgroundNotice(): string {
		const count = this.scanned.length;
		if (count > 0 && this.failed > 0) {
			return this.tr("batch.backgroundDoneWithErrors", { count, failed: this.failed });
		}
		if (count > 0) {
			return this.tr("batch.backgroundDone", { count });
		}
		if (this.failed > 0) {
			return this.tr("batch.backgroundFailedOnly", { failed: this.failed });
		}
		return this.tr("batch.backgroundNothing");
	}

	/** Applies a single approved note change directly from the review list. */
	private async applyEntry(entry: BatchScanEntry) {
		if (this.running || this.applying || this.closed || entry.status === "applied") return;
		if (this.plugin.batchRunning) {
			this.progress.status.setText(this.tr("batch.busy"));
			return;
		}
		this.running = this.plugin.batchRunning = true;
		this.applying = true;
		this.start.disabled = true;
		this.applyBtn.disabled = true;
		this.picker.setDisabled(true);
		this.toggleThresholdPanel(false);
		if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = true;
		this.syncReviewItem(entry);
		try {
			await this.plugin.applyTagPlan(entry.file, entry.plan);
			entry.status = "applied";
			entry.approved = false;
			entry.error = undefined;
		} catch (error) {
			entry.status = "failed";
			entry.error = this.plugin.errorText(error);
			this.failed++;
		} finally {
			this.running = this.plugin.batchRunning = false;
			this.applying = false;
			if (!this.closed) {
				this.start.disabled = false;
				this.picker.setDisabled(false);
				if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = false;
				this.syncReviewItem(entry);
				this.refresh();
			}
		}
	}

	/** Writes only the approved pending plans after the user explicitly confirms. */
	private async applyScanned() {
		const entries = this.approvedPendingEntries();
		if (this.running || this.closed || !entries.length) return;
		if (this.plugin.batchRunning) {
			this.progress.status.setText(this.tr("batch.busy"));
			return;
		}
		this.running = this.plugin.batchRunning = true;
		this.applying = true;
		this.showingAppliedStats = true;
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
		this.toggleThresholdPanel(false);
		if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = true;
		this.stop.disabled = false;
		this.stop.setText(this.tr("batch.stopApplyButton"));
		this.progress.status.setText(this.tr("batch.applyingStatus", { processed: 0, total: this.applyTotal }));
		this.progress.update(0, this.applyTotal);
		this.renderReview();
		try {
			for (const entry of entries) {
				if (signal.aborted) break;
				try {
					const written = await this.plugin.applyTagPlan(entry.file, entry.plan);
					this.added += written.added.length;
					this.removed += written.removed.length;
					if (written.modified) this.modified++;
					entry.status = "applied";
					entry.approved = false;
					entry.error = undefined;
				} catch (error) {
					this.failed++;
					entry.status = "failed";
					entry.error = this.plugin.errorText(error);
				} finally {
					this.applyProcessed++;
					if (!this.closed) this.syncReviewItem(entry);
					this.scheduleRefresh();
				}
			}
		} finally {
			if (this.controller) this.plugin.releaseController(this.controller);
			this.running = this.plugin.batchRunning = false;
			this.applying = false;
			if (!this.closed) {
				const aborted = signal.aborted;
				const key = aborted ? "batch.applyCancelled" : this.failed ? "batch.withErrors" : "batch.applyDone";
				this.picker.setDisabled(false);
				if (this.thresholdTriggerEl) this.thresholdTriggerEl.disabled = false;
				this.start.disabled = false;
				this.stop.disabled = false;
				this.start.setText(this.tr("batch.rescanButton"));
				this.backgroundBtn.addClass("is-hidden");
				this.backgroundBtn.removeAttribute("disabled");
				this.stop.setText(this.tr("batch.close"));
				this.progress.status.setText(aborted
					? this.tr("batch.applyCancelled")
					: this.tr("batch.applyStatus", { processed: this.appliedCount(), total: this.applyTotal }));
				this.currentFile.setText("");
				this.renderReview();
				this.refresh();
				new Notice(this.tr(key, { failed: this.failed }));
			}
		}
	}

	onClose() {
		this.closed = true;
		this.isOpen = false;
		this.thresholdExpanded = false;
		this.flushThresholdSave();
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
