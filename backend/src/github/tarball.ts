/**
 * Dependency-free reader for the `.tar.gz` that GitHub serves for a commit: `node:zlib` gunzip plus a
 * minimal streaming tar parser (ustar headers, pax `path` records, GNU long names).
 *
 * The archive is processed as a stream and never buffered whole. A hostile or huge repository can expand
 * a thousand-fold, so entries that are not wanted are skipped byte by byte, and only source files are kept
 * (in memory, never on disk). Reading stops at the compressed and decompressed caps, and the result says so.
 *
 * Selection (design.md, "GitHub layer"): changed files are always kept; other files are kept in archive
 * order up to the file-count and byte limits. Because changed files can appear after other files, a kept
 * "other" file is evicted again if later changed files need its room, so the result is always the changed
 * files plus the longest prefix of the rest, in archive order, that fits.
 */
import { createGunzip } from "node:zlib";
import { Readable, pipeline } from "node:stream";
import { LIMITS } from "../limits.js";
import type { SourceFile } from "../snapshot.js";

export interface TarballLimits {
  readonly maxCompressedBytes: number;
  readonly maxDecompressedBytes: number;
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

export const DEFAULT_TARBALL_LIMITS: TarballLimits = {
  maxCompressedBytes: LIMITS.maxCompressedTarballBytes,
  maxDecompressedBytes: LIMITS.maxDecompressedArchiveBytes,
  maxFiles: LIMITS.maxSourceFiles,
  maxFileBytes: LIMITS.maxSingleFileBytes,
  maxTotalBytes: LIMITS.maxTotalSourceBytes,
};

export interface TarballResult {
  /** Changed files first, then other files in archive order. Paths are repository-relative. */
  readonly files: SourceFile[];
  readonly truncated: boolean;
  /** Why the result is truncated, in the order the limits were hit. Empty when it is not. */
  readonly reasons: string[];
}

/** The archive is not a readable tar: a bad header checksum or an impossible size. */
export class TarFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarFormatError";
  }
}

const BLOCK = 512;
const META_MAX_BYTES = 1024 * 1024;
const MAX_PATH_LENGTH = 1024;

const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|tf)$/;
const DECLARATION_FILE = /\.d\.(?:ts|mts|cts)$/;
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", "dist", "build", "cdk.out"]);

// ---- Tar parsing ---------------------------------------------------------------------------------

interface TarHandler {
  /** Called at each regular-file header with the archive path. Return true to receive its bytes. */
  wantFile(path: string, size: number): boolean;
  file(path: string, data: Buffer): void;
}

type Kind = "file" | "pax" | "longname" | "skip";

function cString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

/** Octal numbers in tar headers, or GNU base-256 for sizes that do not fit. */
function readNumber(buffer: Buffer, start: number, length: number): number {
  const first = buffer[start] ?? 0;
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) throw new TarFormatError("negative number in tar header");
    let value = first & 0x3f;
    for (let i = 1; i < length; i++) value = value * 256 + (buffer[start + i] ?? 0);
    if (!Number.isSafeInteger(value)) throw new TarFormatError("number too large in tar header");
    return value;
  }
  const text = cString(buffer, start, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarFormatError("invalid number in tar header");
  return Number.parseInt(text, 8);
}

function checksumOk(header: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  return sum === readNumber(header, 148, 8);
}

/** `"<len> <key>=<value>\n"` records of a pax extended header. Only `path` matters here. */
function paxPath(data: Buffer): string | undefined {
  let position = 0;
  let path: string | undefined;
  while (position < data.length) {
    const space = data.indexOf(0x20, position);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(position, space).toString("ascii"), 10);
    if (!Number.isInteger(length) || length <= space - position + 1 || position + length > data.length) break;
    const record = data.subarray(space + 1, position + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals !== -1 && record.slice(0, equals) === "path") path = record.slice(equals + 1);
    position += length;
  }
  return path;
}

class TarReader {
  done = false;

  private readonly handler: TarHandler;
  private readonly header = Buffer.allocUnsafe(BLOCK);
  private headerLength = 0;
  private dataLeft = 0;
  private padLeft = 0;
  private kind: Kind = "skip";
  private entryPath = "";
  private parts: Buffer[] = [];
  /** A long path announced by a preceding GNU `L` or pax `x` entry, for the next entry. */
  private pendingPath: string | undefined;

