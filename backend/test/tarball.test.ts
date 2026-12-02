import { describe, expect, it } from "vitest";
import { TarFormatError, readTarball, repositoryPath } from "../src/github/tarball.js";
import { ROOT, chunked, directory, file, fileWithGnuLongName, fileWithPaxPath, fileWithPrefix, globalPaxHeader, gzip, symlink, tar } from "./helpers/tar.js";

const none: ReadonlySet<string> = new Set();
const read = (archive: Buffer, changed: ReadonlySet<string> = none, limits = {}, chunk = 4096) =>
  readTarball(chunked(gzip(archive), chunk), { changedPaths: changed, limits });
const paths = (result: { files: { path: string }[] }) => result.files.map((f) => f.path);

describe("readTarball: format", () => {
  it("reads files, strips GitHub's archive prefix, and skips the global header, directories, and symlinks", async () => {
    const archive = tar(
      globalPaxHeader("0123456789abcdef0123456789abcdef01234567"),
      directory(ROOT),
      directory(`${ROOT}/src`),
      file(`${ROOT}/src/a.ts`, "export const a = 1;\n"),
      symlink(`${ROOT}/src/link.ts`, "a.ts"),
      file(`${ROOT}/main.tf`, 'resource "aws_vpc" "v" {}\n'),
    );
    const result = await read(archive);
    expect(result.files).toEqual([
      { path: "src/a.ts", text: "export const a = 1;\n" },
      { path: "main.tf", text: 'resource "aws_vpc" "v" {}\n' },
    ]);
    expect(result).toMatchObject({ truncated: false, reasons: [] });
  });

  it("reads a long path from a pax extended header", async () => {
    const longPath = `${ROOT}/${"nested/".repeat(30)}deep-file-with-a-long-name.ts`;
    expect(longPath.length).toBeGreaterThan(200);
    const result = await read(tar(fileWithPaxPath(longPath, "export const x = 1;\n"), file(`${ROOT}/after.ts`, "// after\n")));
    expect(paths(result)).toEqual([`${"nested/".repeat(30)}deep-file-with-a-long-name.ts`, "after.ts"]);
    expect(result.files[0]?.text).toBe("export const x = 1;\n");
    expect(result.files[1]?.text).toBe("// after\n"); // the entry after a pax header is not swallowed
  });

  it("reads a long path from a GNU long-name entry", async () => {
    const longPath = `${ROOT}/${"gnu-dir/".repeat(20)}file.ts`;
    const result = await read(tar(fileWithGnuLongName(longPath, "export const g = 1;\n"), file(`${ROOT}/z.ts`, "// z\n")));
    expect(paths(result)).toEqual([`${"gnu-dir/".repeat(20)}file.ts`, "z.ts"]);
  });

  it("joins a ustar prefix with the name, but does not read GNU timestamps as a prefix", async () => {
    const posix = await read(tar(fileWithPrefix(`${ROOT}/very/deep/directory`, "split.ts", "// split\n")));
    expect(paths(posix)).toEqual(["very/deep/directory/split.ts"]);
    const gnu = await read(tar(file(`${ROOT}/gnu.ts`, "// gnu\n", { format: "gnu" })));
    expect(paths(gnu)).toEqual(["gnu.ts"]);
  });

  it("reads multi-byte paths and contents, and files whose size is not a multiple of 512", async () => {
    const text = "export const greeting = 'héllo wörld ✓';\n".repeat(40);
    const result = await read(tar(file(`${ROOT}/src/ünï.ts`, text), file(`${ROOT}/exact.ts`, "x".repeat(512)), file(`${ROOT}/empty.ts`, "")));
    expect(result.files).toEqual([
      { path: "src/ünï.ts", text },
      { path: "exact.ts", text: "x".repeat(512) },
      { path: "empty.ts", text: "" },
    ]);
  });

  it.each([1, 7, 100, 511, 512, 513, 100_000])("gives the same result when the stream is cut into %d-byte chunks", async (size) => {
    const archive = tar(file(`${ROOT}/a.ts`, "a".repeat(1300)), fileWithPaxPath(`${ROOT}/${"p/".repeat(80)}b.ts`, "b".repeat(700)), file(`${ROOT}/c.tf`, "c"));
    const result = await read(archive, none, {}, size);
    expect(result.files.map((f) => [f.path.slice(-4), f.text.length])).toEqual([["a.ts", 1300], ["b.ts", 700], ["c.tf", 1]]);
  });

  it("stops at the end-of-archive marker and ignores anything after it", async () => {
    const archive = Buffer.concat([tar(file(`${ROOT}/a.ts`, "// a\n")), file(`${ROOT}/ghost.ts`, "// after the end\n")]);
    expect(paths(await read(archive))).toEqual(["a.ts"]);
  });

  it("rejects a corrupt tar header, and a stream that is not gzip", async () => {
    await expect(read(tar(file(`${ROOT}/a.ts`, "x", { badChecksum: true })))).rejects.toBeInstanceOf(TarFormatError);
    await expect(readTarball(chunked(Buffer.from("this is not gzip data at all"), 8), { changedPaths: none })).rejects.toMatchObject({ code: "Z_DATA_ERROR" });
  });

  it("fails when the download ends early instead of passing a partial archive as a small repository", async () => {
    const compressed = gzip(tar(file(`${ROOT}/a.ts`, "a".repeat(100_000)), file(`${ROOT}/b.ts`, "// b\n")));
    const cut = compressed.subarray(0, Math.floor(compressed.length / 2));
    await expect(readTarball(chunked(cut, 64), { changedPaths: none })).rejects.toMatchObject({ code: "Z_BUF_ERROR" });
  });
});

