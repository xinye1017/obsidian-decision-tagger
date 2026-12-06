/**
 * Tag names live in three places at once: the frontmatter list, the inline
 * #tags of the body, and the rule library. This module is the one place that
 * normalises them, so a comparison never depends on a stray `#`, a different
 * case, or the shape Obs happened to serialise the list in.
 */

export function normalizeTagName(name: string): string {
	return String(name ?? "")
		.replace(/^#/, "")
		.trim();
}

/** Tags are compared case-insensitively, written with the name already in hand. */
export function tagKey(name: string): string {
	return normalizeTagName(name).toLowerCase();
}

/**
 * The `tags:` entry of a frontmatter block, read without a YAML parser.
 *
 * Only the shapes Obsidian itself writes for tags are handled: the `tags:` key
 * on its own line, the list items indented under it, and the inline forms
 * `[a, b]` and `a`. Anything else is ignored rather than guessed at, so an
 * exotic value is left untouched instead of being rewritten from a misreading.
 */
export function parseFrontmatterTags(block: string): string[] {
	if (!block) return [];
	const names: string[] = [];
	let inTags = false;
	for (const line of block.split(/\r?\n/).slice(1, -1)) {
		const item = /^\s*-\s+(.*)$/.exec(line);
		if (item) {
			if (inTags) names.push(item[1]);
			continue;
		}
		const pair = /^([\w-]+):\s*(.*)$/.exec(line);
		if (!pair) continue;
		inTags = pair[1] === "tags";
		if (!inTags || !pair[2].trim()) continue;
		names.push(...pair[2].trim().replace(/^\[/, "").replace(/\]$/, "").split(/[",]/));
	}
	return tagList(names);
}

/**
 * The `tags:` value in any of the shapes Obsidian accepts: a YAML list, a
 * bracketed inline list, or a single string.
 */
export function tagList(raw: unknown): string[] {
	if (!raw) return [];
	const candidates = Array.isArray(raw)
		? raw.map(value => String(value))
		: typeof raw === "string"
			? raw.split(/[\s,，]+/)
			: [];
	const seen = new Set<string>();
	const names: string[] = [];
	for (const candidate of candidates) {
		const name = normalizeTagName(candidate);
		const key = tagKey(name);
		if (!name || seen.has(key)) continue;
		seen.add(key);
		names.push(name);
	}
	return names;
}

/**
 * The inline `#tags` of a note body, which Obsidian counts as tags too.
 *
 * Sentence punctuation right after a tag is not part of its name, so `#CV.` in
 * a sentence is the tag `CV`. Without this the plan would compare `cv.` against
 * a library entry `CV`, call the note unchanged and leave the tag in place.
 */
export function inlineTags(body: string): string[] {
	const names: string[] = [];
	for (const match of String(body ?? "").matchAll(/(?:^|\s)#([^\s#]+)/g)) {
		names.push(match[1].replace(/[.,!?;:'")\]}>]+$/, ""));
	}
	return tagList(names);
}

/**
 * The body with one inline tag removed, or the same body when it never carried
 * it. Matching is case insensitive because `planTagChanges` compares tag names
 * that way: a rule named `AI` has to be able to drop an inline `#ai`.
 *
 * A tag followed by a path separator is left alone, so `#CV` in `notes/#CV/x`
 * is not mistaken for the tag. The whitespace that preceded the tag survives
 * only when it is a line break, which keeps list and heading structure intact.
 */
export function stripInlineTag(body: string, tag: string): string {
	return stripInlineTags(body, [tag]);
}

/** Removes every requested inline tag in one pass instead of rescanning the body per tag. */
export function stripInlineTags(body: string, tags: string[]): string {
	const names = [...new Set(tags.map(normalizeTagName).filter(Boolean))]
		.sort((a, b) => b.length - a.length)
		.map(tag => tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	if (!names.length) return body;
	const pattern = new RegExp(`(^|\\s)#(?:${names.join("|")})(?=[\\s,，.。!！?？:：;；"'\`\\]\\)\\>\\<]|$)(?!\\/)`, "gi");
	return body.replace(pattern, (_match: string, prefix: string): string => {
		const lead = String(prefix || "");
		return lead.includes("\n") ? lead : "";
	});
}

export interface TagPlan {
	/** Tags this note should end up carrying that it does not have yet. */
	add: string[];
	/** Tags this note carries that must not survive the new round. */
	remove: string[];
}

/**
 * What one round of classification does to one note.
 *
 * Append mode only ever adds. Overwrite mode is the difference the user asked
 * for: a tag the library owns but this round did not confirm above threshold
 * is dropped, so a note is left carrying exactly the classification it just
 * earned. Tags outside `managedKeys` are never touched in either mode, which
 * is what keeps hand written notes and disabled rules safe.
 */
export function planTagChanges(
	existing: string[],
	eligible: string[],
	managedKeys: Set<string>,
	overwrite: boolean
): TagPlan {
	const wanted = new Map<string, string>();
	for (const candidate of eligible) {
		const name = normalizeTagName(candidate);
		if (name) wanted.set(tagKey(name), name);
	}
	const present = new Set(existing.map(tagKey));
	const add: string[] = [];
	for (const [key, name] of wanted) if (!present.has(key)) add.push(name);
	const remove = overwrite
		? existing.filter(name => managedKeys.has(tagKey(name)) && !wanted.has(tagKey(name)))
		: [];
	return { add, remove };
}
