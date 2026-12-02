/**
 * The double-bezel card (ui-system.md): an outer shell on `surface` with 4px of padding, and an inner core on
 * `elevated`. Radii stay concentric: 16px outside = 12px inside + 4px of shell.
 */
import type { ReactNode } from "react";

export const bezelOuter = "rounded-2xl border border-hairline bg-surface p-1";
export const bezelInner = "rounded-xl border border-hairline bg-elevated";

export function Bezel({ children, className = "", innerClassName = "p-4" }: { children: ReactNode; className?: string; innerClassName?: string }) {
  return (
    <div className={`${bezelOuter} ${className}`}>
      <div className={`${bezelInner} ${innerClassName}`}>{children}</div>
    </div>
  );
}
