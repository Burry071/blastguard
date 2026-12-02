/**
 * Builds tar archives in memory for tests, in every header style the reader must handle: ustar with a
 * path prefix, pax extended headers (long paths), GNU long names, global pax headers, directories, and
 * links. Nothing here touches the file system or the network.
 */
import { gzipSync } from "node:zlib";

const BLOCK = 512;

interface HeaderFields {
  readonly name: string;
  readonly size: number;
  /** tar type flag: `0` file, `5` directory, `2` symlink, `x` pax, `g` global pax, `L` GNU long name. */
  readonly type: string;
  readonly prefix?: string;
  /** `posix` writes "ustar\0" + "00"; `gnu` writes "ustar  \0". */
  readonly format?: "posix" | "gnu";
  /** Corrupts the checksum field. */
  readonly badChecksum?: boolean;
}

function put(header: Buffer, text: string, offset: number, length: number): void {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > length) throw new Error(`header field too long: ${text.slice(0, 20)}...`);
  bytes.copy(header, offset);
}

export function header(fields: HeaderFields): Buffer {
  const buffer = Buffer.alloc(BLOCK);
  put(buffer, fields.name, 0, 100);
  put(buffer, "0000644\0", 100, 8);
  put(buffer, "0000000\0", 108, 8);
  put(buffer, "0000000\0", 116, 8);
  put(buffer, `${fields.size.toString(8).padStart(11, "0")}\0`, 124, 12);
  put(buffer, "00000000000\0", 136, 12);
  buffer.fill(0x20, 148, 156); // checksum counts these as spaces
  put(buffer, fields.type, 156, 1);
  if ((fields.format ?? "posix") === "posix") {
    put(buffer, "ustar\0", 257, 6);
    put(buffer, "00", 263, 2);
    if (fields.prefix !== undefined) put(buffer, fields.prefix, 345, 155);
  } else {
    put(buffer, "ustar  \0", 257, 8);
    put(buffer, "1700000000 ", 345, 11); // GNU reuses this offset for timestamps, not a prefix
  }
  let sum = 0;
  for (const byte of buffer) sum += byte;
  const written = fields.badChecksum === true ? sum + 1 : sum;
  put(buffer, `${written.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return buffer;
}

function padded(data: Buffer): Buffer {
  const remainder = data.length % BLOCK;
  return remainder === 0 ? data : Buffer.concat([data, Buffer.alloc(BLOCK - remainder)]);
}

export interface FileOptions {
  readonly prefix?: string;
  readonly format?: "posix" | "gnu";
  readonly badChecksum?: boolean;
}

/** A regular file whose whole path fits in the 100-byte name field. */
export function file(path: string, content: string | Buffer, options: FileOptions = {}): Buffer {
  const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return Buffer.concat([header({ name: path, size: data.length, type: "0", ...options }), padded(data)]);
}

/** A ustar file whose path is split between the 155-byte prefix and the 100-byte name. */
export function fileWithPrefix(prefix: string, name: string, content: string): Buffer {
  return file(name, content, { prefix });
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body, "utf8") + 1;
  while (String(length).length + Buffer.byteLength(body, "utf8") !== length) length = String(length).length + Buffer.byteLength(body, "utf8");
  return Buffer.from(`${length}${body}`, "utf8");
}

/** A pax extended header carrying `path`, then the file under a short placeholder name. */
export function fileWithPaxPath(path: string, content: string): Buffer {
  const record = paxRecord("path", path);
  return Buffer.concat([
    header({ name: "PaxHeaders/entry", size: record.length, type: "x" }),
    padded(record),
    file("placeholder.txt", content),
  ]);
}

/** A GNU `L` entry carrying the long name (NUL-terminated), then the file under a short placeholder name. */
export function fileWithGnuLongName(path: string, content: string): Buffer {
  const name = Buffer.concat([Buffer.from(path, "utf8"), Buffer.from([0])]);
  return Buffer.concat([
    header({ name: "././@LongLink", size: name.length, type: "L", format: "gnu" }),
    padded(name),
    file("placeholder.txt", content, { format: "gnu" }),
  ]);
}

/** GitHub puts a global pax header first; its `comment` is the commit SHA. */
export function globalPaxHeader(comment: string): Buffer {
  const record = paxRecord("comment", comment);
  return Buffer.concat([header({ name: "pax_global_header", size: record.length, type: "g" }), padded(record)]);
}

export function directory(path: string): Buffer {
  return header({ name: path.endsWith("/") ? path : `${path}/`, size: 0, type: "5" });
}

export function symlink(path: string, target: string): Buffer {
  const entry = header({ name: path, size: 0, type: "2" });
  put(entry, target, 157, 100);
  // The checksum depends on the link name just written.
  entry.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of entry) sum += byte;
  put(entry, `${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return entry;
}

/** Entries followed by the two zero blocks that end a tar archive. */
export function tar(...entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(BLOCK * 2)]);
}

export function gzip(archive: Buffer): Buffer {
  return gzipSync(archive);
}

/** Splits `data` into chunks of `size` bytes, so tests can put chunk boundaries inside headers and data. */
export async function* chunked(data: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < data.length; offset += size) yield data.subarray(offset, Math.min(data.length, offset + size));
}

/** The prefix GitHub puts in front of every path: `{owner}-{repo}-{sha}/`. */
export const ROOT = "acme-shop-0123456789abcdef0123456789abcdef01234567";
