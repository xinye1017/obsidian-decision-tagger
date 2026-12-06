import { App, Modal, setIcon, TFile } from "obsidian";
import type JevTaggerPlugin from "./main";
import { t } from "./i18n";

/** The notes that currently carry one tag, opened from the tag library. */
export class TagNotesModal extends Modal {
	constructor(app: App, private plugin: JevTaggerPlugin, private tag: string) {
		super(app);
	}

	onOpen() {
		const lang = this.plugin.settings.language;
		this.modalEl.addClass("jev-modal-shell");
		this.contentEl.addClass("jev-tag-notes-modal");

		const notes = this.plugin.notesWithTag(this.tag)
			.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));

		const header = this.contentEl.createDiv({ cls: "jev-tagger-header" });
		header.createEl("h2", { text: t(lang, "tagNotes.title", { tag: this.tag }) });
		header.createDiv({ cls: "jev-tagger-subtitle", text: t(lang, "tagNotes.count", { count: notes.length }) });

		if (notes.length === 0) {
			this.contentEl.createDiv({ cls: "jev-tag-notes-empty", text: t(lang, "tagNotes.empty", { tag: this.tag }) });
		} else {
			const list = this.contentEl.createDiv({ cls: "jev-tag-notes-list" });
			for (const file of notes) this.renderNote(list, file, lang);
		}

		const footer = this.contentEl.createDiv({ cls: "jev-actions-footer" });
		const close = footer.createEl("button", { text: t(lang, "tagNotes.close") });
		close.onclick = () => this.close();
	}

	private renderNote(list: HTMLElement, file: TFile, lang: JevTaggerPlugin["settings"]["language"]) {
		const item = list.createEl("button", {
			cls: "jev-tag-notes-item",
			attr: { type: "button", "aria-label": t(lang, "tagNotes.openNote", { name: file.basename }) },
		});
		const icon = item.createSpan({ cls: "jev-tag-notes-icon" });
		setIcon(icon, "file-text");
		item.createSpan({ cls: "jev-tag-notes-name", text: file.basename });
		const slash = file.path.lastIndexOf("/");
		if (slash > 0) item.createSpan({ cls: "jev-tag-notes-path", text: file.path.slice(0, slash) });

		item.onclick = () => {
			this.close();
			void this.app.workspace.getLeaf(false).openFile(file);
		};
	}

	onClose() {
		this.contentEl.empty();
	}
}
