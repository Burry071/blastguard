---
inclusion: fileMatch
fileMatchPattern: ["web/**/*.ts", "web/**/*.tsx", "web/**/*.css"]
---

# BlastGuard UI System

A dark, dense engineering UI in the style of Linear, Vercel, and Uber Engineering. Every element shows real data or performs a real action.

## Tokens

Tokens are defined once as Tailwind v4 `@theme` variables in `web/src/index.css`, and the default Tailwind palette is disabled. Use the token utilities (`bg-canvas`, `border-hairline`, `text-fg-muted`, ...). Never hard-code colors in components.

| Token        | Value                    | Use                                        |
| ------------ | ------------------------ | ------------------------------------------ |
| `canvas`     | `#09090B`                | Page background                            |
| `surface`    | `#111113`                | Cards (outer bezel), command bar, top bar  |
| `elevated`   | `#18181B`                | Inner bezel, inputs, hover rows            |
| `hairline`   | `rgba(255,255,255,0.08)` | Every border and divider, always `1px`     |
| `fg`         | `#FAFAFA`                | Primary text                               |
| `fg-muted`   | `#A1A1AA`                | Labels, secondary text                     |
| `fg-subtle`  | `#71717A`                | Metadata, captions, empty values           |
| `critical`   | `#EF4444`                | CRITICAL severity, errors                  |
| `warning`    | `#F59E0B`                | HIGH severity, cost increases              |
| `safe`       | `#10B981`                | Passing verdict, zero risk                 |
| `primary`    | `#FAFAFA`                | Primary CTA background                     |
| `primary-fg` | `#09090B`                | Primary CTA text                           |

- Semantic accents (`critical`, `warning`, `safe`) carry meaning only: severity, verdict, cost delta. Never decorative.
- Exactly one primary CTA per view: the `Scan` button.

## Typography

- `Inter` for UI text and `JetBrains Mono` for code, file paths, line numbers, SHAs, and metric values. Both are self-hosted via Fontsource.
- `tabular-nums` on every metric, count, currency amount, line number, and timestamp.
- Dense scale: body `text-sm`, labels `text-xs` in `fg-muted`, KPI values `text-2xl` mono.

## Double-bezel cards

- Outer shell: `rounded-2xl border border-hairline bg-surface p-1`.
- Inner core: `rounded-xl border border-hairline bg-elevated`, with its own padding.
- Radii stay concentric (outer radius = inner radius + shell padding). No drop shadows.

## Hard bans

- Purple, violet, indigo, fuchsia, or neon colors. Gradients of any kind.
- Glowing orbs, blurred blobs, glow shadows, decorative animation.
- Stock illustrations or decorative imagery.
- Marketing hero sections, taglines, feature grids, testimonials.
- Placeholder content: lorem ipsum, fake or sample data shown as real, "coming soon", TODO copy. An input `placeholder` attribute may only show a real, valid example format.
- Dead buttons: every button, link, chip, and tab performs a real action or is not rendered. A control is disabled only while its action is in flight or its input is invalid, and the reason is visible.

## Layout

Single column: `max-w-5xl mx-auto px-4 sm:px-6`. Mobile-first, verified at `390px` (phone demo) and `1440px` (desktop) with no horizontal scroll.

Top to bottom:

1. **Top bar**: minimal. `BlastGuard` wordmark on the left, bottom hairline border, no navigation menu.
2. **Command bar**: PR URL input (mono) with the `Scan` primary button, submit on Enter. Below it, 2 clickable sample PR chips that fill the input and start a scan. After a scan, the same card shows the scanned PR (`owner/repo#number`, short head SHA), the verdict badge (`BLOCK` critical, `REVIEW` warning, `PASS` safe), and the executive summary.
3. **KPI strip**: 4 double-bezel cards in this order: `Blast Radius`, `Est. AWS Delta`, `Critical Risks`, `Noise Filtered`. `grid-cols-2 md:grid-cols-4`. Before the first scan each value shows `—` in `fg-subtle`.
4. **Underline tabs**: `Blast Radius` | `AWS Cost & Security` | `Recent Scans`. Active tab uses `fg` text with a 2px `fg` underline; inactive tabs use `fg-muted`. The tab row sits on a hairline bottom border.

## Interaction and accessibility

- Tabs use `role="tablist"`, `role="tab"`, and `role="tabpanel"` with arrow-key navigation.
- Every interactive element has a visible focus ring (`outline-fg`) and is reachable by keyboard.
- Transitions only on color, opacity, and border, at 150ms or less. Respect `prefers-reduced-motion`.
- Text contrast meets WCAG AA against its background.
