// Matches the bindings of one version of a bundle to those of the version
// before, so that a binding can keep its name from version to version even
// though the minifier names everything anew in each build.
//
// Code is compared in a canonical form, in which each binding's name is
// replaced by a placeholder: one numbered in order of first appearance for
// each binding declared in the code at hand, and one shared by all bindings
// declared elsewhere. The file's units (top-level statements and
// declarators) are aligned like the lines of a diff, and units left over are
// paired by similarity. A local binding continues the binding at the same
// place in the paired unit, or, failing that, the old local named at the
// largest number of the same places in it. A top-level binding continues the
// old binding with the most evidence for it: being declared at the same
// place in paired units, and being referred to at the same places.

import { createHash } from "node:crypto";
import { A } from "ayy";
import type { Analysis, Unit } from "./deminify.ts";

/** Placeholder for a binding declared outside the canonicalized code: a
 * private-use character, which minified code leaves out (or escapes). */
const OUTER = "\uE000";
/** Start of the placeholder for a binding declared in the canonicalized
 * code, followed by its number. */
const INNER = "\uE001";
/** Every INNER placeholder. */
const INNER_PLACEHOLDERS = /\uE001\d+/g;
/** The placeholders' characters, where the code itself has them: in strings. */
const PLACEHOLDER_CHARACTERS = /[\uE000\uE001]/g;
/** Tokens of canonical text, for similarity and for aligning references. A
 * string token can't hold a placeholder, so that a stray quote (as in a
 * regex) doesn't make one token of the code up to the next quote. */
const TOKEN = /\uE000|\uE001\d+|[\w$]+|"(?:[^"\\\uE000\uE001]|\\.)*"|\S/g;
/** Units that canonicalize to a text shorter than this (e.g. `var x`) are
 * told apart by where they are first used. */
const SHORT_UNIT = 40;
/** How much code after a declaration identifies it, when its scope changed,
 * in characters of canonical text. */
const SNIPPET_LENGTH = 60;
/** Number of MinHash slots in a unit's similarity signature. */
const SIGNATURE_SLOTS = 128;
/** Slots per band. In a gap too big to compare every pair of units, a pair
 * is a candidate if its two signatures are equal in some band. */
const BAND = 4;
A.eq(SIGNATURE_SLOTS % BAND, 0, "signature slots in whole bands");
/** Evidence that a top-level binding continues an old one: being declared
 * at the same place in identical units, the same in identical units as
 * short as `var x`, the same in paired units that differ, and each
 * reference at the same place in paired units. */
const WEIGHT_IDENTICAL = 4;
const WEIGHT_SHORT     = 1;
const WEIGHT_SIMILAR   = 2;
const WEIGHT_REFERENCE = 1;
/** Fraction of equal signature slots at or above which two units count as similar. */
const SIMILAR = 0.5;
/** What pairing two similar units is worth beyond their margin over
 * SIMILAR, so that a pair at the threshold is taken rather than ignored. */
const PAIR_BONUS = 1e-3;
/** Gaps of at most this many old units times new units are paired in order
 * by dynamic programming; bigger ones pair units with the same signature in
 * order, and then the rest greedily. */
const MAX_DP_PAIRS = 250_000;
/** Places at which a local of a changed unit must be named alike for it to
 * continue an old local by them, so that one coincidence isn't enough. */
const MIN_LOCAL_VOTES = 2;

/** What became of each unit and binding, for logging. */
export interface MatchStats {
	units: number;
	units_identical: number;
	units_similar: number;
	bindings: number;
	bindings_matched: number;
}

interface Canonical {
	text: string;
	/** Bindings declared in the range, in order of first appearance. */
	bindings: number[];
	/** Binding named by each OUTER placeholder, in order. */
	outer: number[];
}

/**
 * @param text any string
 * @returns a short digest of it
 */
function digest(text: string): string {
	return createHash("sha1").update(text).digest("base64url");
}

/**
 * @param analysis a file's analysis
 * @param start an offset in its source
 * @returns the index of the first occurrence at or after `start`
 */
function first_occurrence(analysis: Analysis, start: number): number {
	const starts = analysis.occurrence_starts;
	let low = 0;
	let high = starts.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (starts[mid]! < start) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}
	return low;
}

