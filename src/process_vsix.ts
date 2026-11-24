// Reads every downloaded .vsix and emits one JSONL row per package with the
// sizes of the archive, the bundled extension.js, and the bundled `claude`
// binary (absent in platform-neutral "universal" packages). Release dates are
// joined from the marketplace metadata snapshot in data/versions.json.

import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { configure, getConsoleSink, getLogger } from "@logtape/logtape";
import { A } from "ayy";
import { ZipReader } from "./zip.ts";

const VSIX_DIR      = "vsix";
const VERSIONS_JSON = "data/versions.json";
const OUTPUT_JSONL  = "data/vsix_sizes.jsonl";

const EXTENSION_JS_ENTRY = "extension/extension.js";
const CLAUDE_ENTRIES     = [
	"extension/resources/native-binary/claude",
	"extension/resources/native-binary/claude.exe",
];

const log = getLogger(["process"]);

/** One package in the data/versions.json snapshot written by download_vsix.ts. */
interface VsixPackage {
	version: string;
	platform: string;
	last_updated: string;
	vsix_url: string;
}

/** One output row describing a single .vsix on disk. */
interface VsixRow {
	/** Filename under vsix/, e.g. "2.1.239-linux-x64.vsix". */
	vsix_file: string;
	/** Target platform, e.g. "linux-x64"; "universal" for platform-neutral packages. */
	platform: string;
	/** Extension version, e.g. "2.1.239". */
	version: string;
	/** ISO timestamp at which the marketplace last updated this package. */
	release_date: string;
	/** Size of the .vsix file itself, in bytes. */
	vsix_size: number;
	/** Uncompressed size of extension/extension.js, in bytes. */
	extension_js_size: number;
	/** Uncompressed size of the bundled claude binary, in bytes; null if not bundled. */
	claude_size: number | null;
}

/**
 * Build one output row for a .vsix on disk.
 * @param vsix_file filename under vsix/, e.g. "2.1.239-linux-x64.vsix"
 * @param packages_by_key marketplace metadata keyed by "version-platform"
 * @returns the row describing this package
 */
async function process_vsix(vsix_file: string, packages_by_key: Map<string, VsixPackage>): Promise<VsixRow> {
	const key = vsix_file.replace(/\.vsix$/, "");
	const pkg = packages_by_key.get(key);
	A(pkg !== undefined, () => `${vsix_file} has no entry in ${VERSIONS_JSON}; rerun the download script to refresh metadata`);

	const path      = `${VSIX_DIR}/${vsix_file}`;
	const vsix_size = (await stat(path)).size;
	const zip       = await ZipReader.open(path);
	let extension_js_size: number | undefined;
	let claude_sizes: number[];
	try {
		extension_js_size = zip.size(EXTENSION_JS_ENTRY);
		claude_sizes = CLAUDE_ENTRIES.map((entry) => zip.size(entry)).filter((size) => size !== undefined);
	} finally {
		await zip.close();
	}
	A(extension_js_size !== undefined, () => `${vsix_file}: no ${EXTENSION_JS_ENTRY} entry`);
	A.lte(claude_sizes.length, 1, () => `${vsix_file}: multiple claude binaries`);

	return {
		vsix_file,
		platform:          pkg.platform,
		version:           pkg.version,
		release_date:      pkg.last_updated,
		vsix_size,
		extension_js_size,
		claude_size:       claude_sizes[0] ?? null,
	};
}

async function main(): Promise<void> {
	await configure({
		sinks:   { console: getConsoleSink() },
		loggers: [
			{ category: "process",           sinks: ["console"], lowestLevel: "info" },
			{ category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
		],
	});

	const packages = JSON.parse(await readFile(VERSIONS_JSON, "utf8")) as VsixPackage[];
	const packages_by_key = new Map(packages.map((p) => [`${p.version}-${p.platform}`, p]));
	A.eq(packages_by_key.size, packages.length, () => `duplicate version-platform keys in ${VERSIONS_JSON}`);

	const vsix_files = (await readdir(VSIX_DIR)).filter((name) => name.endsWith(".vsix"));
	A.gt(vsix_files.length, 0, () => `no .vsix files in ${VSIX_DIR}/`);
	if (vsix_files.length < packages.length) {
		log.warn(`${VERSIONS_JSON} lists ${packages.length} packages but only ${vsix_files.length} are on disk`);
	}

	const rows: VsixRow[] = [];
	for (const vsix_file of vsix_files) {
		rows.push(await process_vsix(vsix_file, packages_by_key));
	}
	// Marketplace timestamps have variable-width fractional seconds (".1Z" vs
	// ".14Z"), so lexical order is not chronological; compare parsed times.
	rows.sort((a, b) => (Date.parse(a.release_date) - Date.parse(b.release_date)) || a.vsix_file.localeCompare(b.vsix_file));

	const jsonl = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
	await writeFile(OUTPUT_JSONL, jsonl);
	const with_claude = rows.filter((row) => row.claude_size !== null).length;
	log.info(`wrote ${rows.length} rows to ${OUTPUT_JSONL} (${with_claude} with a claude binary)`);
}

await main();
