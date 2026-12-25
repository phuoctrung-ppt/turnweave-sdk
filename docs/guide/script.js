const $ = selector => document.querySelector(selector)
const pages = [...document.querySelectorAll('article')]
const links = [...document.querySelectorAll('.side a')]
let spots = []

/** Opens the page that holds the target of the address. */
function open(event) {
  let target = pages[0]
  try {
    target = document.getElementById(decodeURIComponent(location.hash.slice(1))) ?? target
  } catch { /* not a valid address */ }
  if (target.id === 'content') {
    target.focus()
    if ($('article.open')) return
    target = pages[0]
  }
  const page = target.closest('article') ?? pages[0]
  for (const other of pages) other.classList.toggle('open', other === page)
  for (const link of links) {
    if (link.hash === '#' + page.id) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  document.title = page.querySelector('.crumbs b').textContent + ' · Turnweave SDK'
  const headings = [...page.querySelectorAll('h2:not(.plain)')]
  $('.toc').style.visibility = headings.length ? '' : 'hidden'
  spots = headings.map(heading => {
    const link = document.createElement('a')
    link.href = '#' + heading.id
    link.textContent = [...heading.childNodes].filter(node => node.className !== 'mark').map(node => node.textContent).join('')
    return { heading, link }
  })
  $('#toc').replaceChildren(...spots.map(({ link }) => link))
  closeMenu()
  if (target === page) scrollTo(0, 0)
  else target.scrollIntoView()
  if (event) {
    // Keyboards and screen readers go on from here.
    const place = target === page ? page.querySelector('h1') : target
    place.tabIndex = -1
    place.focus({ preventScroll: true })
  }
  mark()
  document.dispatchEvent(new Event('pagechange'))
}
function mark() {
  const reach = innerHeight * 0.6
  const atEnd = scrollY + innerHeight >= document.documentElement.scrollHeight - 4
  for (const step of document.querySelectorAll('article.open .walk > li')) {
    const { top, height } = step.getBoundingClientRect()
    step.style.setProperty('--done', atEnd ? 1 : Math.min(1, Math.max(0, (reach - top) / height)))
    step.classList.toggle('reached', atEnd || top < reach)
  }
  const passed = spots.filter(({ heading }) => heading.getBoundingClientRect().top < 130)
  const now = passed.at(-1) ?? spots[0]
  const last = spots.indexOf(now)
  for (const [at, { link }] of spots.entries()) {
    link.classList.toggle('on', at === last)
    link.classList.toggle('past', at <= last)
  }
}
function closeMenu() {
  $('#nav').classList.remove('open')
  $('#menu').setAttribute('aria-expanded', 'false')
}
addEventListener('hashchange', open)
addEventListener('scroll', mark, { passive: true })
$('#menu').addEventListener('click', () => $('#menu').setAttribute('aria-expanded', String($('#nav').classList.toggle('open'))))

// The address does not change when the link leads to the open page.
$('#nav').addEventListener('click', event => event.target.closest('a') && closeMenu())

const dark = () => (document.documentElement.dataset.theme ?? 'light') === 'dark'
$('#theme').addEventListener('click', () => {
  const theme = dark() ? 'light' : 'dark'
  document.documentElement.dataset.theme = theme
  try { localStorage.setItem('theme', theme) } catch { /* storage is off for some local files */ }
})

for (const button of document.querySelectorAll('.more')) {
  button.addEventListener('click', () => {
    const all = button.parentElement.classList.toggle('all')
    button.setAttribute('aria-expanded', String(all))
    button.querySelector('span').textContent = all ? 'Show less' : 'Show full prompt'
  })
}

document.addEventListener('click', async event => {
  const button = event.target.closest('.copy')
  if (!button) return
  const code = button.closest('figure, .strip').querySelector('code')
  const label = button.querySelector('span')
  const say = text => {
    if (label) label.textContent = text
    else button.title = text
    if (!label) button.setAttribute('aria-label', text)
  }
  try {
    await navigator.clipboard.writeText(code.textContent)
    button.classList.add('done')
    say('Copied')
  } catch {
    // On phones the prompt is closed, and hidden text cannot be selected.
    const more = button.closest('.agent:not(.all)')?.querySelector('.more')
    more?.click()
    getSelection().selectAllChildren(code)
    say('Press Ctrl+C')
  }
  setTimeout(() => {
    button.classList.remove('done')
    say(label ? 'Copy prompt' : 'Copy')
  }, 2000)
})

const input = $('#search')
const results = $('#results')
const index = pages.map(page => ({ id: page.id, title: page.querySelector('.crumbs b').textContent, text: page.textContent.replace(/\s+/g, ' ') }))
function search() {
  const words = input.value.trim().toLowerCase()
  results.hidden = !words
  if (!words) return
  const hits = index
    .map(page => ({ ...page, at: page.text.toLowerCase().indexOf(words), named: page.title.toLowerCase().includes(words) }))
    .filter(({ at, named }) => at >= 0 || named)
    .sort((a, b) => Number(b.named) - Number(a.named))
    .slice(0, 8)
  results.replaceChildren(...hits.map(({ id, title, text, at }) => {
    const link = document.createElement('a')
    const name = document.createElement('b')
    link.href = '#' + id
    name.textContent = title
    link.append(name, at < 0 ? '' : '…' + text.slice(Math.max(0, at - 30), at + 60) + '…')
    return link
  }))
  if (!hits.length) results.append(Object.assign(document.createElement('p'), { textContent: 'No results.' }))
}
function leaveSearch() {
  input.value = ''
  results.hidden = true
}
input.addEventListener('input', search)
input.addEventListener('keydown', event => {
  if (event.key === 'Enter') results.querySelector('a')?.click()
})
results.addEventListener('click', event => {
  if (event.target.closest('a')) leaveSearch()
})
document.addEventListener('click', event => {
  if (!event.target.closest('.find')) results.hidden = true
})
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    input.focus()
  } else if (event.key === 'Escape') {
    leaveSearch()
    if ($('#nav').classList.contains('open')) {
      closeMenu()
      $('#menu').focus()
    }
  }
})
open()
