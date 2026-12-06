import { getAllTags, type CachedMetadata, type TFile } from "obsidian";
import { tagKey } from "./tags";

/** Lazily cached vault-wide tag queries, invalidated when metadata changes. */
export class TagIndex {
	private counts: Map<string, number> | null = null;
	private readonly notes = new Map<string, TFile[]>();

	constructor(
		private readonly files: () => TFile[],
		private readonly cache: (file: TFile) => CachedMetadata | null,
	) {}

	changed(): void { this.invalidate(); }

	invalidate(): void {
		this.counts = null;
		this.notes.clear();
	}

	notesWithTag(tag: string): TFile[] {
		const key = tagKey(tag);
		const cached = this.notes.get(key);
		if (cached) return [...cached];
		const matches: TFile[] = [];
		for (const file of this.files()) {
			const cache = this.cache(file);
			if (!cache) continue;
			if ((getAllTags(cache) || []).some(found => tagKey(String(found)) === key)) matches.push(file);
		}
		this.notes.set(key, matches);
		return [...matches];
	}

	countNotesByTag(): Map<string, number> {
		if (this.counts) return new Map(this.counts);
		const counts = new Map<string, number>();
		for (const file of this.files()) {
			const cache = this.cache(file);
			if (!cache) continue;
			const seen = new Set<string>();
			for (const found of getAllTags(cache) || []) {
				const key = tagKey(String(found));
				if (!key || seen.has(key)) continue;
				seen.add(key);
				counts.set(key, (counts.get(key) ?? 0) + 1);
			}
		}
		this.counts = counts;
		return new Map(counts);
	}
}