/**
 * @param analysis a file's analysis
 * @param start start of a source range
 * @param end end of the range
 * @param prefix text to put first, e.g. a declarator's "var"
 * @returns the range's canonical form
 */
function canonical(analysis: Analysis, start: number, end: number, prefix: string): Canonical {
	const { code, occurrence_starts, occurrence_bindings, bindings, shorthand_starts, shorthand_export_starts } = analysis;
	const local = new Map<number, number>();
	const outer: number[] = [];
	const parts = [prefix, " "];
	let at = start;
	for (let i = first_occurrence(analysis, start); i < occurrence_starts.length && occurrence_starts[i]! < end; i++) {
		const position = occurrence_starts[i]!;
		const id       = occurrence_bindings[i]!;
		const binding  = bindings[id]!;
		let placeholder = OUTER;
		if (binding.declared_at >= start && binding.declared_at < end) {
			let k = local.get(id);
			if (k === undefined) {
				k = local.size;
				local.set(id, k);
			}
			placeholder = `${INNER}${k}`;
		} else {
			outer.push(id);
		}
		const written = shorthand_starts.has(position) ? `${binding.name}:${placeholder}` : shorthand_export_starts.has(position) ? `${placeholder} as ${binding.name}` : placeholder;
		parts.push(code.slice(at, position).replace(PLACEHOLDER_CHARACTERS, "\uFFFD"), written);
		at = position + binding.name.length;
	}
	parts.push(code.slice(at, end).replace(PLACEHOLDER_CHARACTERS, "\uFFFD"));
	return { text: parts.join(""), bindings: [...local.keys()], outer };
}

/** A file's units in canonical form. */
export interface CanonicalUnits {
	texts: string[];
	/** For each unit, its digest, extended for short units by where they're used. */
	keys: string[];
	/** For each unit, the bindings it declares, in order of first appearance. */
	bindings: number[][];
	/** For each unit, the binding named by each OUTER placeholder. */
	outer: number[][];
}

/**
 * @param units a file's units
 * @param position an offset in the file
 * @returns the index of the first unit that ends after the offset, which
 * holds it unless the offset is between units; or units.length
 */
export function unit_index(units: readonly Unit[], position: number): number {
	let low = 0;
	let high = units.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (units[mid]!.end <= position) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}
	return low;
}

/**
 * @param units a file's units
 * @param position an offset inside one of them
 * @returns the index of that unit
 */
export function unit_at(units: readonly Unit[], position: number): number {
	const index = unit_index(units, position);
	A.lt(index, units.length, () => `offset ${position} is past the last unit`);
	A.lte(units[index]!.start, position, () => `offset ${position} is between units`);
	return index;
}

/**
 * @param analysis a file's analysis
 * @returns its units in canonical form
 */
function canonical_units(analysis: Analysis): CanonicalUnits {
	const forms = analysis.units.map((unit) => canonical(analysis, unit.start, unit.end, unit.prefix));
	const texts = forms.map((form) => form.text);
	const keys  = texts.map((text) => digest(text));
	forms.forEach((form, u) => {
		const first = form.bindings[0];
		if (form.text.length >= SHORT_UNIT || first === undefined) {
			return;
		}
		// e.g. `var x`: say where the binding is first used outside the unit, as
		// the using unit's key and the occurrence's index among that unit's.
		const unit = analysis.units[u]!;
		const use  = analysis.bindings[first]!.starts.find((start) => start < unit.start || start >= unit.end);
		if (use === undefined) {
			return;
		}
		const using = unit_at(analysis.units, use);
		const index = first_occurrence(analysis, use) - first_occurrence(analysis, analysis.units[using]!.start);
		keys[u] = digest(`${texts[u]}\0${keys[using]}\0${index}`);
	});
	return { texts, keys, bindings: forms.map((form) => form.bindings), outer: forms.map((form) => form.outer) };
}

/**
 * @param values distinct values in some order
 * @returns the indices of a longest increasing subsequence of them
 */
function longest_increasing(values: readonly number[]): number[] {
	const tails: number[] = [];
	const previous = new Int32Array(values.length).fill(-1);
	for (let i = 0; i < values.length; i++) {
		let low = 0;
		let high = tails.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (values[tails[mid]!]! < values[i]!) {
				low = mid + 1;
			} else {
				high = mid;
			}
		}
		if (low > 0) {
			previous[i] = tails[low - 1]!;
		}
		tails[low] = i;
	}
	const out: number[] = [];
	for (let i = tails.at(-1) ?? -1; i !== -1; i = previous[i]!) {
		out.push(i);
	}
	return out.toReversed();
}

