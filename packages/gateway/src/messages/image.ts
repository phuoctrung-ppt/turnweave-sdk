import type { ImageRef } from '../contracts/model.js'
export type PromptImage = ImageRef & { data: string }
/** Prepare already encoded image bytes. Use the same Web APIs on Node and in the browser. */
export async function promptImage(
  bytes: Uint8Array,
  info: Pick<ImageRef, 'mediaType' | 'width' | 'height'>,
  name?: string,
): Promise<PromptImage> {
  const copy = new Uint8Array(bytes)
  const hash = await crypto.subtle.digest('SHA-256', copy)
  const sha256 = Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('')
  const chunks: string[] = []
  for (let i = 0; i < copy.length; i += 24576) chunks.push(btoa(String.fromCharCode(...copy.subarray(i, i + 24576))))
  return {
    ...info,
    sha256,
    name: name ?? sha256.slice(0, 12) + '.' + info.mediaType.split('/')[1],
    bytes: copy.byteLength,
    data: chunks.join(''),
  }
}
