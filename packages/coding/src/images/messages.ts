import type { ImageRef, ModelMessage } from '../contracts/model.js'

type SentImage = ImageRef & { data?: string }

/**
 * A copy of the message with each image kept (return an image) or replaced by a note
 * (return text). The same message when there is nothing to change.
 */
export function mapImages(message: ModelMessage, replace: (image: SentImage, index: number) => SentImage | string): ModelMessage {
  if (message.role !== 'user' || !message.images?.length) return message
  const images: SentImage[] = []
  const notes: string[] = []
  message.images.forEach((image, index) => {
    const result = replace(image, index)
    if (typeof result === 'string') notes.push(result)
    else images.push(result)
  })
  const { images: _images, ...rest } = message
  return { ...rest, content: [message.content, ...notes].join('\n'), ...(images.length && { images }) }
}

export function imagesOf(message: ModelMessage): readonly SentImage[] {
  return message.role === 'user' ? message.images ?? [] : []
}
