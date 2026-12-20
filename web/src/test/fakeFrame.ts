// 「偽の枠」の道具：会話の枠（.ws-messages。column-reverse・一番下が scrollTop = 0・上へ行くほど負）を、
// jsdom の上でまねる。jsdom は位置を計らない（clientHeight・getBoundingClientRect などが全部 0）ので、
// 行の高さの並びから、本物のブラウザーと同じ答えを返すようにする。
//
// 使うテスト：lib/scrollFrame.test.ts・messages/keepView.test.ts・keepView.pane.test.tsx と、この道具の確かめ test/fakeFrame.test.ts。
//
// 答えの決め方（本物のブラウザーに合わせた、いちばん単純な形）：
//   - 中身の高さ：要素は上から下へ積む。葉（子のない要素）の高さは data-h（なければ枠の defaultLeaf）。
//     子のある要素の高さは、子の高さの和（＋ data-pad）。display:none（style か hidden）は 0・position が absolute/fixed の要素は流れに入れない。
//   - scrollHeight ＝ max(clientHeight, 中身の高さの和)。scrollTop の範囲は [-(scrollHeight − clientHeight), 0]（一番下が 0）。
//   - 枠の見えている窓の上の端は、中身の座標で viewTop ＝ scrollHeight − clientHeight ＋ scrollTop。
//     要素の getBoundingClientRect().top ＝ frameTop ＋（要素の中身の座標 − viewTop）。
//   - 枠が隠れている（hide）間は clientHeight 0・scrollTop 0・getClientRects 空。出る（show）ときも scrollTop は 0 のまま（F81・probe の形）。
//   - scroll の出来事は、本物と同じく「scrollTop が最後に出来事を出した時の値からちがえば 1 回だけ」（flushScroll）。自動では出さない。
//   - 中身が縮んで範囲の外に出た scrollTop は、読んだ時に範囲の中へ寄せる（クランプ）。クランプの scroll の出来事も flushScroll で出る。
//
// 数え方：writes は、アプリが scrollTop に書いた値（頼まれた値。範囲の外でもそのまま）の記録。scrollIntoView の呼び出しは intoView。

export type RowSpec = number | { parts: number[] }

type State = {
  frame: HTMLElement
  clientHeight: number
  hidden: boolean
  top: number // 本当の scrollTop（0 か負）
  frameTop: number // 枠の上の端の、画面での位置
  defaultLeaf: number
  lastEventTop: number
  // Firefox の整数の丸めをまねる（scrollTop に書いた値を整数にする）。
  intScroll: boolean
  writes: number[]
  intoView: { el: Element; arg: unknown }[]
}

const registry = new Map<Element, State>()
let installed: (() => void) | null = null

// ---- 要素の置き場所の計算 ----

function isNone(el: Element): boolean {
  return (el as HTMLElement).hidden === true || (el as HTMLElement).style?.display === 'none'
}

function isOutOfFlow(el: Element): boolean {
  const position = (el as HTMLElement).style?.position
  return position === 'absolute' || position === 'fixed'
}

function flowHeight(el: Element, st: State): number {
  if (isNone(el)) {
    return 0
  }
  // 流れに入る子だけ数える（浮かぶ子しかない要素は、葉として自分の高さをもつ）。
  const kids = Array.from(el.children).filter((k) => !isOutOfFlow(k))
  const pad = Number((el as HTMLElement).dataset?.pad ?? 0)
  if (kids.length === 0) {
    const own = (el as HTMLElement).dataset?.h
    return pad + (own !== undefined ? Number(own) : st.defaultLeaf)
  }
  // data-flow="row"：子を横に並べる（高さは一番高い子。アバターと本文が並ぶ形）。
  const sideBySide = (el as HTMLElement).dataset?.flow === 'row'
  let sum = pad
  let tallest = 0
  for (const kid of kids) {
    if (!isOutOfFlow(kid)) {
      const h = flowHeight(kid, st)
      sum += h
      tallest = Math.max(tallest, h)
    }
  }
  return sideBySide ? pad + tallest : sum
}

function contentHeight(st: State): number {
  let sum = 0
  for (const kid of Array.from(st.frame.children)) {
    if (!isOutOfFlow(kid)) {
      sum += flowHeight(kid, st)
    }
  }
  return sum
}

function scrollHeightOf(st: State): number {
  return Math.max(st.clientHeight, contentHeight(st))
}

function minTop(st: State): number {
  return 0 - Math.max(0, scrollHeightOf(st) - st.clientHeight) || 0
}

function clampTop(st: State, value: number): number {
  return Math.min(0, Math.max(minTop(st), value)) || 0
}

