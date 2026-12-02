/** Analysis limits and timeouts (design.md, "Limits"). Imports nothing, so any module may use it. */
export const LIMITS = {
  /** Compressed tarball size accepted from codeload. */
  maxCompressedTarballBytes: 100 * 1024 * 1024,
  /** Source files kept from the archive. */
  maxSourceFiles: 20_000,
  /** Files larger than this are skipped. */
  maxSingleFileBytes: 1024 * 1024,
  /** Total decompressed source bytes kept in memory. */
  maxTotalSourceBytes: 80 * 1024 * 1024,
  /** Base-version IaC files fetched per scan. */
  maxBaseIacFiles: 50,
  /** Reverse-import BFS depth. */
  maxBlastRadiusDepth: 3,
  /** Impacted files listed in a result (the total is always reported). */
  maxImpactedFilesListed: 200,
  /** Gated findings returned in a result. */
  maxFindings: 50,
  /** Scans returned by the history endpoint. */
  maxHistoryScans: 20,
  /**
   * Bytes read after gunzip before the archive is cut off. A safeguard on top of the design's table: a
   * small compressed archive can expand a thousand-fold, so the compressed cap alone does not bound the
   * work. Everything read so far is still analyzed and the result is marked truncated.
   */
  maxDecompressedArchiveBytes: 1024 * 1024 * 1024,
  /** GitHub's own maximum for the "list pull request files" endpoint. */
  maxChangedFiles: 3000,
  /** Changed files listed in a stored result (the total is always reported). Keeps one item under DynamoDB's 400 KB. */
  maxChangedFilesListed: 500,
  githubRequestTimeoutMs: 10_000,
  /** The whole tarball download, which is far larger than any API call and has its own, longer, deadline. */
  githubDownloadTimeoutMs: 20_000,
  bedrockTimeoutMs: 8_000,
  /** API request body cap. */
  maxRequestBodyBytes: 4 * 1024,
} as const;