/**
 * @param keys a sequence
 * @param start start of a range of it
 * @param end end of the range
 * @returns for each key in the range, its index there, or -1 if it occurs
 * more than once
 */
function once_each(keys: readonly string[], start: number, end: number): Map<string, number> {
	const index = new Map<string, number>();
	for (let i = start; i < end; i++) {
		index.set(keys[i]!, index.has(keys[i]!) ? -1 : i);
	}
	return index;
}

/**
 * Aligns equal keys in order, like a patience diff, with a longest common
 * subsequence where no key is unique.
 * @param a keys of the old sequence
 * @param b keys of the new sequence
 * @param a_lo start of the range of a to align
 * @param a_hi end of that range
 * @param b_lo start of the range of b to align
 * @param b_hi end of that range
 * @param b_to_a receives, for each aligned index of b, its index in a
 */
function align_equal(a: readonly string[], b: readonly string[], a_lo: number, a_hi: number, b_lo: number, b_hi: number, b_to_a: Int32Array): void {
	const work: [number, number, number, number][] = [[a_lo, a_hi, b_lo, b_hi]];
	while (work.length > 0) {
		let [a_start, a_end, b_start, b_end] = work.pop()!;
		while (a_start < a_end && b_start < b_end && a[a_start] === b[b_start]) {
			b_to_a[b_start++] = a_start++;
		}
		while (a_start < a_end && b_start < b_end && a[a_end - 1] === b[b_end - 1]) {
			b_to_a[--b_end] = --a_end;
		}
		if (a_start === a_end || b_start === b_end) {
			continue;
		}
		// Keys that occur once in each range anchor the alignment.
		const a_once = once_each(a, a_start, a_end);
		const b_once = once_each(b, b_start, b_end);
		const anchors: [number, number][] = [];
		for (const [key, i] of a_once) {
			const j = b_once.get(key);
			if (i !== -1 && j !== undefined && j !== -1) {
				anchors.push([i, j]);
			}
		}
		anchors.sort((x, y) => x[0] - y[0]);
		if (anchors.length === 0) {
			align_lcs(a, b, a_start, a_end, b_start, b_end, b_to_a);
			continue;
		}
		const chain = longest_increasing(anchors.map(([, j]) => j)).map((k) => anchors[k]!);
		let [a_from, b_from] = [a_start, b_start];
		for (const [i, j] of chain) {
			b_to_a[j] = i;
			work.push([a_from, i, b_from, j]);
			[a_from, b_from] = [i + 1, j + 1];
		}
		work.push([a_from, a_end, b_from, b_end]);
	}
}

/**
 * Aligns a longest common subsequence of equal keys, or, for ranges too big
 * for that, equal keys greedily in order.
 * @param a keys of the old sequence
 * @param b keys of the new sequence
 * @param a_start start of the range of a
 * @param a_end end of that range
 * @param b_start start of the range of b
 * @param b_end end of that range
 * @param b_to_a receives, for each aligned index of b, its index in a
 */
function align_lcs(a: readonly string[], b: readonly string[], a_start: number, a_end: number, b_start: number, b_end: number, b_to_a: Int32Array): void {
	const m = a_end - a_start;
	const n = b_end - b_start;
	if (m * n > MAX_DP_PAIRS) {
		let i = a_start;
		for (let j = b_start; j < b_end && i < a_end; j++) {
			let k = i;
			while (k < a_end && a[k] !== b[j]) {
				k++;
			}
			if (k < a_end) {
				b_to_a[j] = k;
				i = k + 1;
			}
		}
		return;
	}
	// lengths[(i * (n + 1)) + j]: LCS length of a[a_start + i ..] and b[b_start + j ..]
	const lengths = new Int32Array((m + 1) * (n + 1));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			lengths[(i * (n + 1)) + j] = a[a_start + i] === b[b_start + j]
				? lengths[((i + 1) * (n + 1)) + j + 1]! + 1
				: Math.max(lengths[((i + 1) * (n + 1)) + j]!, lengths[(i * (n + 1)) + j + 1]!);
		}
	}
	let [i, j] = [0, 0];
	while (i < m && j < n) {
		if (a[a_start + i] === b[b_start + j]) {
			b_to_a[b_start + j] = a_start + i;
			i++;
			j++;
		} else if (lengths[((i + 1) * (n + 1)) + j]! >= lengths[(i * (n + 1)) + j + 1]!) {
			i++;
		} else {
			j++;
		}
	}
}

