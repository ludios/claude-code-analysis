// Reads a zip archive's directory, and files from it. Handles what VSIX
// packages use: one disk, stored and deflated entries, and names in UTF-8
// (or ASCII); not zip64 or encryption, which it refuses.

import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";
import { A } from "ayy";

const inflate_raw = promisify(inflateRaw);

const END_SIGNATURE       = 0x06054b50;
const CENTRAL_SIGNATURE   = 0x02014b50;
const LOCAL_SIGNATURE     = 0x04034b50;
/** Size of the end of central directory record, without its comment. */
const END_SIZE            = 22;
/** Longest comment that the end of central directory record can have. */
const MAX_COMMENT         = 0xffff;
const LOCAL_HEADER_SIZE   = 30;
const CENTRAL_HEADER_SIZE = 46;
const METHOD_STORED       = 0;
const METHOD_DEFLATED     = 8;
const FLAG_ENCRYPTED      = 0x1;
/** What a 16-bit or 32-bit field holds when the value is in a zip64 field. */
const ZIP64_16            = 0xffff;
const ZIP64_32            = 0xffffffff;

/** An entry of the central directory. */
interface Entry {
	flags: number;
	method: number;
	crc: number;
	compressed_size: number;
	/** Uncompressed size, in bytes. */
	size: number;
	/** Offset of the entry's local header in the archive. */
	local_offset: number;
}

/**
 * @param file an open file
 * @param path its path, for error messages
 * @param position where to read from
 * @param length how many bytes to read
 * @returns exactly those bytes
 */
async function read_at(file: FileHandle, path: string, position: number, length: number): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(length);
	let done = 0;
	while (done < length) {
		const { bytesRead } = await file.read(buffer, done, length - done, position + done);
		A.gt(bytesRead, 0, () => `${path}: ends before offset ${position + length}`);
		done += bytesRead;
	}
	return buffer;
}

/** A zip archive, open for reading files from it. */
export class ZipReader {
	readonly #path: string;
	readonly #file: FileHandle;
	/** Entries by path in the archive, in the central directory's order. */
	readonly #entries: Map<string, Entry>;

	/**
	 * @param path the archive's path, for error messages
	 * @param file the archive, open, which the reader closes
	 * @param entries its central directory's entries, by path
	 */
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
			const tail = await read_at(file, path, size - tail_size, tail_size);
			// The signature can be in the archive's comment too; the real record's
			// comment runs to the end of the archive.
			let end = tail_size - END_SIZE;
			while (end >= 0 && !(tail.readUInt32LE(end) === END_SIGNATURE && end + END_SIZE + tail.readUInt16LE(end + 20) === tail_size)) {
				end--;
			}
			A.gte(end, 0, () => `${path}: no end of central directory record`);
			A.eq(tail.readUInt16LE(end + 4), 0, () => `${path}: the archive spans disks`);
			const count            = tail.readUInt16LE(end + 10);
			const directory_size   = tail.readUInt32LE(end + 12);
			const directory_offset = tail.readUInt32LE(end + 16);
			A.neq(count, ZIP64_16, () => `${path}: zip64 archives are not supported`);
			A.neq(directory_size, ZIP64_32, () => `${path}: zip64 archives are not supported`);
			A.neq(directory_offset, ZIP64_32, () => `${path}: zip64 archives are not supported`);
			const directory = await read_at(file, path, directory_offset, directory_size);
			const entries = new Map<string, Entry>();
			let at = 0;
			for (let i = 0; i < count; i++) {
				A.eq(directory.readUInt32LE(at), CENTRAL_SIGNATURE, () => `${path}: bad central directory header at ${directory_offset + at}`);
				const name_length = directory.readUInt16LE(at + 28);
				const next = at + CENTRAL_HEADER_SIZE + name_length + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
				A.lte(next, directory_size, () => `${path}: a central directory header runs past the directory`);
				const name = directory.toString("utf8", at + CENTRAL_HEADER_SIZE, at + CENTRAL_HEADER_SIZE + name_length);
				const entry: Entry = {
					flags:           directory.readUInt16LE(at + 8),
					method:          directory.readUInt16LE(at + 10),
					crc:             directory.readUInt32LE(at + 16),
					compressed_size: directory.readUInt32LE(at + 20),
					size:            directory.readUInt32LE(at + 24),
					local_offset:    directory.readUInt32LE(at + 42),
				};
				for (const value of [entry.compressed_size, entry.size, entry.local_offset]) {
					A.neq(value, ZIP64_32, () => `${path}: ${name} needs zip64, which is not supported`);
				}
				A(!entries.has(name), () => `${path}: ${name} is in the archive twice`);
				entries.set(name, entry);
				at = next;
			}
			A.eq(at, directory_size, () => `${path}: the central directory has more than its ${count} entries`);
			return new ZipReader(path, file, entries);
		} catch (error) {
			await file.close();
			throw error;
		}
	}

	/** Paths of the archive's entries, directories ("a/") included, in the central directory's order. */
	paths(): string[] {
		return [...this.#entries.keys()];
	}

	/**
	 * @param name an entry's path in the archive
	 * @returns its uncompressed size in bytes, or undefined if there is no such entry
	 */
	size(name: string): number | undefined {
		return this.#entries.get(name)?.size;
	}

	/**
	 * @param name an entry's path in the archive
	 * @returns its contents, checked against the archive's checksum
	 */
	async read(name: string): Promise<Buffer> {
		const entry = this.#entries.get(name);
		A(entry !== undefined, () => `${this.#path}: no entry ${name}`);
		A.eq(entry.flags & FLAG_ENCRYPTED, 0, () => `${this.#path}: ${name} is encrypted`);
		const header = await read_at(this.#file, this.#path, entry.local_offset, LOCAL_HEADER_SIZE);
		A.eq(header.readUInt32LE(0), LOCAL_SIGNATURE, () => `${this.#path}: bad local header for ${name}`);
		const data_offset = entry.local_offset + LOCAL_HEADER_SIZE + header.readUInt16LE(26) + header.readUInt16LE(28);
		const compressed = await read_at(this.#file, this.#path, data_offset, entry.compressed_size);
		let data: Buffer;
		if (entry.method === METHOD_STORED) {
			data = compressed;
		} else {
			A.eq(entry.method, METHOD_DEFLATED, () => `${this.#path}: ${name} has compression method ${entry.method}`);
			try {
				// One chunk, as the default 16 KiB chunks each take a turn of the calling thread
				data = await inflate_raw(compressed, { chunkSize: Math.max(entry.size, 64) });
			} catch (error) {
				throw new Error(`${this.#path}: ${name} doesn't inflate`, { cause: error });
			}
		}
		A.eq(data.length, entry.size, () => `${this.#path}: ${name} has the wrong size`);
		A.eq(crc32(data), entry.crc, () => `${this.#path}: ${name} fails its checksum`);
		return data;
	}

	async close(): Promise<void> {
		await this.#file.close();
	}
}
