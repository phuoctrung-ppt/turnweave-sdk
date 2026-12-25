// Writes docs/sdk-guide.html from docs/guide, the examples and the prompt template: `npm run docs`. A test checks that it is up to date.
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const read = path => readFileSync(resolve(root, path), 'utf8')
const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const unescape = text => text.replace(/&(lt|gt|quot|amp);/g, (_, name) => ({ lt: '<', gt: '>', quot: '"', amp: '&' })[name])
const plain = html => html.replace(/<[^>]+>/g, '')

const TOKENS = new RegExp(
  [
    /(?<comment>\/\/.*|\/\*[\s\S]*?\*\/)/,
    /(?<string>'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)/,
    /(?<keyword>(?<![.\w])(?:import|export|from|type|interface|const|let|function|return|async|await|for|of|if|else|try|catch|throw|new|yield|void|as|true|false|undefined)\b(?!\??:))/,
    /(?<number>\b\d[\d_]*\b)/,
  ]
    .map(({ source }) => source)
    .join('|'),
  'g',
)
function highlight(code) {
  let html = ''
  let end = 0
  for (const match of code.matchAll(TOKENS)) {
    const [kind] = Object.entries(match.groups).find(([, text]) => text !== undefined)
    html += escape(code.slice(end, match.index)) + `<span class="${kind}">${escape(match[0])}</span>`
    end = match.index + match[0].length
  }
  return html + escape(code.slice(end))
}

const COPY = '<button class="copy" type="button">Copy</button>'
function codeBlock(html) {
  const file = /^\{\{file:(.*)\}\}$/.exec(html)?.[1]
  const code = file ? read(`examples/${file}`).trim() : unescape(html).trim()
  const shell = /^(npm|[A-Z_]+=)/.test(code)
  const title = file ? basename(file) : shell ? 'Terminal' : 'TypeScript'
  return `<figure class="code"><figcaption>${title}${COPY}</figcaption><pre tabindex="0"><code>${shell ? escape(code) : highlight(code)}</code></pre></figure>`
}
const promptBlock = (title, text) =>
  `<figure class="code prompt"><figcaption>${title}${COPY}</figcaption><pre tabindex="0"><code>${escape(text.trim())}</code></pre></figure>`

export function buildGuide() {
  const { version } = JSON.parse(read('packages/gateway/package.json'))
  const fullPrompt = /````text\n([\s\S]*?)\n````/.exec(read('docs/agent-prompt.md'))[1]
  const pages = [...read('docs/guide/content.html').matchAll(/<page id="(.*?)" group="(.*?)" title="(.*?)" nav="(.*?)">\n([\s\S]*?)<\/page>/g)].map(
    ([, id, group, title, nav, body]) => ({ id, group, title, nav, body }),
  )

  const groups = Map.groupBy(pages, page => page.group)
  const nav = [...groups]
    .map(([group, items]) => `<section><h2>${group}</h2>${items.map(({ id, nav }) => `<a href="#${id}">${nav}</a>`).join('')}</section>`)
    .join('')

  const article = ({ id, group, title, body }, index) => {
    let step = 0
    const html = body
      .replace(/<lead>([\s\S]*?)<\/lead>/, '<p class="lead">$1</p>')
      .replace(/<pre><code>([\s\S]*?)<\/code><\/pre>/g, (_, code) => codeBlock(code))
      .replace(
        /<agent>\n([\s\S]*?)<\/agent>/,
        (_, text) =>
          `<section class="agent" aria-label="Agent prompt"><p><strong>Let your coding agent do this.</strong> Paste this prompt into the agent in your repository, and fill in any <code>&lt;…&gt;</code>.</p>${promptBlock('Agent prompt', text)}</section>`,
      )
      .replace('<fullprompt></fullprompt>', () => promptBlock('Full agent prompt', fullPrompt))
      .replace(
        /<step title="(.*?)"(.*?)>/g,
        (_, title, id) => `<li><h2${id || ` id="step-${pages[index].id}-${step + 1}"`}><span class="number">${++step}</span>${title}</h2>`,
      )
      .replaceAll('</step>', '</li>')
      .replaceAll('<steps>', '<ol class="walk">')
      .replaceAll('</steps>', '</ol>')
      .replace(/<table>[\s\S]*?<\/table>/g, table => `<div class="table">${table}</div>`)
      .replace(/<h2>(.*?)<\/h2>/g, (_, title) => `<h2 id="${id}-${plain(title).toLowerCase().replace(/\W+/g, '-')}">${title}</h2>`)
    const link = (page, label) => (page ? `<a href="#${page.id}"><small>${label}</small>${page.nav}</a>` : '<span></span>')
    return `<article id="${id}"><p class="crumbs">Docs<span>›</span>${group}<span>›</span><b>${pages[index].nav}</b></p><h1>${title}</h1>${html}<nav class="turn" aria-label="Previous and next page">${link(pages[index - 1], 'Previous')}${link(pages[index + 1], 'Next')}</nav></article>`
  }

  return read('docs/guide/template.html')
    .replace('{{style}}', () => read('docs/guide/style.css').trim())
    .replace('{{script}}', () => read('docs/guide/script.js').trim())
    .replaceAll('{{version}}', version)
    .replace('{{nav}}', () => nav)
    .replace('{{pages}}', () => pages.map(article).join('\n'))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(resolve(root, 'docs/sdk-guide.html'), buildGuide())
