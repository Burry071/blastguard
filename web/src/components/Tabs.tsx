/**
 * Underline tabs with the ARIA tab pattern: Left and Right move between tabs (wrapping), Home and End jump to the
 * ends, and the focused tab is the selected one. Only the selected tab is in the Tab order.
 */
import { useRef, type KeyboardEvent } from "react";
import type { TabId } from "../view.ts";

export const TABS: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: "blast", label: "Blast Radius" },
  { id: "cost", label: "AWS Cost & Security" },
  { id: "recent", label: "Recent Scans" },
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
    <div role="tablist" aria-label="Scan results" onKeyDown={onKeyDown} className="grid grid-cols-3 border-b border-hairline sm:flex sm:gap-1">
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
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.id)}
            className={`relative -mb-px flex min-h-9 items-center justify-center gap-1.5 rounded-t-md px-2 py-2 text-center text-[13px] font-medium leading-tight tracking-[-0.01em] transition-all duration-150 active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 sm:px-3 sm:whitespace-nowrap ${
              selected ? "text-fg" : "text-fg-muted hover:text-fg"
            }`}
          >
            <span>{tab.label}</span>
            {count === undefined ? null : <span className="hidden font-mono text-[11px] tabular-nums text-fg-muted sm:inline">{count}</span>}
            <span aria-hidden="true" className={`absolute inset-x-0 bottom-0 h-0.5 ${selected ? "bg-fg" : "bg-transparent"}`} />
          </button>
        );
      })}
    </div>
  );
}