describe("readTarball: which files are kept", () => {
  it("keeps only .ts .tsx .mts .cts and .tf, and never .d.ts", async () => {
    const result = await read(
      tar(
        ...["a.ts", "b.tsx", "c.mts", "d.cts", "e.tf", "f.d.ts", "g.d.mts", "h.d.cts", "i.js", "j.json", "k.md", "l.tfvars", "Makefile", "m.ts.bak"].map((name) =>
          file(`${ROOT}/${name}`, `// ${name}\n`),
        ),
      ),
    );
    expect(paths(result)).toEqual(["a.ts", "b.tsx", "c.mts", "d.cts", "e.tf"]);
  });

  it("skips node_modules, dist, build, and cdk.out at any depth, but not look-alike names", async () => {
    const result = await read(
      tar(
        ...[
          "node_modules/x/index.ts",
          "dist/a.ts",
          "build/a.ts",
          "cdk.out/a.ts",
          "packages/app/node_modules/y/z.ts",
          "packages/app/dist/z.ts",
          "src/distribution/a.ts",
          "src/build-tools/a.ts",
          "src/node_modules_shim/a.ts",
          "src/ok.ts",
        ].map((p) => file(`${ROOT}/${p}`, "// x\n")),
      ),
    );
    expect(paths(result)).toEqual(["src/distribution/a.ts", "src/build-tools/a.ts", "src/node_modules_shim/a.ts", "src/ok.ts"]);
  });

  it("keeps a changed file even inside a skipped directory, but a changed .d.ts or .md is still not source", async () => {
    const result = await read(
      tar(file(`${ROOT}/build/infra/stack.ts`, "// changed\n"), file(`${ROOT}/types.d.ts`, "// d\n"), file(`${ROOT}/README.md`, "# r\n"), file(`${ROOT}/build/other.ts`, "// other\n")),
      new Set(["build/infra/stack.ts", "types.d.ts", "README.md"]),
    );
    expect(paths(result)).toEqual(["build/infra/stack.ts"]);
  });

  it("ignores unsafe paths: traversal, absolute, backslash, empty segments, and entries with no path below the prefix", async () => {
    expect(repositoryPath(`${ROOT}/src/a.ts`)).toBe("src/a.ts");
    for (const bad of [`${ROOT}/../a.ts`, `${ROOT}/src/../../a.ts`, `${ROOT}//a.ts`, `${ROOT}/./a.ts`, `${ROOT}/src\\a.ts`, `${ROOT}/`, ROOT, "", "/etc/a.ts", `${ROOT}/${"a/".repeat(600)}a.ts`]) {
      expect(repositoryPath(bad), bad).toBeUndefined();
    }
    const result = await read(tar(file(`${ROOT}/../escape.ts`, "// no\n"), file(`${ROOT}/safe.ts`, "// yes\n")));
    expect(paths(result)).toEqual(["safe.ts"]);
  });

  it("keeps the first of two entries with the same path", async () => {
    const result = await read(tar(file(`${ROOT}/a.ts`, "// first\n"), file(`${ROOT}/a.ts`, "// second\n")));
    expect(result.files).toEqual([{ path: "a.ts", text: "// first\n" }]);
  });
});