/**
 * @param text canonical text
 * @returns its tokens, with local placeholders unnumbered, as their numbers
 * shift where a local is added or removed
 */
function plain_tokens(text: string): string[] {
	return (text.match(TOKEN) ?? []).map((token) => token.startsWith(INNER) ? INNER : token);
}

/**
 * @param x a 32-bit value
 * @returns it, mixed: MurmurHash3's finalizer
 */
function mix(x: number): number {
	let h = x >>> 0;
	h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	return (h ^ (h >>> 16)) >>> 0;
}

/** A seed for each signature slot's hash function. */
const SLOT_SEEDS = Uint32Array.from({ length: SIGNATURE_SLOTS }, (_, s) => mix(s + 1));

/**
 * @param text a unit's canonical text
 * @returns its MinHash signature over the multiset of pairs of adjacent
 * tokens (the first token paired with a start), each occurrence of a pair
 * its own element: two units' equal slots estimate their weighted Jaccard
 * similarity. Where the set of pairs is mostly rare pairs, such as strings
 * and property names that change, a pair's frequency keeps the similarity
 * of a big unit to its previous version high. Local placeholders lose their
 * numbers, which a local declared near the start of the unit would shift.
 */
function signature(text: string): Uint32Array {
	const slots = new Uint32Array(SIGNATURE_SLOTS).fill(0xffffffff);
	const tokens = plain_tokens(text);
	const seen = new Map<number, number>();
	let previous = 0;
	for (const token of tokens) {
		let hash = 2166136261;
		for (let c = 0; c < token.length; c++) {
			hash = Math.imul(hash ^ token.charCodeAt(c), 16777619);
		}
		const pair = mix(Math.imul(previous, 0x9e3779b1) ^ hash);
		previous = hash;
		const occurrence = (seen.get(pair) ?? 0) + 1;
		seen.set(pair, occurrence);
		const element = mix(pair ^ Math.imul(occurrence, 0x27d4eb2f));
		for (let s = 0; s < SIGNATURE_SLOTS; s++) {
			const slot = mix(element ^ SLOT_SEEDS[s]!);
			if (slot < slots[s]!) {
				slots[s] = slot;
			}
		}
	}
	return slots;
}

/**
 * @param a a signature
 * @param b another
 * @returns the estimated similarity of their texts, from 0 to 1
 */
function similarity(a: Uint32Array, b: Uint32Array): number {
	let equal = 0;
	for (let s = 0; s < SIGNATURE_SLOTS; s++) {
		if (a[s] === b[s]) {
			equal++;
		}
	}
	return equal / SIGNATURE_SLOTS;
}

/**
 * Pairs similar items of a gap, in order if the gap is small enough.
 * @param a_items indices of the gap's old items
 * @param b_items indices of the gap's new items
 * @param a_signatures signature of each old item, by index
 * @param b_signatures signature of each new item, by index
 * @param b_to_a receives, for each paired new item, its old item
 */
