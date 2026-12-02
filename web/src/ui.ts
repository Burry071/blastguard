/**
 * The shared class strings: one control shape, one press, one focus ring, so every button, chip, and tab
 * behaves the same. Colors are token utilities only (ui-system.md).
 */

/** Press feedback: a 2% step down while held, off under reduced motion. */
const press = "transition-all duration-150 active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100";

/** Every control: 36px tall, 13px medium text, a 1px hairline border. */
export const control = `inline-flex h-9 shrink-0 select-none items-center justify-center gap-2 rounded-lg border px-3 text-[13px] font-medium tracking-[-0.01em] whitespace-nowrap ${press} disabled:cursor-not-allowed disabled:active:scale-100`;

/** The one primary CTA: Scan. */
export const primaryButton = `${control} border-primary bg-primary text-primary-fg hover:border-fg-muted hover:bg-fg-muted disabled:border-hairline disabled:bg-elevated disabled:text-fg-muted`;

export const secondaryButton = `${control} border-hairline bg-elevated text-fg hover:border-fg-subtle hover:bg-surface disabled:text-fg-muted disabled:hover:border-hairline disabled:hover:bg-elevated`;

/** A quieter control for row actions (Copy fix, Retry, filters). */
export const ghostButton = `${control} border-hairline bg-transparent text-fg-muted hover:border-fg-subtle hover:text-fg`;

/** The 11px uppercase label above a value. */
export const label = "text-[11px] font-medium uppercase tracking-[0.06em] text-fg-muted";

/** A clickable row: a full-width button with the control's press and focus behavior. */
export const rowButton = `w-full text-left ${press} hover:bg-surface active:scale-[0.995]`;

/** Paths, line numbers, SHAs: monospace with fixed-width digits, wrapped anywhere so nothing scrolls sideways. */
export const path = "font-mono tabular-nums [overflow-wrap:anywhere]";
