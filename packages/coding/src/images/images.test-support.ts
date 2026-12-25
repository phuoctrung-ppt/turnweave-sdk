/** Smallest byte sequences the header reader accepts; enough for tests, not for an image viewer. */
export function png(width: number, height: number, padding = 0): Buffer {
  const bytes = Buffer.alloc(33 + padding)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

export function jpeg(width: number, height: number, frame = 0xc0): Buffer {
  const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x0a]), Buffer.from('Exif\0\0\xff\xc0', 'latin1')])
  const sof = Buffer.from([0xff, frame, 0x00, 0x0b, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), exif, Buffer.from([0xff]), sof, Buffer.from([0xff, 0xd9])])
}

export function webp(kind: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  const bytes = Buffer.alloc(40)
  bytes.write('RIFF', 0, 'latin1'); bytes.writeUInt32LE(32, 4); bytes.write('WEBP', 8, 'latin1'); bytes.write(kind, 12, 'latin1')
  bytes.writeUInt32LE(20, 16)
  if (kind === 'VP8 ') { bytes.set([0x9d, 0x01, 0x2a], 23); bytes.writeUInt16LE(width, 26); bytes.writeUInt16LE(height, 28) }
  if (kind === 'VP8L') { bytes[20] = 0x2f; bytes.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21) }
  if (kind === 'VP8X') { bytes.writeUIntLE(width - 1, 24, 3); bytes.writeUIntLE(height - 1, 27, 3) }
  return bytes
}
