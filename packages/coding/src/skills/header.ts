/**
 * The header of a SKILL.md and what follows it. Reads only what skills use of YAML: a key with a text on one or more lines, with or without
 * quotes. That also takes a description with a colon in it, which is no valid YAML but common. Other values are left as they are written.
 */
export function readHeader(text: string): { fields: Record<string, string>; body: string } | undefined {
  const match = /^\uFEFF?---[ \t]*\r?\n([^]*?)\r?\n---[ \t]*(?:\r?\n([^]*))?$/.exec(text)
  if (!match) return undefined
  const fields: Record<string, string[]> = Object.create(null)
  let key: string | undefined
  for (const line of match[1].split(/\r?\n/)) {
    const start = /^([\w-]+)[ \t]*:(?:[ \t]+(.*))?$/.exec(line)
    if (start) fields[(key = start[1])] = [start[2] ?? '']
    // Lines that belong to a key are indented. Anything else is no text of it.
    else if (key && (/^\s/.test(line) || !line.trim())) fields[key].push(line)
    else key = undefined
  }
  return {
    fields: Object.fromEntries(
      Object.entries(fields).map(([name, [first, ...rest]]) => {
        const folded = /^[>|][+-]?\d*\s*(#.*)?$/.test(first.trim())
        const value = [...(folded ? [] : [first]), ...rest]
          .map(line => line.trim())
          .filter(Boolean)
          .join(' ')
        if (!folded && /^".*"$/.test(value)) return [name, value.slice(1, -1).replace(/\\(["\\])/g, '$1')]
        return [name, !folded && /^'.*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'") : value]
      }),
    ),
    body: match[2] ?? '',
  }
}
