import { App, Modal, Notice, TFile } from "obsidian";
import type { NoteEvaluationResult } from "./jevClient";
import type JevTaggerPlugin from "./main";
import { t, TranslationKey } from "./i18n";
import { isEligible, ModelError } from "./modelClient";
import { ProgressView } from "./progressView";

export class TagSuggestModal extends Modal {
	private results: NoteEvaluationResult[] = [];
	private existingTags = new Set<string>();
	private controller?: AbortController;
	private closed = false;
	private writing = false;
	private analyzing = false;
	private started = false;
	private threshold = 0.7;
	private error = "";
	private bodyEl!: HTMLElement;
	private thresholdBadge!: HTMLSpanElement;
	private saveTimer = 0;
	constructor(app: App, private plugin: JevTaggerPlugin, private file: TFile) { super(app); }
	private tr(key: TranslationKey, params?: Record<string, string | number>): string { return t(this.plugin.settings.language, key, params); }
	private header() {
		const header = this.contentEl.createDiv({ cls: "jev-tagger-header" });
		header.createEl("h2", { text: this.file.basename });
	}
	private clampThreshold(value: number): number {
		return Number.isFinite(value) ? Math.min(0.95, Math.max(0.1, value)) : 0.7;
	}
	private renderShell() {
		this.contentEl.empty();
		this.header();
		this.renderControls();
		this.bodyEl = this.contentEl.createDiv({ cls: "jev-note-body" });
	}
	private renderControls() {
		const bar = this.contentEl.createDiv({ cls: "jev-note-controls" });
		const threshold = bar.createEl("label", { cls: "jev-note-threshold" });
		threshold.createSpan({ cls: "jev-note-control-label", text: this.tr("settings.threshold.name") });
		const slider = threshold.createEl("input", {
			cls: "jev-note-threshold-slider",
			attr: {
				type: "range",
				min: "10",
				max: "95",
				step: "1",
				value: String(Math.round(this.threshold * 100)),
				"aria-label": this.tr("settings.threshold.name"),
			},
		});
		this.thresholdBadge = threshold.createSpan({
			cls: "jev-threshold-badge",
			text: `${Math.round(this.threshold * 100)}%`,
		});
		slider.oninput = () => this.setThreshold(Number(slider.value) / 100);
		slider.onchange = () => this.flushThresholdSave();
		const auto = bar.createEl("label", { cls: "jev-note-autostart" });
		const toggle = auto.createEl("input", { attr: { type: "checkbox" } });
		toggle.checked = this.plugin.settings.autoStartClassification;
		auto.createSpan({ text: this.tr("tagSuggest.autoStart") });
		toggle.onchange = () => {
			this.plugin.settings.autoStartClassification = toggle.checked;
			void this.plugin.saveSettings();
			if (toggle.checked && !this.started) void this.analyze();
		};
	}
	private setThreshold(value: number) {
		this.threshold = Math.round(this.clampThreshold(value) * 100) / 100;
		this.plugin.settings.confidenceThreshold = this.threshold;
		this.thresholdBadge?.setText(`${Math.round(this.threshold * 100)}%`);
		if (this.results.length && !this.analyzing && !this.writing) this.renderResults();
		this.scheduleThresholdSave();
	}
	private scheduleThresholdSave() {
		window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = 0;
			void this.plugin.saveSettings();
		}, 300);
	}
	private flushThresholdSave() {
		if (!this.saveTimer) return;
		window.clearTimeout(this.saveTimer);
		this.saveTimer = 0;
		void this.plugin.saveSettings();
	}
	private renderIdle() {
		this.bodyEl.empty();
		this.bodyEl.createDiv({ cls: "jev-note-idle-hint", text: this.tr("tagSuggest.idleHint") });
		const footer = this.bodyEl.createDiv({ cls: "jev-actions-footer" });
		footer.createEl("button", { text: this.tr("tagSuggest.close") }).onclick = () => this.close();
		footer.createEl("button", { text: this.tr("tagSuggest.startButton"), cls: "mod-cta" }).onclick = () => void this.analyze();
	}
	async onOpen() {
		this.closed = false;
		this.modalEl.addClass("jev-modal-shell");
		this.contentEl.addClass("jev-tagger-modal");
		this.threshold = this.clampThreshold(Number(this.plugin.settings.confidenceThreshold));
		this.renderShell();
		if (this.plugin.settings.autoStartClassification) void this.analyze();
		else this.renderIdle();
	}
	private async analyze() {
		if (this.closed || this.analyzing) return;
		this.analyzing = true;
		this.started = true;
		this.error = "";
		this.bodyEl.empty();
		const progress = new ProgressView(this.bodyEl, this.plugin.settings.language);
		progress.indeterminate();
		this.controller = this.plugin.createController();
		try {
			const session = this.plugin.createEvaluationSession();
			this.threshold = this.clampThreshold(session.threshold);
			this.thresholdBadge?.setText(`${Math.round(this.threshold * 100)}%`);
			const cache = this.app.metadataCache.getFileCache(this.file);
			const raw: unknown = cache?.frontmatter?.["tags"];
			const rawTags = Array.isArray(raw)
				? raw.map((t: unknown) => String(t).replace(/^#/, ""))
				: typeof raw === "string"
				? raw.split(/[\s,]+/).map((t: string) => t.replace(/^#/, ""))
				: [];
			this.existingTags = new Set(rawTags);
			this.results = await this.plugin.evaluateFile(this.file, session, this.controller.signal, stage => {
				if (this.closed) return;
				progress.status.setText(this.tr(`progress.${stage}`));
			});
			if (!this.closed) this.renderResults();
		} catch (error) {
			if (this.closed || (error instanceof ModelError && error.code === "cancelled")) return;
			this.bodyEl.empty();
			this.bodyEl.createDiv({ cls: "jev-inline-error", text: this.tr("tagSuggest.analysisFailed", { error: this.plugin.errorText(error) }), attr: { role: "alert" } });
			const footer = this.bodyEl.createDiv({ cls: "jev-actions-footer" });
			footer.createEl("button", { text: this.tr("tagSuggest.close") }).onclick = () => this.close();
			footer.createEl("button", { text: this.tr("result.retry"), cls: "mod-cta" }).onclick = () => void this.analyze();
		} finally {
			this.analyzing = false;
			this.plugin.releaseController(this.controller);
		}
	}
	private renderResults() {
		if (this.closed) return;
		this.bodyEl.empty();
		const recommended = this.results.filter(result => isEligible(result, this.threshold));
		const other = this.results.filter(result => !isEligible(result, this.threshold));
		this.bodyEl.createDiv({ cls: "jev-result-summary", text: this.tr("tagSuggest.relatedTags"), attr: { tabindex: "-1" } });
		if (this.error) this.bodyEl.createDiv({ cls: "jev-inline-error", text: this.error, attr: { role: "alert" } });
		const list = this.bodyEl.createDiv({ cls: "jev-tag-list" });
		if (!recommended.length) list.createDiv({ cls: "jev-tag-empty-state", text: this.tr("tagSuggest.empty") });
		recommended.forEach(result => this.renderTag(list, result, true));
		if (other.length) {
			const details = this.bodyEl.createEl("details", { cls: "jev-other-results" });
			details.createEl("summary", { text: this.tr("result.low", { count: other.length }) });
			const body = details.createDiv({ cls: "jev-other-results-body" });
			body.createDiv({ cls: "jev-score-note", text: this.tr("result.lowHint") });
			other.forEach(result => this.renderTag(body, result, false));
		}
		const footer = this.bodyEl.createDiv({ cls: "jev-actions-footer" });
		footer.createEl("button", { text: this.tr("tagSuggest.close") }).onclick = () => this.close();
		const pending = recommended.filter(result => !this.existingTags.has(result.tagName));
		if (pending.length) {
			const button = footer.createEl("button", { cls: "mod-cta", text: this.tr("tagSuggest.applyAllButton", { count: pending.length }) });
			button.disabled = this.writing;
			button.onclick = () => this.apply(pending.map(result => result.tagName));
		}
	}
	private renderTag(container: HTMLElement, result: NoteEvaluationResult, recommended: boolean) {
		const existing = this.existingTags.has(result.tagName);
		const row = container.createDiv({ cls: `jev-tag-item ${recommended ? "is-recommended" : "is-muted"}` });
		const info = row.createDiv({ cls: "jev-tag-info" });
		const name = info.createDiv({ cls: "jev-tag-name-row" });
		name.createSpan({ cls: "jev-tag-badge", text: `#${result.tagName}` });
		name.createSpan({ cls: "jev-tag-existing", text: this.tr(existing ? "tagSuggest.alreadyTagged" : recommended ? "result.recommended" : "result.below") });
		const actions = row.createDiv({ cls: "jev-tag-actions" });
		actions.createSpan({ cls: "jev-confidence-score", text: `${Math.round(result.probability * 100)}%` });
		if (!existing) {
			const button = actions.createEl("button", { cls: "jev-btn-add", text: this.tr("tagSuggest.addButton"), attr: { "aria-label": `${this.tr("tagSuggest.addButton")} #${result.tagName}` } });
			button.disabled = this.writing;
			button.onclick = () => this.apply([result.tagName]);
		}
		const track = row.createDiv({ cls: "jev-score-track" });
		track.createEl("meter", { cls: "jev-score-meter", attr: { min: "0", max: "1", value: String(result.probability), "aria-label": `#${result.tagName}`, "aria-valuetext": `${Math.round(result.probability * 100)}%` } });
		const marker = track.createSpan({ cls: "jev-threshold-marker", attr: { "aria-hidden": "true" } });
		marker.style.left = `${this.threshold * 100}%`;
	}
	private async apply(tags: string[]) {
		if (this.writing || this.closed) return;
		this.writing = true; this.error = "";
		this.contentEl.querySelectorAll<HTMLButtonElement>(".jev-btn-add, .mod-cta").forEach(button => button.disabled = true);
		let added = 0;
		try {
			for (const tag of tags) {
				if (this.closed) break;
				if (await this.plugin.addTagToFile(this.file, tag)) added++;
				this.existingTags.add(tag);
			}
			if (added) new Notice(this.tr("notice.applyAllSuccess", { count: added }));
		} catch (error) { this.error = this.tr("result.writeFailed", { error: this.plugin.errorText(error) }); }
		finally {
			this.writing = false; this.renderResults();
			if (!this.closed) this.contentEl.querySelector<HTMLElement>(".jev-result-summary")?.focus();
		}
	}
	onClose() {
		this.closed = true;
		this.controller?.abort();
		this.flushThresholdSave();
		this.contentEl.empty();
	}
}
