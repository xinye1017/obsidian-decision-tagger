import type { TagDefinition } from "./jevClient";
import type { Language } from "./i18n";

export type TagPromptField = "instructions" | "matchCriteria" | "otherCriteria";

export interface TagPromptDefaults {
	instructions: string;
	matchCriteria: string;
	otherCriteria: string;
}

const FIELDS: readonly TagPromptField[] = ["instructions", "matchCriteria", "otherCriteria"];

/** The generated prompts for a tag name in the requested interface language. */
export function promptDefaults(name: string, language: Language): TagPromptDefaults | null {
	const cleanName = name.replace(/^#/, "").trim();
	if (!cleanName) return null;
	return language === "zh"
		? {
			instructions: `这篇笔记是否主要关于 ${cleanName}？`,
			matchCriteria: `${cleanName} 及相关主题。`,
			otherCriteria: "其他主题。",
		}
		: {
			instructions: `Is this note primarily about ${cleanName}?`,
			matchCriteria: `${cleanName} and related topics.`,
			otherCriteria: "Other topics.",
		};
}

/** Whether a stored value is still one of the generated defaults, in either language. */
export function isDefaultPrompt(field: TagPromptField, value: string, name: string): boolean {
	return (["zh", "en"] as const).some(language => promptDefaults(name, language)?.[field] === value);
}

/** Rewrites generated default fields into the selected language, leaving custom fields alone. */
export function translateDefaultPrompts(tag: TagDefinition, language: Language): boolean {
	const defaults = promptDefaults(tag.name, language);
	if (!defaults) return false;
	let changed = false;
	for (const field of FIELDS) {
		if (!isDefaultPrompt(field, tag[field], tag.name) || tag[field] === defaults[field]) continue;
		tag[field] = defaults[field];
		changed = true;
	}
	return changed;
}

/** The default fields that should follow a renamed tag, in the selected language. */
export function renamedDefaultPrompts(tag: TagDefinition, newName: string, language: Language): Partial<TagDefinition> | null {
	const defaults = promptDefaults(newName, language);
	if (!defaults) return null;
	const updated: Partial<TagDefinition> = {};
	for (const field of FIELDS) {
		if (isDefaultPrompt(field, tag[field], tag.name)) updated[field] = defaults[field];
	}
	return Object.keys(updated).length ? updated : null;
}
