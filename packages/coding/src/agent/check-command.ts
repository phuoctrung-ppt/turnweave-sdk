import { isEligibleCheckCommand, splitCheckChain } from '../verification/command-eligibility.js'

/** Recognize only checks followed by output filters. This is not a shell executor
 * or an evidence eligibility check: pipelines still cannot certify completion. */
export function checkCommandKey(command: string): string | undefined {
  const chain = splitCheckChain(command)
  if (chain && chain.length > 1) {
    // Only a chain of plain checks is one check; keys stay comparable with single checks.
    if (!isEligibleCheckCommand(command)) return undefined
    return JSON.stringify(chain.map(part => JSON.parse(checkCommandKey(part)!)))
  }
  const pipeline: string[][] = [[]]
  let word = ''
  let quote = ''
  const flush = () => { if (word) pipeline.at(-1)!.push(word); word = '' }
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    if (quote) {
      if (char === quote) quote = ''
      else if (quote === '"' && /[$`\\]/.test(char)) return undefined
      else word += char
    } else if (char === '"' || char === "'") quote = char
    else if (!word && command.slice(i, i + 4) === '2>&1' && /\s|\||$/.test(command[i + 4] ?? '')) i += 3
    else if (char === '|') { flush(); pipeline.push([]) }
    else if (/[;&<>$`\\\r\n]/.test(char)) return undefined
    else if (/\s/.test(char)) flush()
    else word += char
  }
  if (quote) return undefined
  flush()
  if (pipeline.some(words => !words.length)) return undefined
  if (pipeline.slice(1).some(words => !['tail', 'head', 'grep', 'rg'].includes(words[0]))) return undefined
  const words = pipeline[0]
  if (!isEligibleCheckCommand(words.join(' '))) return undefined
  // npm only provides selected lifecycle shortcuts; `npm typecheck`, for
  // example, is not an alias for `npm run typecheck`.
  if (words[0] === 'npm' && words[1] === 'run' && words[2] === 'test') words.splice(1, 1)
  return JSON.stringify(words)
}
