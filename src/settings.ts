import { App, type ExtraButtonComponent, Notice, PluginSettingTab, Setting, setIcon } from "obsidian";
import type JevTaggerPlugin from "./main";
import type { TagDefinition } from "./jevClient";
import { TagModal } from "./tagModal";
import { TagNotesModal } from "./tagNotesModal";
import { Language, LANGUAGES, LANGUAGE_OPTIONS, TranslationKey, t } from "./i18n";
import { type CatalogModel, ModelClient, ModelError, ModelProfile, ModelProvider, PROVIDERS, fetchDecisionModels, validateProfile } from "./modelClient";
import { classifyStatus, KeyPool, parseApiKeys } from "./keyPool";
import { probeKeys } from "./keyProbe";
import { tagKey } from "./tags";

/** Typing and dragging both fire onChange per keystroke or per pixel. */
const SAVE_DEBOUNCE_MS = 300;

export type BatchTagLayout = "list" | "grid-2" | "grid-3";

export interface JevTaggerSettings {
	provider: ModelProvider;
	/** One key per account, rotated round-robin. */
	apiKeys: Record<ModelProvider, string[]>;
	models: ModelProfile[];
	activeModelId: string;
	modelCatalog?: Partial<Record<ModelProvider, CatalogModel[]>>;
	language: Language;
	confidenceThreshold: number;
	/** Whether opening the single-note panel starts classification immediately. */
	autoStartClassification: boolean;
	batchTagLayout?: BatchTagLayout;
	tags: TagDefinition[];
}

export const DEFAULT_SETTINGS: JevTaggerSettings = {
	provider: "typesafe",
	apiKeys: {
		typesafe: [],
		openrouter: [],
	},
	models: [
		{ id: "typesafe", name: "TypeSafe", endpoint: PROVIDERS.typesafe.endpoint, model: PROVIDERS.typesafe.model },
		{ id: "openrouter", name: "OpenRouter", endpoint: PROVIDERS.openrouter.endpoint, model: PROVIDERS.openrouter.model },
	],
	activeModelId: "typesafe",
	modelCatalog: {},
	language: "zh",
	confidenceThreshold: 0.70,
	autoStartClassification: true,
	batchTagLayout: "grid-3",
	tags: [],
};

export class JevTaggerSettingTab extends PluginSettingTab {
	plugin: JevTaggerPlugin;
	private saveTimer = 0;
	private testController: AbortController | null = null;
	private catalogController: AbortController | null = null;
	private menuCleanup: (() => void) | null = null;

