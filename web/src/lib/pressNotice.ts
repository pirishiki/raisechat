import { computePosition, flip, offset, shift } from '@floating-ui/react-dom'
import { isPointerClick } from './pointerClick.ts'
import { MODIFIER_KEYS, type Stopped } from './repeatPress.ts'
import { topDialog } from './useInertOutside.ts'

// 入口の見張り（lib/repeatPress.ts）が押しを止めた時の知らせ（L-189 の K6・Q-806・Q-818）。
// 押した所（キーなら、止めた相手）のすぐ上に浮かせる。画面の中身は動かさず、押しは下へ通し、文字は選べない（見た目は index.css の .press-note）。
// 次に押すか、キーを打つと消える。スクロールや画面の回転では、動かさず、消さない。
//
// React の部品にしないのは、どの画面・どの窓でも出せるように、入口の見張りと同じ所（main.tsx）で 1 度だけ付けるため。

const TEXT: Record<Stopped['why'], string> = {
  again: '続けて押されたので、止めました。もう一度押してください。',
  moved: '画面が変わったので、止めました。もう一度押してください。',
}
// 指に隠れないよう、押した所から空ける長さと、画面の端から空ける長さ。
const GAP_PX = 20
const EDGE_PX = 8
// 読み上げの欄（role="status"）は、先に空で置き、あとから文を入れないと、読まれないことがある。その間の長さ。
const FILL_MS = 100

let note: { box: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null

function hide(): void {
  if (note !== null) {
    clearTimeout(note.timer)
    note.box.remove()
    note = null
  }
}

async function place(box: HTMLElement, { x, y, bottom }: Stopped): Promise<void> {
  const rect = { x, y, width: 0, height: bottom - y, top: y, bottom, left: x, right: x }
  try {
    const at = await computePosition({ getBoundingClientRect: () => rect }, box, {
      strategy: 'fixed',
      placement: 'top',
      // 上に入らなければ下へ。左右の端と、相手が画面の外にある時は、画面の中へ寄せる。
      middleware: [offset(GAP_PX), flip({ crossAxis: false, padding: EDGE_PX }), shift({ crossAxis: true, padding: EDGE_PX })],
    })
    Object.assign(box.style, { left: `${at.x}px`, top: `${at.y}px` })
  } catch (error) {
    console.error(error) // 計算に失敗しても、知らせは出す（場所は CSS のまま、画面の左上）
  }
}

// いつも 1 つだけ。続けて止めた時も作り直す（同じ文でも、もう一度読み上げるように）。
export function showPressNotice(stopped: Stopped): void {
  hide()
  const box = document.createElement('div')
  box.className = 'press-note'
  box.setAttribute('role', 'status')
  // 後ろを暗くした窓が開いていれば、いちばん上の窓の中へ（窓の外は inert で、読み上げに届かない）。
  ;(topDialog() ?? document.body).append(box)
  const timer = setTimeout(() => {
    box.textContent = TEXT[stopped.why]
    void place(box, stopped)
  }, FILL_MS)
  note = { box, timer }
}

const onKeyDown = (e: KeyboardEvent) => {
  // Shift などだけのキーと、押し続けでは消さない。
  if (!e.repeat && !MODIFIER_KEYS.includes(e.key)) {
    hide()
  }
}
const onMouseDown = (e: MouseEvent) => {
  // 右のボタンを押したまま左を押すと、押し始め（pointerdown）は来ず、mousedown だけが来る（repeatPress.ts の onMouseDown と同じ見方）。
  if (e.buttons > 1) {
    hide()
  }
}
const onClick = (e: MouseEvent) => {
  // 指・マウスの click は、押し始め（pointerdown）の続きなので見ない。止めた押しの続きで、出したばかりの知らせを消さないため。
  // 読み上げの道具の押しは、押し始めがなく、click だけが来る。
  if (!isPointerClick(e)) {
    hide()
  }
}

// 入口の見張りより前に付ける（main.tsx）：見張りは、捨てた押しを、あとに付けた聞き手へ届けない。
// 前にあれば、捨てる押しでも、押し始めで古い知らせが消え、そのあとで新しい知らせが出る。
export function installPressNotice(): void {
  // 外を押して閉じる処理ではない：次の押しで、知らせを消すだけ（知らせは押しを受けない）
  window.addEventListener('pointerdown', hide, true)
  window.addEventListener('mousedown', onMouseDown, true)
  window.addEventListener('click', onClick, true)
  window.addEventListener('keydown', onKeyDown, true)
  // 「戻る」で古いページがそのまま出直した時に、残らないように。
  window.addEventListener('pagehide', hide)
}

export function removePressNoticeForTest(): void {
  hide()
  window.removeEventListener('pointerdown', hide, true)
  window.removeEventListener('mousedown', onMouseDown, true)
  window.removeEventListener('click', onClick, true)
  window.removeEventListener('keydown', onKeyDown, true)
  window.removeEventListener('pagehide', hide)
}