// 中身が縮んだあと、読んだ時に範囲の中へ寄せる（本物のブラウザーは、配置のたびに寄せる）。
function currentTop(st: State): number {
  if (st.hidden) {
    return 0
  }
  st.top = clampTop(st, st.top)
  return st.top
}

function viewTopOf(st: State): number {
  return scrollHeightOf(st) - st.clientHeight + currentTop(st)
}

// 要素の上の端の、中身の座標（枠の中身の最初が 0）。
function yOf(el: Element, st: State): number {
  let y = 0
  let cur: Element = el
  while (cur !== st.frame) {
    const parent = cur.parentElement
    if (parent === null) {
      return y
    }
    y += Number(parent.dataset?.pad ?? 0)
    // 前の兄弟（流れに入るもの）の高さを足す（横に並べる親では足さない）。
    const siblings = parent.dataset?.flow === 'row' ? [] : Array.from(parent.children)
    for (const sib of siblings) {
      if (sib === cur) {
        break
      }
      if (!isOutOfFlow(sib)) {
        y += flowHeight(sib, st)
      }
    }
    cur = parent
  }
  return y
}

// 画面のテスト用：class に ws-messages をもつ要素を、出てきた時に自動で枠として登録する（最初から偽の配置で動かすため）。
// ない（null）ときは、createFakeFrame で登録したものだけ。
export type AutoFrameOptions = { clientHeight?: number; frameTop?: number; defaultLeaf?: number; hidden?: boolean; fromBottom?: number }
let autoFrame: AutoFrameOptions | null = null

export function setAutoFrame(opts: AutoFrameOptions | null): void {
  autoFrame = opts
}

function stateOf(el: Element): { st: State; self: boolean } | null {
  let cur: Element | null = el
  while (cur !== null) {
    let st = registry.get(cur)
    if (st === undefined && autoFrame !== null && cur.classList?.contains('ws-messages')) {
      st = {
        frame: cur as HTMLElement,
        clientHeight: autoFrame.clientHeight ?? 500,
        hidden: autoFrame.hidden ?? false,
        top: -(autoFrame.fromBottom ?? 0),
        frameTop: autoFrame.frameTop ?? 100,
        defaultLeaf: autoFrame.defaultLeaf ?? 30,
        lastEventTop: -(autoFrame.fromBottom ?? 0),
        intScroll: false,
        writes: [],
        intoView: [],
      }
      registry.set(cur, st)
    }
    if (st !== undefined) {
      return { st, self: cur === el }
    }
    cur = cur.parentElement
  }
  return null
}

// 要素から枠まで、display:none の祖先がなく、枠も隠れていないか。
function shownChain(el: Element, st: State): boolean {
  if (st.hidden || !el.isConnected) {
    return false
  }
  let cur: Element | null = el
  while (cur !== null && cur !== st.frame) {
    if (isNone(cur)) {
      return false
    }
    cur = cur.parentElement
  }
  return true
}

function rectOf(el: Element, st: State): DOMRect {
  if (el === st.frame) {
    const top = st.hidden ? 0 : st.frameTop
    const h = st.hidden ? 0 : st.clientHeight
    return makeRect(top, h)
  }
  if (!shownChain(el, st)) {
    return makeRect(0, 0)
  }
  const h = flowHeight(el, st)
  const top = st.frameTop + (yOf(el, st) - viewTopOf(st))
  return makeRect(top, h)
}

function makeRect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: height === 0 ? 0 : 300,
    width: height === 0 ? 0 : 300,
    height,
    toJSON() {
      return this
    },
  } as DOMRect
}

// ---- scrollIntoView のまね ----

function intoView(el: Element, st: State, arg: unknown): void {
  st.intoView.push({ el, arg })
  if (st.hidden) {
    return
  }
  const block = typeof arg === 'object' && arg !== null ? ((arg as { block?: string }).block ?? 'start') : 'start'
  const rect = rectOf(el, st)
  const frameTop = st.frameTop
  const frameBottom = st.frameTop + st.clientHeight
  let delta = 0 // 要素を画面で動かしたい量（正＝下へ）
  if (block === 'center') {
    delta = frameTop + st.clientHeight / 2 - (rect.top + rect.height / 2)
  } else if (block === 'nearest') {
    if (rect.top < frameTop) {
      delta = frameTop - rect.top
    } else if (rect.bottom > frameBottom) {
      delta = frameBottom - rect.bottom
    }
  } else if (block === 'end') {
    delta = frameBottom - rect.bottom
  } else {
    delta = frameTop - rect.top
  }
  // 要素を下へ動かす＝窓が中身の上へ行く＝scrollTop が負へ（viewTop が小さくなる）。
  writeTop(st, currentTop(st) - delta)
}

