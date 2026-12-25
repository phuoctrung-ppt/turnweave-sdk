---
name: design
description: Design and implement UI/frontend: copy written for the real user, every state covered, design tokens, layout, typography, spacing, accessibility, SVG icons, no AI slop; includes patterns for agent UIs (approvals, progress, results).
when_to_use: When the user asks to design a UI, frontend, component, layout, styling, design system, landing page, dashboard, app screen, or an agent/chat interface.
auto-load: [ui, ux, frontend, front-end, giao diện, thiết kế, design, layout, css, styling, component, landing page, dashboard, màn hình, web app, responsive]
disable-model-invocation: false
user-invocable: true
allowed-tools: read_file, list_dir, search_code, glob_files, write_file, str_replace, apply_patch, run_command
---
# Design

> The runtime loads this skill automatically for UI tasks. A project or user skill with `extends: design` (or a skill named `design`) is loaded right after it and refines these rules; follow the later skill where they conflict.

Good UI is UI the **real user** understands and can use right away. Looks come second. The most common agent mistake is not CSS: it is putting system data (tool names, ids, JSON, error codes) straight on the screen.

## Step 1 — Write a brief before coding (3–5 lines, in your reply)

1. **Who the user is** and whether they know technical terms.
2. **The main job** they do on this screen, in one sentence.
3. **Which data belongs to the system** (tool names, ids, JSON, enums, error codes) and the plain-language sentence that replaces it. The user's own file and folder names are their data: keep them visible.
4. **The states** the screen must have (see Step 3).
5. **Tokens**: the existing token file (CSS variables, tailwind config) — or, if none exists, create **one** shared `tokens.css`.

## Pick a visual direction (landing pages, marketing pages, anything without an existing look)

Skip this section when the project already has a brand or design system: follow that.

1. **Write the default page first**: the page you would make for any product of this kind. Today's defaults, all read as AI-made:
   - craft, food, coffee, home, wellness: cream or beige background, bold or italic serif headline, terracotta/brick/brown accent, text left and a rounded card right;
   - software, AI, finance: near-black or white background, one neon or purple accent, gradient headline, mono labels;
   - both: a small label above every heading, three equal cards with icons, pill badges in the hero.
2. **Write three directions as rows of this table**, in the design notes. A mood ("warm", "premium") is not a direction; every cell names something visible. Take the material from the product itself: how it is made, measured, packed, used, or named.

   | | Background | Headline type | Accent | First-screen composition | New | Only this product could have |
   |---|---|---|---|---|---|---|
   | Default page | | | | | — | — |
   | A / B / C | … (new/same) | … (new/same) | … (new/same) | … (new/same) | n/4 | |

   Mark each of the first four cells `new` or `same` against the default row, judging what a visitor sees, not the words:
   - background: a background from either default list above is `same`, also when it belongs to the other kind of product: cream, ivory, beige, sand, "warm paper", near-black, charcoal, dark navy, plain white. `new` is a color with a visible hue that a visitor could name, taken from the product;
   - headline type: another serif is still the same serif look; another plain sans is still the same sans look;
   - accent: terracotta, brick, rust and brown are the same accent; so are purple, indigo and violet;
   - composition: text on one side and the product on the other is the same composition, whether the product is a photo, a drawing or an interactive demo, and with or without a card.

   Count the `new` cells. Only a row with 3/4 or 4/4 can be chosen. Rewrite every other row until it gets there, then choose. Build the chosen row as written: its background, type, accent and composition go into the tokens and the first screen unchanged.
3. **Swap test**: put a competitor's name on the page. If everything still fits, the last column is too weak; redo it.
4. **Vary the sections**: each section gets the layout its content needs (a comparison, a sequence, a single large number, a drawing with callouts). Use equal cards for at most one section.
5. **Drawing a real object**: first list the 4–6 parts and proportions that make someone recognize it with no caption, then draw those. Shared parts stay in the same place in every copy.
6. **Facts**: every claim, number and benefit comes from the brief. Remove the ones you inferred.

