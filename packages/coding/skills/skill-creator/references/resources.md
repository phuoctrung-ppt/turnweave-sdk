# What belongs where

## references/

Documentation that the agent should know while it works: database schemas, API documentation, company policies, detailed guides.

- Write practical instructions. Prefer short phrases to full sentences.
- Below 100 lines each. Split by the question that they answer: `finance.md`, `sales.md`.
- Link each one from `SKILL.md` with the case in which it is needed. One reference may link to another.
- When a long file cannot be split, name words to search for.
- Do not repeat in `SKILL.md` what a reference says. The steps stay in `SKILL.md`, the details go here.

## scripts/

Code for work that is rewritten each time or has to be exact. The agent runs it without reading it, which saves tokens. It may still read it to adapt it. See [scripts.md](scripts.md).

## assets/

Files that go into the result and are not read: a logo, a slide template, a font, the skeleton of a frontend project. Say in `SKILL.md` where to copy them.

## Examples

| Request that comes back | What repeats | What to add |
|---|---|---|
| "Rotate this PDF" | the same code | `scripts/rotate_pdf.py` |
| "Build me a todo app" | the same project skeleton | `assets/hello-world/` |
| "How many users logged in today?" | finding out the tables | `references/schema.md` |