  constructor(handler: TarHandler) {
    this.handler = handler;
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length && !this.done) {
      if (this.dataLeft === 0 && this.padLeft === 0) {
        const take = Math.min(BLOCK - this.headerLength, chunk.length - offset);
        chunk.copy(this.header, this.headerLength, offset, offset + take);
        this.headerLength += take;
        offset += take;
        if (this.headerLength === BLOCK) {
          this.headerLength = 0;
          this.startEntry();
        }
      } else if (this.dataLeft > 0) {
        const take = Math.min(this.dataLeft, chunk.length - offset);
        // Copy: a retained slice would keep the whole decompressed chunk alive.
        if (this.kind !== "skip") this.parts.push(Buffer.from(chunk.subarray(offset, offset + take)));
        offset += take;
        this.dataLeft -= take;
        if (this.dataLeft === 0) this.finishData();
      } else {
        const take = Math.min(this.padLeft, chunk.length - offset);
        offset += take;
        this.padLeft -= take;
      }
    }
  }

  private startEntry(): void {
    const header = this.header;
    if (header.every((byte) => byte === 0)) {
      this.done = true; // the end-of-archive marker is two zero blocks; the first is enough
      return;
    }
    if (!checksumOk(header)) throw new TarFormatError("tar header checksum mismatch");

    const size = readNumber(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0x30);
    let path = cString(header, 0, 100);
    // POSIX ustar (magic "ustar\0", version "00") has a path prefix at 345. GNU format ("ustar  ") reuses that
    // offset for timestamps, so it must not be read as a prefix.
    if (header.subarray(257, 265).toString("latin1") === "ustar\u000000") {
      const prefix = cString(header, 345, 155);
      if (prefix !== "") path = `${prefix}/${path}`;
    }
    const longPath = this.pendingPath;

    if (type === "x" || type === "L") {
      this.kind = size <= META_MAX_BYTES ? (type === "x" ? "pax" : "longname") : "skip";
    } else if (type === "0" || type === "\0") {
      this.pendingPath = undefined;
      this.entryPath = longPath ?? path;
      this.kind = this.handler.wantFile(this.entryPath, size) ? "file" : "skip";
    } else {
      // Directories, links, devices, and global pax headers ('g'). None carries source text.
      if (type !== "g" && type !== "K") this.pendingPath = undefined;
      this.kind = "skip";
    }

    this.parts = [];
    this.dataLeft = size;
    this.padLeft = (BLOCK - (size % BLOCK)) % BLOCK;
    if (size === 0) this.finishData();
  }

  private finishData(): void {
    const data = this.parts.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.parts);
    this.parts = [];
    if (this.kind === "file") this.handler.file(this.entryPath, data);
    else if (this.kind === "pax") this.pendingPath = paxPath(data) ?? this.pendingPath;
    else if (this.kind === "longname") this.pendingPath = cString(data, 0, data.length);
    this.kind = "skip";
  }
}

// ---- Selecting source files ------------------------------------------------------------------------

/** `owner-repo-sha/src/a.ts` becomes `src/a.ts`; anything unsafe or outside the repository becomes `undefined`. */
export function repositoryPath(archivePath: string): string | undefined {
  const slash = archivePath.indexOf("/");
  if (slash <= 0) return undefined;
  const path = archivePath.slice(slash + 1);
  if (path === "" || path.length > MAX_PATH_LENGTH || path.includes("\0") || path.includes("\\") || path.endsWith("/")) return undefined;
  const segments = path.split("/");
  return segments.some((segment) => segment === "" || segment === "." || segment === "..") ? undefined : path;
}

function isSourcePath(path: string): boolean {
  return SOURCE_EXTENSION.test(path) && !DECLARATION_FILE.test(path);
}

function inSkippedDirectory(path: string): boolean {
  const segments = path.split("/");
  return segments.slice(0, -1).some((segment) => SKIPPED_DIRECTORIES.has(segment));
}

