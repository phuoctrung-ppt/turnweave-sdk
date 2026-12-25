import type { RefObject } from 'react'
import { Box, type DOMElement } from 'ink'
import { BlockView } from './views.js'
import type { Block } from './transcript.js'

/** Fullscreen keeps only the newest blocks laid out, so long sessions stay fast to redraw. */
export const FULLSCREEN_BLOCK_LIMIT = 400

/**
 * Fullscreen history: the app draws and scrolls the transcript itself (instead of <Static> scrollback),
 * so every tool line keeps a known position for mouse hit-testing.
 */
export function TranscriptViewport({ blocks, expanded, top, viewportRef, contentRef, blockRefs }: {
  blocks: Block[]
  expanded: ReadonlySet<number>
  top: number
  viewportRef: RefObject<DOMElement | null>
  contentRef: RefObject<DOMElement | null>
  blockRefs: Map<number, DOMElement>
}) {
  const visible = blocks.slice(-FULLSCREEN_BLOCK_LIMIT)
  return (
    <Box ref={viewportRef} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden" contentOffsetY={top}>
      <Box ref={contentRef} flexDirection="column" flexShrink={0}>
        {visible.map(block => block.kind === 'tool'
          ? <Box key={block.id} flexDirection="column" flexShrink={0} ref={node => { if (node) blockRefs.set(block.id, node); else blockRefs.delete(block.id) }}>
            <BlockView block={block} expanded={expanded.has(block.id)} />
          </Box>
          : <Box key={block.id} flexDirection="column" flexShrink={0}><BlockView block={block} /></Box>)}
      </Box>
    </Box>
  )
}