function pair_similar(a_items: readonly number[], b_items: readonly number[], a_signatures: readonly Uint32Array[], b_signatures: readonly Uint32Array[], b_to_a: Int32Array): void {
	const m = a_items.length;
	const n = b_items.length;
	if (m === 0 || n === 0) {
		return;
	}
	if (m * n <= MAX_DP_PAIRS) {
		// score[(i * (n + 1)) + j]: of a_items[i ..] paired with b_items[j ..] in
		// order, the most total margin by which the pairs' similarity reaches
		// SIMILAR; by margin, so that two weak pairs don't outweigh a strong one
		const score = new Float64Array((m + 1) * (n + 1));
		const sim   = new Float64Array(m * n);
		for (let i = m - 1; i >= 0; i--) {
			for (let j = n - 1; j >= 0; j--) {
				const s = similarity(a_signatures[a_items[i]!]!, b_signatures[b_items[j]!]!);
				sim[(i * n) + j] = s;
				const take = s >= SIMILAR ? (s - SIMILAR + PAIR_BONUS) + score[((i + 1) * (n + 1)) + j + 1]! : -1;
				score[(i * (n + 1)) + j] = Math.max(take, score[((i + 1) * (n + 1)) + j]!, score[(i * (n + 1)) + j + 1]!);
			}
		}
		let [i, j] = [0, 0];
		while (i < m && j < n) {
			const s = sim[(i * n) + j]!;
			if (s >= SIMILAR && score[(i * (n + 1)) + j] === (s - SIMILAR + PAIR_BONUS) + score[((i + 1) * (n + 1)) + j + 1]!) {
				b_to_a[b_items[j]!] = a_items[i]!;
				i++;
				j++;
			} else if (score[((i + 1) * (n + 1)) + j]! >= score[(i * (n + 1)) + j + 1]!) {
				i++;
			} else {
				j++;
			}
		}
		return;
	}
	// Too big to compare every pair. Units with the same signature pair in
	// order first, as otherwise each of many alike short units would be a
	// candidate for every other.
	const same = new Map<string, { items: number[], next: number }>();
	for (const i of a_items) {
		const key = a_signatures[i]!.join(",");
		const entry = same.get(key) ?? { items: [], next: 0 };
		entry.items.push(i);
		same.set(key, entry);
	}
	const paired = new Set<number>();
	const b_rest: number[] = [];
	for (const j of b_items) {
		const entry = same.get(b_signatures[j]!.join(","));
		if (entry !== undefined && entry.next < entry.items.length) {
			b_to_a[j] = entry.items[entry.next++]!;
			paired.add(b_to_a[j]);
		} else {
			b_rest.push(j);
		}
	}
	// Candidates for the rest share a band.
	/** A band's key: its first slot's index and its slots' values */
	const band_key = (slots: Uint32Array, first: number) => `${first}:${slots.subarray(first, first + BAND).join(":")}`;
	const bands = new Map<string, number[]>();
	for (const i of a_items.filter((item) => !paired.has(item))) {
		const slots = a_signatures[i]!;
		for (let band = 0; band < SIGNATURE_SLOTS; band += BAND) {
			const key = band_key(slots, band);
			const list = bands.get(key);
			if (list === undefined) {
				bands.set(key, [i]);
			} else {
				list.push(i);
			}
		}
	}
	const candidates: [number, number, number][] = [];
	for (const j of b_rest) {
		const slots = b_signatures[j]!;
		const seen  = new Set<number>();
		for (let band = 0; band < SIGNATURE_SLOTS; band += BAND) {
			for (const i of bands.get(band_key(slots, band)) ?? []) {
				if (!seen.has(i)) {
					seen.add(i);
					const s = similarity(a_signatures[i]!, slots);
					if (s >= SIMILAR) {
						candidates.push([s, i, j]);
					}
				}
			}
		}
	}
	candidates.sort((x, y) => y[0] - x[0] || x[1] - y[1] || x[2] - y[2]);
	for (const [, i, j] of candidates) {
		if (!paired.has(i) && b_to_a[j] === -1) {
			paired.add(i);
			b_to_a[j] = i;
		}
	}
}

/**
 * @param a_keys old keys
 * @param b_keys new keys
 * @returns for each new key's index, the old index aligned with it, or -1
 */
function align_keys(a_keys: readonly string[], b_keys: readonly string[]): Int32Array {
	const b_to_a = new Int32Array(b_keys.length).fill(-1);
	align_equal(a_keys, b_keys, 0, a_keys.length, 0, b_keys.length, b_to_a);
	return b_to_a;
}

/**
 * @param analysis a file's analysis
 * @param binding a binding of it
 * @returns its declaration and the code that follows, with every binding
 * named alike, so that it doesn't depend on any name
 */
function snippet(analysis: Analysis, binding: number): string {
	const { kind, declared_at } = analysis.bindings[binding]!;
	// Enough source for the canonical text's SNIPPET_LENGTH, unless names are long
	const end = Math.min(declared_at + (4 * SNIPPET_LENGTH), analysis.code.length);
	const text = canonical(analysis, declared_at, end, kind).text.replace(INNER_PLACEHOLDERS, OUTER);
	return text.slice(0, kind.length + 1 + SNIPPET_LENGTH);
}