## Step 2 — On-screen copy: always follow the recipe

| What you write | Recipe | Example |
|---|---|---|
| Action title | Verb + object + destination, built from the data | "Send an email to qa-team@example.com" — not "gmail_send" |
| Button | The exact action that will happen | "Send email" / "Don't send" — not "Approve" / "OK" |
| Consequence | One sentence: what happens, can it be undone | "The email leaves your computer and can't be unsent." |
| Progress | Verb + specific thing (+ limit) | "Reading 3 test cases in /qa-docs" — not "Working…" |
| Error | What happened + how to fix it | "Folder not found. Check the path or choose another folder." |
| Empty state | Why it is empty + one button for the next step | "No workspaces yet" + "Add folder" button |
| After a decision | What did or will happen | "Email sent to qa-team@example.com" — not "Approved." |

If the props lack a callback that a state needs (for example no `onRetry` for an error), do not invent a substitute behavior (reloading the page, calling another API): render that state without the button and propose the prop in your reply.

Raw data (tool names, JSON, commands, stack traces) goes in a **"Technical details"** block, collapsed by default, in a monospace font. If the props only provide raw data, build the sentence from the data yourself (read the JSON for the recipient, file, command) and say in your reply that the server should add a `summary` prop.

Write in sentence case, active voice, second person. Use the `…` character, not `...`. Write counts as numerals ("3 files").

## Step 3 — Cover every state

Each screen/component lists and renders all of: **loading** (a skeleton shaped like the real content), **empty**, **error** (with retry or a way out), **short / long / very long content** (long text must not break the layout: `min-width: 0`, `overflow-wrap: anywhere`, ellipsis plus `title`), **disabled**, and every enum value in the props (for example `expired`, not only `pending/approved/rejected`).

## Patterns for agent UIs

- **Approval card**, in this order: risk label (text + icon, never color alone) → action title → consequence → (high risk) concrete scope: who receives it, which files change → specific action buttons → collapsed "Technical details". Button styles: low/medium risk — the action button is primary; **high risk — the action button uses a danger border and text (no fill), the safe button ("Don't send") is secondary, default focus is not on the action button, and the "Always allow" option is hidden**. After an answer: the card collapses to one result line, cannot be clicked again, and is announced via `role="status"`.
- **Progress**: a step list (done / running / waiting) that stays visible; no bare spinner for work longer than a few seconds.
- **Results**: state what was created or changed, each item with a "view" link; report partial success per item.
- **Controls**: Stop/Cancel is always one click away; destructive actions need confirmation or Undo.
- **Detailed log** (tool calls, command output, tokens) is a second layer opened on demand — not the main content.

## Visual rules

1. **Hierarchy before decoration**: the most important thing stands out through size and position.
2. **Tokens**: every color, spacing, radius and shadow comes from CSS variables in one shared file. Components contain no hex codes.
3. **Spacing** in multiples of 4 (4, 8, 12, 16, 24, 32, 48, 64). **Type scale** 12/14/16/18/20/24/32; body line-height 1.4–1.6; at most 2 font families; compared numbers use `font-variant-numeric: tabular-nums`.
4. **Color**: 1 accent + a neutral scale + semantic colors (success/warning/danger/info). Status always has text, never color alone. Contrast ≥ 4.5:1.
5. **Radius** 4/6/8/12, child radius ≤ parent radius. **Shadows**: at most 2 levels, subtle.
6. **Interaction**: clear `:focus-visible` that is never covered; hover/active/focus have more contrast than rest; hit target ≥ 24px (mobile ≥ 44px); navigation uses `<a>`/Link, actions use `<button>`; a busy button keeps its label and shows an indicator.
7. **Motion** 150–250ms, ease-out, only `transform`/`opacity`, no `transition: all`, respect `prefers-reduced-motion`.
8. **Responsive** 640/768/1024/1280; check on mobile and wide screens.
9. **Icons**: SVG (`viewBox="0 0 24 24"`, `stroke="currentColor"`) or the project's icon library; icon-only buttons have an `aria-label`.