const mib = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MiB`;

class SourceSelector implements TarHandler {
  private readonly limits: TarballLimits;
  private readonly changedPaths: ReadonlySet<string>;
  private readonly seen = new Set<string>();
  private readonly changed: SourceFile[] = [];
  private readonly others: Array<{ readonly file: SourceFile; readonly bytes: number }> = [];
  private changedBytes = 0;
  private othersBytes = 0;
  /** Set once an "other" file did not fit: no later "other" file is admitted, so the kept ones are a prefix. */
  private othersClosed = false;
  private readonly reasons = new Set<string>();
  private pendingChanged = false;

  constructor(limits: TarballLimits, changedPaths: ReadonlySet<string>) {
    this.limits = limits;
    this.changedPaths = changedPaths;
  }

  addReason(reason: string): void {
    this.reasons.add(reason);
  }

  wantFile(archivePath: string, size: number): boolean {
    this.pendingChanged = false;
    const path = repositoryPath(archivePath);
    if (path === undefined || !isSourcePath(path) || this.seen.has(path)) return false;

    const changed = this.changedPaths.has(path);
    if (!changed && inSkippedDirectory(path)) return false;

    if (size > this.limits.maxFileBytes) {
      this.reasons.add(`files larger than ${mib(this.limits.maxFileBytes)} were skipped`);
      return false;
    }
    if (!changed) {
      if (this.othersClosed) return false;
      const fileCount = this.others.length + this.changed.length + 1;
      const bytes = this.othersBytes + this.changedBytes + size;
      if (fileCount > this.limits.maxFiles) return this.close(`more than ${this.limits.maxFiles.toLocaleString("en-US")} source files`);
      if (bytes > this.limits.maxTotalBytes) return this.close(`source files exceed ${mib(this.limits.maxTotalBytes)}`);
    }
    this.pendingChanged = changed;
    return true;
  }

  private close(reason: string): false {
    this.othersClosed = true;
    this.reasons.add(reason);
    return false;
  }

  file(archivePath: string, data: Buffer): void {
    const path = repositoryPath(archivePath);
    if (path === undefined) return;
    this.seen.add(path);
    const file: SourceFile = { path, text: data.toString("utf8") };
    if (this.pendingChanged) {
      this.changed.push(file);
      this.changedBytes += data.length;
      this.evictOthersToFit();
    } else {
      this.others.push({ file, bytes: data.length });
      this.othersBytes += data.length;
    }
  }

  /** Changed files are never dropped, so room for them comes from the latest "other" files. */
  private evictOthersToFit(): void {
    while (
      this.others.length > 0 &&
      (this.others.length + this.changed.length > this.limits.maxFiles ||
        this.othersBytes + this.changedBytes > this.limits.maxTotalBytes)
    ) {
      const evicted = this.others.pop() as { readonly bytes: number };
      this.othersBytes -= evicted.bytes;
      this.othersClosed = true;
      this.reasons.add("changed files took room from other source files");
    }
  }

  result(): TarballResult {
    const reasons = [...this.reasons];
    return { files: [...this.changed, ...this.others.map((entry) => entry.file)], truncated: reasons.length > 0, reasons };
  }
}

// ---- Reading the archive ---------------------------------------------------------------------------

/** Passes through at most `max` bytes, then stops (which cancels the source), and records that it cut. */
async function* capCompressed(source: AsyncIterable<Uint8Array>, max: number, cut: { value: boolean }): AsyncGenerator<Uint8Array> {
  let total = 0;
  for await (const chunk of source) {
    if (total >= max) {
      cut.value = true;
      return;
    }
    if (total + chunk.length > max) {
      yield chunk.subarray(0, max - total);
      cut.value = true;
      return;
    }
    total += chunk.length;
    yield chunk;
  }
}

/**
 * Reads a gzipped tarball stream and returns its source files. `changedPaths` are the repository-relative
 * paths the PR changed. Throws `TarFormatError` for a corrupt tar, and the underlying error for a corrupt
 * gzip stream or a failed download.
 */
export async function readTarball(
  compressed: AsyncIterable<Uint8Array>,
  options: { readonly changedPaths: ReadonlySet<string>; readonly limits?: Partial<TarballLimits> },
): Promise<TarballResult> {
  const limits: TarballLimits = { ...DEFAULT_TARBALL_LIMITS, ...options.limits };
  const selector = new SourceSelector(limits, options.changedPaths);
  const reader = new TarReader(selector);

  const compressedCut = { value: false };
  // Strict gunzip: a download that ends early must fail, not pass as a smaller repository. The one
  // exception is a cut made here at the compressed cap, which is expected to end mid-stream.
  const gunzip = createGunzip();
  pipeline(Readable.from(capCompressed(compressed, limits.maxCompressedBytes, compressedCut), { objectMode: false }), gunzip, () => {
    // Errors surface through the iteration below; this only keeps a late close from being unhandled.
  });

  let decompressed = 0;
  let decompressedCut = false;
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      const room = limits.maxDecompressedBytes - decompressed;
      if (chunk.length > room) {
        if (room > 0) reader.push(chunk.subarray(0, room));
        decompressedCut = true;
        break;
      }
      decompressed += chunk.length;
      reader.push(chunk);
      if (reader.done) break;
    }
  } catch (cause) {
    const endedEarly = (cause as NodeJS.ErrnoException).code === "Z_BUF_ERROR";
    if (!(compressedCut.value && endedEarly)) throw cause;
  }

  if (compressedCut.value) selector.addReason(`archive larger than ${mib(limits.maxCompressedBytes)}: only its first part was read`);
  if (decompressedCut) selector.addReason(`archive expands past ${mib(limits.maxDecompressedBytes)}: only its first part was read`);
  return selector.result();
}
