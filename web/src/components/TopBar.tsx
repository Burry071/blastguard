/** The top bar: the wordmark, the dashboard's version, and the source repository. No navigation menu. */
import { ghostButton } from "../ui.ts";
import { Tag } from "./Badges.tsx";
import { GitHubMark } from "./Icons.tsx";

export const REPO_URL = "https://github.com/Burry071/blastguard";

export function TopBar() {
  return (
    <header className="border-b border-hairline bg-surface">
      <div className="mx-auto flex h-14 max-w-5xl items-center gap-3 px-4 sm:px-6">
        <h1 className="text-[15px] font-semibold tracking-[-0.02em] text-fg">BlastGuard</h1>
        <Tag title="Dashboard version">{`v${__APP_VERSION__}`}</Tag>
        <a href={REPO_URL} target="_blank" rel="noreferrer" className={`${ghostButton} ml-auto`}>
          <GitHubMark />
          GitHub
        </a>
      </div>
    </header>
  );
}
