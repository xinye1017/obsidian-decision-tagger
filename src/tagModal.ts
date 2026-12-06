import { App, Modal, Notice, Setting, setIcon, type TextAreaComponent } from "obsidian";
import type JevTaggerPlugin from "./main";
import type { TagDefinition } from "./jevClient";
import { DeleteTagConfirmModal } from "./deleteTagModal";
import { t } from "./i18n";
import { isDefaultPrompt, promptDefaults } from "./tagPrompts";

export class TagModal extends Modal {
	plugin: JevTaggerPlugin;
	tag?: TagDefinition;
	onSaved: () => void;
	private closeHelpPopover: (() => void) | null = null;

	constructor(app: App, plugin: JevTaggerPlugin, tag?: TagDefinition, onSaved: () => void = () => {}) {
		super(app);
		this.plugin = plugin;
		this.tag = tag;
		this.onSaved = onSaved;
	}

	private addHelpIcon(setting: Setting, tooltip: string) {
		setting.nameEl.addClass("jev-label-with-help");
		const iconEl = setting.nameEl.createEl("button", {
			cls: "jev-help-icon",
			attr: {
				type: "button",
				"aria-label": tooltip,
				"aria-expanded": "false",
			},
		});
		setIcon(iconEl, "help-circle");

		iconEl.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			const alreadyOpen = iconEl.hasClass("is-pinned");
			this.closeHelpPopover?.();
			if (alreadyOpen) return;

			iconEl.removeAttribute("aria-label");
			iconEl.setAttribute("aria-expanded", "true");
			iconEl.addClass("is-pinned");

			const host = (this as unknown as { containerEl?: HTMLElement }).containerEl ?? this.modalEl ?? document.body;
			const popover = host.createDiv({
				cls: "jev-help-popover",
				text: tooltip,
			});
			popover.addEventListener("click", (e) => e.stopPropagation());

			const rect = iconEl.getBoundingClientRect();
			const popRect = popover.getBoundingClientRect();
			const width = popRect.width || 240;
			const height = popRect.height || 60;
			const left = Math.min(
				Math.max(12, rect.left + rect.width / 2 - width / 2),
				window.innerWidth - width - 12
			);
			const top = rect.top >= height + 16
				? rect.top - height - 8
				: rect.bottom + 8;
			popover.style.left = `${left}px`;
			popover.style.top = `${top}px`;

			const close = () => {
				document.removeEventListener("click", onDocClick, true);
				popover.remove();
				iconEl.removeClass("is-pinned");
				iconEl.setAttribute("aria-expanded", "false");
				iconEl.setAttribute("aria-label", tooltip);
				if (this.closeHelpPopover === close) this.closeHelpPopover = null;
			};
			const onDocClick = (e: MouseEvent) => {
				const target = e.target as Node | null;
				if (target && (iconEl.contains(target) || popover.contains(target))) return;
				close();
			};

			this.closeHelpPopover = close;
			window.setTimeout(() => {
				if (this.closeHelpPopover === close) {
					document.addEventListener("click", onDocClick, true);
				}
			}, 0);
		});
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
		let instructionsEdited = !!this.tag && !isDefaultPrompt("instructions", instructions, name);
		let matchCriteriaEdited = !!this.tag && !isDefaultPrompt("matchCriteria", matchCriteria, name);
		let otherCriteriaEdited = !!this.tag && !isDefaultPrompt("otherCriteria", otherCriteria, name);
		let instructionsInput: TextAreaComponent | undefined;
		let matchCriteriaInput: TextAreaComponent | undefined;
		let otherCriteriaInput: TextAreaComponent | undefined;

		// 1. Tag Name
		new Setting(contentEl)
			.setName(t(lang, "tagModal.name"))
			.addText((text) => {
				text.setPlaceholder(t(lang, "tagModal.namePlaceholder"))
					.setValue(name)
					.onChange((val) => {
						name = val;
						const defaults = promptDefaults(val, lang);
						if (!defaults) return;
						if (!instructionsEdited) {
							instructions = defaults.instructions;
							instructionsInput?.setValue(instructions);
						}
						if (!matchCriteriaEdited) {
							matchCriteria = defaults.matchCriteria;
							matchCriteriaInput?.setValue(matchCriteria);
						}
						if (!otherCriteriaEdited) {
							otherCriteria = defaults.otherCriteria;
							otherCriteriaInput?.setValue(otherCriteria);
						}
					});
			});

		const advanced = contentEl.createEl("details", { cls: "jev-advanced-settings" });
		advanced.createEl("summary", { text: t(lang, "tagModal.advanced") });
		const advancedBody = advanced.createDiv({ cls: "jev-advanced-body" });

		// 2. Instructions / Question
		const instructionsSetting = new Setting(advancedBody)
			.setName(t(lang, "tagModal.instructions"))
			.addTextArea((ta) => {
				instructionsInput = ta;
				ta.setPlaceholder(t(lang, "tagModal.instructionsPlaceholder"))
					.setValue(instructions)
					.onChange((val) => {
						instructions = val;
						instructionsEdited = true;
					});
				ta.inputEl.rows = 2;
				ta.inputEl.addClass("jev-modal-textarea");
			});
		this.addHelpIcon(instructionsSetting, t(lang, "tagModal.instructionsDesc"));

		// 3. Match Criteria
		const matchSetting = new Setting(advancedBody)
			.setName(t(lang, "tagModal.matchCriteria"))
			.addTextArea((ta) => {
				matchCriteriaInput = ta;
				ta.setPlaceholder(t(lang, "tagModal.matchCriteriaPlaceholder"))
					.setValue(matchCriteria)
					.onChange((val) => {
						matchCriteria = val;
						matchCriteriaEdited = true;
					});
				ta.inputEl.rows = 2;
				ta.inputEl.addClass("jev-modal-textarea");
			});
		this.addHelpIcon(matchSetting, t(lang, "tagModal.matchCriteriaDesc"));

		// 4. Other Criteria
		const otherSetting = new Setting(advancedBody)
			.setName(t(lang, "tagModal.otherCriteria"))
			.addTextArea((ta) => {
				otherCriteriaInput = ta;
				ta.setPlaceholder(t(lang, "tagModal.otherCriteriaPlaceholder"))
					.setValue(otherCriteria)
					.onChange((val) => {
						otherCriteria = val;
						otherCriteriaEdited = true;
					});
				ta.inputEl.rows = 2;
				ta.inputEl.addClass("jev-modal-textarea");
			});
		this.addHelpIcon(otherSetting, t(lang, "tagModal.otherCriteriaDesc"));

		// 5. Buttons
		const btnContainer = contentEl.createDiv({ cls: "modal-button-container" });

		if (isEdit && this.tag) {
			const targetTag = this.tag;
			const deleteBtn = btnContainer.createEl("button", {
				cls: "mod-warning jev-tag-modal-delete",
				text: t(lang, "tagModal.deleteButton"),
			});
			deleteBtn.onclick = () => {
				new DeleteTagConfirmModal(this.app, this.plugin, targetTag, () => {
					this.onSaved();
					this.close();
				}).open();
			};
		}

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
		this.closeHelpPopover?.();
		const { contentEl } = this;
		contentEl.empty();
	}
}
