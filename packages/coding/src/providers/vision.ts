import { VISION_PROTOCOLS } from '../config/schema.js'
import { ProviderError, type ImageRef, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import { imagesOf, mapImages } from '../images/messages.js'
import type { ImageStore } from '../images/store.js'
import { IMAGE_MESSAGES as MSG } from '../messages/images.js'
import type { ProviderEntry } from './factory.js'

/** Statuses servers answer with when they do not take an image. */
const REFUSALS: ReadonlySet<number | undefined> = new Set([400, 404, 413, 415, 422])
const TOO_LARGE = 413
/** Error texts that say the model takes no images at all, unlike those about one bad image. */
const NO_VISION = /(?:not|n't|that) support (?:image inputs?|images|vision|multimodal)\b(?! (?:of|in|with|larger|bigger|over|above|formats?|types?)\b)|(?:image_url|image input|vision|multimodal)\b[^.]{0,40}\b(?:not|only) supported|not a multimodal|at most 0 image|unknown variant `?image_url|no image support/i
/** Error texts about the size of the conversation; they say nothing about images. */
const TOO_LONG = /context (?:length|window|size)|too (?:long|many tokens)|maximum.{0,20}tokens/i

/**
 * Puts image bytes into requests just before they are sent, and text in their place for
 * models that cannot view them. One instance per session, shared with its subagents.
 */
export class VisionControl {
  /** Models that cannot view images: the server said so, or refused two different ones and took none. */
  private readonly textOnly = new Set<string>()
  /** Images each model has answered a request with. */
  private readonly accepted = new Map<string, Set<string>>()
  /** Images that are no longer sent to a model because a request succeeded only without them. */
  private readonly refused = new Map<string, Set<string>>()
  /** Models that refused an image without a reason while none was accepted. */
  private readonly doubted = new Set<string>()
  private readonly told = new Set<string>()

  constructor(private readonly options: { store: ImageStore; notify(message: string): void }) {}

  canView(entry: ProviderEntry, model: string): boolean {
    return (VISION_PROTOCOLS as readonly string[]).includes(entry.type) && entry.vision !== false && !this.textOnly.has(modelKey(entry, model))
  }

  wrap(entry: ProviderEntry, adapter: ProviderAdapter): ProviderAdapter {
    return { stream: (request, signal) => this.stream(entry, adapter, request, signal) }
  }

  private async *stream(entry: ProviderEntry, adapter: ProviderAdapter, request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    if (!request.messages.some(message => imagesOf(message).length)) { yield* adapter.stream(request, signal); return }
    const key = modelKey(entry, request.model)
    const asText = () => project(request, image => MSG.cannotView(image.name))
    if (!this.canView(entry, request.model)) {
      this.tell(key)
      yield* adapter.stream(asText(), signal)
      return
    }
    const refused = entryFor(this.refused, key)
    const accepted = entryFor(this.accepted, key)
    const full = project(request, image => {
      if (refused.has(image.sha256)) return MSG.serverRefused(image.name)
      const bytes = this.options.store.read(image)
      return bytes ? { ...image, data: bytes.toString('base64') } : MSG.gone(image.name)
    })
    const sent = full.messages.flatMap(message => imagesOf(message).map(image => image.sha256))
    let delivered = false
    let refusal: ProviderError
    try {
      for await (const event of adapter.stream(full, signal)) {
        if (!delivered) { delivered = true; for (const id of sent) accepted.add(id) }
        yield event
      }
      return
    } catch (error) {
      if (delivered || signal.aborted || !(error instanceof ProviderError) || !REFUSALS.has(error.status)) throw error
      refusal = error
    }
    // Images this model took before are not the reason, unless the request outgrew the server's limit.
    const fresh = new Set(sent.filter(id => !accepted.has(id)))
    const attempts = fresh.size ? [fresh] : []
    if (refusal.status === TOO_LARGE && fresh.size < new Set(sent).size) attempts.push(new Set(sent))
    for (const dropped of attempts) {
      try {
        const reduced = project(full, image => dropped.has(image.sha256) ? MSG.serverRefused(image.name) : image)
        for await (const event of adapter.stream(reduced, signal)) {
          if (!delivered) {
            delivered = true
            for (const id of dropped) refused.add(id)
            if (this.showsNoVision(entry, key, refusal)) {
              this.textOnly.add(key)
              this.tell(key)
            } else this.options.notify(MSG.latestRefused)
          }
          yield event
        }
        return
      } catch (error) {
        if (delivered || signal.aborted) throw error
      }
    }
    throw refusal
  }

  /** Whether a refusal means that the model views no images at all. One bad image or a long conversation does not. */
  private showsNoVision(entry: ProviderEntry, key: string, refusal: ProviderError): boolean {
    if (entry.vision === true || entryFor(this.accepted, key).size) return false
    if (NO_VISION.test(refusal.message)) return true
    if (refusal.status === TOO_LARGE || TOO_LONG.test(refusal.message)) return false
    const again = this.doubted.has(key)
    this.doubted.add(key)
    return again
  }

  private tell(key: string): void {
    if (this.told.has(key)) return
    this.told.add(key)
    this.options.notify(MSG.modelCannotView)
  }
}

function project(request: ModelRequest, replace: (image: ImageRef & { data?: string }) => (ImageRef & { data?: string }) | string): ModelRequest {
  return { ...request, messages: request.messages.map(message => mapImages(message, replace)) }
}

function entryFor(map: Map<string, Set<string>>, key: string): Set<string> {
  let set = map.get(key)
  if (!set) map.set(key, set = new Set())
  return set
}

function modelKey(entry: ProviderEntry, model: string): string { return `${entry.endpoint} ${model}` }
