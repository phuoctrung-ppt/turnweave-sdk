/** Names of directories with output of tools, which they make again. */
export const MADE_AGAIN: ReadonlySet<string> = new Set(
  (
    'node_modules dist build out coverage target .next .nuxt .turbo .cache .parcel-cache .vite tmp temp .tmp __pycache__ .pytest_cache ' +
    '.mypy_cache .ruff_cache .tox .venv venv .nyc_output'
  ).split(' '),
)
