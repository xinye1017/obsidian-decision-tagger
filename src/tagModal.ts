import { App, Modal, Notice, Setting, setIcon } from "obsidian";
import type JevTaggerPlugin from "./main";
import type { TagDefinition } from "./jevClient";
import { t } from "./i18n";

export class TagModal extends Modal {
	plugin: JevTaggerPlugin;
	tag?: TagDefinition;
	onSaved: () => void;

	constructor(app: App, plugin: JevTaggerPlugin, tag?: TagDefinition, onSaved: () => void = () => {}) {
		super(app);
		this.plugin = plugin;
		this.tag = tag;
		this.onSaved = onSaved;
	}

	private addHelpIcon(setting: Setting, tooltip: string) {
		setting.nameEl.addClass("jev-label-with-help");
		const iconEl = setting.nameEl.createSpan({
			cls: "jev-help-icon",
			attr: {
				"aria-label": tooltip,
				tabindex: "0",
				role: "img",
			},
		});
		setIcon(iconEl, "help-circle");
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.addClass("jev-tag-modal");
		const lang = this.plugin.settings.language;
		const isEdit = !!this.tag;

		contentEl.createEl("h2", {
			text: isEdit
				? t(lang, "tagModal.editTitle", { tag: this.tag!.name })
				: t(lang, "tagModal.createTitle"),
		});

		let name = this.tag ? this.tag.name : "";
		let instructions = this.tag ? this.tag.instructions : "";
		let matchCriteria = this.tag ? this.tag.matchCriteria : "";
		let otherCriteria = this.tag ? this.tag.otherCriteria : "";

		// 1. Tag Name
		new Setting(contentEl)
			.setName(t(lang, "tagModal.name"))
			.addText((text) => {
				text.setPlaceholder(t(lang, "tagModal.namePlaceholder"))
					.setValue(name)
					.onChange((val) => {
						name = val;
					});
			});

		// 2. Instructions / Question
		const instructionsSetting = new Setting(contentEl)
			.setName(t(lang, "tagModal.instructions"))
			.addTextArea((ta) => {
				ta.setPlaceholder(t(lang, "tagModal.instructionsPlaceholder"))
					.setValue(instructions)
					.onChange((val) => {
						instructions = val;
					});
				ta.inputEl.rows = 2;
				ta.inputEl.addClass("jev-modal-textarea");
			});
		this.addHelpIcon(instructionsSetting, t(lang, "tagModal.instructionsDesc"));

		// 3. Match Criteria
		const matchSetting = new Setting(contentEl)
			.setName(t(lang, "tagModal.matchCriteria"))
			.addTextArea((ta) => {
				ta.setPlaceholder(t(lang, "tagModal.matchCriteriaPlaceholder"))
					.setValue(matchCriteria)
					.onChange((val) => {
						matchCriteria = val;
					});
				ta.inputEl.rows = 2;
				ta.inputEl.addClass("jev-modal-textarea");
			});
		this.addHelpIcon(matchSetting, t(lang, "tagModal.matchCriteriaDesc"));

		// 4. Other Criteria
		const otherSetting = new Setting(contentEl)
			.setName(t(lang, "tagModal.otherCriteria"))
			.addTextArea((ta) => {
				ta.setPlaceholder(t(lang, "tagModal.otherCriteriaPlaceholder"))
					.setValue(otherCriteria)
					.onChange((val) => {
						otherCriteria = val;
					});
				ta.inputEl.rows = 2;
				ta.inputEl.addClass("jev-modal-textarea");
			});
		this.addHelpIcon(otherSetting, t(lang, "tagModal.otherCriteriaDesc"));

		// 5. Buttons
		const btnContainer = contentEl.createDiv({ cls: "modal-button-container" });

		const cancelBtn = btnContainer.createEl("button", {
			text: t(lang, "tagModal.cancelButton"),
		});
		cancelBtn.onclick = () => this.close();

		const submitBtn = btnContainer.createEl("button", {
			cls: "mod-cta",
			text: isEdit ? t(lang, "tagModal.saveButton") : t(lang, "tagModal.createButton"),
		});

		submitBtn.onclick = async () => {
			submitBtn.disabled = true;
			try {
				if (isEdit && this.tag) {
					const original = this.tag;
					const renamed = name.replace(/^#/, "").trim();
					// Criteria first, so that a rename sees hand written criteria and
					// leaves them alone instead of regenerating over the edit.
					if (original.instructions !== instructions || original.matchCriteria !== matchCriteria || original.otherCriteria !== otherCriteria) {
						await this.plugin.updateTagDefinition(original.name, { instructions, matchCriteria, otherCriteria });
					}
					if (renamed !== original.name) {
						const result = await this.plugin.renameTag(original.name, renamed);
						new Notice(t(lang, "tagModal.renameSuccess", { from: result.from, to: result.to, notes: result.notes }));
					} else {
						new Notice(t(lang, "tagModal.editSuccess", { tag: original.name }));
					}
				} else {
					const cleanName = name.replace(/^#/, "").trim();
					await this.plugin.addTagDefinition({
						name: cleanName,
						instructions,
						matchCriteria,
						otherCriteria,
						enabled: true,
					});
					new Notice(t(lang, "tagModal.createSuccess", { tag: cleanName }));
				}
				this.onSaved();
				this.close();
			} catch (err: unknown) {
				new Notice(err instanceof Error ? err.message : String(err));
				submitBtn.disabled = false;
			}
		};
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}
