/** The turn that can be played step by step. Each step names the parts of the picture that light up, and the lines it adds to the log. */
const TURN = [
  { at: 'app ask', say: 'Your application sends the question, with the history it has saved.', log: [['you', 'Where is order ORD001?']] },
  { at: 'call out model', say: 'Turnweave sends the conversation and the tool descriptions to the model.' },
  { at: 'model back', say: 'The model does not know the order, so it asks for a tool.' },
  { at: 'validate events', say: 'Turnweave reports the call and validates the arguments against the schema of the tool.', log: [['tool-call', 'orders_find']] },
  { at: 'allow', say: 'It checks permissions. `authorize` can allow the call, deny it, or ask the user first.' },
  { at: 'run out tool', say: 'It runs your function, with a time limit.' },
  { at: 'tool back events', say: 'The result goes into the conversation. If the tool fails, the model is told.', log: [['tool-result', 'ok: true']] },
  { at: 'repeat call out model', say: 'The loop repeats: the model is called again, now with the result.' },
  { at: 'model back events app', say: 'Your user sees the answer while the model is still writing it.', log: [['text-delta', 'Order ORD001 is being processed.']] },
  { at: 'events app', say: 'The turn is complete. Save the messages for the next question.', log: [['done', 'messages, usage']] },
]
function player(figure) {
  const parts = [...figure.querySelectorAll('[data-at]')]
  const find = name => figure.querySelector(name)
  const [say, log, play, back, next, count, line] = ['.say', '.log', '.play', '.back', '.next', '.count', '.line'].map(find)
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  let step = 0
  let timer = 0
  let playing = false

  function show(to) {
    const forward = to === step + 1
    step = to
    const { at, say: text } = TURN[step]
    const lit = at.split(' ')
    for (const part of parts) part.classList.toggle('lit', lit.includes(part.dataset.at))
    say.replaceChildren(
      ...text.split('`').map((part, index) => {
        if (index % 2 === 0) return part
        const code = document.createElement('code')
        code.textContent = part
        return code
      }),
    )
    count.textContent = `Step ${step + 1} of ${TURN.length}`
    line.style.transform = `scaleX(${(step + 1) / TURN.length})`
    back.disabled = step === 0
    next.disabled = step === TURN.length - 1
    const rows = TURN.slice(0, step + 1).flatMap(({ log = [] }, index) => log.map(row => [...row, index === step && forward]))
    log.replaceChildren(
      ...rows.map(([kind, detail, fresh]) => {
        const row = document.createElement('li')
        const name = document.createElement('b')
        const words = document.createElement('span')
        name.textContent = kind
        if (kind === 'text-delta' && fresh && !still.matches)
          words.append(
            ...detail.split(/(?<= )/).map((word, index) => {
              const piece = document.createElement('span')
              piece.textContent = word
              piece.className = 'word'
              piece.style.animationDelay = `${index * 0.22}s`
              return piece
            }),
          )
        else words.textContent = detail
        row.className = `${kind} ${fresh ? 'fresh' : ''}`
        row.append(name, words)
        return row
      }),
    )
  }
  function run(on) {
    clearTimeout(timer)
    playing = on
    if (on && step === TURN.length - 1) show(0)
    const label = on ? 'Pause' : step === TURN.length - 1 ? 'Replay' : 'Play'
    play.querySelector('span').textContent = label
    play.classList.toggle('on', on)
    // Text that changes by itself is not read out.
    say.setAttribute('aria-live', on ? 'off' : 'polite')
    if (on) wait()
  }
  function wait() {
    timer = setTimeout(() => {
      if (!figure.offsetParent) return run(false)
      show(step + 1)
      if (step === TURN.length - 1) run(false)
      else wait()
    }, 2600)
  }
  const go = by => {
    run(false)
    show(Math.min(TURN.length - 1, Math.max(0, step + by)))
    run(false)
  }
  play.addEventListener('click', () => run(!playing))
  back.addEventListener('click', () => go(-1))
  next.addEventListener('click', () => go(1))
  document.addEventListener('pagechange', () => playing && !figure.offsetParent && run(false))
  still.addEventListener('change', () => playing && still.matches && run(false))
  show(0)
  const start = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return
      start.disconnect()
      if (!still.matches) run(true)
    },
    { threshold: 0.5 },
  )
  start.observe(figure)
}
for (const figure of document.querySelectorAll('.player')) player(figure)