/**
 * Matches the bindings declared in a pair of units that differ.
 * @param a old analysis
 * @param b new analysis
 * @param a_unit index of the old unit
 * @param b_unit index of the new unit
 * @param a_units old units in canonical form
 * @param b_units new units in canonical form
 * @returns pairs of [old binding, new binding]
 */
function match_within(a: Analysis, b: Analysis, a_unit: number, b_unit: number, a_units: CanonicalUnits, b_units: CanonicalUnits): [number, number][] {
	// First by the declaring scope's canonical text and the binding's place
	// in it, which holds for the bindings of every scope that didn't change.
	const scope_keys = (analysis: Analysis, unit: number, list: readonly number[]): string[] => {
		const cache = new Map<number, { key: string, place: Map<number, number> }>();
		return list.map((id) => {
			const scope = analysis.bindings[id]!.scope;
			let form = cache.get(scope);
			if (form === undefined) {
				const range = scope === analysis.top_scope ? analysis.units[unit]! : analysis.scopes[scope]!;
				const made  = canonical(analysis, range.start, range.end, "");
				form = { key: digest(made.text), place: new Map(made.bindings.map((binding, k) => [binding, k])) };
				cache.set(scope, form);
			}
			return `${form.key}:${form.place.get(id)}`;
		});
	};
	const a_list = a_units.bindings[a_unit]!;
	const b_list = b_units.bindings[b_unit]!;
	const first  = align_keys(scope_keys(a, a_unit, a_list), scope_keys(b, b_unit, b_list));
	const pairs: [number, number][] = [];
	const used = new Set<number>();
	first.forEach((i, j) => {
		if (i !== -1) {
			pairs.push([a_list[i]!, b_list[j]!]);
			used.add(i);
		}
	});
	// Then what's left, by the code following each declaration.
	const a_rest = a_list.filter((_, i) => !used.has(i));
	const b_rest = b_list.filter((_, j) => first[j] === -1);
	align_keys(a_rest.map((id) => snippet(a, id)), b_rest.map((id) => snippet(b, id))).forEach((i, j) => {
		if (i !== -1) {
			pairs.push([a_rest[i]!, b_rest[j]!]);
		}
	});
	return pairs;
}

/** Bindings named at the same place in a pair of units. */
interface ReferencePairs {
	/** [old binding, new binding], each declared outside its unit */
	outer: [number, number][];
	/** [old local number, new local number] of bindings declared in the units;
	 * none for identical units, whose locals pair by number */
	inner: [number, number][];
}

/**
 * @param a_text an old unit's canonical text
 * @param a_outer the binding named by each of its OUTER placeholders
 * @param b_text the paired new unit's canonical text
 * @param b_outer the binding named by each of its OUTER placeholders
 * @returns the bindings named at the same place in the two units' aligned
 * tokens; for units that differ, the tokens are aligned with locals
 * unnumbered, as their numbers shift where a local is added or removed
 */
function reference_pairs(a_text: string, a_outer: readonly number[], b_text: string, b_outer: readonly number[]): ReferencePairs {
	if (a_text === b_text) {
		return { outer: a_outer.map((id, k) => [id, b_outer[k]!]), inner: [] };
	}
	const a_raw = a_text.match(TOKEN) ?? [];
	const b_raw = b_text.match(TOKEN) ?? [];
	const a_tokens = plain_tokens(a_text);
	const b_tokens = plain_tokens(b_text);
	const ordinals = (tokens: readonly string[]): Int32Array => {
		const out = new Int32Array(tokens.length).fill(-1);
		let k = 0;
		tokens.forEach((token, t) => {
			if (token === OUTER) {
				out[t] = k++;
			}
		});
		return out;
	};
	const a_ordinals = ordinals(a_tokens);
	const b_ordinals = ordinals(b_tokens);
	const pairs: ReferencePairs = { outer: [], inner: [] };
	align_keys(a_tokens, b_tokens).forEach((i, j) => {
		if (i === -1) {
			return;
		}
		if (b_ordinals[j] !== -1) {
			pairs.outer.push([a_outer[a_ordinals[i]!]!, b_outer[b_ordinals[j]!]!]);
		} else if (b_tokens[j] === INNER) {
			pairs.inner.push([Number(a_raw[i]!.slice(INNER.length)), Number(b_raw[j]!.slice(INNER.length))]);
		}
	});
	return pairs;
}