describe("readTarball: limits (Requirement 1.13)", () => {
  const many = (names: string[], size = 10) => tar(...names.map((n) => file(`${ROOT}/${n}`, "x".repeat(size))));

  it("puts changed files first, then others in archive order", async () => {
    const result = await read(many(["a.ts", "b.ts", "c.ts", "d.ts"]), new Set(["d.ts", "b.ts"]));
    expect(paths(result)).toEqual(["b.ts", "d.ts", "a.ts", "c.ts"]);
    expect(result.truncated).toBe(false);
  });

  it("stops adding other files at the file-count limit and says so, keeping a prefix in archive order", async () => {
    const result = await read(many(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]), none, { maxFiles: 3 });
    expect(paths(result)).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(result).toMatchObject({ truncated: true, reasons: ["more than 3 source files"] });
  });

  it("stops at the total-bytes limit, and never admits a later small file after a larger one did not fit", async () => {
    const archive = tar(file(`${ROOT}/a.ts`, "x".repeat(40)), file(`${ROOT}/big.ts`, "x".repeat(70)), file(`${ROOT}/small.ts`, "x".repeat(5)));
    const result = await read(archive, none, { maxTotalBytes: 100 });
    expect(paths(result)).toEqual(["a.ts"]);
    expect(result.truncated).toBe(true);
    expect(result.reasons[0]).toMatch(/^source files exceed \d+ MiB$/);
  });

  it("always keeps changed files, evicting the latest other files to make room, even when changed files come last", async () => {
    const result = await read(many(["a.ts", "b.ts", "c.ts", "x.ts", "y.ts"]), new Set(["x.ts", "y.ts"]), { maxFiles: 3 });
    expect(paths(result)).toEqual(["x.ts", "y.ts", "a.ts"]);
    expect(result.truncated).toBe(true);
    expect(result.reasons).toContain("changed files took room from other source files");
  });

  it("keeps every changed file even when they alone exceed the limits", async () => {
    const result = await read(many(["a.ts", "b.ts", "c.ts", "d.ts"], 60), new Set(["a.ts", "b.ts", "c.ts", "d.ts"]), { maxFiles: 2, maxTotalBytes: 100 });
    expect(paths(result)).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
  });

  it("skips a file over the single-file limit, changed or not, and reports it", async () => {
    const result = await read(tar(file(`${ROOT}/huge.ts`, "x".repeat(300)), file(`${ROOT}/ok.ts`, "x".repeat(10))), new Set(["huge.ts"]), { maxFileBytes: 100 });
    expect(paths(result)).toEqual(["ok.ts"]);
    expect(result.truncated).toBe(true);
    expect(result.reasons[0]).toMatch(/^files larger than \d+ MiB were skipped$/);
  });

  it("does not count skipped files (wrong extension, skipped directory) against any limit", async () => {
    const result = await read(
      tar(file(`${ROOT}/a.md`, "x".repeat(1000)), file(`${ROOT}/node_modules/a.ts`, "x".repeat(1000)), file(`${ROOT}/ok.ts`, "x")),
      none,
      { maxFiles: 1, maxTotalBytes: 10 },
    );
    expect(result).toMatchObject({ truncated: false });
    expect(paths(result)).toEqual(["ok.ts"]);
  });

  it("cuts the stream at the decompressed cap and reports it, keeping what was read", async () => {
    const archive = tar(file(`${ROOT}/a.ts`, "x".repeat(1000)), file(`${ROOT}/b.ts`, "x".repeat(1000)), file(`${ROOT}/c.ts`, "x".repeat(1000)));
    const result = await read(archive, none, { maxDecompressedBytes: 3000 });
    expect(paths(result)).toEqual(["a.ts"]);
    expect(result.truncated).toBe(true);
    expect(result.reasons).toEqual(["archive expands past 0 MiB: only its first part was read"]);
  });

  it("cuts the download at the compressed cap, reports it, and does not fail on the resulting early end", async () => {
    const noise = Buffer.from(Array.from({ length: 20_000 }, (_, i) => (i * 2654435761) % 251)); // poorly compressible
    const archive = tar(file(`${ROOT}/a.ts`, "// first\n"), file(`${ROOT}/pad.ts`, noise), file(`${ROOT}/z.ts`, "// last\n"));
    const compressed = gzip(archive);
    const result = await readTarball(chunked(compressed, 500), { changedPaths: none, limits: { maxCompressedBytes: Math.floor(compressed.length / 2) } });
    expect(result.truncated).toBe(true);
    expect(result.reasons).toEqual(["archive larger than 0 MiB: only its first part was read"]);
    expect(paths(result)).toContain("a.ts");
    expect(paths(result)).not.toContain("z.ts");
  });

  it("holds the result to the limits for an archive with thousands of entries", async () => {
    const names = Array.from({ length: 3000 }, (_, i) => `src/f${String(i).padStart(4, "0")}.ts`);
    const result = await read(many(names, 5), new Set(["src/f2999.ts"]), { maxFiles: 1000 });
    expect(result.files).toHaveLength(1000);
    expect(result.files[0]?.path).toBe("src/f2999.ts");
    expect(result.files[1]?.path).toBe("src/f0000.ts");
    expect(result.files[999]?.path).toBe("src/f0998.ts");
  });
});
