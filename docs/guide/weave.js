/** The cloth on the first page: 26 threads in 3D, drawn with WebGL. Without it, the page shows only its background. */
function weave(canvas) {
  const gl = canvas.getContext('webgl', { antialias: true, alpha: true, premultipliedAlpha: true })
  if (!gl) return
  const THREADS = 26
  const LENGTH = 260
  const ROUND = 10
  const vertex = `
    attribute vec3 a;
    uniform float time, grow;
    uniform vec2 turn, shift, zoom;
    varying vec3 normal, eye;
    varying float along, thread, around;
    const float GAP = .52;
    vec3 path(float t, float n) {
      float across = step(13., n);
      float lane = mod(n, 13.) - 6.;
      float s = mix(-7.5, 7.5, t);
      float loose = smoothstep(3.4, 7., abs(s));
      float side = mod(mod(n, 13.), 2.) * 2. - 1.;
      float lift = cos(3.14159 * s / GAP) * side * .178 * (1. - loose);
      lift *= across * 2. - 1.;
      float wave = sin(s * 1.1 + n * 1.7 + time * .7) * loose;
      float lay = lane * GAP * (1. + loose * .5) + wave * .3;
      vec3 p = across > .5 ? vec3(lay, lift, s) : vec3(s, lift, lay);
      p.y += .26 * sin(p.x * .75 + time * .55) + .2 * sin(p.z * .9 - time * .43 + p.x * .3);
      p.y += loose * (cos(s * .9 + n * 2.3 + time * .6) * .4 - .25);
      return p;
    }
    vec3 look(vec3 p) {
      float c = cos(turn.x), s = sin(turn.x);
      p = vec3(c * p.x + s * p.z, p.y, c * p.z - s * p.x);
      c = cos(turn.y); s = sin(turn.y);
      return vec3(p.x, c * p.y - s * p.z, s * p.y + c * p.z);
    }
    void main() {
      vec3 p = path(a.x, a.z);
      vec3 ahead = normalize(path(a.x + .002, a.z) - p);
      vec3 right = normalize(cross(ahead, vec3(0., 1., .01)));
      vec3 up = cross(right, ahead);
      vec3 out_ = right * cos(a.y) + up * sin(a.y);
      vec3 q = look(p + out_ * .165);
      normal = look(out_);
      eye = q; along = a.x; around = a.y; thread = a.z;
      float depth = 13. - q.z;
      gl_Position = vec4(q.xy * zoom * 2.6 + shift * depth, (depth - 13.) * .1 * depth, depth);
    }`
  const fragment = `
    precision highp float;
    uniform float time, grow;
    uniform vec2 size;
    uniform float tall, edge;
    varying vec3 normal, eye;
    varying float along, thread, around;
    float hash(float n) { return fract(sin(n * 91.7) * 4375.5); }
    void main() {
      float id = floor(thread + .5);
      float start = hash(id) * .45;
      float end = clamp((grow - start) / .55, 0., 1.);
      if (along > end) discard;
      float pick = hash(id + 3.);
      vec3 color = pick < .3 ? vec3(.09, .43, .33) : pick < .55 ? vec3(.17, .60, .45) : pick < .8 ? vec3(.93, .92, .84) : vec3(.70, .90, .42);
      vec3 n = normalize(normal);
      float ply = sin(around * 2. + along * 330.);
      n = normalize(n + vec3(ply * .16, ply * .1, 0.));
      vec3 light = normalize(vec3(-.45, .85, .6));
      float lit = max(dot(n, light), 0.);
      float shine = pow(max(dot(reflect(-light, n), vec3(0., 0., 1.)), 0.), 22.);
      color *= .3 + .85 * lit + .1 * ply;
      color += shine * .16;
      color *= smoothstep(-6.5, 1.5, eye.z) * .6 + .4;
      if (hash(id + 9.) > .45) {
        float d = along - fract(time * .1 + hash(id + 5.)) * 1.3 + .15;
        float tail = d < 0. ? exp(d * 26.) : exp(-d * 260.);
        color += vec3(.72, 1., .42) * tail * .95;
      }
      vec2 at = gl_FragCoord.xy / size;
      float fade = tall > .5 ? 1. - smoothstep(.42, .62, at.y) : smoothstep(edge, edge + .2, at.x);
      fade *= smoothstep(0., .06, along) * (1. - smoothstep(.94, 1., along));
      gl_FragColor = vec4(color * fade, fade);
    }`
  const program = gl.createProgram()
  for (const [kind, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const shader = gl.createShader(kind)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return console.warn(gl.getProgramInfoLog(program))
  gl.useProgram(program)

  // One thread at a time, because the indices have 16 bits.
  const points = []
  const faces = []
  for (let thread = 0; thread < THREADS; thread++)
    for (let i = 0; i <= LENGTH; i++) for (let j = 0; j <= ROUND; j++) points.push(i / LENGTH, (j / ROUND) * Math.PI * 2, thread)
  for (let i = 0; i < LENGTH; i++)
    for (let j = 0; j < ROUND; j++) {
      const at = i * (ROUND + 1) + j
      faces.push(at, at + 1, at + ROUND + 1, at + 1, at + ROUND + 2, at + ROUND + 1)
    }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW)
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(faces), gl.STATIC_DRAW)
  const place = gl.getAttribLocation(program, 'a')
  gl.enableVertexAttribArray(place)
  gl.enable(gl.DEPTH_TEST)
  const uniform = Object.fromEntries(['time', 'grow', 'turn', 'shift', 'zoom', 'size', 'tall', 'edge'].map(name => [name, gl.getUniformLocation(program, name)]))

  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const button = canvas.parentElement.querySelector('.pause')
  const text = canvas.parentElement.querySelector('.lead')
  const goal = [0, 0]
  const lean = [0, 0]
  let time = still.matches ? 6 : 0
  let paused = still.matches
  let seen = false
  let frame = 0
  let last = 0
  let quality = 1
  let slow = 0

  function draw() {
    const { clientWidth: width, clientHeight: height } = canvas
    if (!width) return
    const ratio = Math.min(devicePixelRatio, 2) * quality
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(height * ratio)
    }
    const tall = width < 700
    const scale = tall ? (width / height) * 0.95 : 1.06
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.uniform1f(uniform.time, time)
    gl.uniform1f(uniform.grow, Math.min(1, time / 3.2))
    gl.uniform2f(uniform.turn, 0.62 + Math.sin(time * 0.12) * 0.12 + lean[0] * 0.22, 0.98 + lean[1] * 0.14)
    gl.uniform2f(uniform.shift, tall ? 0 : width < 860 ? 0.62 : 0.48, tall ? -0.55 : 0)
    gl.uniform2f(uniform.zoom, (scale * height) / width, scale)
    gl.uniform2f(uniform.size, canvas.width, canvas.height)
    gl.uniform1f(uniform.tall, tall ? 1 : 0)
    gl.uniform1f(uniform.edge, (text.offsetLeft + text.offsetWidth + text.parentElement.offsetLeft) / width)
    for (let thread = 0; thread < THREADS; thread++) {
      gl.vertexAttribPointer(place, 3, gl.FLOAT, false, 0, thread * (LENGTH + 1) * (ROUND + 1) * 12)
      gl.drawElements(gl.TRIANGLES, faces.length, gl.UNSIGNED_SHORT, 0)
    }
  }
  function tick(now) {
    const passed = now - last
    time += Math.min(0.1, passed / 1000)
    // Without a graphics card: fewer pixels first, and then a still picture.
    slow = Math.max(0, slow + (passed > 45 ? 1 : -1))
    if (slow > 25) {
      slow = 0
      if (quality === 1) quality = 0.5
      else {
        time = Math.max(time, 6)
        quality = 1
        paused = true
        return update()
      }
    }
    last = now
    for (const axis of [0, 1]) lean[axis] += (goal[axis] - lean[axis]) * 0.05
    draw()
    frame = requestAnimationFrame(tick)
  }
  function update() {
    cancelAnimationFrame(frame)
    button.classList.toggle('paused', paused)
    button.setAttribute('aria-label', paused ? 'Play the animation' : 'Pause the animation')
    if (!seen) return
    if (paused) return draw()
    last = performance.now()
    frame = requestAnimationFrame(tick)
  }
  button.hidden = false
  button.addEventListener('click', () => {
    paused = !paused
    update()
  })
  still.addEventListener('change', () => {
    paused = still.matches
    if (paused) time = Math.max(time, 6)
    update()
  })
  canvas.parentElement.addEventListener('pointermove', event => {
    const box = canvas.getBoundingClientRect()
    goal[0] = ((event.clientX - box.left) / box.width) * 2 - 1
    goal[1] = ((event.clientY - box.top) / box.height) * 2 - 1
  })
  canvas.parentElement.addEventListener('pointerleave', () => goal.fill(0))
  canvas.addEventListener('webglcontextlost', () => {
    cancelAnimationFrame(frame)
    canvas.hidden = true
    button.hidden = true
  })
  new IntersectionObserver(entries => {
    seen = entries.at(-1).isIntersecting
    update()
  }).observe(canvas)
  new ResizeObserver(() => seen && draw()).observe(canvas)
}
for (const canvas of document.querySelectorAll('.hero canvas')) weave(canvas)
