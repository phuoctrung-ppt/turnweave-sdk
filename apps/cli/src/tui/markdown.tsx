import { Box, Text } from 'ink'
import type { ReactNode } from 'react'
import { TUI_COLORS } from './theme.js'

export function MarkdownText({ text, color }: { text: string; color?: string }) {
  const lines = text.split('\n')
  const blocks: ReactNode[] = []
  let codeLines: string[] = []
  let inCode = false
  let language = ''

  const pushCode = (key: string | number) => {
    blocks.push(
      <Box key={key} flexDirection="column" borderStyle="single" borderColor={TUI_COLORS.muted} paddingX={1} marginY={1}>
        {language !== '' && <Text dimColor>{language}</Text>}
        {codeLines.map((line, index) => (
          <Text key={index} color={TUI_COLORS.muted}>{line === '' ? ' ' : line}</Text>
        ))}
      </Box>,
    )
    codeLines = []
    language = ''
  }

  lines.forEach((line, index) => {
    if (line.trim().startsWith('```')) {
      if (!inCode) {
        inCode = true
        language = line.trim().slice(3).trim()
        return
      }
      inCode = false
      pushCode(`code-${index}`)
      return
    }

    if (inCode) {
      codeLines.push(line)
      return
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(line)
    if (heading) {
      blocks.push(
        <Text key={index} bold color={color ?? TUI_COLORS.accent}>
          {heading[2]}
        </Text>,
      )
      return
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      blocks.push(<Text key={index} dimColor>{'─'.repeat(24)}</Text>)
      return
    }

    const quote = /^>\s?(.*)$/.exec(line)
    if (quote) {
      blocks.push(
        <Box key={index} paddingLeft={1} borderStyle="single" borderColor={TUI_COLORS.muted}>
          <Text color={color ?? TUI_COLORS.muted} italic>{quote[1]}</Text>
        </Box>,
      )
      return
    }

    const bullet = /^[-*+]\s+(.*)$/.exec(line)
    if (bullet) {
      blocks.push(
        <Text key={index} color={color}>
          <Text color={color ?? TUI_COLORS.accent}>{'• '}</Text>
          {renderInline(bullet[1], color)}
        </Text>,
      )
      return
    }

    const numbered = /^(\d+)\.\s+(.*)$/.exec(line)
    if (numbered) {
      blocks.push(
        <Text key={index} color={color}>
          <Text color={color ?? TUI_COLORS.accent}>{`${numbered[1]}. `}</Text>
          {renderInline(numbered[2], color)}
        </Text>,
      )
      return
    }

    if (line.trim() === '') {
      blocks.push(<Text key={index}> </Text>)
      return
    }

    blocks.push(<Text key={index} color={color}>{renderInline(line, color)}</Text>)
  })

  if (inCode) pushCode('code-unclosed')

  return <Box flexDirection="column">{blocks}</Box>
}

export function renderInline(text: string, color?: string): ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*]+\*)/g)
  return tokens
    .filter(token => token !== '')
    .map((token, index) => {
      if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
        return <Text key={index} color={color} bold>{token.slice(2, -2)}</Text>
      }
      if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
        return <Text key={index} color={color ?? TUI_COLORS.info}>{token.slice(1, -1)}</Text>
      }
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      if (link) {
        return <Text key={index} color={color ?? TUI_COLORS.info} underline>{link[1]}</Text>
      }
      if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
        return <Text key={index} color={color} italic>{token.slice(1, -1)}</Text>
      }
      return <Text key={index} color={color}>{token}</Text>
    })
}