function writeTop(st: State, value: number): void {
  const v = st.intScroll ? Math.round(value) : value
  st.writes.push(v)
  if (st.hidden) {
    return
  }
  st.top = clampTop(st, v)
}

// ---- 道具の差しこみ ----

function descriptorOf(name: string): PropertyDescriptor | undefined {
  return Object.getOwnPropertyDescriptor(Element.prototype, name)
}

// jsdom の Element に、登録した枠のときだけ本物のような答えを返すようにする。何回呼んでも 1 回だけ差す。
// 返す関数で元に戻す（テストの afterEach で呼ぶ）。
export function installFakeLayout(): () => void {
  if (installed !== null) {
    return installed
  }
  const proto = Element.prototype as unknown as Record<string, unknown>
  const saved = {
    scrollTop: descriptorOf('scrollTop'),
    clientHeight: descriptorOf('clientHeight'),
    scrollHeight: descriptorOf('scrollHeight'),
    getBoundingClientRect: proto.getBoundingClientRect,
    getClientRects: proto.getClientRects,
    scrollIntoView: proto.scrollIntoView,
  }
  const original = (name: 'scrollTop' | 'clientHeight' | 'scrollHeight', self: Element): unknown => saved[name]?.get?.call(self)

  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      const hit = stateOf(this)
      return hit !== null && hit.self ? currentTop(hit.st) : original('scrollTop', this)
    },
    set(this: Element, value: number) {
      const hit = stateOf(this)
      if (hit !== null && hit.self) {
        writeTop(hit.st, value)
      } else {
        saved.scrollTop?.set?.call(this, value)
      }
    },
  })
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      const hit = stateOf(this)
      return hit !== null && hit.self ? (hit.st.hidden ? 0 : hit.st.clientHeight) : original('clientHeight', this)
    },
  })
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      const hit = stateOf(this)
      return hit !== null && hit.self ? (hit.st.hidden ? 0 : scrollHeightOf(hit.st)) : original('scrollHeight', this)
    },
  })
  proto.getBoundingClientRect = function (this: Element) {
    const hit = stateOf(this)
    return hit !== null ? rectOf(this, hit.st) : (saved.getBoundingClientRect as () => DOMRect).call(this)
  }
  proto.getClientRects = function (this: Element) {
    const hit = stateOf(this)
    if (hit === null) {
      return (saved.getClientRects as () => DOMRectList).call(this)
    }
    const st = hit.st
    if (this === st.frame ? st.hidden : !shownChain(this, st)) {
      return [] as unknown as DOMRectList
    }
    return [rectOf(this, st)] as unknown as DOMRectList
  }
  proto.scrollIntoView = function (this: Element, arg?: unknown) {
    const hit = stateOf(this)
    if (hit !== null && !hit.self) {
      intoView(this, hit.st, arg)
    } else if (typeof saved.scrollIntoView === 'function') {
      ;(saved.scrollIntoView as (a?: unknown) => void).call(this, arg)
    }
  }

  installed = () => {
    for (const name of ['scrollTop', 'clientHeight', 'scrollHeight'] as const) {
      const d = saved[name]
      if (d !== undefined) {
        Object.defineProperty(Element.prototype, name, d)
      } else {
        Reflect.deleteProperty(Element.prototype, name)
      }
    }
    proto.getBoundingClientRect = saved.getBoundingClientRect
    proto.getClientRects = saved.getClientRects
    if (saved.scrollIntoView === undefined) {
      Reflect.deleteProperty(proto, 'scrollIntoView')
    } else {
      proto.scrollIntoView = saved.scrollIntoView
    }
    registry.clear()
    autoFrame = null
    installed = null
  }
  return installed
}

// ---- 偽の枠 ----

