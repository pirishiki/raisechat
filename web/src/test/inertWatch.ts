// 後ろを暗くした窓（aria-modal）の後ろを止める決まり（U-05 ⑥・Q-336）を、テストの間ずっと見張る道具。
//
// テストの環境（jsdom）は inert を扱わない（inert の中も押せる・focus() できる）。そのままだと、
// 本物のブラウザーでは効かない誤り（窓がまだある間に後ろのボタンへ focus() する、など）を、テストが見つけられない。
// そこで、次の 3 つを全部のテストに入れる（test/setup.ts から呼ぶ）。
//   ① 本物と同じく、inert の中の要素は focus() しても何も起きず、押しても届かない。ただし focus() しようとしたことは記録して、
//      テストを落とす（本物のブラウザーでは、フォーカスが置けずに迷子になる誤りなので）。
//   ② 画面が変わるたびに、開いている窓の後ろに、読める文字・押せるものが inert の外に残っていないかを見る
//      （窓を開いたまま幅が変わる・後ろに新しいものが足される、なども、どのテストの途中でも見る）。
//   ③ 窓がないのに inert が残っていないか・フォーカスが inert の中に残っていないかも、画面が変わるたびに見る
//      （どの閉じ方・画面ごと消えた場合も、閉じたあとに後ろが黙って押せない、を見つける）。

// 窓の外で、inert の外に残った「読める文字」と「押せるもの・名前を読み上げるもの」を返す（空なら、後ろは全部止まっている）。
// root：見る範囲（ふだんは document.body。道具自身のテストでは、画面に付けていない入れ物）。
export function reachableOutside(dialog: HTMLElement, root: HTMLElement = document.body): string[] {
  const found: string[] = []
  // 窓そのものや、窓へ続く道（窓を中に含む入れ物）が inert だと、窓の中まで押せなくなる（押しても何も起きない）。
  if (dialog.closest('[inert]') !== null) {
    found.push('窓そのもの・窓へ続く道が inert（窓の中が押せない）')
  }
  const outside = (node: Node) => !dialog.contains(node) && (node.parentElement?.closest('[inert]') ?? null) === null
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent?.trim() ?? ''
    if (text !== '' && outside(node) && node.parentElement?.closest('script, style') == null) {
      found.push(`文字「${text.slice(0, 20)}」`)
    }
  }
  // 押せるもの・読み上げで名前や中身を読むもの（文字のない画像・名前だけの部品・役の付いた部品・あとで文字が入る知らせの枠も）。
  // aria-hidden の中も拾う：読み上げでは読まれなくても、押せば届くため（厳しめに見る）。
  const reachable = [
    'button',
    'a[href]',
    'input',
    'textarea',
    'select',
    'option',
    'label',
    'summary',
    'iframe',
    'video[controls]',
    'audio[controls]',
    'canvas',
    'svg',
    '[contenteditable]',
    '[tabindex]',
    '[role]',
    '[aria-label]',
    '[aria-labelledby]',
    '[aria-live]',
    'img[alt]',
  ].join(', ')
  for (const el of root.querySelectorAll<Element>(reachable)) {
    if (dialog.contains(el) || el.closest('[inert]') !== null) {
      continue
    }
    if (el.contains(dialog)) {
      // 窓へ続く道の入れ物は inert にできない。Tab で止まる（tabindex が 0 以上）ものだけを漏れとする
      // （tabindex -1 はプログラムからだけ置ける所で、窓の暗い幕が前にあるので、押しても届かない）。
      // 役・名前の付いた入れ物（main・region など）は、窓を中に含むので、読み上げは窓の中だけを読む。
      if (el instanceof HTMLElement && el.tabIndex >= 0 && el.hasAttribute('tabindex')) {
        found.push(`窓へ続く道の Tab で止まるもの <${el.tagName.toLowerCase()}>`)
      }
      continue
    }
    found.push(`押せるもの <${el.tagName.toLowerCase()}> ${el.getAttribute('aria-label') ?? el.getAttribute('alt') ?? el.textContent?.trim().slice(0, 20) ?? ''}`)
  }
  return found
}

// 窓を閉じたあと、inert が 1 つも残っていないか（閉じたのに後ろが押せない、を防ぐ）。
export function inertLeft(): number {
  return document.querySelectorAll('[inert]').length
}

