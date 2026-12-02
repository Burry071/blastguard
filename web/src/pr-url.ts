/**
 * The PR URL check the Scan button uses, so an invalid URL is caught with a visible reason before a request.
 * It mirrors the backend's grammar (backend/src/pr-url.ts); the backend is still the authority and rejects
 * anything this lets through.
 */
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}\/[A-Za-z0-9._-]{1,100}\/pull\/[1-9][0-9]{0,8}(?:\/(?:files|commits))?(?:[?#][^\s]*)?$/;

export type UrlCheck = "empty" | "invalid" | "valid";

export function checkPrUrl(value: string): UrlCheck {
  const trimmed = value.trim();
  if (trimmed === "") return "empty";
  return PR_URL.test(trimmed) && !/\/\.\.?\//.test(trimmed) ? "valid" : "invalid";
}
