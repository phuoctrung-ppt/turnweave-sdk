import type { ImageMediaType, ImageRef } from '../contracts/model.js'

/**
 * What one image may be. Servers scale large images down, but refuse very large ones:
 * 25 million pixels was accepted and 36 million refused when measured.
 */
export const IMAGE_LIMITS = { bytes: 5 * 1024 * 1024, side: 8000, pixels: 20_000_000, count: 4 } as const

const PIXELS_PER_TOKEN = 750
/** Measured ceiling: servers scale an image down to about this cost. */
const MAX_TOKENS = 4100

export interface ImageInfo { mediaType: ImageMediaType; width: number; height: number }

export function imageTokens(image: Pick<ImageRef, 'width' | 'height'>): number {
  return Math.min(MAX_TOKENS, Math.ceil(image.width * image.height / PIXELS_PER_TOKEN))
}

/** Type and size from the file's own header; undefined when it is not a PNG, JPEG or WebP image. */
export function readImageInfo(input: Uint8Array): ImageInfo | undefined {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  const info = readPng(bytes) ?? readJpeg(bytes) ?? readWebp(bytes)
  return info && info.width > 0 && info.height > 0 ? info : undefined
}

function readPng(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length < 24 || bytes.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n' || bytes.toString('latin1', 12, 16) !== 'IHDR') return undefined
  return { mediaType: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

function readJpeg(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1]
    // Any number of 0xff bytes may pad a marker.
    if (marker === 0xff) { at++; continue }
    // SOF0-SOF15 hold the size, except the Huffman (C4), JPG (C8) and arithmetic (CC) tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return undefined
      return { mediaType: 'image/jpeg', width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) }
    }
    // Image data starts (DA) or the file ends (D9) without a size.
    if (marker === 0xda || marker === 0xd9) return undefined
    const length = bytes.readUInt16BE(at + 2)
    if (length < 2) return undefined
    at += 2 + length
  }
  return undefined
}

function readWebp(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length < 30 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') return undefined
  const mediaType = 'image/webp'
  switch (bytes.toString('latin1', 12, 16)) {
    case 'VP8 ':
      return { mediaType, width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
    case 'VP8L': {
      const bits = bytes.readUInt32LE(21)
      return { mediaType, width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    case 'VP8X':
      return { mediaType, width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 }
    default:
      return undefined
  }
}
