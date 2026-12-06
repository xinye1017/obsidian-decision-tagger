import { App, Modal, Notice } from "obsidian";
import type JevTaggerPlugin from "./main";
import type { TagDefinition } from "./jevClient";
import { t } from "./i18n";

export class DeleteTagConfirmModal extends Modal {
	tag: TagDefinition;
	plugin: JevTaggerPlugin;
	onDeleted: () => void;

	constructor(app: App, plugin: JevTaggerPlugin, tag: TagDefinition, onDeleted: () => void) {
		super(app);
		this.plugin = plugin;
		this.tag = tag;
		this.onDeleted = onDeleted;
	}

	onOpen() {
		const { contentEl } = this;
		const lang = this.plugin.settings.language;

		contentEl.createEl("h2", {
			text: t(lang, "settings.tagLibrary.deleteConfirmTitle", { tag: this.tag.name }),
		});

		contentEl.createEl("p", {
			text: t(lang, "settings.tagLibrary.deleteConfirmDesc", { tag: this.tag.name }),
			cls: "setting-item-description",
		});

		const btnContainer = contentEl.createDiv({ cls: "modal-button-container" });

		const cancelBtn = btnContainer.createEl("button", {
			text: t(lang, "settings.tagLibrary.cancel"),
		});
		cancelBtn.onclick = () => this.close();

		const confirmBtn = btnContainer.createEl("button", {
			cls: "mod-warning",
			text: t(lang, "settings.tagLibrary.deleteButton"),
		});

		confirmBtn.onclick = async () => {
			confirmBtn.disabled = true;
			confirmBtn.setText(t(lang, "settings.tagLibrary.deleting"));
			try {
				const result = await this.plugin.removeTagFromVault(this.tag.name);
				new Notice(
					t(lang, "settings.tagLibrary.deleteSuccess", {
						tag: this.tag.name,
						count: result.affectedNotes,
					})
				);
				this.onDeleted();
				this.close();
			} catch (err: unknown) {
				new Notice(
					t(lang, "settings.tagLibrary.deleteFailed", {
						error: err instanceof Error ? err.message : String(err),
					})
				);
				confirmBtn.disabled = false;
				confirmBtn.setText(t(lang, "settings.tagLibrary.deleteButton"));
			}
		};
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}