export type FakeFrame = {
  frame: HTMLElement
  body: HTMLElement
  rows: Map<number, HTMLElement>
  // 行を足す。where：'bottom'＝一番下（新しい分）・'top'＝一番上（古い分）。spec が数なら 1 つの高さ、parts なら中の部品の高さの並び。
  addRow(id: number, spec: RowSpec, where?: 'bottom' | 'top'): HTMLElement
  rowEl(id: number): HTMLElement | null
  // 行・部品の高さを変える（葉の data-h を書き換える。子のある要素は、最初の葉を変えて合計を合わせる）。
  setHeight(el: HTMLElement, h: number): void
  removeEl(el: HTMLElement): void
  hideEl(el: HTMLElement, hidden: boolean): void
  setClientHeight(h: number): void
  // 枠そのものが隠れる（.ws-main[hidden]＝display:none）。scrollTop は 0 になり、出るときも 0 のまま。
  hide(): void
  show(): void
  isHidden(): boolean
  // 人が動かした位置を直接置く（本物の scrollTop。書き込みの記録 writes には入らない。scroll の出来事は flushScroll で出す）。
  userScrollTo(fromBottom: number): void
  // 一番下から何 px か（max(0, −scrollTop)）。
  fromBottom(): number
  // 一番上から何 px か（scrollHeight − clientHeight + scrollTop）。
  fromTop(): number
  scrollHeight(): number
  // 本物のブラウザーの「scrollTop が前の出来事からちがえば、scroll の出来事を 1 つ出す」。出したら true。
  flushScroll(): boolean
  // 中身が縮んで scrollTop が範囲の外へ出たものを、範囲の中へ寄せる（クランプ）。変わったら true。scroll の出来事は flushScroll で。
  clamp(): boolean
  // 枠の上の端から、要素の上の端までの距離（画面での差。見ている物がどこにあるかを測る）。
  topOf(el: Element): number
  // アプリが scrollTop に書いた値の記録と、scrollIntoView の記録。
  writes: number[]
  intoView: { el: Element; arg: unknown }[]
  clearRecords(): void
  // 道具の設定を変える。
  setIntScroll(on: boolean): void
  // 偽の枠の登録を外す。
  destroy(): void
}

export type FakeFrameOptions = {
  clientHeight?: number
  frameTop?: number
  defaultLeaf?: number
  // 行（上から順）。id と高さ。
  rows?: { id: number; spec: RowSpec }[]
  // 既存の要素を枠にする（MessagePane の画面のテスト用）。ないときは新しく作って document.body に付ける。
  adopt?: HTMLElement
  intScroll?: boolean
}

// 一定の高さの行 count 本（id は 1〜count）。
export function uniformRows(count: number, h = 100): { id: number; spec: RowSpec }[] {
  return Array.from({ length: count }, (_, i) => ({ id: i + 1, spec: h }))
}

export function createFakeFrame(opts: FakeFrameOptions = {}): FakeFrame {
  installFakeLayout()
  const adopted = opts.adopt !== undefined
  const frame = opts.adopt ?? document.createElement('div')
  if (!adopted) {
    frame.className = 'ws-messages'
    document.body.appendChild(frame)
  }
  let body = frame.querySelector<HTMLElement>('.msg-scroll-body')
  if (body === null) {
    if (adopted) {
      // 画面のテスト：中身の箱がまだない作りでも、アプリの要素を増やさず、枠そのものを箱として扱う。
      body = frame
    } else {
      body = document.createElement('div')
      body.className = 'msg-scroll-body'
      frame.appendChild(body)
    }
  }
  // 自動で登録した枠を取りこむときは、そのときまでの位置・記録を引きつぐ（画面のテスト）。
  const prior = adopted ? registry.get(frame) : undefined
  const st: State = prior ?? {
    frame,
    clientHeight: opts.clientHeight ?? 500,
    hidden: false,
    top: 0,
    frameTop: opts.frameTop ?? 100,
    defaultLeaf: opts.defaultLeaf ?? 30,
    lastEventTop: 0,
    intScroll: opts.intScroll ?? false,
    writes: [],
    intoView: [],
  }
  registry.set(frame, st)
  const rows = new Map<number, HTMLElement>()
  const bodyEl = body

  const make = (id: number, spec: RowSpec): HTMLElement => {
    const row = document.createElement('div')
    row.dataset.msgId = String(id)
    if (typeof spec === 'number') {
      row.dataset.h = String(spec)
    } else {
      for (const h of spec.parts) {
        const part = document.createElement('p')
        part.dataset.h = String(h)
        row.appendChild(part)
      }
    }
    return row
  }

  const fake: FakeFrame = {
    frame,
    body: bodyEl,
    rows,
    addRow(id, spec, where = 'bottom') {
      const row = make(id, spec)
      if (where === 'top') {
        bodyEl.insertBefore(row, bodyEl.firstChild)
      } else {
        bodyEl.appendChild(row)
      }
      rows.set(id, row)
      return row
    },
    rowEl: (id) => rows.get(id) ?? null,
    setHeight(el, h) {
      let leaf: HTMLElement = el
      while (leaf.children.length > 0) {
        leaf = leaf.children[0] as HTMLElement
      }
      // 子のある要素は、最初の葉で差を吸う。
      const before = flowHeight(el, st)
      const own = flowHeight(leaf, st)
      leaf.dataset.h = String(Math.max(0, own + (h - before)))
    },
    removeEl(el) {
      el.remove()
      for (const [id, row] of rows) {
        if (row === el) {
          rows.delete(id)
        }
      }
    },
    hideEl(el, hidden) {
      el.style.display = hidden ? 'none' : ''
    },
    setClientHeight(h) {
      st.clientHeight = h
    },
    hide() {
      st.hidden = true
      st.top = 0
      // 本物のブラウザーの scroll の出来事は「前の位置から変わったか」で出る。隠れて 0 になった位置が、次の比べる元になる
      // （隠れる前に出した値のままだと、出たあとにアプリが元の位置へ書いた分の出来事が出ない）。
      st.lastEventTop = 0
    },
    show() {
      st.hidden = false
      st.top = 0
    },
    isHidden: () => st.hidden,
    userScrollTo(fromBottom) {
      st.top = clampTop(st, -fromBottom)
    },
    fromBottom: () => Math.max(0, -currentTop(st)),
    fromTop: () => scrollHeightOf(st) - st.clientHeight + currentTop(st),
    scrollHeight: () => scrollHeightOf(st),
    flushScroll() {
      const now = currentTop(st)
      if (now === st.lastEventTop) {
        return false
      }
      st.lastEventTop = now
      frame.dispatchEvent(new Event('scroll'))
      return true
    },
    clamp() {
      const before = st.top
      st.top = clampTop(st, st.top)
      return before !== st.top
    },
    topOf: (el) => rectOf(el, st).top - rectOf(frame, st).top,
    writes: st.writes,
    intoView: st.intoView,
    clearRecords() {
      st.writes.length = 0
      st.intoView.length = 0
    },
    setIntScroll(on) {
      st.intScroll = on
    },
    destroy() {
      registry.delete(frame)
    },
  }
  for (const r of opts.rows ?? []) {
    fake.addRow(r.id, r.spec)
  }
  return fake
}