// ---- テストの間ずっと見張る（test/setup.ts から使う） ----

let problems: string[] = []
// わざと決まりを外すテストの理由（allowInertBreak）。あれば、そのテストでは記録を落とす理由にしない。
let allowedReason: string | null = null
// 窓が画面に出た順の番号（一番あとに出た窓＝いちばん上の窓を見分ける）。
// 画面の変化の知らせ（足された要素・aria-modal の付け直し）が届いた順に付ける（画面の上での並び順ではない）。
const shownOrder = new WeakMap<Element, number>()
let shownCount = 0

function markShown(el: Element): void {
  shownCount += 1
  shownOrder.set(el, shownCount)
}

// 知らせを届いた順に読み、足された窓に番号を付ける。aria-modal が外れた・true でなくなった窓は、番号を消す
// （同じ要素に付け直したら、番号がないので、次に見たときに新しい番号＝いちばん上になる。下の checkNow）。
function recordShown(records: MutationRecord[]): void {
  for (const record of records) {
    if (record.type === 'attributes' && record.attributeName === 'aria-modal' && record.target instanceof Element) {
      if (record.target.getAttribute('aria-modal') !== 'true') {
        shownOrder.delete(record.target)
      }
      continue
    }
    for (const node of record.addedNodes) {
      if (!(node instanceof Element)) {
        continue
      }
      const dialogs = [...(node.matches('[aria-modal="true"]') ? [node] : []), ...node.querySelectorAll('[aria-modal="true"]')]
      for (const dialog of dialogs) {
        markShown(dialog)
      }
    }
  }
}

function note(problem: string): void {
  if (!problems.includes(problem)) {
    problems.push(problem)
  }
}

// いまの画面が決まりどおりかを見る（②③）。
function checkNow(): void {
  const open = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].filter((d) => d.closest('[inert]') === null)
  const active = document.activeElement
  if (active !== null && active !== document.body && active.closest('[inert]') !== null) {
    // 本物のブラウザーは、inert になった所からフォーカスを外して body に落とす（迷子）。
    note(`フォーカスが inert の中に残った：<${active.tagName.toLowerCase()}> ${active.getAttribute('aria-label') ?? active.textContent?.trim().slice(0, 20) ?? ''}`)
  }
  // いちばん上の窓（一番あとに出た窓）は、inert であってはいけない（中が押せない）。
  // 下の窓が inert なのは正しい（上の窓の後ろ）。窓が 2 つあると「窓がないのに inert」では見つからないので、別に見る。
  let top: HTMLElement | null = null
  for (const dialog of document.querySelectorAll<HTMLElement>('[aria-modal="true"]')) {
    // 見張りを始める前からあった窓（知らせが来ていない）は、いま見つけた順に付ける。
    if (!shownOrder.has(dialog)) {
      markShown(dialog)
    }
    if (top === null || (shownOrder.get(dialog) ?? 0) > (shownOrder.get(top) ?? 0)) {
      top = dialog
    }
  }
  if (top !== null && top.closest('[inert]') !== null) {
    note('いちばん上の窓（一番あとに出た窓）が inert（窓の中が押せない）')
  }
  if (open.length === 0) {
    if (document.querySelector('[inert]') !== null) {
      note('後ろを暗くした窓がないのに、inert が残った（閉じたのに後ろが押せない）')
    }
    return
  }
  for (const dialog of open) {
    const labelledBy = dialog.getAttribute('aria-labelledby')
    const name = dialog.getAttribute('aria-label') ?? (labelledBy === null ? null : document.getElementById(labelledBy)?.textContent?.trim()) ?? ''
    for (const leak of reachableOutside(dialog)) {
      note(`窓「${name}」の後ろに届く：${leak}`)
    }
  }
}

// 画面が変わったら、見る。useInertOutside 自身の見張り（あとから足された要素を inert にする）の知らせが、
// 同じ回に先に動くよう、1 つあとに回してから見る。
const watcher = typeof MutationObserver === 'undefined' ? null : new MutationObserver((records) => {
        recordShown(records)
        queueMicrotask(checkNow)
      })

