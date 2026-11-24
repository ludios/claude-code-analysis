// Reads files from a zip archive in-process, rather than with an unzip process
// per file, which costs the spawning thread a fork of the whole process.
// Handles what VSIX packages use: stored and deflated entries, without zip64
// or encryption.

import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";
import { A } from "ayy";

const inflate_raw = promisify(inflateRaw);

const END_SIGNATURE         = 0x06054b50;
const CENTRAL_SIGNATURE     = 0x02014b50;
const LOCAL_SIGNATURE       = 0x04034b50;
/** Size of the end of central directory record, without its comment. */
const END_SIZE              = 22;
/** Longest comment that the end of central directory record can have. */
const MAX_COMMENT           = 0xffff;
const LOCAL_HEADER_SIZE     = 30;
const CENTRAL_HEADER_SIZE   = 46;
const METHOD_STORED         = 0;
const METHOD_DEFLATED       = 8;
const FLAG_ENCRYPTED        = 0x1;

/** Where an entry's data is, and how to get it back. */
interface Entry {
	method: number;
	crc: number;
	compressed_size: number;
	size: number;
	/** Offset of the entry's local header in the archive. */
	local_offset: number;
}

/**
 * @param file an open file
 * @param position where to read from
 * @param length how many bytes to read
 * @returns exactly those bytes
 */
async function read_at(file: FileHandle, position: number, length: number): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	const { bytesRead } = await file.read(buffer, 0, length, position);
	A.eq(bytesRead, length, () => `short read at ${position}`);
	return buffer;
}

/** A zip archive, open for reading files from it. */
export class ZipReader {
	readonly #path: string;
	readonly #file: FileHandle;
	/** Entries by path in the archive, in the central directory's order. */
	readonly #entries: Map<string, Entry>;

	private constructor(path: string, file: FileHandle, entries: Map<string, Entry>) {
		this.#path    = path;
		this.#file    = file;
		this.#entries = entries;
	}

	/**
	 * @param path a zip archive's path
	 * @returns a reader of it, which needs closing
	 */
	static async open(path: string): Promise<ZipReader> {
		const file = await open(path);
		try {
			const { size } = await file.stat();
			const tail_size = Math.min(size, END_SIZE + MAX_COMMENT);
			const tail = await read_at(file, size - tail_size, tail_size);
			let end = tail_size - END_SIZE;
			while (end >= 0 && tail.readUInt32LE(end) !== END_SIGNATURE) {
				end--;
			}
			A.gte(end, 0, () => `${path}: no end of central directory record`);
			const count            = tail.readUInt16LE(end + 10);
			const directory_size   = tail.readUInt32LE(end + 12);
			const directory_offset = tail.readUInt32LE(end + 16);
			A(count !== 0xffff && directory_offset !== 0xffffffff, () => `${path}: zip64 archives are not supported`);
			const directory = await read_at(file, directory_offset, directory_size);
			const entries = new Map<string, Entry>();
			let at = 0;
			for (let i = 0; i < count; i++) {
				A.eq(directory.readUInt32LE(at), CENTRAL_SIGNATURE, () => `${path}: bad central directory header at ${directory_offset + at}`);
				const name_length    = directory.readUInt16LE(at + 28);
				const extra_length   = directory.readUInt16LE(at + 30);
				const comment_length = directory.readUInt16LE(at + 32);
				const name = directory.toString("utf8", at + CENTRAL_HEADER_SIZE, at + CENTRAL_HEADER_SIZE + name_length);
				A.eq(directory.readUInt16LE(at + 8) & FLAG_ENCRYPTED, 0, () => `${path}: ${name} is encrypted`);
				A(!entries.has(name), () => `${path}: ${name} is in the archive twice`);
				entries.set(name, {
					method:          directory.readUInt16LE(at + 10),
					crc:             directory.readUInt32LE(at + 16),
					compressed_size: directory.readUInt32LE(at + 20),
					size:            directory.readUInt32LE(at + 24),
					local_offset:    directory.readUInt32LE(at + 42),
				});
				at += CENTRAL_HEADER_SIZE + name_length + extra_length + comment_length;
			}
			return new ZipReader(path, file, entries);
		} catch (error) {
			await file.close();
			throw error;
		}
	}

	/** Paths of the archive's entries, directories ("a/") included, in the archive's order. */
	paths(): string[] {
		return [...this.#entries.keys()];
	}

	/**
	 * @param name an entry's path in the archive
	 * @returns its contents, checked against the archive's checksum
	 */
	async read(name: string): Promise<Buffer> {
		const entry = this.#entries.get(name);
		A(entry !== undefined, () => `${this.#path}: no entry ${name}`);
		const header = await read_at(this.#file, entry.local_offset, LOCAL_HEADER_SIZE);
		A.eq(header.readUInt32LE(0), LOCAL_SIGNATURE, () => `${this.#path}: bad local header for ${name}`);
		const data_offset = entry.local_offset + LOCAL_HEADER_SIZE + header.readUInt16LE(26) + header.readUInt16LE(28);
		const compressed = await read_at(this.#file, data_offset, entry.compressed_size);
		let data: Buffer;
		if (entry.method === METHOD_STORED) {
			data = compressed;
		} else {
			A.eq(entry.method, METHOD_DEFLATED, () => `${this.#path}: ${name} has compression method ${entry.method}`);
			data = await inflate_raw(compressed);
		}
		A.eq(data.length, entry.size, () => `${this.#path}: ${name} has the wrong size`);
		A.eq(crc32(data), entry.crc, () => `${this.#path}: ${name} fails its checksum`);
		return data;
	}

	async close(): Promise<void> {
		await this.#file.close();
	}
}
