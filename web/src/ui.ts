/**
 * The shared class strings: one control shape, one press, one focus ring, so every button, chip, and tab
 * behaves the same. Colors are token utilities only (ui-system.md).
 */

/**
 * Press feedback: a 2% step down while held. Only colors and `scale` animate (Tailwind v4's `scale-*` sets the CSS
 * `scale` property, which the compositor animates without layout), and nothing moves under reduced motion.
 */
export const press =
  "transition-[color,background-color,border-color,scale] duration-150 ease-out active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100";

/** Every control: a 44px touch target on a phone, 36px from `sm` up, 13px medium text, a 1px hairline border. */
export const control = `inline-flex h-11 shrink-0 select-none items-center justify-center gap-2 rounded-lg border px-3 text-[13px] font-medium tracking-[-0.01em] whitespace-nowrap sm:h-9 ${press} disabled:cursor-not-allowed disabled:active:scale-100`;

/** The one primary CTA, Scan: solid #FAFAFA with #09090B text. Disabled only while a scan runs, and then dimmed. */
export const primaryButton = `${control} border-primary bg-primary text-primary-fg hover:border-primary/90 hover:bg-primary/90 disabled:opacity-60 disabled:hover:bg-primary`;

export const secondaryButton = `${control} border-hairline bg-elevated text-fg hover:border-fg-subtle hover:bg-surface disabled:text-fg-muted disabled:hover:border-hairline disabled:hover:bg-elevated`;

/** A quieter control for row actions (Copy fix, Retry, filters). */
export const ghostButton = `${control} border-hairline bg-transparent text-fg-muted hover:border-fg-subtle hover:text-fg`;

/** The 11px uppercase label above a value. */
export const label = "text-[11px] font-medium uppercase tracking-[0.06em] text-fg-muted";

/**
 * A clickable row: a full-width button with the control's press. Rows sit edge to edge inside clipped cards, so
 * their focus ring is drawn inside the row, where no neighbour or card edge can cover it.
 */
export const rowButton = `w-full text-left ${press} hover:bg-surface active:scale-[0.995] focus-visible:outline-offset-[-2px]`;

/** A keyboard shortcut hint. No display value: the caller sets it, since hints show on desktop only. */
export const kbd = "h-5 min-w-5 items-center justify-center rounded border border-hairline bg-canvas px-1 font-mono text-[11px] leading-none text-fg-muted";

/** Paths, line numbers, SHAs: monospace with fixed-width digits, wrapped anywhere so nothing scrolls sideways. */
export const path = "font-mono tabular-nums [overflow-wrap:anywhere]";