// ---- 偽の時計とタイマー（keepView の now・setTimer・clearTimer に渡す） ----

export type FakeClock = {
  now: () => number
  setTimer: (fn: () => void, ms: number) => number
  clearTimer: (id: number) => void
  // 時間を進め、期限が来たタイマーを、期限の時刻で順に鳴らす。
  advance(ms: number): void
  // 時間を一気に進めてから、期限の過ぎたタイマーをまとめて鳴らす（背景のタブで遅れて鳴る形）。
  advanceLate(ms: number): void
  // 時間を進めずに、いちばん早く鳴る予定のタイマーを今鳴らす（早く鳴った形）。鳴らしたら true。
  fireEarly(): boolean
  // 時間だけ進める（タイマーは鳴らさない）。
  tick(ms: number): void
  pending(): { id: number; due: number; ms: number }[]
  // いま置かれているタイマーの数。
  count(): number
  // 置かれた記録（ms の並び）。
  armed: number[]
}

export function createFakeClock(start = 10_000): FakeClock {
  let time = start
  let nextId = 1
  const timers = new Map<number, { fn: () => void; due: number; ms: number }>()
  const armed: number[] = []
  const soonest = (limit: number): [number, { fn: () => void; due: number; ms: number }] | null => {
    let best: [number, { fn: () => void; due: number; ms: number }] | null = null
    for (const entry of timers) {
      if (entry[1].due <= limit && (best === null || entry[1].due < best[1].due)) {
        best = entry
      }
    }
    return best
  }
  return {
    now: () => time,
    setTimer(fn, ms) {
      const id = nextId++
      timers.set(id, { fn, due: time + ms, ms })
      armed.push(ms)
      return id
    },
    clearTimer(id) {
      timers.delete(id)
    },
    advance(ms) {
      const end = time + ms
      for (;;) {
        const hit = soonest(end)
        if (hit === null) {
          break
        }
        time = Math.max(time, hit[1].due)
        timers.delete(hit[0])
        hit[1].fn()
      }
      time = end
    },
    advanceLate(ms) {
      time += ms
      for (;;) {
        const hit = soonest(time)
        if (hit === null) {
          break
        }
        timers.delete(hit[0])
        hit[1].fn()
      }
    },
    fireEarly() {
      const hit = soonest(Number.POSITIVE_INFINITY)
      if (hit === null) {
        return false
      }
      timers.delete(hit[0])
      hit[1].fn()
      return true
    },
    tick(ms) {
      time += ms
    },
    pending: () => Array.from(timers, ([id, t]) => ({ id, due: t.due, ms: t.ms })),
    count: () => timers.size,
    armed,
  }
}
