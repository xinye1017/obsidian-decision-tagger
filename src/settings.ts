import { App, type ExtraButtonComponent, Modal, Notice, PluginSettingTab, Setting, setIcon } from "obsidian";
import type JevTaggerPlugin from "./main";
import type { TagDefinition } from "./jevClient";
import { BatchTagModal } from "./batchTagModal";
import { TagModal } from "./tagModal";
import { Language, LANGUAGES, LANGUAGE_OPTIONS, TranslationKey, t } from "./i18n";
import { ModelClient, ModelError, ModelProfile, ModelProvider, PROVIDERS, validateProfile } from "./modelClient";
import { classifyStatus, KeyPool, parseApiKeys } from "./keyPool";
import { probeKeys } from "./keyProbe";

/** Typing and dragging both fire onChange per keystroke or per pixel. */
const SAVE_DEBOUNCE_MS = 300;

export interface JevTaggerSettings {
	provider: ModelProvider;
	/** One key per account, rotated round-robin. */
	apiKeys: Record<ModelProvider, string[]>;
	models: ModelProfile[];
	activeModelId: string;
	language: Language;
	confidenceThreshold: number;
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
	language: "zh",
	confidenceThreshold: 0.70,
	tags: [],
};

export class JevTaggerSettingTab extends PluginSettingTab {
	plugin: JevTaggerPlugin;
	private saveTimer = 0;
	private testController: AbortController | null = null;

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

