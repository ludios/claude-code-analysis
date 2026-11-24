// The downloaded versions of the Claude Code extension for VS Code, and their
// text files, for build_code_history.ts and name_code_history.ts.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { A } from "ayy";
import type { SourceType } from "./deminify.ts";

const INPUT_JSONL = "data/vsix_sizes.jsonl";
const VSIX_DIR    = "vsix";
/** Packages to take a version's files from, most preferred first; every
 * platform's package has the same JavaScript. */
const PREFERRED_PLATFORMS = ["linux-x64", "universal"];
/** The bundles, by path in the extension, and how the host runs each. */
export const BUNDLES = new Map<string, SourceType>([
	["extension.js",      "commonjs"],
	["webview/index.js",  "module"],
	["webview/monaco.js", "module"],
]);
/** Other files to read, by path in the extension. */
const TEXT_FILE = /\.(css|json|md|svg)$/i;
/** Parts of the extension left out: the bundled CLI and binaries. */
const LEFT_OUT = /^resources\/(claude-code|native-binary)\//;

const exec_file = promisify(execFile);

/** One row of data/vsix_sizes.jsonl, as far as this module reads it. */
interface VsixRow {
	vsix_file: string;
	platform: string;
	version: string;
	release_date: string;
}

/** A version, and the package to take its files from. */
export interface Version {
	version: string;
	vsix_file: string;
	/** Release time of the version's first package, in seconds since the Unix epoch. */
	time: number;
}

/**
 * @param version e.g. "2.1.330"
 * @returns its numeric parts, for sorting
 */
function version_parts(version: string): number[] {
	A(/^\d+(\.\d+)*$/.test(version), () => `unexpected version ${version}`);
	return version.split(".").map(Number);
}

/**
 * @param a a version
 * @param b another
 * @returns negative, zero, or positive, as a is older, the same, or newer
 */
function compare_versions(a: string, b: string): number {
	const [x, y] = [version_parts(a), version_parts(b)];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		if ((x[i] ?? 0) !== (y[i] ?? 0)) {
			return (x[i] ?? 0) - (y[i] ?? 0);
		}
	}
	return 0;
}

/**
 * @returns each downloaded version once, oldest first, with the package to read
 */
export async function load_versions(): Promise<Version[]> {
	const jsonl = (await readFile(INPUT_JSONL, "utf8")).trimEnd();
	A.neq(jsonl, "", () => `no rows in ${INPUT_JSONL}`);
	const rows = jsonl.split("\n").map((line) => JSON.parse(line) as VsixRow);
	const rank = (row: VsixRow) => {
		const i = PREFERRED_PLATFORMS.indexOf(row.platform);
		return i === -1 ? PREFERRED_PLATFORMS.length : i;
	};
	const versions: Version[] = [];
	for (const [version, packages] of Map.groupBy(rows, (row) => row.version)) {
		const chosen = packages.toSorted((a, b) => rank(a) - rank(b) || a.platform.localeCompare(b.platform))[0]!;
		const ms = Math.min(...packages.map((row) => Date.parse(row.release_date)));
		A(Number.isFinite(ms), () => `${version}: unparsable release date`);
		versions.push({ version, vsix_file: chosen.vsix_file, time: Math.floor(ms / 1000) });
	}
	return versions.toSorted((a, b) => compare_versions(a.version, b.version));
}

/**
 * @param version a version
 * @returns the text files of its extension, by path in the extension: the
 * bundles, and the stylesheets, JSON, Markdown, and SVG files
 */
export async function read_files(version: Version): Promise<Map<string, string>> {
	const vsix = join(VSIX_DIR, version.vsix_file);
	const { stdout } = await exec_file("unzip", ["-Z1", vsix], { maxBuffer: 2 ** 24 });
	const files = new Map<string, string>();
	for (const entry of stdout.split("\n").filter((line) => line.startsWith("extension/") && !line.endsWith("/")).toSorted()) {
		const path = entry.slice("extension/".length);
		if (LEFT_OUT.test(path)) {
			continue;
		}
		A(!/\.[cm]?js$/.test(path) || BUNDLES.has(path), () => `${version.vsix_file}: unexpected script ${path}`);
		if (!(BUNDLES.has(path) || TEXT_FILE.test(path))) {
			continue;
		}
		// unzip takes its arguments as patterns.
		A(!/[*?[\]\\]/.test(entry), () => `${version.vsix_file}: ${entry} has pattern characters`);
		const { stdout: text } = await exec_file("unzip", ["-p", vsix, entry], { maxBuffer: 2 ** 28, encoding: "utf8" });
		files.set(path, text);
	}
	A(files.has("extension.js"), () => `${version.vsix_file}: no extension.js`);
	if (files.has("webview/index.js")) {
		// The webview's top-level names are its own only if it is a module.
		const loaded = files.get("extension.js")!.match(/<script\b[^>]*\bsrc=[^>]*>/g) ?? [];
		A.gt(loaded.length, 0, () => `${version.vsix_file}: extension.js loads no script into the webview`);
		for (const tag of loaded) {
			A(/\btype=["']module["']/.test(tag), () => `${version.vsix_file}: the webview loads a script that isn't a module: ${tag}`);
		}
	}
	return files;
}
