import { getAllTags, Notice, Plugin, TFile, type EventRef } from "obsidian";
import { NoteEvaluationResult, TagDefinition } from "./jevClient";
import { ModelClient, ModelError, migrateModels, isEligible, ModelProfile, PROVIDERS } from "./modelClient";
import { KeyPool, sameKeys } from "./keyPool";
import { hasFrontmatter, splitFrontmatter, withEmptyFrontmatter } from "./frontmatter";
import { inlineTags, normalizeTagName, parseFrontmatterTags, stripInlineTag, stripInlineTags, TagPlan, tagKey } from "./tags";
import { DEFAULT_SETTINGS, JevTaggerSettings, JevTaggerSettingTab } from "./settings";
import { TagSuggestModal } from "./tagSuggestModal";
import { BatchTagModal, isScannablePath } from "./batchTagModal";
import { TagModal } from "./tagModal";
import { t, TranslationKey } from "./i18n";
import { promptDefaults, renamedDefaultPrompts, translateDefaultPrompts } from "./tagPrompts";
import { TagIndex } from "./tagIndex";

const LEGACY_DEFAULT_TAG_RULES = [
	{
		name: "异常检测",
		instructions: "Is this note primarily about image anomaly detection or anomaly segmentation?",
		matchCriteria: "Computer vision anomaly detection, defect localization, and benchmark experiments.",
		otherCriteria: "General database schemas, web engineering, reading lists, or thesis checklists.",
	},
	{
		name: "社交媒体",
		instructions: "Is this note primarily about social media, creator accounts, or tweets?",
		matchCriteria: "Social platforms, creator profiles, tweet drafts, or audience growth.",
		otherCriteria: "Machine learning research, backend coding, or internal project planning.",
	},
	{
		name: "资讯",
		instructions: "Does this note primarily record recent news, announcements, or industry developments?",
		matchCriteria: "The note reports or aggregates external news, model releases, company updates, or daily roundups.",
		otherCriteria: "An evergreen tutorial, research explanation, personal plan, or general design document.",
	},
	{
		name: "AI",
		instructions: "Is this note primarily about artificial intelligence models, AI agents, or AI tools?",
		matchCriteria: "Artificial intelligence models, AI agents, LLM prompting, or AI tools.",
		otherCriteria: "General software development, database administration, UI styling, or personal notes.",
	},
];

/** What one `applyTagPlan` call actually wrote, as opposed to what it planned. */
export interface TagPlanResult {
	added: string[];
	removed: string[];
	modified: boolean;
}

export default class JevTaggerPlugin extends Plugin {
	settings!: JevTaggerSettings;
	batchRunning = false;
	/** Shared by every session so rotation continues across notes and commands. */
	keyPool = new KeyPool();
	private controllers = new Set<AbortController>();
	private batchModal?: BatchTagModal;
	private tagIndex?: TagIndex;

	private tr(key: TranslationKey, params?: Record<string, string | number>): string {
		return t(this.settings.language, key, params);
	}

