import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { settings } from '../config/settings.js'

const IMAGE_FILE = /\.(?:png|jpe?g|webp)$/i
/** An opening quote follows no letter, so the apostrophe in "isn't" opens nothing. */
const QUOTED = /(?<![\p{L}\p{N}])(["'`])((?:(?!\1).)+)\1/gu
/** Words; a backslash keeps the next character, as in a path pasted from a shell. */
const WORD = /(?:\\.|[^\s\\])+/g
const MAX_WALK = 5000

/** Image files that the text names and that exist, as absolute paths in the order they appear. */
export function findImagePaths(text: string, root: string): string[] {
  const found: { index: number; path: string }[] = []
  const add = (candidate: string, index: number) => {
    const path = existingImage(candidate, root)
    if (path) found.push({ index, path })
    return path !== undefined
  }
  // Quoted paths may hold spaces; blank them out so their last word is not read as another path.
  const rest = text.replace(QUOTED, (match, _quote, inner: string, index: number) => add(inner, index) ? ' '.repeat(match.length) : match)
  for (const { 0: word, index } of rest.matchAll(WORD)) {
    if (!/\.(?:png|jpe?g|webp)/i.test(word)) continue
    // Punctuation may belong to the sentence or to the file name, so the longest match that exists wins.
    if (add(word, index) || add(word.replace(/[.,;:!?)\]>"'`]+$/, ''), index)) continue
    for (const part of word.matchAll(/[^()[\]<>"'`,;]+/g)) add(part[0].replace(/[.:!?]+$/, ''), index + part.index)
  }
  found.sort((a, b) => a.index - b.index)
  return [...new Set(found.map(item => item.path))]
}

/** Whether the text begins with the path of an existing image, so a leading "@" or "/" names a file. */
export function startsWithImagePath(text: string, root: string): boolean {
  const first = /^@?(?:(["'])(?:(?!\1).)+\1|(?:\\.|[^\s\\])+)/.exec(text)?.[0]
  return first !== undefined && findImagePaths(first, root).length > 0
}

function existingImage(candidate: string, root: string): string | undefined {
  let name = candidate.replace(/^@/, '').replace(/\\(.)/g, '$1')
  if (!IMAGE_FILE.test(name)) return undefined
  try {
    if (name.startsWith('file://')) name = fileURLToPath(name)
    else if (name.startsWith('~/')) name = join(homedir(), name.slice(2))
    const path = resolve(root, name)
    return statSync(path).isFile() ? path : undefined
  } catch { return undefined }
}

const VERBS = new Set(['xem', 'đọc', 'nhìn', 'mở', 'tả', 'tích', 'tra', 'look', 'see', 'view', 'read', 'describe', 'open', 'check', 'inspect', 'examine', 'analyze', 'analyse'])
const NOUNS = new Set(['ảnh', 'image', 'images', 'picture', 'pictures', 'photo', 'photos', 'screenshot', 'screenshots'])
/** "hình" alone is part of many other words (cấu hình, mô hình), so it needs one of these before it. */
const CLASSIFIERS = new Set(['cái', 'tấm', 'bức', 'các', 'những'])
/** Words around a noun that give it another meaning: "ảnh hưởng", "docker image". */
const OTHER_AFTER = new Set(['hưởng'])
const OTHER_BEFORE = new Set(['docker', 'container', 'base'])
const MAX_WORDS_APART = 4

/** Whether the text asks to look at an image: a verb at most a few words before the image word. */
export function asksToViewImage(text: string): boolean {
  const words = text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return words.some((word, index) => {
    const isImage = NOUNS.has(word) && !OTHER_AFTER.has(words[index + 1]) && !OTHER_BEFORE.has(words[index - 1])
      || word === 'hình' && CLASSIFIERS.has(words[index - 1])
    return isImage && words.slice(Math.max(0, index - MAX_WORDS_APART), index).some(before => VERBS.has(before))
  })
}

/** Image files of the project, newest first, relative to it. Looks at a bounded number of entries. */
export function recentImages(root: string, limit: number): string[] {
  const ignored = new Set(settings.project.ignore)
  const images: { name: string; time: number }[] = []
  const directories = [root]
  let left = MAX_WALK
  for (let directory = directories.shift(); directory !== undefined && left > 0; directory = directories.shift()) {
    let entries
    try { entries = readdirSync(directory, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (left-- <= 0) break
      const path = join(directory, entry.name)
      const name = relative(root, path)
      if (ignored.has(entry.name) || ignored.has(name)) continue
      if (entry.isDirectory()) directories.push(path)
      else if (entry.isFile() && IMAGE_FILE.test(entry.name)) {
        try { images.push({ name, time: statSync(path).mtimeMs }) } catch { /* deleted meanwhile */ }
      }
    }
  }
  return images.sort((a, b) => b.time - a.time).slice(0, limit).map(image => image.name)
}
