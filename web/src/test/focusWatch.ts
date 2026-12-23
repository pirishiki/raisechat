// フォーカスの迷子の見張り（画面設計書「2. 見た目の決まり」の「フォーカスの迷子を、機械で見張る」②・Q-71）。
//
// 迷子とは：フォーカス（キーボードで今いる場所）のあったボタン・行が画面から消えて、フォーカスがどこにもなくなった
// （ページの頭＝body に落ちた）まま、になっていること。キーボードの人は、ページの頭から Tab で探し直すことになる。
//
// いつ判定するか：
//   消えた瞬間には判定しない。消えたあと、画面のコードがフォーカスを決めた行き先へ移すのは正しい動きで、
//   その間は、ほんの少し body にいるため。
//   人が次に触る瞬間（キーを押した・ポインターを押した）と、テストの終わりに、迷子のままなら記録する。
//   テストの終わり（setup.ts の afterEach）で、記録があればテストを落とす。
//
// 迷子に数えないもの（focusScenes.test.tsx の表にも、理由つきで書く）：
//   - ページの種類が変わった（URL の形が変わった・知らせの画面（data-page。「見つかりません」など）に替わった。
//     例：「作る」を押して、作ったワークスペースの画面へ移った）。
//     ページを開き直したのと同じで、ブラウザの画面の移り変わりと同じ扱い（次の Tab で、新しいページの頭から進む）。
//     同じページの中で会話だけ変わった（/w/1/c/2 → /w/1/c/3）は、ページは変わっていないので、数える。
//   - テストが自分で画面を消した（読み込み直しのまねで、unmount して出し直す）。人の操作ではないため。
// そのほか、わざと行き先を作らない場面は、テストの中で allowFocusLoss(理由) を呼んで見張りを外し、表にも書く。

// 最後にフォーカスを受けたもの。
let lastFocused: Element | null = null
// それを受けたときの、ページの種類と、画面の入れ物（テストが render した、body のすぐ下の要素）。
let lastPage: string | null = null
let lastContainer: Element | null = null
// フォーカスを受けてから今までに、一度でもページの種類が変わったか。
// 始めと終わりの URL だけを比べると、「見つかりません」→ 最初の画面（/）→ 元と同じ形のワークスペースの画面、
// のように、途中でページが変わったのを見のがすため、画面が変わるたびに見る。
let pageChangedSinceFocus = false
let observer: MutationObserver | null = null

function checkPage(): void {
  if (lastFocused !== null && pageKind() !== lastPage) {
    pageChangedSinceFocus = true
  }
}

// 今のページの種類。テストの LocationProbe が出す URL から、番号を :id に、会話の部分を取って作る。
// LocationProbe がないテスト（部品だけを出すテスト）では null（ページは変わらないものとして扱う）。
function pageKind(): string | null {
  const probe = document.querySelector('[data-testid="location"]')
  if (probe === null) {
    return null
  }
  const path = (probe.textContent ?? '').split('?')[0]
  // URL が変わらないまま、ページごと知らせの画面（「見つかりません」など）に替わることがあるので、
  // 知らせの画面の印（components/StatusPages.tsx の data-page）も合わせて見る。
  const statusPage = document.querySelector('[data-page]')?.getAttribute('data-page') ?? ''
  return `${path.replace(/\/c\/\d+$/, '').replace(/\d+/g, ':id')}|${statusPage}`
}

// body のすぐ下の、その要素を入れている入れ物。
function containerOf(el: Element): Element | null {
  let node: Element | null = el
  while (node !== null && node.parentElement !== document.body) {
    node = node.parentElement
  }
  return node
}

// body の直下に描く窓（閉じると入れ物ごと消えるので、「テストが画面を消した」とは数えない）。
// 絵文字を選ぶ部品は入れない：外を押して閉じたときは、離すまでの間フォーカスがないのが決めた動きで（emoji/pickerClose.ts）、
// 置いたまま終わるテストを迷子と数えてしまう。部品を閉じたあとの行き先は、narrowWindow.test.tsx と S-05 のテストがじかに確かめる。
const PORTALS = '.dialog-backdrop, .lightbox'

// 見つけた迷子の説明。
let found: string[] = []
// このテストで見張りを外した理由（外していなければ null）。
let allowedReason: string | null = null

function describeElement(el: Element): string {
  const name = el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? ''
  return `<${el.tagName.toLowerCase()}>「${name}」`
}

// 今、迷子か。フォーカスが body にあり、最後にフォーカスを受けたものが画面から消えている。
function isLost(): boolean {
  const active = document.activeElement
  return (active === null || active === document.body) && lastFocused !== null && !lastFocused.isConnected
}

function record(when: string): void {
  // まだ届いていない画面の変化の知らせを、先に読む。
  if (observer !== null && observer.takeRecords().length > 0) {
    checkPage()
  }
  if (isLost() && lastFocused !== null) {
    // テストが自分で画面を消した（入れ物が空・外れた）。数えない。
    const unmounted = lastContainer !== null && (!lastContainer.isConnected || lastContainer.childElementCount === 0) && !lastContainer.matches(PORTALS)
    // ページの種類が変わった。数えない。
    const pageChanged = pageChangedSinceFocus || pageKind() !== lastPage
    if (unmounted || pageChanged) {
      lastFocused = null
      return
    }
    found.push(`${when}：フォーカスのあった ${describeElement(lastFocused)} が消えて、フォーカスがどこにもない`)
    // 同じ迷子を、何度も数えない。
    lastFocused = null
  }
}

function onFocusIn(event: FocusEvent): void {
  if (event.target instanceof Element) {
    lastFocused = event.target
    lastPage = pageKind()
    lastContainer = containerOf(event.target)
    pageChangedSinceFocus = false
  }
}

// 人が触る瞬間。フォーカスが移る前に判定する（capture で、ほかより先に受け取る）。
function onKeyDown(): void {
  record('次にキーを押したとき')
}
function onPointerDown(): void {
  record('次に押したとき')
}

// テストの始めに呼ぶ（setup.ts の beforeEach）。
export function startFocusWatch(): void {
  lastFocused = null
  lastPage = null
  lastContainer = null
  pageChangedSinceFocus = false
  found = []
  allowedReason = null
  observer = new MutationObserver(checkPage)
  observer.observe(document.body, { subtree: true, childList: true, characterData: true })
  document.addEventListener('focusin', onFocusIn, true)
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('pointerdown', onPointerDown, true)
}

// テストの終わりに呼ぶ（setup.ts の afterEach。画面を片づける前）。迷子を見つけていたら、説明を返す。
export function finishFocusWatch(): string | null {
  record('テストの終わり')
  observer?.disconnect()
  observer = null
  document.removeEventListener('focusin', onFocusIn, true)
  document.removeEventListener('keydown', onKeyDown, true)
  document.removeEventListener('pointerdown', onPointerDown, true)
  if (allowedReason !== null || found.length === 0) {
    return null
  }
  return found.join('\n')
}

// このテストでは、見張りを外す。理由を必ず書く（空の理由は認めない）。
export function allowFocusLoss(reason: string): void {
  if (reason.trim() === '') {
    throw new Error('allowFocusLoss には、見張りを外す理由を書いてください')
  }
  allowedReason = reason
}