	async onload() {
		await this.loadSettings();

		// Add Ribbon Icon on the left bar
		this.addRibbonIcon("tags", this.tr("plugin.ribbon"), (evt: MouseEvent) => {
			const activeFile = this.app.workspace.getActiveFile();
			if (activeFile) {
				new TagSuggestModal(this.app, this, activeFile).open();
			} else {
				new Notice(this.tr("notice.noActiveFile"));
			}
		});
		this.addRibbonIcon("layers", this.tr("plugin.ribbonBatch"), () => {
			this.openBatchPanel();
		});

		// Add Command: Open Suggestion Modal
		this.addCommand({
			id: "jev-suggest-tags",
			name: this.tr("command.suggestTags"),
			checkCallback: (checking: boolean) => {
				const activeFile = this.app.workspace.getActiveFile();
				if (activeFile) {
					if (!checking) {
						new TagSuggestModal(this.app, this, activeFile).open();
					}
					return true;
				}
				return false;
			},
		});

		// Add Command: Quick Auto-Apply High-Confidence Tags
		this.addCommand({
			id: "jev-auto-apply-tags",
			name: this.tr("command.autoApply"),
			checkCallback: (checking: boolean) => {
				const activeFile = this.app.workspace.getActiveFile();
				if (activeFile) {
					if (!checking) {
						void this.autoApplyTags(activeFile);
					}
					return true;
				}
				return false;
			},
		});

		// Add Command: Batch Tag All Notes
		this.addCommand({
			id: "jev-batch-tag-all",
			name: this.tr("command.batchTagAll"),
			callback: () => {
				this.openBatchPanel();
			},
		});

		// Add Command: Detect and Sync Vault Tags
		this.addCommand({
			id: "jev-sync-vault-tags",
			name: this.tr("command.syncVaultTags"),
			callback: async () => {
				await this.detectAndSyncVaultTags();
			},
		});

		// Add Command: Create New Tag
		this.addCommand({
			id: "jev-create-tag",
			name: this.tr("command.createTag"),
			callback: () => {
				new TagModal(this.app, this).open();
			},
		});

		// Add Context Menu Item
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (file instanceof TFile && file.extension === "md") {
					menu.addItem((item) => {
						item
							.setTitle(this.tr("menu.suggestTags"))
							.setIcon("tags")
							.onClick(() => {
								new TagSuggestModal(this.app, this, file).open();
							});
					});
				}
			})
		);

		// Add Settings Tab
		this.addSettingTab(new JevTaggerSettingTab(this.app, this));
		this.tagIndex = new TagIndex(
			() => this.app.vault.getMarkdownFiles(),
			file => this.app.metadataCache?.getFileCache?.(file) ?? null,
		);
		this.registerEvent(this.app.metadataCache.on("changed", () => this.tagIndex?.changed()));
		this.registerEvent(this.app.metadataCache.on("deleted", () => this.tagIndex?.changed()));
		this.registerEvent(this.app.vault.on("rename", () => {
			this.tagIndex?.changed();
		}));
	}

	onunload() {
		this.controllers.forEach(controller => controller.abort());
		this.batchModal?.dispose();
	}

	/** Reopens the same panel so a background scan keeps its progress and results. */
	public openBatchPanel(): void {
		if (this.batchModal?.isOpenPanel()) return;
		if (!this.batchModal) {
			this.batchModal = new BatchTagModal(this.app, this);
			this.batchModal.registerCountInvalidation();
		}
		this.batchModal.open();
	}

	syncActiveModel() {
		const provider = this.settings.provider || "typesafe";
		const config = PROVIDERS[provider] || PROVIDERS.typesafe;
		if (!Array.isArray(this.settings.apiKeys?.[provider])) {
			this.settings.apiKeys = { ...this.settings.apiKeys, [provider]: [] };
		}
		if (!Array.isArray(this.settings.models)) {
			this.settings.models = [];
		}
		let target = this.settings.models.find(m => m.id === provider);
		if (!target) {
			target = {
				id: config.id,
				name: config.name,
				endpoint: config.endpoint,
				model: config.model,
			};
			this.settings.models.push(target);
		} else {
			target.name = config.name;
			target.endpoint = config.endpoint;
			target.model = (typeof target.model === "string" && target.model.trim()) ? target.model : config.model;
		}
		this.settings.activeModelId = provider;
	}

	/** Rebuilds the pool only when the configured keys changed, so recorded statuses survive. */
	syncKeyPool() {
		const keys = this.settings.apiKeys?.[this.settings.provider] || [];
		if (!sameKeys(this.keyPool.keys, keys)) this.keyPool = new KeyPool(keys);
	}

	async loadSettings() {
		const savedData = (await this.loadData()) as Record<string, unknown> | null;
		const { apiKey, endpoint, ...current } = savedData || {};
		const migrated = migrateModels(savedData);
		const rawTags = savedData?.tags;
		const tags: TagDefinition[] = Array.isArray(rawTags)
			? (rawTags as Array<Partial<TagDefinition>>)
				.filter(tag => typeof tag?.name === "string" && tag.name.trim())
				.map(tag => ({
					name: tag.name!.replace(/^#/, "").trim(),
					instructions: typeof tag.instructions === "string" ? tag.instructions : "",
					matchCriteria: typeof tag.matchCriteria === "string" ? tag.matchCriteria : "",
					otherCriteria: typeof tag.otherCriteria === "string" ? tag.otherCriteria : "",
				}))
			: [];
		this.settings = { ...DEFAULT_SETTINGS, ...current, ...migrated, tags };
		this.syncActiveModel();
		this.syncKeyPool();

		let changed = false;
		// Remove unchanged built-in rules from older versions while preserving custom rules.
		if (Array.isArray(rawTags)) {
			const filteredTags = this.settings.tags.filter(
				(tag) =>
					!LEGACY_DEFAULT_TAG_RULES.some(
						(rule) =>
							tag.name === rule.name &&
							tag.instructions === rule.instructions &&
							tag.matchCriteria === rule.matchCriteria &&
							tag.otherCriteria === rule.otherCriteria
					)
			);
			if (filteredTags.length !== this.settings.tags.length) {
				this.settings.tags = filteredTags;
				changed = true;
			}
		}
		if (this.syncDefaultPromptLanguage()) changed = true;
		if (changed) await this.saveData(this.settings);
	}

	/** Keeps generated prompts in the language currently selected in the plugin. */
	public syncDefaultPromptLanguage(): boolean {
		return this.settings.tags.reduce(
			(changed, tag) => translateDefaultPrompts(tag, this.settings.language) || changed,
			false,
		);
	}

	async saveSettings() {
		this.syncActiveModel();
		this.syncKeyPool();
		await this.saveData(this.settings);
	}

	get activeModel(): ModelProfile {
		const provider = this.settings.provider || "typesafe";
		const config = PROVIDERS[provider] || PROVIDERS.typesafe;
		const found = this.settings.models?.find(model => model.id === this.settings.activeModelId);
		if (found) {
			if (found.id === "typesafe" || found.id === "openrouter") {
				found.endpoint = PROVIDERS[found.id].endpoint;
				found.model = (typeof found.model === "string" && found.model.trim()) ? found.model : PROVIDERS[found.id].model;
			}
			return found;
		}
		return { id: config.id, name: config.name, endpoint: config.endpoint, model: config.model };
	}

	createEvaluationSession(tags?: TagDefinition[]) {
		this.syncKeyPool();
		const client = new ModelClient(this.activeModel, this.keyPool);
		const selected = (tags ?? this.settings.tags).map(tag => ({ ...tag }));
		if (!selected.length) throw new Error(this.tr("error.noTags"));
		return { client, tags: selected, threshold: this.settings.confidenceThreshold };
	}

	createController() {
		const controller = new AbortController();
		this.controllers.add(controller);
		return controller;
	}

	releaseController(controller: AbortController) { this.controllers.delete(controller); }

	errorText(error: unknown): string {
		if (error instanceof ModelError) return this.tr(`error.${error.code}`, { status: error.status });
		return error instanceof Error ? error.message : this.tr("error.response");
	}

	/**
	 * Extracts clean state for Jev System-1 model evaluation
	 */
	public async buildNoteState(file: TFile): Promise<Record<string, unknown>> {
		// Obsidian's own rule: only a block that opens at byte 0 is frontmatter.
		// A looser match would swallow body content up to the next `---`, such as
		// a horizontal rule, in notes that have no frontmatter at all.
		const text = splitFrontmatter(await this.app.vault.cachedRead(file)).body.trim();
		const windowSize = 8192;
		const prefix = text.slice(0, windowSize);
		const suffix = text.length > windowSize ? text.slice(-windowSize) : prefix;
		const clean = (value: string) => value.replace(/(^|\s)#[^\s#]+/g, "$1");

		const title = file.basename;
		// Extract top headings
		const headings: string[] = [];
		const headingPattern = /^#{1,4}[ \t]+([^\r\n]+)/gm;
		let headingMatch: RegExpExecArray | null;
		while (headings.length < 8 && (headingMatch = headingPattern.exec(text))) {
			headings.push(clean(headingMatch[1]).trim());
		}

		// Representative excerpt
		let excerpt = "";
		if (text.length > 700) excerpt = clean(suffix).slice(-260);

		const state: Record<string, unknown> = {
			title: title,
			headings: headings,
			content_start: clean(prefix).slice(0, 450),
			content_excerpt: excerpt,
		};

		// Short note context enhancement
		if (text.length < 300) {
			const folder = file.parent ? file.parent.path : "";
			state["folder_context"] = `Folder location: ${folder}`;
		}

		return state;
	}

	/**
	 * Calls Jev to evaluate the note against enabled tags
	 */
	public async evaluateFile(file: TFile, session = this.createEvaluationSession(), signal?: AbortSignal, onStage?: (stage: "reading" | "evaluating") => void, preparedState?: Record<string, unknown>): Promise<NoteEvaluationResult[]> {
		onStage?.("reading");
		const state = preparedState ?? await this.buildNoteState(file);
		onStage?.("evaluating");
		return await session.client.evaluateNote(state, session.tags, signal);
	}

	/**
	 * Auto applies tags that meet the threshold
	 */
	public async autoApplyTags(file: TFile) {
		new Notice(this.tr("notice.analyzing", { name: file.basename }));
		const controller = this.createController();
		try {
			const session = this.createEvaluationSession();
			const results = await this.evaluateFile(file, session, controller.signal);
			const eligible = results.filter((r) => isEligible(r, session.threshold));

			if (eligible.length === 0) {
				new Notice(
					this.tr("notice.noEligibleTags", {
						threshold: Math.round(this.settings.confidenceThreshold * 100),
					})
				);
				return;
			}

			let addedCount = 0;
			for (const res of eligible) {
				if (controller.signal.aborted) return;
				const added = await this.addTagToFile(file, res.tagName);
				if (added) addedCount++;
			}

			if (addedCount > 0) {
				new Notice(this.tr("notice.autoApplySuccess", { count: addedCount }));
			} else {
				new Notice(this.tr("notice.tagsAlreadyExist"));
			}
		} catch (e) {
			new Notice(this.tr("notice.autoApplyFailed", { error: this.errorText(e) }));
		} finally { this.releaseController(controller); }
	}

	/**
	 * Adds one tag to the note. The empty frontmatter block is created first on
	 * purpose: processFrontMatter writes properties as plain body text into a
	 * file that has no frontmatter yet, so without it a tag on such a note
	 * lands in the note instead of in the YAML.
	 */
	public async addTagToFile(file: TFile, newTag: string): Promise<boolean> {
		const result = await this.applyTagPlan(file, { add: [newTag], remove: [] });
		return result.added.length > 0;
	}

	/**
	 * Every tag a note carries today: the frontmatter list and the inline
	 * #tags of the body. Both are read because Obsidian counts both as tags of
	 * the note, so a classification round has to compare against both.
	 *
	 * The metadata cache answers this without touching the disk whenever it
	 * already knows the note. A note the cache has not parsed yet, or a tag
	 * shape the cache does not expose, falls back to reading the file, so the
	 * answer is never narrower than what the file really says.
	 */
	public async readFileTags(file: TFile): Promise<string[]> {
		const cached = this.cachedFileTags(file);
		if (cached) return cached;
		const { frontmatter, body } = splitFrontmatter(await this.app.vault.read(file));
		const names = [...parseFrontmatterTags(frontmatter), ...inlineTags(body)];
		const seen = new Set<string>();
		return names.filter(name => {
			const key = tagKey(name);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}

	/** The cache's view of a note's tags, or null when it has none to offer. */
	private cachedFileTags(file: TFile): string[] | null {
		const cache = this.app.metadataCache?.getFileCache ? this.app.metadataCache.getFileCache(file) : null;
		if (!cache) return null;
		const tags = getAllTags(cache);
		if (!tags) return null;
		const seen = new Set<string>();
		const names: string[] = [];
		for (const raw of tags) {
			const name = String(raw).replace(/^#/, "").trim();
			if (!name) continue;
			const key = tagKey(name);
			if (seen.has(key)) continue;
			seen.add(key);
			names.push(name);
		}
		return names;
	}

	/**
	 * Writes one round's plan in a single pass over the note.
	 *
	 * The file is read once, the inline tags the plan drops are removed from
	 * that same content, and the frontmatter additions and removals then go
	 * through one processFrontMatter transaction. Adding and removing tag by
	 * tag instead would re-read the file and rewrite the YAML once per tag.
	 *
	 * The result reports what actually landed, so a caller can count and log
	 * real changes instead of assuming the plan was applied as written.
	 */
	public async applyTagPlan(file: TFile, plan: TagPlan): Promise<TagPlanResult> {
		const additions = plan.add.map(tag => tag.replace(/^#/, "").trim()).filter(Boolean);
		const removals = plan.remove.map(tag => tag.replace(/^#/, "").trim()).filter(Boolean);
		if (!additions.length && !removals.length) return { added: [], removed: [], modified: false };

		const added: string[] = [];
		const removed: string[] = [];
		let current: string | null = null;

		if (removals.length > 0) {
			current = await this.app.vault.read(file);
			const { frontmatter, body } = splitFrontmatter(current);
			// 1. Inline tags in the body, which never touches the frontmatter block.
			const nextBody = stripInlineTags(body, removals);
			// Only count a removal the body actually carried: a plan can name tags
			// the note never had, and reporting them as removed would overstate
			// what this round changed.
			const presentInline = new Set(inlineTags(body).map(tagKey));
			if (nextBody !== body) {
				// Only the body changes here, so a note without a block must not gain
				// an empty one: that would be a visible edit nobody asked for.
				const next = frontmatter + nextBody;
				if (next !== current) {
					await this.app.vault.modify(file, next);
					this.tagIndex?.changed();
					current = next;
					for (const tag of removals) {
						const key = tagKey(tag);
						if (presentInline.has(key) && !removed.some(done => tagKey(done) === key)) removed.push(tag);
					}
				}
			}
		}

		// 2. Frontmatter, in one transaction. A note without a block needs the
		// empty block first, or processFrontMatter writes the properties as
		// plain body text; a removal from a note without a block is skipped.
		const needsFrontmatterEdit = additions.length > 0 || (removals.length > 0 && current !== null && hasFrontmatter(current));
		if (needsFrontmatterEdit) {
			if (additions.length > 0) {
				if (current === null) {
					const hasCachedFm = Boolean(this.app.metadataCache?.getFileCache?.(file)?.frontmatterPosition);
					if (!hasCachedFm) {
						current = await this.app.vault.read(file);
					}
				}
				if (current !== null) {
					const ready = withEmptyFrontmatter(current);
					if (ready !== current) await this.app.vault.modify(file, ready);
				}
			}
			await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
				const written = this.writeFrontmatterTags(fm, additions, removals);
				for (const tag of written.added) if (!added.includes(tag)) added.push(tag);
				for (const tag of written.removed) if (!removed.includes(tag)) removed.push(tag);
			});
			this.tagIndex?.changed();
		}

		return { added, removed, modified: added.length > 0 || removed.length > 0 };
	}

	/**
	 * Applies additions and removals to the `tags` and `tag` frontmatter keys.
	 * Returns what changed, so a plan that is already satisfied leaves the note
	 * byte for byte identical.
	 */
	private writeFrontmatterTags(frontmatter: Record<string, unknown>, additions: string[], removals: string[]): { added: string[]; removed: string[] } {
		const added: string[] = [];
		const removed: string[] = [];
		if (!frontmatter) return { added, removed };
		const readKey = (key: string): string[] => {
			const raw = frontmatter[key];
			if (!raw) return [];
			if (Array.isArray(raw)) return raw.map(value => String(value).replace(/^#/, "").trim());
			if (typeof raw === "string") return raw.split(/[\s,]+/).map(value => value.replace(/^#/, "").trim()).filter(Boolean);
			return [];
		};
		const removalKeys = new Set(removals.map(tagKey));
		for (const key of ["tags", "tag"]) {
			const current = readKey(key);
			if (!current.length && !additions.length) continue;
			// filter/concat keep the array's own realm, which matters when a caller
			// hands in an array it still compares by identity after the write.
			for (const tag of current.filter(value => removalKeys.has(tagKey(value)))) removed.push(tag);
			const next = current.filter(value => !removalKeys.has(tagKey(value)));
			const present = new Set(next.map(tagKey));
			// Only `tags` receives additions: `tag` is a legacy key the note
			// already used, and a second list would duplicate the same tags.
			if (key === "tags") {
				for (const tag of additions) {
					if (present.has(tagKey(tag))) continue;
					present.add(tagKey(tag));
					next.push(tag);
					added.push(tag);
				}
			}
			if (next.length !== current.length || next.some((tag, index) => tag !== current[index])) {
				frontmatter[key] = next;
			}
		}
		return { added, removed };
	}

	/**
	 * Removes a tag from the frontmatter and from the note body.
	 *
	 * Kept as the single tag entry point for callers outside a batch round;
	 * it now goes through applyTagPlan so both paths write the same way.
	 */
	public async removeTagFromFile(file: TFile, tagToRemove: string): Promise<boolean> {
		const result = await this.applyTagPlan(file, { add: [], remove: [tagToRemove] });
		return result.removed.length > 0;
	}

	/**
	 * Notes whose metadata cache actually reports the tag, whether it sits in the
	 * frontmatter or inline in the body. A note the cache knows nothing about is
	 * never reported: guessing would add the tag to notes that never had it.
	 */
	public notesWithTag(tag: string): TFile[] {
		return this.getTagIndex().notesWithTag(tag);
	}

	/** Counts how many markdown notes in the vault carry each tag (deduplicated per note). */
	public countNotesByTag(): Map<string, number> {
		return this.getTagIndex().countNotesByTag();
	}

	private getTagIndex(): TagIndex {
		if (!this.tagIndex) {
			this.tagIndex = new TagIndex(
				() => this.app.vault.getMarkdownFiles(),
				file => this.app.metadataCache?.getFileCache?.(file) ?? null,
			);
		}
		return this.tagIndex;
	}

	/**
	 * Renames a tag and applies it in one go: the library rule and every note
	 * that carried the old name end up on the new one. Notes that only had the
	 * tag inline lose it there and gain it in the frontmatter, which is where
	 * this plugin keeps tags.
	 *
	 * Criteria that were generated from the old name are regenerated, so the
	 * model is not asked about a topic that no longer exists; criteria that were
	 * written by hand are left untouched.
	 */
	public async renameTag(from: string, to: string): Promise<{ notes: number; from: string; to: string }> {
		const oldName = from.replace(/^#/, "").trim();
		const newName = to.replace(/^#/, "").trim();
		if (!newName) throw new Error(this.tr("tagModal.errorEmptyName"));
		if (/\s|\//.test(newName)) throw new Error(this.tr("tagModal.errorInvalidName"));
		if (newName === oldName) return { notes: 0, from: oldName, to: newName };
		const target = this.settings.tags.find((tag) => tag.name === oldName);
		if (!target) throw new Error(this.tr("tagModal.errorMissingName", { tag: oldName }));
		if (this.settings.tags.some((tag) => tag.name.toLowerCase() === newName.toLowerCase())) {
			throw new Error(this.tr("tagModal.errorDuplicateName", { tag: newName }));
		}

		const notes = this.notesWithTag(oldName);
		for (const file of notes) {
			await this.applyTagPlan(file, { add: [newName], remove: [oldName] });
		}
		await this.waitForTagCache(notes, newName);

		const generated = renamedDefaultPrompts(target, newName, this.settings.language);
		if (generated) Object.assign(target, generated);
		target.name = newName;
		await this.saveSettings();
		return { notes: notes.length, from: oldName, to: newName };
	}

	/**
	 * The files are already written, but the settings page counts tags from the
	 * metadata cache. Wait for that cache to report the new name, otherwise the
	 * refreshed library shows the renamed tag with a count of zero.
	 */
	private async waitForTagCache(files: TFile[], tag: string): Promise<void> {
		const cache = this.app.metadataCache;
		if (!files.length || !cache?.on || !cache?.offref) return;
		const key = tagKey(tag);
		const pending = new Set(files.map(file => file.path));
		const hasTag = (file: TFile) => {
			const data = cache.getFileCache(file);
			const tags = data ? getAllTags(data) || [] : [];
			return tags.some(found => tagKey(String(found)) === key);
		};
		await new Promise<void>(resolve => {
			let ref: EventRef | null = null;
			let timer = 0;
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				window.clearTimeout(timer);
				if (ref) cache.offref(ref);
				resolve();
			};
			const check = (file: TFile) => {
				if (!pending.has(file.path) || !hasTag(file)) return;
				pending.delete(file.path);
				if (!pending.size) finish();
			};
			ref = cache.on("changed", check);
			timer = window.setTimeout(finish, 3000);
			files.forEach(check);
		});
	}

	/**
	 * Removes a tag from all notes across the vault and deletes it from the tag library
	 */
	public async removeTagFromVault(tagName: string): Promise<{ affectedNotes: number; totalNotes: number }> {
		const cleanTag = tagName.replace(/^#/, "").trim();
		const files = this.app.vault.getMarkdownFiles ? this.app.vault.getMarkdownFiles() : [];
		const carrying = new Set(this.notesWithTag(cleanTag).map((file) => file.path));
		let affectedNotes = 0;

		for (const file of files) {
			// A note the cache cannot describe is still cleaned up, as before.
			const hasTag = carrying.has(file.path) || !this.app.metadataCache?.getFileCache?.(file);
			if (hasTag) {
				const modified = await this.removeTagFromFile(file, cleanTag);
				if (modified) affectedNotes++;
			}
		}

		this.settings.tags = this.settings.tags.filter((t) => t.name !== cleanTag);
		await this.saveSettings();

		return { affectedNotes, totalNotes: files.length };
	}

	/**
	 * Scans scannable Markdown notes in the vault and synchronizes the plugin's
	 * tag library so removed vault tags are dropped while existing custom rules
	 * for surviving tags are preserved.
	 */
	public async detectAndSyncVaultTags(): Promise<{ added: number; removed: number; total: number }> {
		const vaultTags = new Map<string, { name: string; count: number }>();
		const files = this.app.vault.getMarkdownFiles();
		for (const file of files) {
			if (file.path && !isScannablePath(file.path)) continue;
			const cache = this.app.metadataCache?.getFileCache ? this.app.metadataCache.getFileCache(file) : null;
			const rawTags = cache
				? (getAllTags(cache) || [])
				: (typeof this.app.vault?.read === "function" ? await this.readFileTags(file) : []);
			const seenInFile = new Set<string>();
			for (const rawTag of rawTags) {
				const name = normalizeTagName(String(rawTag));
				if (!name || /\s|\//.test(name)) continue;
				const key = tagKey(name);
				if (!key || seenInFile.has(key)) continue;
				seenInFile.add(key);
				const entry = vaultTags.get(key);
				if (entry) entry.count++;
				else vaultTags.set(key, { name, count: 1 });
			}
		}

		const existingByKey = new Map<string, TagDefinition>();
		for (const tag of this.settings.tags) {
			const key = tagKey(tag.name);
			if (key && !existingByKey.has(key)) existingByKey.set(key, tag);
		}

		const sortedEntries = [...vaultTags.entries()]
			.sort((a, b) => b[1].count - a[1].count || a[1].name.localeCompare(b[1].name));

		let addedCount = 0;
		const nextTags: TagDefinition[] = [];
		for (const [key, entry] of sortedEntries) {
			const existing = existingByKey.get(key);
			if (existing) {
				nextTags.push(existing);
			} else {
				const defaults = promptDefaults(entry.name, this.settings.language)!;
				nextTags.push({
					name: entry.name,
					instructions: defaults.instructions,
					matchCriteria: defaults.matchCriteria,
					otherCriteria: defaults.otherCriteria,
				});
				addedCount++;
			}
		}

		const removedCount = this.settings.tags.filter((t) => !vaultTags.has(tagKey(t.name))).length;
		this.tagIndex?.changed();

		if (nextTags.length === 0 && removedCount === 0) {
			new Notice(this.tr("notice.noVaultTags"));
			return { added: 0, removed: 0, total: 0 };
		}

		const changed =
			addedCount > 0 ||
			removedCount > 0 ||
			nextTags.length !== this.settings.tags.length ||
			nextTags.some((tag, i) => tag.name !== this.settings.tags[i]?.name);

		this.settings.tags = nextTags;
		if (changed) await this.saveSettings();

		if (addedCount > 0 && removedCount > 0) {
			new Notice(this.tr("notice.vaultTagsSynced", { added: addedCount, removed: removedCount }));
		} else if (addedCount > 0) {
			new Notice(this.tr("notice.vaultTagsAdded", { added: addedCount }));
		} else if (removedCount > 0) {
			new Notice(this.tr("notice.vaultTagsRemoved", { removed: removedCount }));
		} else {
			new Notice(this.tr("notice.vaultTagsUpToDate"));
		}
		return { added: addedCount, removed: removedCount, total: nextTags.length };
	}

	/**
	 * Adds a new tag definition to settings
	 */
	public async addTagDefinition(tag: TagDefinition): Promise<boolean> {
		const cleanName = tag.name.replace(/^#/, "").trim();
		if (!cleanName) {
			throw new Error(this.tr("tagModal.errorEmptyName"));
		}
		if (/\s|\//.test(cleanName)) {
			throw new Error(this.tr("tagModal.errorInvalidName"));
		}
		const exists = this.settings.tags.some(
			(t) => t.name.toLowerCase() === cleanName.toLowerCase()
		);
		if (exists) {
			throw new Error(this.tr("tagModal.errorDuplicateName", { tag: cleanName }));
		}

		const defaults = promptDefaults(cleanName, this.settings.language)!;

		this.settings.tags.push({
			name: cleanName,
			instructions: tag.instructions?.trim() || defaults.instructions,
			matchCriteria: tag.matchCriteria?.trim() || defaults.matchCriteria,
			otherCriteria: tag.otherCriteria?.trim() || defaults.otherCriteria,
		});

		await this.saveSettings();
		return true;
	}

	/**
	 * Updates an existing tag definition in settings
	 */
	public async updateTagDefinition(originalName: string, updated: Partial<TagDefinition>): Promise<boolean> {
		const target = this.settings.tags.find((t) => t.name === originalName);
		if (!target) return false;

		const defaults = promptDefaults(originalName, this.settings.language)!;

		if (updated.instructions !== undefined) {
			target.instructions = updated.instructions.trim() || defaults.instructions;
		}
		if (updated.matchCriteria !== undefined) {
			target.matchCriteria = updated.matchCriteria.trim() || defaults.matchCriteria;
		}
		if (updated.otherCriteria !== undefined) {
			target.otherCriteria = updated.otherCriteria.trim() || defaults.otherCriteria;
		}
		await this.saveSettings();
		return true;
	}
}

