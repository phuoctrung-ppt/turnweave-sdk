import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { png } from './images.test-support.js'
import { asksToViewImage, findImagePaths, recentImages } from './prompt.js'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: vi.fn() }))

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'prompt-')); vi.mocked(homedir).mockReturnValue(join(root, 'home')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))
const file = (name: string, seconds?: number) => {
  const path = join(root, name)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, png(1, 1))
  if (seconds) utimesSync(path, seconds, seconds)
  return path
}

describe('findImagePaths', () => {
  it.each([
    ['look at a.png', 'a.png'], ['look at "my shot.png" please', 'my shot.png'], ["isn't 'my shot.png' wrong", 'my shot.png'], ['look at my\\ shot.png', 'my shot.png'],
    ['@a.png mô tả', 'a.png'], ['xem a.png, rồi sửa', 'a.png'], ['the page (a.webp)', 'a.webp'], ['![x](shots/a.jpeg)', 'shots/a.jpeg'],
    ['~/a.JPG', 'home/a.JPG'], ['xem ảnh lỗi/trang chủ.png hoặc `ảnh/lỗi.png`.', 'ảnh/lỗi.png'],
  ])('finds %s', (text, name) => {
    const path = file(name)
    expect(findImagePaths(text, root)).toEqual([path])
  })

  it('finds absolute paths and file URLs, in order and once each', () => {
    const a = file('a b.png'), b = file('b.png')
    expect(findImagePaths(`${b} then ${pathToFileURL(a).href} and b.png`, root)).toEqual([b, a])
  })

  it('ignores links, missing files, directories and other files', () => {
    mkdirSync(join(root, 'dir.png'))
    file('a.txt')
    expect(findImagePaths('https://x.example/a.png none.png dir.png a.txt file://%zz.png', root)).toEqual([])
  })
})

it.each([
  ['đọc ảnh lỗi giúp mình', true], ['xem thử cái ảnh chụp', true], ['Xem tấm hình này', true], ['look at the screenshot', true], ['describe this picture', true], ['mô tả ảnh', true], ['kiểm tra ảnh chụp màn hình giúp mình', true],
  ['xem ảnh hưởng của thay đổi', false], ['ảnh đẹp', false], ['đọc file README', false], ['xem cấu hình và mô hình', false], ['check the docker image', false],
  ['read the config file and then make the page show an image', false],
])('asksToViewImage(%s) is %s', (text, expected) => {
  expect(asksToViewImage(text)).toBe(expected)
  expect(asksToViewImage(text.normalize('NFD'))).toBe(expected)
})

it('lists recent images, newest first, without ignored directories and links', () => {
  file('old.png', 1000); file('shots/new.jpg', 3000); file('mid.webp', 2000)
  file('node_modules/x.png'); file('notes.txt')
  symlinkSync(join(root, 'old.png'), join(root, 'link.png'))
  expect(recentImages(root, 10)).toEqual(['shots/new.jpg', 'mid.webp', 'old.png'])
  expect(recentImages(root, 1)).toEqual(['shots/new.jpg'])
})