/**
 * Lets each local binding of a pair of units that differ, if its
 * declaration matched nothing, continue the old local binding of the same
 * kind that is named at the largest number of the same places, at least
 * MIN_LOCAL_VOTES: e.g. a class's private field whose declaration moved, by
 * the methods that use it. Top-level bindings are left to the evidence.
 * @param a analysis of the old version
 * @param b analysis of the new version
 * @param a_list the old unit's bindings, by local number
 * @param b_list the new unit's bindings, by local number
 * @param inner [old local number, new local number] named at the same place
 * @param declared [old binding, new binding] matched by declaration
 * @param b_to_a receives, for each local binding that continues one, the old binding
 */
function continue_locals_by_reference(
	a: Analysis,
	b: Analysis,
	a_list: readonly number[],
	b_list: readonly number[],
	inner: readonly [number, number][],
	declared: readonly [number, number][],
	b_to_a: Int32Array,
): void {
	const votes = new Map<string, [number, number, number]>();
	for (const [a_k, b_k] of inner) {
		const a_id = a_list[a_k]!;
		const b_id = b_list[b_k]!;
		const [old_binding, new_binding] = [a.bindings[a_id]!, b.bindings[b_id]!];
		if (old_binding.kind !== new_binding.kind || old_binding.scope === a.top_scope || new_binding.scope === b.top_scope) {
			continue;
		}
		const key = `${a_id}:${b_id}`;
		const vote = votes.get(key) ?? [0, a_id, b_id];
		vote[0]++;
		votes.set(key, vote);
	}
	const a_used = new Set(declared.map(([a_id]) => a_id));
	const b_used = new Set(declared.map(([, b_id]) => b_id));
	for (const [count, a_id, b_id] of [...votes.values()].toSorted((x, y) => y[0] - x[0] || x[2] - y[2] || x[1] - y[1])) {
		if (count >= MIN_LOCAL_VOTES && !a_used.has(a_id) && !b_used.has(b_id)) {
			b_to_a[b_id] = a_id;
			a_used.add(a_id);
			b_used.add(b_id);
		}
	}
}

/**
 * @param a_units old units in canonical form
 * @param b_units new units in canonical form
 * @returns for each new unit, the old unit it continues, or -1
 */
function pair_units(a_units: CanonicalUnits, b_units: CanonicalUnits): Int32Array {
	const unit_to_a = align_keys(a_units.keys, b_units.keys);
	// Units aligned in order, which bound the gaps paired by similarity below.
	const in_order = unit_to_a.slice();

	// Code that moved keeps its key; pair what's left of each key in order.
	const a_matched = new Set(unit_to_a);
	const a_left = new Map<string, number[]>();
	a_units.keys.forEach((key, i) => {
		if (!a_matched.has(i)) {
			a_left.set(key, [...a_left.get(key) ?? [], i]);
		}
	});
	unit_to_a.forEach((i, j) => {
		if (i === -1) {
			const left = a_left.get(b_units.keys[j]!);
			if (left !== undefined && left.length > 0) {
				unit_to_a[j] = left.shift()!;
				a_matched.add(unit_to_a[j]);
			}
		}
	});

	// Pair the remaining units of each gap between aligned units by similarity.
	const a_signatures: Uint32Array[] = [];
	const b_signatures: Uint32Array[] = [];
	const gap_a: number[] = [];
	const gap_b: number[] = [];
	let a_next = 0;
	const flush = (a_end: number) => {
		for (let i = a_next; i < a_end; i++) {
			if (!a_matched.has(i)) {
				a_signatures[i] = signature(a_units.texts[i]!);
				gap_a.push(i);
			}
		}
		for (const j of gap_b) {
			b_signatures[j] = signature(b_units.texts[j]!);
		}
		pair_similar(gap_a, gap_b, a_signatures, b_signatures, unit_to_a);
		gap_a.length = 0;
		gap_b.length = 0;
	};
	for (let j = 0; j < unit_to_a.length; j++) {
		if (in_order[j] !== -1) {
			flush(in_order[j]!);
			a_next = in_order[j]! + 1;
		} else if (unit_to_a[j] === -1) {
			gap_b.push(j);
		}
	}
	flush(a_units.keys.length);
	return unit_to_a;
}

/** A file's analysis, with its units in canonical form. */
export interface Prepared {
	analysis: Analysis;
	units: CanonicalUnits;
}