	hide(): void {
		this.flushSave();
		this.abortTest();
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

		// 2. Model ID (Editable)
		const defaultModel = PROVIDERS[activeProvider]?.model || "jev-latest";
		new Setting(panel)
			.setName(tr("model.id"))
			.addText(text => {
				text.setPlaceholder(defaultModel)
					.setValue(profile.model)
					.onChange(async value => {
						const val = value.trim();
						profile.model = val;
						const found = this.plugin.settings.models.find(m => m.id === this.plugin.settings.provider);
						if (found) found.model = val;
						this.saveSoon();
					});
			});

		// 3. API Key (supports single key, comma/line separated keys, paste batch import, and connection test)
		let keyInput: HTMLInputElement;
		let isRevealed = false;
		let isBatchOpen = false;
		let isTesting = false;
		let batchBtnEl: HTMLElement | undefined;
		let testBtn: ExtraButtonComponent;
		let testBtnEl: HTMLElement | undefined;
		const currentKeys = this.poolKeys();
		const defaultPlaceholder = activeProvider === "openrouter" ? "sk-or-v1-..., sk-or-v2-..." : "apikey_1, apikey_2...";

		const keySetting = new Setting(panel).setName(tr("model.key"));

		const countHintEl = keySetting.descEl.createDiv({ cls: "jev-key-count-hint" });
		const testStatusEl = keySetting.descEl.createDiv({ cls: "jev-key-test-status is-hidden" });
		const syncKeyDescVisibility = () => {
			const hasCount = !!countHintEl.textContent;
			const hasStatus = !testStatusEl.hasClass("is-hidden") && !!testStatusEl.textContent;
			keySetting.descEl.toggleClass("is-hidden", !hasCount && !hasStatus);
		};
		const updateCountHint = (count: number) => {
			countHintEl.setText(count > 1 ? tr("model.keyCount", { count }) : "");
			syncKeyDescVisibility();
		};
		const updateTestStatus = (text: string, state?: "pending" | "success" | "error") => {
			testStatusEl.removeClass("is-pending", "is-success", "is-error");
			if (!text) {
				testStatusEl.setText("");
				testStatusEl.addClass("is-hidden");
			} else {
				testStatusEl.setText(text);
				testStatusEl.removeClass("is-hidden");
				if (state) testStatusEl.addClass(`is-${state}`);
			}
			syncKeyDescVisibility();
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

		const runConnectionTest = async () => {
			if (isTesting) return;
			this.flushSave();
			this.plugin.syncActiveModel();
			this.plugin.syncKeyPool();
			const keys = this.poolKeys();
			if (!keys.length) {
				const msg = tr("model.keyEmptyNotice");
				updateTestStatus(msg, "error");
				new Notice(msg);
				return;
			}

			isTesting = true;
			testBtn.setDisabled(true);
			testBtnEl?.addClass("is-testing");
			testBtn.setIcon("loader");
			updateTestStatus(tr("model.keyTesting"), "pending");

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
						updateTestStatus(msg, "success");
						new Notice(msg);
					} catch (err) {
						const failure = err instanceof ModelError ? err : new ModelError("network");
						const status = failure.code === "http" ? classifyStatus(failure.status) : "unknown";
						this.plugin.keyPool.record(keys[0], status, Date.now() - started, failure.status);
						if (failure.code === "cancelled") return;
						const msg = tr("model.keyTestFailed", { reason: this.plugin.errorText(failure) });
						updateTestStatus(msg, "error");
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
						updateTestStatus(msg, "success");
						new Notice(msg);
					} else {
						const firstHttp = keys
							.map(k => this.plugin.keyPool.state(k).lastStatus)
							.find(code => code > 0);
						const reason = firstHttp
							? this.plugin.errorText(new ModelError("http", firstHttp))
							: this.plugin.errorText(new ModelError("network"));
						const msg = tr("model.keyTestFailedPool", { total: summary.total, reason });
						updateTestStatus(msg, "error");
						new Notice(msg);
					}
				}
			} catch (err) {
				if (controller.signal.aborted) return;
				const msg = tr("model.keyTestFailed", { reason: this.plugin.errorText(err) });
				updateTestStatus(msg, "error");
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
						updateTestStatus("");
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
								updateTestStatus("");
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

		// Expandable batch container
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
			updateTestStatus("");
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
				updateTestStatus("");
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
			updateTestStatus("");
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
					await this.plugin.saveSettings();
					this.display();
				});
			});

		// Threshold Setting with real-time percentage badge
		const thresholdSetting = new Setting(containerEl)
			.setName(t(lang, "settings.threshold.name"));

		const currentPct = Math.round(this.plugin.settings.confidenceThreshold * 100);
		const badgeEl = thresholdSetting.controlEl.createSpan({
			cls: "jev-threshold-badge",
			text: `${currentPct}%`,
		});

		thresholdSetting.addSlider((slider) =>
			slider
				.setLimits(0.1, 0.95, 0.05)
				.setValue(this.plugin.settings.confidenceThreshold)
				.onChange((value) => {
					this.plugin.settings.confidenceThreshold = value;
					badgeEl.setText(`${Math.round(value * 100)}%`);
					this.saveSoon();
				})
		);
		thresholdSetting.controlEl.prepend(badgeEl);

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
						new BatchTagModal(this.app, this.plugin).open();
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
			const enabledCount = tags.filter((tag) => tag.enabled).length;

			// Toolbar with stats & bulk toggle buttons
			const toolbar = tagSection.createDiv({ cls: "jev-tag-toolbar" });
			const statsEl = toolbar.createDiv({
				cls: "jev-tag-stats",
				text: t(lang, "settings.tagLibrary.stats", { total: totalTags, enabled: enabledCount }),
			});

			const toolbarButtons = toolbar.createDiv({ cls: "jev-tag-toolbar-buttons" });
			const addBtn = toolbarButtons.createEl("button", {
				cls: "mod-cta jev-tag-action-btn",
				text: t(lang, "settings.tagLibrary.addTag"),
			});
			addBtn.onclick = () => {
				new TagModal(this.app, this.plugin, undefined, () => this.display()).open();
			};

			// The two bulk toggles are rare next to "new tag", so they share one
			// menu instead of taking two permanent buttons on the toolbar.
			const bulk = toolbarButtons.createDiv({ cls: "jev-tag-bulk" });
			const bulkToggle = bulk.createEl("button", {
				cls: "jev-tag-action-btn jev-tag-bulk-toggle",
				attr: {
					type: "button",
					"aria-haspopup": "true",
					"aria-expanded": "false",
					"aria-label": t(lang, "settings.tagLibrary.bulkLabel"),
					title: t(lang, "settings.tagLibrary.bulkLabel"),
				},
			});
			setIcon(bulkToggle, "more-horizontal");
			const bulkMenu = bulk.createDiv({ cls: "jev-tag-bulk-menu is-hidden" });
			const applyBulk = async (enabled: boolean) => {
				tags.forEach((tag) => (tag.enabled = enabled));
				await this.plugin.saveSettings();
				this.display();
			};
			for (const [key, enabled] of [["settings.tagLibrary.enableAll", true], ["settings.tagLibrary.disableAll", false]] as const) {
				const item = bulkMenu.createEl("button", { cls: "jev-tag-bulk-item", text: t(lang, key), attr: { type: "button" } });
				item.onclick = () => void applyBulk(enabled);
			}
			const closeBulk = () => {
				bulkMenu.addClass("is-hidden");
				bulkToggle.setAttribute("aria-expanded", "false");
			};
			bulkToggle.onclick = (event) => {
				event.stopPropagation();
				const opening = bulkMenu.hasClass("is-hidden");
				document.querySelectorAll(".jev-tag-bulk-menu:not(.is-hidden)").forEach(menu => {
					menu.addClass("is-hidden");
					menu.parentElement?.querySelector(".jev-tag-bulk-toggle")?.setAttribute("aria-expanded", "false");
				});
				if (opening) {
					bulkMenu.removeClass("is-hidden");
					bulkToggle.setAttribute("aria-expanded", "true");
					window.setTimeout(() => document.addEventListener("click", closeBulk, { once: true }), 0);
				}
			};

			// Card Grid
			const tagGrid = tagSection.createDiv({ cls: "jev-tag-library-grid" });
			tags.forEach((tag, index) => {
				const tagCard = tagGrid.createDiv({
					cls: `jev-tag-card ${tag.enabled ? "is-enabled" : "is-disabled"}`,
				});

				// Left: Tag pill with # symbol (clickable to edit)
				const chip = tagCard.createDiv({ cls: "jev-tag-card-chip" });
				chip.onclick = () => {
					new TagModal(this.app, this.plugin, tag, () => this.display()).open();
				};
				chip.createSpan({ cls: "jev-tag-hash", text: "#" });
				const nameEl = chip.createSpan({ cls: "jev-tag-name", text: tag.name });
				if (tag.instructions) {
					nameEl.title = tag.instructions;
				}

				// Right: Enable toggle, Edit button, and Delete button.
				const controls = tagCard.createDiv({ cls: "jev-tag-card-toggle" });
				const toggle = controls.createEl("input", {
					cls: "jev-tag-switch",
					attr: {
						type: "checkbox",
						"aria-label": `${t(lang, "settings.tagLibrary.enableTooltip")}: #${tag.name}`,
						title: t(lang, "settings.tagLibrary.enableTooltip"),
					},
				});
				toggle.checked = tag.enabled;
				toggle.onchange = () => {
					const enabled = toggle.checked;
					tags[index].enabled = enabled;
					tagCard.toggleClass("is-enabled", enabled);
					tagCard.toggleClass("is-disabled", !enabled);
					this.saveSoon();

					const updatedEnabled = tags.filter((item) => item.enabled).length;
					statsEl.setText(
						t(lang, "settings.tagLibrary.stats", { total: totalTags, enabled: updatedEnabled })
					);
				};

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

				const remove = controls.createEl("button", {
					cls: "jev-tag-delete clickable-icon",
					attr: {
						type: "button",
						"aria-label": t(lang, "settings.tagLibrary.deleteTooltip"),
						title: t(lang, "settings.tagLibrary.deleteTooltip"),
					},
				});
				setIcon(remove, "trash-2");
				remove.onclick = () => {
					new DeleteTagConfirmModal(this.app, this.plugin, tag, () => {
						this.display();
					}).open();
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

