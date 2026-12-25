/** Demos that answer from a script, so no model is called. Without scripts or motion, the finished state is shown. */
const calm = matchMedia('(prefers-reduced-motion: reduce)')
const pauseFor = ms => new Promise(resolve => setTimeout(resolve, calm.matches ? 0 : ms))
function make(tag, className, ...children) {
  const element = document.createElement(tag)
  element.className = className
  element.append(...children)
  return element
}
function whenSeen(element, start) {
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      start()
    },
    { threshold: 0.6 },
  )
  observer.observe(element)
}

const TALKS = {
  known: { ask: 'Where is order ORD001?', tool: 'orders_find', answer: 'Order ORD001 is being processed. I can check another order if you give me its number.' },
  unknown: { ask: 'And what about ORD002?', tool: 'orders_find', answer: 'I could not find an order with the number ORD002. Please check the number.' },
  cancel: { ask: 'Please cancel order ORD001.', tool: 'orders_cancel', approve: 'Order ORD001 has been cancelled.', reject: 'I have not cancelled order ORD001.' },
}
function chatDemo(figure) {
  const list = figure.querySelector('.talk')
  const typed = figure.querySelector('.typed')
  const stop = figure.querySelector('.stop')
  const chips = [...figure.querySelectorAll('[data-talk]')]
  let turn = 0
  const add = element => {
    list.append(element)
    list.scrollTop = list.scrollHeight
    return element
  }
  const end = () => {
    typed.textContent = ''
    stop.hidden = true
    list.removeAttribute('aria-busy')
    for (const chip of chips) chip.removeAttribute('aria-pressed')
    for (const row of list.querySelectorAll('.tool.busy')) row.classList.remove('busy')
  }
  async function write(text, mine) {
    const bubble = add(make('p', 'bot'))
    for (const word of text.split(/(?<= )/)) {
      if (mine !== turn) return
      bubble.append(make('span', 'word', word))
      list.scrollTop = list.scrollHeight
      await pauseFor(75)
    }
  }
  async function use(tool, mine) {
    const row = add(make('p', 'tool busy', make('i', ''), make('code', '', tool)))
    await pauseFor(1100)
    if (mine === turn) row.classList.remove('busy')
    return row
  }
  function decide(tool) {
    return new Promise(resolve => {
      const yes = make('button', 'button dark', 'Approve')
      const no = make('button', 'button', 'Reject')
      const keys = make('div', 'keys', yes, no)
      const card = add(make('div', 'ask', make('b', '', 'Cancel order ORD001?'), make('code', '', `${tool} { "code": "ORD001" }`), keys))
      for (const [button, choice] of [
        [yes, 'approve'],
        [no, 'reject'],
      ]) {
        button.type = 'button'
        button.addEventListener('click', () => {
          keys.replaceWith(make('small', choice, choice === 'approve' ? 'Approved' : 'Rejected'))
          card.classList.add('settled')
          list.focus({ preventScroll: true })
          resolve(choice)
        })
      }
    })
  }
  async function play(chip) {
    const mine = ++turn
    const talk = TALKS[chip.dataset.talk]
    end()
    // A question that still waits for a decision is dropped, as in the example.
    for (const keys of list.querySelectorAll('.ask .keys')) keys.replaceWith(make('small', 'reject', 'Dropped'))
    list.setAttribute('aria-busy', 'true')
    chip.setAttribute('aria-pressed', 'true')
    for (let at = 1; at <= talk.ask.length; at++) {
      typed.textContent = talk.ask.slice(0, at)
      await pauseFor(26)
      if (mine !== turn) return
    }
    await pauseFor(250)
    if (mine !== turn) return
    typed.textContent = ''
    add(make('p', 'user', talk.ask))
    stop.hidden = false
    await pauseFor(500)
    if (mine !== turn) return
    if (talk.answer) {
      await use(talk.tool, mine)
      if (mine !== turn) return
      await write(talk.answer, mine)
    } else {
      stop.hidden = true
      add(make('p', 'aside', 'The turn is paused. Its state is saved on your server.'))
      list.removeAttribute('aria-busy')
      const choice = await decide(talk.tool)
      if (mine !== turn) return
      list.setAttribute('aria-busy', 'true')
      if (choice === 'approve') await use(talk.tool, mine)
      if (mine !== turn) return
      await write(talk[choice], mine)
    }
    if (mine === turn) end()
  }
  stop.addEventListener('click', () => {
    turn++
    end()
    add(make('p', 'aside', 'Stopped. The model stops too, and the turn is not saved.'))
    list.focus({ preventScroll: true })
  })
  for (const chip of chips) chip.addEventListener('click', () => play(chip))
  document.addEventListener('pagechange', () => {
    // A turn that waits for a decision keeps waiting.
    if (figure.offsetParent || !list.hasAttribute('aria-busy')) return
    turn++
    end()
  })
  if (!calm.matches || !list.querySelector('.bot')) {
    list.replaceChildren(add(make('p', 'bot', 'Hello! How can I help you with your order?')))
    whenSeen(figure, () => turn === 0 && play(chips[0]))
  }
}
for (const figure of document.querySelectorAll('.chat')) chatDemo(figure)

/** The bar of the page about long conversations: thousands of tokens per message, with a limit of 100. */
function barDemo(figure) {
  const [bar, sum, say, next] = ['.cells', '.sum', '.say', '.next'].map(name => figure.querySelector(name))
  const SIZE = { question: 3, result: 24, answer: 5, cleared: 1, summary: 6 }
  let cells = []
  const total = () => cells.reduce((all, { kind }) => all + SIZE[kind], 0)
  function add(kind) {
    const element = make('i', kind)
    element.style.width = '0%'
    bar.append(element)
    cells.push({ kind, element })
    void element.offsetWidth
    show()
  }
  function show() {
    for (const { kind, element } of cells) {
      element.className = kind
      element.style.width = `${(SIZE[kind] / 130) * 100}%`
    }
    const used = total()
    sum.textContent = `${used},000 tokens`
    figure.classList.toggle('over', used > 100)
  }
  async function ask() {
    next.setAttribute('aria-disabled', 'true')
    add('question')
    await pauseFor(350)
    add('result')
    if (total() > 100) {
      next.textContent = 'Compacting…'
      say.textContent = 'This request would exceed the limit, so the SDK compacts it.'
      await pauseFor(1700)
      for (const cell of cells.slice(0, -2)) if (cell.kind === 'result') cell.kind = 'cleared'
      show()
      say.textContent = 'First, long results of earlier tool calls are replaced with a note.'
      await pauseFor(2400)
      if (total() > 50) {
        const old = cells.splice(0, cells.length - 2)
        for (const { element } of old.slice(1)) {
          element.style.width = '0%'
          setTimeout(() => element.remove(), 700)
        }
        cells.unshift({ kind: 'summary', element: old[0].element })
        show()
        say.textContent = 'Still above half of the limit, so the model summarizes the older part. The current question stays as it is.'
        await pauseFor(1200)
      }
    } else say.textContent = 'The request fits, so nothing changes.'
    add('answer')
    next.textContent = 'Ask a question'
    next.removeAttribute('aria-disabled')
  }
  next.addEventListener('click', () => next.hasAttribute('aria-disabled') || ask())
  bar.replaceChildren()
  for (const kind of ['question', 'result', 'answer', 'question', 'result', 'answer']) add(kind)
}
for (const figure of document.querySelectorAll('.gauge')) barDemo(figure)
