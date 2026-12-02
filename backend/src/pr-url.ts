/**
 * Parses a GitHub pull request URL into the only three values the backend ever uses to build
 * outbound requests: `owner`, `repo`, and `number`. Every one is matched against GitHub's own
 * name rules, so a parsed value can never carry a path separator, `..`, or an encoded character.
 */

export interface PrCoordinates {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

const PREFIX = "https://github.com/";
/** Alphanumeric characters or single hyphens; no leading or trailing hyphen; at most 39 characters. */
const OWNER = /^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/;
const OWNER_MAX_LENGTH = 39;
const REPO = /^[A-Za-z0-9._-]+$/;
const REPO_MAX_LENGTH = 100;
/** Canonical decimal: no sign, no leading zero, at most 9 digits. */
const PR_NUMBER = /^[1-9][0-9]{0,8}$/;
/** Whitespace and control characters are never part of a URL the dashboard or a user would paste. */
const FORBIDDEN = /[\s\u0000-\u001f\u007f]/;

export function isValidOwner(value: string): boolean {
  return value.length <= OWNER_MAX_LENGTH && OWNER.test(value);
}

export function isValidRepo(value: string): boolean {
  return (
    value.length <= REPO_MAX_LENGTH &&
    REPO.test(value) &&
    value !== "." &&
    value !== ".." &&
    !value.toLowerCase().endsWith(".git")
  );
}

/**
 * Accepts `https://github.com/{owner}/{repo}/pull/{number}` with an optional `/files` or
 * `/commits` segment. A query string and fragment are stripped. Anything else, including other
 * hosts, `http:`, a trailing slash, a missing number, `.`/`..` segments, and percent-encoding,
 * returns `null`.
 */
export function parsePrUrl(input: string): PrCoordinates | null {
  if (FORBIDDEN.test(input) || !input.startsWith(PREFIX)) return null;

  const tailStart = input.slice(PREFIX.length).search(/[?#]/);
  const path = tailStart === -1 ? input.slice(PREFIX.length) : input.slice(PREFIX.length, PREFIX.length + tailStart);

  const segments = path.split("/");
  if (segments.length !== 4 && segments.length !== 5) return null;
  const [owner, repo, pull, number, view] = segments;
  if (owner === undefined || repo === undefined || number === undefined) return null;

  if (pull !== "pull") return null;
  if (view !== undefined && view !== "files" && view !== "commits") return null;
  if (!isValidOwner(owner) || !isValidRepo(repo) || !PR_NUMBER.test(number)) return null;

  return { owner, repo, number: Number(number) };
}