/**
 * @param analysis a file's analysis
 * @returns it, prepared for matching
 */
export function prepare(analysis: Analysis): Prepared {
	return { analysis, units: canonical_units(analysis) };
}

/**
 * @param prepared a file, prepared for matching
 * @returns for each binding, a key that depends only on the code of the unit
 * declaring it, the binding's place in that unit, and, for a unit as short
 * as `var x`, where the binding is first used; not on any name
 */
export function binding_keys(prepared: Prepared): string[] {
	const keys = Array.from({ length: prepared.analysis.bindings.length }, () => "");
	prepared.units.bindings.forEach((list, u) => {
		list.forEach((id, k) => {
			keys[id] = `${prepared.units.keys[u]}:${k}`;
		});
	});
	A(!keys.includes(""), "a binding is declared in no unit");
	return keys;
}

/**
 * @param a_prepared the old version of a file
 * @param b_prepared the new version
 * @returns for each binding of b, the binding of a that it continues, or -1;
 * and statistics
 */
export function match_bindings(a_prepared: Prepared, b_prepared: Prepared): { b_to_a: Int32Array, stats: MatchStats } {
	const { analysis: a, units: a_units } = a_prepared;
	const { analysis: b, units: b_units } = b_prepared;
	const unit_to_a = pair_units(a_units, b_units);

	const b_to_a = new Int32Array(b.bindings.length).fill(-1);
	// For each new top-level binding, the evidence for each old one.
	const evidence = new Map<number, Map<number, number>>();
	const add_evidence = (a_id: number, b_id: number, weight: number) => {
		const for_b = evidence.get(b_id) ?? new Map<number, number>();
		evidence.set(b_id, for_b);
		for_b.set(a_id, (for_b.get(a_id) ?? 0) + weight);
	};
	let identical = 0;
	unit_to_a.forEach((i, j) => {
		if (i === -1) {
			return;
		}
		const same = a_units.texts[i] === b_units.texts[j];
		const declared: [number, number][] = same
			? b_units.bindings[j]!.map((id, k) => [a_units.bindings[i]![k]!, id])
			: match_within(a, b, i, j, a_units, b_units);
		const weight = !same ? WEIGHT_SIMILAR : a_units.texts[i]!.length < SHORT_UNIT ? WEIGHT_SHORT : WEIGHT_IDENTICAL;
		identical += same ? 1 : 0;
		for (const [a_id, b_id] of declared) {
			if (b.bindings[b_id]!.scope === b.top_scope) {
				add_evidence(a_id, b_id, weight);
			} else {
				b_to_a[b_id] = a_id;
			}
		}
		const references = reference_pairs(a_units.texts[i]!, a_units.outer[i]!, b_units.texts[j]!, b_units.outer[j]!);
		for (const [a_id, b_id] of references.outer) {
			add_evidence(a_id, b_id, WEIGHT_REFERENCE);
		}
		if (!same) {
			continue_locals_by_reference(a, b, a_units.bindings[i]!, b_units.bindings[j]!, references.inner, declared, b_to_a);
		}
	});

	// Each top-level binding continues the old one with the most evidence
	// that no binding with more evidence continues.
	const candidates: [number, number, number][] = [];
	for (const [b_id, for_b] of evidence) {
		for (const [a_id, weight] of for_b) {
			candidates.push([weight, a_id, b_id]);
		}
	}
	candidates.sort((x, y) => y[0] - x[0] || x[2] - y[2] || x[1] - y[1]);
	// Old bindings that new local bindings continue are taken already.
	const a_taken = new Set([...b_to_a].filter((a_id) => a_id !== -1));
	for (const [, a_id, b_id] of candidates) {
		if (b_to_a[b_id] === -1 && !a_taken.has(a_id)) {
			b_to_a[b_id] = a_id;
			a_taken.add(a_id);
		}
	}
	A.eq(new Set([...b_to_a].filter((i) => i !== -1)).size, b_to_a.filter((i) => i !== -1).length, "two bindings continue one");
	return {
		b_to_a,
		stats: {
			units:            b.units.length,
			units_identical:  identical,
			units_similar:    unit_to_a.filter((i) => i !== -1).length - identical,
			bindings:         b.bindings.length,
			bindings_matched: b_to_a.filter((i) => i !== -1).length,
		},
	};
}