const plainFocus = HTMLElement.prototype.focus
const plainSvgFocus = SVGElement.prototype.focus
// 本物のブラウザーで、inert の中の要素に届かない出来事（押す・乗せる・指で触る・転がす・引きずる・打つ・貼る）。
// 打つ・貼るは、ふつうはフォーカスが置けないので届かない（fireEvent で直接送ったときも、本物と同じく届かない形にする）。
// 本物のブラウザーで確かめていないこと：すでにマウスが乗っていた要素が inert になったとき、離れる出来事（mouseleave など）が
// 届くか。いまの画面に、離れる出来事で動く処理はない（ホバーの見た目は CSS だけ）。足すときは、本物のブラウザー（Playwright）で確かめる。
const BLOCKED_EVENTS = [
  'click',
  'dblclick',
  'auxclick',
  'contextmenu',
  'mousedown',
  'mouseup',
  'mouseover',
  'mouseout',
  'mouseenter',
  'mouseleave',
  'mousemove',
  'pointerdown',
  'pointerup',
  'pointerover',
  'pointerout',
  'pointerenter',
  'pointerleave',
  'pointermove',
  'touchstart',
  'touchend',
  'touchmove',
  'wheel',
  'dragstart',
  'drop',
  'drag',
  'dragenter',
  'dragover',
  'dragleave',
  'dragend',
  'touchcancel',
  'pointercancel',
  'change',
  'submit',
  'select',
  'selectstart',
  'cut',
  'copy',
  'compositionstart',
  'compositionupdate',
  'compositionend',
  'keydown',
  'keyup',
  'keypress',
  'beforeinput',
  'input',
  'paste',
]

function blockInsideInert(event: Event): void {
  const target = event.target
  if (target instanceof Element && target.closest('[inert]') !== null) {
    event.stopImmediatePropagation()
    event.preventDefault()
  }
}

// ①：inert の中への focus() は何もしない（本物と同じ）。しようとしたことは記録する。
function focusUnlessInert(this: HTMLElement | SVGElement, plain: (options?: FocusOptions) => void, options?: FocusOptions): void {
  if (this.closest('[inert]') !== null) {
    note(`inert の中へ focus() した（本物のブラウザーでは効かない）：<${this.tagName.toLowerCase()}> ${this.getAttribute('aria-label') ?? this.textContent?.trim().slice(0, 20) ?? ''}`)
    return
  }
  // 隠れた列（hidden）の中の物にも、本物のブラウザーではフォーカスを置けない（何も起きない）。jsdom は置いてしまうので合わせる
  // （隠れた列のボタンへ戻して、フォーカスが迷子になる誤りを見つけるため。Q-604）。
  if (this.closest('[hidden]') !== null) {
    return
  }
  plain.call(this, options)
}

export function installInertRules(): void {
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions) {
    focusUnlessInert.call(this, plainFocus, options)
  }
  SVGElement.prototype.focus = function focus(this: SVGElement, options?: FocusOptions) {
    focusUnlessInert.call(this, plainSvgFocus, options)
  }
  for (const type of BLOCKED_EVENTS) {
    window.addEventListener(type, blockInsideInert, true)
  }
}

// わざと決まりを外すテスト（本物のブラウザーで、決まりを破って正しい場面）で、理由を書いて呼ぶ。そのテストだけ、記録で落とさない。
// 呼んだ所は、全部 test/inertBreaks.ts の表に、理由つきで載せる（rules.test.ts が数えて確かめる）。
export function allowInertBreak(reason: string): void {
  if (reason.trim() === '') {
    throw new Error('allowInertBreak には、見張りを外す理由を書いてください')
  }
  allowedReason = reason
}

export function startInertWatch(): void {
  problems = []
  allowedReason = null
  watcher?.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['inert', 'aria-modal', 'role', 'aria-label', 'aria-labelledby', 'aria-live', 'tabindex', 'contenteditable', 'href', 'alt', 'controls'] })
}

// テストの終わりに、最後の画面も見てから、見張りを止める。決まりを破ったことがあれば、その一覧を返す（なければ null）。
export function finishInertWatch(): string | null {
  checkNow()
  watcher?.disconnect()
  const found = problems
  problems = []
  const allowed = allowedReason
  allowedReason = null
  return found.length === 0 || allowed !== null ? null : found.join('\n')
}
