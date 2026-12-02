/**
 * Underline tabs with the ARIA tab pattern: Left and Right move between tabs (wrapping), Home and End jump to the
 * ends, and the focused tab is the selected one. Only the selected tab is in the Tab order. The page-wide `1`, `2`
 * and `3` shortcuts (App.tsx) are announced with `aria-keyshortcuts` and hinted on desktop.
 *
 * On a phone every label stays on one line: the cost tab reads "Cost & Security", and the row scrolls sideways
 * inside itself on a screen too narrow for all three, so the page never does.
 */
import { useRef, type KeyboardEvent } from "react";
import { kbd, press } from "../ui.ts";
import type { TabId } from "../view.ts";

export const TABS: ReadonlyArray<{ id: TabId; label: string; short: string; key: string }> = [
  { id: "blast", label: "Blast Radius", short: "Blast Radius", key: "1" },
  { id: "cost", label: "AWS Cost & Security", short: "Cost & Security", key: "2" },
  { id: "recent", label: "Recent Scans", short: "Recent Scans", key: "3" },
];

export function Tabs({ active, onChange, counts }: { active: TabId; onChange: (id: TabId) => void; counts: Partial<Record<TabId, number>> }) {
  const refs = useRef(new Map<TabId, HTMLButtonElement>());

  const onKeyDown = (event: KeyboardEvent) => {
    const index = TABS.findIndex((tab) => tab.id === active);
    const next =
      event.key === "ArrowRight" ? (index + 1) % TABS.length : event.key === "ArrowLeft" ? (index - 1 + TABS.length) % TABS.length : event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : -1;
    const tab = TABS[next];
    if (tab === undefined) return;
    event.preventDefault();
    onChange(tab.id);
    refs.current.get(tab.id)?.focus();
  };

  return (
    <div className="flex items-end justify-between gap-4 border-b border-hairline">
      <div role="tablist" aria-label="Scan results" onKeyDown={onKeyDown} className="flex min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] sm:flex-none sm:gap-1 sm:overflow-visible">
        {TABS.map((tab) => {
          const selected = tab.id === active;
          const count = counts[tab.id];
          return (
            <button
              key={tab.id}
              ref={(element) => {
                if (element === null) refs.current.delete(tab.id);
                else refs.current.set(tab.id, element);
              }}
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`panel-${tab.id}`}
              aria-keyshortcuts={tab.key}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(tab.id)}
              className={`relative flex min-h-11 flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-t-md px-2 text-[13px] font-medium tracking-[-0.01em] focus-visible:outline-offset-[-2px] sm:min-h-9 sm:flex-none sm:px-3 ${press} ${
                selected ? "text-fg" : "text-fg-muted hover:text-fg"
              }`}
            >
              <span className="sm:hidden">{tab.short}</span>
              <span className="hidden sm:inline">{tab.label}</span>
              {count === undefined ? null : <span className="hidden font-mono text-[11px] tabular-nums text-fg-muted sm:inline">{count}</span>}
              <span aria-hidden="true" className={`absolute inset-x-0 bottom-0 h-0.5 ${selected ? "bg-fg" : "bg-transparent"}`} />
            </button>
          );
        })}
      </div>
      {/* Desktop only: a keyboard is likely there, and the row has room. */}
      <p aria-hidden="true" className="hidden shrink-0 items-center gap-1 pb-2 text-[11px] text-fg-muted lg:flex">
        {TABS.map((tab) => (
          <kbd key={tab.id} className={`inline-flex ${kbd}`}>
            {tab.key}
          </kbd>
        ))}
        <span className="ml-1">switch tabs</span>
      </p>
    </div>
  );
}