## Avoid AI slop

Emoji as icons; purple gradients on white; glassmorphism, neon glow; 24px+ radius everywhere; 5+ accent colors; fade-slide-up on every section; bouncing hover on every card; ALL-CAPS labels above every block; "Lorem ipsum". One bold accent per screen; keep the rest quiet.

## Step 4 — Check the rendered page

Typecheck, tests and API calls do not see a broken page. When a browser is available (Chrome, Playwright, a browser tool), open the running page at 390px and 1440px, wait for the data to load, and evaluate this in it:

```js
(() => {
  const box = e => e.getBoundingClientRect(), name = e => e.id || e.className || e.tagName
  const rgb = c => (c.match(/[\d.]+/g) ?? []).map(Number)
  const lum = c => { const [r, g, b] = rgb(c).map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
  const bg = e => { for (; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.backgroundImage !== 'none') return; const c = rgb(s.backgroundColor); if (c[3] !== 0) return c[3] === undefined ? s.backgroundColor : undefined } return 'rgb(255,255,255)' }
  const ratio = e => { const b = bg(e); if (!b) return 21; const [x, y] = [lum(getComputedStyle(e).color), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
  const text = [...document.body.querySelectorAll('*')].filter(e => e.checkVisibility() && !e.closest('svg, :disabled, [aria-disabled=true]') && [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim()))
  const title = document.querySelector('h1')
  const visual = [...document.querySelectorAll('svg, img, canvas, video')].filter(e => e.checkVisibility() && box(e).top < innerHeight).sort((a, b) => box(b).width * box(b).height - box(a).width * box(a).height)[0]
  const beside = !!title && !!visual && box(visual).width > 120 && (box(title).right <= box(visual).left || box(visual).right <= box(title).left) && box(title).top < box(visual).bottom && box(visual).top < box(title).bottom
  return {
    hiddenButVisible: [...document.querySelectorAll('[hidden]')].filter(e => box(e).height > 0).map(name),
    stillLoading: [...document.querySelectorAll('[class*=skeleton], [class*=spinner], [aria-busy=true]')].filter(e => e.checkVisibility() && box(e).height > 0).map(name),
    lowContrast: text.filter(e => ratio(e) < 4.5).map(e => `${name(e)}: ${e.textContent.trim().slice(0, 30)} ${ratio(e).toFixed(1)}`),
    sidewaysScroll: document.documentElement.scrollWidth > innerWidth,
    textBesideProduct: beside,
  }
})()
```

Every list must be empty and `sidewaysScroll` false. `textBesideProduct` at 1440px must agree with the composition cell of the chosen direction: when that cell is `new` and the value is `true`, the page fell back to the default two columns. Rebuild the first screen as the table says; do not edit the table to match the page. Measure the rendered box and color as above: `el.hidden === true` only says what the code asked for, and a CSS `display` rule overrides it. Run it again in each state you can trigger (error, success, empty). If the `view_image` tool is available, take a screenshot at both widths, capture pages taller than 2000px in parts, and open them with it; a screenshot nobody opened is not a check. Look for what the lists cannot show: shapes that fade into the background, text over a drawing, a control group with one item left on its own line.

## Step 5 — Self-check before reporting done

- [ ] No string on the main screen is a raw tool name, id, enum or JSON.
- [ ] Every button names its action; destructive buttons have confirmation or Undo.
- [ ] Every state from Step 3 is covered, including every enum value.
- [ ] `grep` finds no hex codes outside the token file, no `transition: all`, no `...` in copy.
- [ ] The chosen direction has at least 3 `new` cells, and the built page still has them: `textBesideProduct` agrees at 1440px, and the background, headline font and main button color in the token file are the ones in that row.
- [ ] The rendered-page check ran at both widths with clean results, or the reply says it did not run and why.
- [ ] The reply says whether you looked at the page or only measured it.
- [ ] Run the project's typecheck/build/test; report the real result.
