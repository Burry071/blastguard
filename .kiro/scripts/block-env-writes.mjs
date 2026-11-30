// PreToolUse guard used by .kiro/hooks/verify-quality.json.
// Reads the Kiro hook event from stdin and exits with code 2 (block) when a
// built-in write tool targets a dotenv file: ".env" or ".env.<anything>".
import { stdin, stderr, exit } from "node:process";

const DOTENV_FILE = /^\.env(\..+)?$/i;
const PATH_LIKE_KEY = /path|file|target|dest|source|uri/i;

function collectPaths(value, key, out) {
  if (typeof value === "string") {
    if (key !== undefined && PATH_LIKE_KEY.test(key)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, key, out);
  } else if (value !== null && typeof value === "object") {
    for (const [childKey, child] of Object.entries(value)) collectPaths(child, childKey, out);
  }
}

let raw = "";
stdin.setEncoding("utf8");
for await (const chunk of stdin) raw += chunk;

let event;
try {
  event = JSON.parse(raw);
} catch {
  // Unknown payload shape: do not block unrelated writes.
  exit(0);
}

const paths = [];
collectPaths(event?.tool_input, undefined, paths);

const blocked = paths.filter((p) => DOTENV_FILE.test(p.split(/[\\/]/).pop() ?? ""));
if (blocked.length > 0) {
  stderr.write(
    `Blocked by BlastGuard hook: writing dotenv files is not allowed (${blocked.join(", ")}). ` +
      "Store secrets in SSM Parameter Store SecureString instead.\n",
  );
  exit(2);
}
exit(0);