	constructor(app: App, plugin: JevTaggerPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private tr(key: TranslationKey, params?: Record<string, string | number>): string {
		return t(this.plugin.settings.language, key, params);
	}

	private poolKeys(): string[] {
		return this.plugin.settings.apiKeys?.[this.plugin.settings.provider] || [];
	}

	private async setPoolKeys(keys: string[]) {
		this.plugin.settings.apiKeys[this.plugin.settings.provider] = keys;
		await this.plugin.saveSettings();
	}

	/**
	 * Persists after the user pauses instead of on every keystroke: the key
	 * fields and the threshold slider both fire onChange continuously, and
	 * saveData serialises the whole settings object and writes it to disk each
	 * time. Pasting fifty keys used to mean fifty writes.
	 */
	private saveSoon() {
		window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = 0;
			void this.plugin.saveSettings();
		}, SAVE_DEBOUNCE_MS);
	}

	/** Writes anything still pending, so leaving the tab cannot lose an edit. */
	private flushSave() {
		if (!this.saveTimer) return;
		window.clearTimeout(this.saveTimer);
		this.saveTimer = 0;
		void this.plugin.saveSettings();
	}

	private abortTest() {
		if (!this.testController) return;
		this.testController.abort();
		this.testController = null;
	}

	private abortCatalogFetch() {
		if (!this.catalogController) return;
		this.catalogController.abort();
		this.catalogController = null;
	}

	private closeModelMenus() {
		this.menuCleanup?.();
		this.menuCleanup = null;
	}

	hide(): void {
		this.flushSave();
		this.abortTest();
		this.abortCatalogFetch();
		this.closeModelMenus();
	}

	private renderModels(container: HTMLElement) {
		const tr = (key: TranslationKey, params?: Record<string, string | number>) => t(this.plugin.settings.language, key, params);
		new Setting(container).setHeading().setName(tr("model.heading"));
		const panel = container.createDiv({ cls: "jev-model-panel" });
		const activeProvider = this.plugin.settings.provider || "typesafe";
		const profile = this.plugin.activeModel;

		// 1. Model Provider Dropdown
		new Setting(panel)
			.setName(tr("model.provider"))
			.addDropdown(dropdown => {
				dropdown.addOption("typesafe", "TypeSafe");
				dropdown.addOption("openrouter", "OpenRouter");
				dropdown.setValue(activeProvider).onChange(async (val: string) => {
					this.plugin.settings.provider = val as ModelProvider;
					this.plugin.settings.activeModelId = val;
					this.plugin.syncActiveModel();
					await this.plugin.saveSettings();
					this.display();
				});
			});

		// 2. API Key (comes before Model ID so users enter keys first, then refresh/test models)
		let keyInput: HTMLInputElement;
		let isRevealed = false;
		let isBatchOpen = false;
		let batchBtnEl: HTMLElement | undefined;
		const currentKeys = this.poolKeys();
		const defaultPlaceholder = activeProvider === "openrouter" ? "sk-or-v1-..., sk-or-v2-..." : "apikey_1, apikey_2...";

		const keySetting = new Setting(panel).setName(tr("model.key"));
		const countHintEl = keySetting.descEl.createDiv({ cls: "jev-key-count-hint" });
		const updateCountHint = (count: number) => {
			const text = count > 1 ? tr("model.keyCount", { count }) : "";
			countHintEl.setText(text);
			keySetting.descEl.toggleClass("is-hidden", !text);
		};
		updateCountHint(currentKeys.length);

		let batchContainer: HTMLElement;
		let batchTextarea: HTMLTextAreaElement;
		let batchCountEl: HTMLElement;
		const updateBatchCount = (count: number) => {
			if (batchCountEl) {
				batchCountEl.setText(tr("model.keyCount", { count }));
			}
		};

		let clearModelStatus = () => {};

		keySetting
			.addText(text => {
				keyInput = text.inputEl;
				keyInput.type = "password";
				keyInput.autocomplete = "off";
				keyInput.spellcheck = false;
				text.setPlaceholder(defaultPlaceholder)
					.setValue(currentKeys.join(", "))
					.onChange(async value => {
						const parsed = parseApiKeys(value);
						this.plugin.settings.apiKeys[this.plugin.settings.provider] = parsed;
						this.saveSoon();
						updateCountHint(parsed.length);
						clearModelStatus();
						if (batchTextarea) batchTextarea.value = parsed.join("\n");
						updateBatchCount(parsed.length);
					});

				keyInput.addEventListener("paste", (e: ClipboardEvent) => {
					const textData = e.clipboardData?.getData("text");
					if (textData && (textData.includes("\n") || textData.includes("\r") || textData.includes("，") || textData.includes(","))) {
						e.preventDefault();
						const incoming = parseApiKeys(textData);
						if (incoming.length) {
							void (async () => {
								const current = parseApiKeys(keyInput.value);
								const merged = Array.from(new Set([...current, ...incoming]));
								keyInput.value = merged.join(", ");
								if (batchTextarea) batchTextarea.value = merged.join("\n");
								await this.setPoolKeys(merged);
								updateCountHint(merged.length);
								clearModelStatus();
								updateBatchCount(merged.length);
								new Notice(tr("model.keyClipboardImported", { count: incoming.length, total: merged.length }));
							})();
						}
					}
				});
			})
			.addExtraButton(button => {
				button
					.setIcon("eye-off")
					.setTooltip(tr("key.pool.reveal"))
					.onClick(() => {
						isRevealed = !isRevealed;
						keyInput.type = isRevealed ? "text" : "password";
						button.setIcon(isRevealed ? "eye" : "eye-off");
					});
			})
			.addExtraButton(button => {
				batchBtnEl = button.extraSettingsEl ?? (button as unknown as { el?: HTMLElement }).el;
				button
					.setIcon("clipboard-paste")
					.setTooltip(tr("model.keyBatchButton"))
					.onClick(() => {
						isBatchOpen = !isBatchOpen;
						if (isBatchOpen) {
							batchContainer.removeClass("is-hidden");
							batchTextarea.value = this.poolKeys().join("\n");
							updateBatchCount(this.poolKeys().length);
							batchTextarea.focus();
							batchBtnEl?.addClass("is-active");
						} else {
							batchContainer.addClass("is-hidden");
							batchBtnEl?.removeClass("is-active");
						}
					});
			});

		// Expandable batch container directly under API Key
		batchContainer = panel.createDiv({ cls: "jev-key-batch-container is-hidden" });

		const batchHeader = batchContainer.createDiv({ cls: "jev-key-batch-header" });
		batchHeader.createSpan({ cls: "jev-key-batch-title", text: tr("model.keyBatchTitle") });
		batchCountEl = batchHeader.createSpan({ cls: "jev-key-batch-count" });
		updateBatchCount(currentKeys.length);

		batchTextarea = batchContainer.createEl("textarea", {
			cls: "jev-key-batch-textarea",
			attr: {
				rows: "5",
				placeholder: `sk-...\nsk-...\nsk-...\n(${tr("model.keyBatchPlaceholder")})`,
				spellcheck: "false",
			},
		});
		batchTextarea.value = currentKeys.join("\n");
		batchTextarea.addEventListener("input", () => {
			const parsed = parseApiKeys(batchTextarea.value);
			this.plugin.settings.apiKeys[this.plugin.settings.provider] = parsed;
			this.saveSoon();
			keyInput.value = parsed.join(", ");
			updateCountHint(parsed.length);
			clearModelStatus();
			updateBatchCount(parsed.length);
		});

		const batchActions = batchContainer.createDiv({ cls: "jev-key-batch-actions" });

		const pasteBtn = batchActions.createEl("button", {
			cls: "mod-cta jev-key-batch-btn",
			text: tr("model.keyBatchPaste"),
		});
		pasteBtn.onclick = async () => {
			try {
				const clipText = await navigator.clipboard.readText();
				if (!clipText || !clipText.trim()) {
					new Notice(tr("model.keyClipboardEmpty"));
					return;
				}
				const incoming = parseApiKeys(clipText);
				if (!incoming.length) {
					new Notice(tr("model.keyClipboardEmpty"));
					return;
				}
				const existing = parseApiKeys(batchTextarea.value);
				const merged = Array.from(new Set([...existing, ...incoming]));
				batchTextarea.value = merged.join("\n");
				await this.setPoolKeys(merged);
				keyInput.value = merged.join(", ");
				updateCountHint(merged.length);
				clearModelStatus();
				updateBatchCount(merged.length);
				new Notice(tr("model.keyClipboardImported", { count: incoming.length, total: merged.length }));
			} catch {
				new Notice(tr("model.keyClipboardError"));
			}
		};

		const copyBtn = batchActions.createEl("button", {
			cls: "jev-key-batch-btn",
			text: tr("model.keyBatchCopy"),
		});
		copyBtn.onclick = async () => {
			const keys = this.poolKeys();
			if (!keys.length) {
				new Notice(tr("model.keyEmptyNotice"));
				return;
			}
			try {
				await navigator.clipboard.writeText(keys.join("\n"));
				new Notice(tr("model.keyCopiedNotice", { count: keys.length }));
			} catch {
				new Notice(tr("model.keyClipboardError"));
			}
		};

		const clearBtn = batchActions.createEl("button", {
			cls: "mod-warning jev-key-batch-btn",
			text: tr("model.keyBatchClear"),
		});
		clearBtn.onclick = async () => {
			batchTextarea.value = "";
			await this.setPoolKeys([]);
			keyInput.value = "";
			updateCountHint(0);
			clearModelStatus();
			updateBatchCount(0);
		};

		const closeBtn = batchActions.createEl("button", {
			cls: "jev-key-batch-btn",
			text: tr("model.keyBatchClose"),
		});
		closeBtn.onclick = () => {
			isBatchOpen = false;
			batchContainer.addClass("is-hidden");
			batchBtnEl?.removeClass("is-active");
		};

		// 3. Model ID (Combobox: dropdown + custom input saved on Enter, Refresh button, and Test Connection button)
		const defaultModel = PROVIDERS[activeProvider]?.model || "jev-latest";
		const savedCatalog = this.plugin.settings.modelCatalog?.[activeProvider];
		let catalogModels: CatalogModel[] = Array.isArray(savedCatalog) && savedCatalog.length
			? savedCatalog.map(item => ({ ...item }))
			: [{ id: defaultModel }];

		const modelSetting = new Setting(panel).setName(tr("model.id"));
		const modelStatusEl = modelSetting.descEl.createDiv({ cls: "jev-key-test-status is-hidden" });
		const updateModelStatus = (text: string, state?: "pending" | "success" | "error") => {
			modelStatusEl.removeClass("is-pending", "is-success", "is-error");
			if (!text) {
				modelStatusEl.setText("");
				modelStatusEl.addClass("is-hidden");
				modelSetting.descEl.addClass("is-hidden");
			} else {
				modelStatusEl.setText(text);
				modelStatusEl.removeClass("is-hidden");
				if (state) modelStatusEl.addClass(`is-${state}`);
				modelSetting.descEl.removeClass("is-hidden");
			}
		};
		clearModelStatus = () => updateModelStatus("");
		updateModelStatus("");

		const combo = modelSetting.controlEl.createDiv({ cls: "jev-model-combo" });
		const modelInput = combo.createEl("input", {
			cls: "jev-model-input",
			attr: {
				type: "text",
				placeholder: defaultModel,
				spellcheck: "false",
				autocomplete: "off",
				role: "combobox",
				"aria-autocomplete": "list",
				"aria-expanded": "false",
			},
		});
		modelInput.value = profile.model || defaultModel;

		const chevronBtn = combo.createEl("button", {
			cls: "jev-model-chevron",
			attr: {
				type: "button",
				"aria-label": tr("model.selectToggle"),
			},
		});
		setIcon(chevronBtn, "chevron-down");

		const modelMenu = combo.createDiv({
			cls: "jev-model-menu is-hidden",
			attr: { role: "listbox" },
		});

		let isMenuOpen = false;
		let highlightedIndex = -1;
		let isRefreshing = false;
		let isTesting = false;
		let refreshBtn: ExtraButtonComponent;
		let refreshBtnEl: HTMLElement | undefined;
		let testBtn: ExtraButtonComponent;
		let testBtnEl: HTMLElement | undefined;

		const saveModelId = async (rawValue: string, notify = false) => {
			const val = rawValue.trim() || defaultModel;
			modelInput.value = val;
			const changed = profile.model !== val;
			profile.model = val;
			const found = this.plugin.settings.models.find(m => m.id === this.plugin.settings.provider);
			if (found) found.model = val;
			if (changed) clearModelStatus();
			this.flushSave();
			await this.plugin.saveSettings();
			if (notify) new Notice(tr("model.savedNotice", { model: val }));
		};

		const closeMenu = () => {
			if (!isMenuOpen) return;
			isMenuOpen = false;
			highlightedIndex = menuOptions.findIndex(option => option.id === modelInput.value.trim());
			modelMenu.addClass("is-hidden");
			modelInput.setAttribute("aria-expanded", "false");
			this.menuCleanup?.();
			this.menuCleanup = null;
		};

		const ROW_HEIGHT = 28;
		const OVERSCAN = 3;
		const menuOptions: { id: string; text: string; custom: boolean }[] = [];
		let menuNodes: HTMLButtonElement[] = [];
		let menuViewport = modelMenu.createDiv({ cls: "jev-model-menu-viewport" });
		const renderVisibleOptions = () => {
			const first = Math.max(0, Math.floor(modelMenu.scrollTop / ROW_HEIGHT) - OVERSCAN);
			const viewportHeight = Math.min(modelMenu.clientHeight || 240, 240);
			const end = Math.min(menuOptions.length, Math.ceil((modelMenu.scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN);
			const fragment = document.createDocumentFragment();
			menuNodes = [];
			for (let index = first; index < end; index++) {
				const option = menuOptions[index];
				const button = document.createElement("button");
				button.type = "button";
				button.className = `jev-model-option${option.custom ? " jev-model-option-custom" : ""}${option.id === modelInput.value.trim() ? " is-selected" : ""}${index === highlightedIndex ? " is-highlighted" : ""}`;
				button.setAttribute("role", "option");
				button.dataset.modelId = option.id;
				const label = document.createElement("span");
				label.className = "jev-model-option-id";
				label.textContent = option.text;
				button.append(label);
				button.addEventListener("mousedown", event => event.preventDefault());
				button.onclick = () => {
					closeMenu();
					void saveModelId(option.id, option.custom);
				};
				fragment.append(button);
				menuNodes.push(button);
			}
			menuViewport.style.height = `${menuOptions.length * ROW_HEIGHT}px`;
			menuViewport.replaceChildren(fragment);
		};
		modelMenu.addEventListener("scroll", renderVisibleOptions, { passive: true });
		const renderMenuOptions = (filterText: string) => {
			menuViewport.remove();
			menuViewport = modelMenu.createDiv({ cls: "jev-model-menu-viewport" });
			const query = filterText.trim().toLowerCase();
			const options = query
				? catalogModels.filter(item => item.id.toLowerCase().includes(query) || (item.name ? item.name.toLowerCase().includes(query) : false))
				: catalogModels;
			menuOptions.length = 0;
			for (const item of options) menuOptions.push({ id: item.id, text: item.id, custom: false });
			const trimmed = filterText.trim();
			if (trimmed && !options.some(item => item.id.toLowerCase() === trimmed.toLowerCase())) {
				menuOptions.push({ id: trimmed, text: tr("model.customUse", { model: trimmed }), custom: true });
			}
			highlightedIndex = -1;
			modelMenu.scrollTop = 0;
			renderVisibleOptions();
		};

		const openMenu = (filterText = "") => {
			renderMenuOptions(filterText);
			if (!menuOptions.length) return;
			isMenuOpen = true;
			modelMenu.removeClass("is-hidden");
			modelInput.setAttribute("aria-expanded", "true");
			if (!this.menuCleanup) {
				const onDocClick = (event: MouseEvent) => {
					if (!combo.contains(event.target as Node)) closeMenu();
				};
				document.addEventListener("click", onDocClick);
				this.menuCleanup = () => document.removeEventListener("click", onDocClick);
			}
		};

		const moveHighlight = (delta: number) => {
			if (!menuOptions.length) return;
			highlightedIndex = highlightedIndex < 0
				? (delta > 0 ? 0 : menuOptions.length - 1)
				: (highlightedIndex + delta + menuOptions.length) % menuOptions.length;
			const top = highlightedIndex * ROW_HEIGHT;
			if (top < modelMenu.scrollTop) modelMenu.scrollTop = top;
			else if (top + ROW_HEIGHT > modelMenu.scrollTop + modelMenu.clientHeight) modelMenu.scrollTop = top + ROW_HEIGHT - modelMenu.clientHeight;
			renderVisibleOptions();
		};

		chevronBtn.onclick = event => {
			event.stopPropagation();
			if (isMenuOpen) {
				closeMenu();
			} else {
				openMenu("");
				modelInput.focus();
			}
		};

		modelInput.addEventListener("click", event => {
			event.stopPropagation();
			if (!isMenuOpen) openMenu("");
		});

		modelInput.addEventListener("input", () => {
			openMenu(modelInput.value);
		});

		modelInput.addEventListener("keydown", event => {
			if (event.key === "ArrowDown") {
				event.preventDefault();
				if (!isMenuOpen) openMenu("");
				moveHighlight(1);
			} else if (event.key === "ArrowUp") {
				event.preventDefault();
				if (!isMenuOpen) openMenu("");
				moveHighlight(-1);
			} else if (event.key === "Escape") {
				if (isMenuOpen) {
					event.preventDefault();
					closeMenu();
				}
			} else if (event.key === "Enter") {
				event.preventDefault();
				const chosen = isMenuOpen && highlightedIndex >= 0 ? menuOptions[highlightedIndex]?.id : undefined;
				closeMenu();
				void saveModelId(chosen ?? modelInput.value, true);
			}
		});

		modelInput.addEventListener("blur", () => {
			const val = modelInput.value.trim();
			if (val && val !== profile.model) {
				void saveModelId(val, false);
			} else if (!val) {
				modelInput.value = profile.model || defaultModel;
			}
		});

		const runCatalogRefresh = async () => {
			if (isRefreshing) return;
			this.flushSave();
			this.plugin.syncActiveModel();
			const keys = this.poolKeys();
			if (!keys.length) {
				const msg = tr("model.keyEmptyNotice");
				updateModelStatus(msg, "error");
				new Notice(msg);
				return;
			}

			isRefreshing = true;
			refreshBtn.setDisabled(true);
			refreshBtnEl?.addClass("is-testing");
			refreshBtn.setIcon("loader");

			const controller = this.plugin.createController();
			this.catalogController = controller;
			const activeProfile = { ...this.plugin.activeModel };

			try {
				const models = await fetchDecisionModels(activeProfile, new KeyPool(keys), controller.signal);
				if (controller.signal.aborted) return;
				if (!models.length) {
					const msg = tr("model.refreshEmpty");
					updateModelStatus(msg, "error");
					new Notice(msg);
					return;
				}
				catalogModels = models;
				this.plugin.settings.modelCatalog = {
					...(this.plugin.settings.modelCatalog || {}),
					[activeProvider]: models,
				};
				await this.plugin.saveSettings();
				openMenu("");
				const msg = tr("model.refreshSuccess", { count: models.length });
				updateModelStatus(msg, "success");
				new Notice(msg);
			} catch (err) {
				if (controller.signal.aborted) return;
				const msg = tr("model.refreshFailed", { reason: this.plugin.errorText(err) });
				updateModelStatus(msg, "error");
				new Notice(msg);
			} finally {
				this.plugin.releaseController(controller);
				if (this.catalogController === controller) this.catalogController = null;
				isRefreshing = false;
				refreshBtn.setDisabled(false);
				refreshBtnEl?.removeClass("is-testing");
				refreshBtn.setIcon("refresh-cw");
			}
		};

		const runConnectionTest = async () => {
			if (isTesting) return;
			this.flushSave();
			const pendingModel = modelInput.value.trim();
			if (pendingModel && pendingModel !== profile.model) {
				profile.model = pendingModel;
				const found = this.plugin.settings.models.find(m => m.id === this.plugin.settings.provider);
				if (found) found.model = pendingModel;
				await this.plugin.saveSettings();
			}
			this.plugin.syncActiveModel();
			this.plugin.syncKeyPool();
			const keys = this.poolKeys();
			if (!keys.length) {
				const msg = tr("model.keyEmptyNotice");
				updateModelStatus(msg, "error");
				new Notice(msg);
				return;
			}

			isTesting = true;
			testBtn.setDisabled(true);
			testBtnEl?.addClass("is-testing");
			testBtn.setIcon("loader");
			updateModelStatus(tr("model.keyTesting"), "pending");

			const controller = this.plugin.createController();
			this.testController = controller;
			const activeProfile = { ...this.plugin.activeModel };

			try {
				validateProfile(activeProfile);
				if (keys.length === 1) {
					const started = Date.now();
					try {
						const detected = await new ModelClient(activeProfile, new KeyPool([keys[0]])).detect(controller.signal);
						const latency = Date.now() - started;
						this.plugin.keyPool.record(keys[0], "healthy", latency, 200);
						const msg = tr("model.keyTestSuccessSingle", {
							model: detected.model || activeProfile.model,
							latency,
						});
						updateModelStatus(msg, "success");
						new Notice(msg);
					} catch (err) {
						const failure = err instanceof ModelError ? err : new ModelError("network");
						const status = failure.code === "http" ? classifyStatus(failure.status) : "unknown";
						this.plugin.keyPool.record(keys[0], status, Date.now() - started, failure.status);
						if (failure.code === "cancelled") return;
						const msg = tr("model.keyTestFailed", { reason: this.plugin.errorText(failure) });
						updateModelStatus(msg, "error");
						new Notice(msg);
					}
				} else {
					const served = await probeKeys(activeProfile, this.plugin.keyPool, controller.signal);
					if (controller.signal.aborted) return;
					const summary = this.plugin.keyPool.summary();
					if (summary.healthy > 0) {
						const model = served || activeProfile.model;
						const msg = summary.healthy === summary.total
							? tr("model.keyTestSuccessPool", {
								healthy: summary.healthy,
								total: summary.total,
								model,
								latency: summary.avgLatencyMs,
							})
							: tr("model.keyTestPartialPool", {
								healthy: summary.healthy,
								total: summary.total,
								unavailable: summary.total - summary.healthy,
								model,
								latency: summary.avgLatencyMs,
							});
						updateModelStatus(msg, "success");
						new Notice(msg);
					} else {
						const firstHttp = keys
							.map(k => this.plugin.keyPool.state(k).lastStatus)
							.find(code => code > 0);
						const reason = firstHttp
							? this.plugin.errorText(new ModelError("http", firstHttp))
							: this.plugin.errorText(new ModelError("network"));
						const msg = tr("model.keyTestFailedPool", { total: summary.total, reason });
						updateModelStatus(msg, "error");
						new Notice(msg);
					}
				}
			} catch (err) {
				if (controller.signal.aborted) return;
				const msg = tr("model.keyTestFailed", { reason: this.plugin.errorText(err) });
				updateModelStatus(msg, "error");
				new Notice(msg);
			} finally {
				this.plugin.releaseController(controller);
				if (this.testController === controller) this.testController = null;
				isTesting = false;
				testBtn.setDisabled(false);
				testBtnEl?.removeClass("is-testing");
				testBtn.setIcon("plug-zap");
			}
		};

		modelSetting
			.addExtraButton(button => {
				refreshBtn = button;
				refreshBtnEl = button.extraSettingsEl ?? (button as unknown as { el?: HTMLElement }).el;
				refreshBtnEl?.addClass("jev-key-test-btn");
				button
					.setIcon("refresh-cw")
					.setTooltip(tr("model.refreshButton"))
					.onClick(() => {
						void runCatalogRefresh();
					});
			})
			.addExtraButton(button => {
				testBtn = button;
				testBtnEl = button.extraSettingsEl ?? (button as unknown as { el?: HTMLElement }).el;
				testBtnEl?.addClass("jev-key-test-btn");
				button
					.setIcon("plug-zap")
					.setTooltip(tr("model.keyTestButton"))
					.onClick(() => {
						void runConnectionTest();
					});
			});

		panel.querySelectorAll<HTMLElement>(".setting-item").forEach(row => {
			const label = row.querySelector(".setting-item-name")?.textContent;
			if (label) row.querySelectorAll("input, select").forEach(control => control.setAttribute("aria-label", label));
		});
	}

	private getScrollSnapshots(): Array<{ el: HTMLElement; top: number; left: number }> {
		const snapshots: Array<{ el: HTMLElement; top: number; left: number }> = [];
		if (!this.containerEl) return snapshots;
		let el: HTMLElement | null = this.containerEl;
		while (el) {
			if (typeof el.scrollTop === "number" && (el.scrollTop > 0 || el.scrollLeft > 0)) {
				snapshots.push({ el, top: el.scrollTop, left: el.scrollLeft });
			}
			el = el.parentElement;
		}
		const tabContent = this.containerEl.closest?.(".vertical-tab-content") as HTMLElement;
		if (tabContent && !snapshots.some(s => s.el === tabContent) && typeof tabContent.scrollTop === "number") {
			snapshots.push({ el: tabContent, top: tabContent.scrollTop, left: tabContent.scrollLeft });
		}
		return snapshots;
	}

	private restoreScrollSnapshots(snapshots: Array<{ el: HTMLElement; top: number; left: number }>): void {
		if (!snapshots.length) return;
		const apply = () => {
			for (const { el, top, left } of snapshots) {
				if (top > 0) el.scrollTop = top;
				if (left > 0) el.scrollLeft = left;
			}
		};
		apply();
		if (typeof window.requestAnimationFrame === "function") {
			window.requestAnimationFrame(apply);
		}
		if (typeof window.setTimeout === "function") {
			window.setTimeout(apply, 10);
		}
	}

	display(): void {
		this.flushSave();
		this.abortTest();
		this.abortCatalogFetch();
		this.closeModelMenus();
		const scrollSnapshots = this.getScrollSnapshots();
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("jev-settings-container");

		const lang = this.plugin.settings.language;

		// 1. Header Block
		new Setting(containerEl)
			.setName(t(lang, "settings.title"))
			.setDesc(t(lang, "settings.subtitle"))
			.setHeading();

		// 2. General Settings
		new Setting(containerEl).setHeading().setName(t(lang, "settings.section.general"));

		// Language
		new Setting(containerEl)
			.setName(t(lang, "settings.language.name"))
			.addDropdown((dropdown) => {
				dropdown.selectEl.setAttribute("aria-label", t(lang, "settings.language.name"));
				LANGUAGES.forEach((key) => {
					dropdown.addOption(key, LANGUAGE_OPTIONS[key]);
				});
				dropdown.setValue(lang).onChange(async (value) => {
					this.plugin.settings.language = value as Language;
					this.plugin.syncDefaultPromptLanguage();
					await this.plugin.saveSettings();
					this.display();
				});
			});

		// Threshold Setting with Obsidian native slider and percentage badge on the right
		const thresholdSetting = new Setting(containerEl)
			.setName(t(lang, "settings.threshold.name"));
		thresholdSetting.settingEl.addClass("jev-threshold-setting");

		const savedThreshold = Number(this.plugin.settings.confidenceThreshold);
		const initialVal = Math.min(0.95, Math.max(0.1, Number.isFinite(savedThreshold) ? savedThreshold : 0.7));

		let badgeEl: HTMLSpanElement | null = null;

		const applyThreshold = (raw: number) => {
			const clamped = Math.min(0.95, Math.max(0.1, raw));
			const threshold = Math.round(clamped * 100) / 100;
			this.plugin.settings.confidenceThreshold = threshold;
			badgeEl?.setText(`${Math.round(threshold * 100)}%`);
			this.saveSoon();
		};

		thresholdSetting.addSlider((slider) => {
			slider
				.setLimits(0.1, 0.95, 0.01)
				.setValue(initialVal)
				.onChange(applyThreshold);
			(slider as unknown as { setDisplayFormat?: (format: (value: number) => string) => void }).setDisplayFormat?.(() => "");
			const sliderEl = slider.sliderEl;
			if (sliderEl) {
				sliderEl.addEventListener("input", () => {
					const val = Number(sliderEl.value);
					if (Number.isFinite(val)) applyThreshold(val);
				});
				sliderEl.removeAttribute("aria-label");
				sliderEl.removeAttribute("title");
				const parent = sliderEl.parentElement;
				if (parent) {
					Array.from(parent.children).forEach((child) => {
						if (child !== sliderEl && !child.contains(sliderEl)) {
							(child as HTMLElement).addClass?.("is-hidden");
						}
					});
				}
			}
		});

		badgeEl = thresholdSetting.controlEl.createSpan({
			cls: "jev-threshold-badge",
			text: `${Math.round(initialVal * 100)}%`,
		});

		this.renderModels(containerEl);

		// 3. Batch Actions & Maintenance
		new Setting(containerEl).setHeading().setName(t(lang, "settings.section.actions"));

		const batchSetting = new Setting(containerEl)
			.setName(t(lang, "settings.batch.name"))
			.addButton((btn) =>
				btn
					.setButtonText(t(lang, "settings.batch.button"))
					.setCta()
					.onClick(() => {
						this.plugin.openBatchPanel();
					})
			);

		new Setting(containerEl)
			.setName(t(lang, "settings.sync.name"))
			.addButton((btn) =>
				btn.setButtonText(t(lang, "settings.sync.button")).onClick(async () => {
					await this.plugin.detectAndSyncVaultTags();
					this.display();
				})
			);

		// 4. Tag Library
		new Setting(containerEl)
			.setHeading()
			.setName(t(lang, "settings.section.tags"));

		const tagSection = containerEl.createDiv({ cls: "jev-tag-library-section" });
		const alignTagSection = () => {
			if (typeof window.getComputedStyle !== "function") return;
			const style = window.getComputedStyle(batchSetting.settingEl);
			tagSection.style.marginLeft = style.marginLeft;
			tagSection.style.marginRight = style.marginRight;
			tagSection.style.paddingLeft = style.paddingLeft;
			tagSection.style.paddingRight = style.paddingRight;
		};
		alignTagSection();
		if (typeof window.requestAnimationFrame === "function") {
			window.requestAnimationFrame(alignTagSection);
		}

		const tags = this.plugin.settings.tags;
		const totalTags = tags.length;

		if (totalTags > 0) {
			// Toolbar with the tag count and the create action.
			const toolbar = tagSection.createDiv({ cls: "jev-tag-toolbar" });
			toolbar.createDiv({
				cls: "jev-tag-stats",
				text: t(lang, "settings.tagLibrary.stats", { total: totalTags }),
			});

			const toolbarButtons = toolbar.createDiv({ cls: "jev-tag-toolbar-buttons" });
			const addBtn = toolbarButtons.createEl("button", {
				cls: "mod-cta jev-tag-action-btn",
				text: t(lang, "settings.tagLibrary.addTag"),
			});
			addBtn.onclick = () => {
				new TagModal(this.app, this.plugin, undefined, () => this.display()).open();
			};

			// Card Grid
			const tagCounts = this.plugin.countNotesByTag();
			const tagGrid = tagSection.createDiv({ cls: "jev-tag-library-grid" });
			tags.forEach((tag) => {
				const tagCard = tagGrid.createDiv({ cls: "jev-tag-card" });

				// Left: tag pill with its note count. Clicking it lists those notes;
				// editing stays on the pencil button.
				const chip = tagCard.createDiv({
					cls: "jev-tag-card-chip",
					attr: {
						"aria-label": t(lang, "settings.tagLibrary.viewNotesTooltip"),
						title: t(lang, "settings.tagLibrary.viewNotesTooltip"),
					},
				});
				chip.onclick = () => {
					new TagNotesModal(this.app, this.plugin, tag.name).open();
				};
				chip.createSpan({ cls: "jev-tag-hash", text: "#" });
				const nameEl = chip.createSpan({ cls: "jev-tag-name", text: tag.name });
				if (tag.instructions) {
					nameEl.title = tag.instructions;
				}
				const noteCount = tagCounts.get(tagKey(tag.name)) ?? 0;
				chip.createSpan({ cls: "jev-tag-count", text: `(${noteCount})` });

				// Right: Edit button.
				const controls = tagCard.createDiv({ cls: "jev-tag-card-actions" });
				const editBtn = controls.createEl("button", {
					cls: "jev-tag-edit clickable-icon",
					attr: {
						type: "button",
						"aria-label": t(lang, "settings.tagLibrary.editTooltip"),
						title: t(lang, "settings.tagLibrary.editTooltip"),
					},
				});
				setIcon(editBtn, "pencil");
				editBtn.onclick = () => {
					new TagModal(this.app, this.plugin, tag, () => this.display()).open();
				};
			});
		} else {
			// Empty state guidance card
			const emptyEl = tagSection.createDiv({ cls: "jev-tag-empty-state" });
			emptyEl.createDiv({
				cls: "jev-tag-empty-text",
				text: t(lang, "settings.tagLibrary.empty"),
			});
			const emptyBtns = emptyEl.createDiv({ cls: "jev-tag-empty-buttons" });
			const createBtn = emptyBtns.createEl("button", {
				cls: "mod-cta",
				text: t(lang, "settings.tagLibrary.addTag"),
			});
			createBtn.onclick = () => {
				new TagModal(this.app, this.plugin, undefined, () => this.display()).open();
			};
			const syncBtn = emptyBtns.createEl("button", {
				text: t(lang, "settings.sync.button"),
			});
			syncBtn.onclick = async () => {
				await this.plugin.detectAndSyncVaultTags();
				this.display();
			};
		}

		this.restoreScrollSnapshots(scrollSnapshots);
	}
}

