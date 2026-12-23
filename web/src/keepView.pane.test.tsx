import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderApp } from './test/helpers.tsx'
import { createFakeFrame, installFakeLayout, setAutoFrame, type FakeFrame } from './test/fakeFrame.ts'
import { fireResize, installFakeResizeObserver } from './test/fakeResizeObserver.ts'
import { J, frame, mainButton, mainRow, makeJumpWorld, openAt, settleFor, trange, waitMainRow } from './test/jumpWorld.tsx'
import { gate } from './test/threadWorld.tsx'
import { installWatch, removeWatch } from './test/unreadWorld.tsx'

// MessagePane と keepView の結び（かたまり 18 ③ PR ①）の、jsdom の画面のテストと、機械の検査。
// 根拠：a-v25.md の K0・K2・K3・K4・K6・編集の行・読み足し・focus（P5）・0-3 の N15・N19・N36、fixlist-v25.md の 6・9・11、Q-489。
//   - 位置は偽の枠（test/fakeFrame.ts）の上で見る。本物のブラウザーでの位置は Playwright（このテストの外）。
//   - 配置は、枠（.ws-messages）が出てきたときに自動で登録する（setAutoFrame）。偽の ResizeObserver で「大きさが変わった」を知らせる。
//
// 仕様で決まっていなくて、このテストが決めたこと：
//   - 機械の検査で、会話の枠への書き込みを禁じる範囲は src の非テストのうち messages/ 全部と pages/WorkspacePage.tsx。
//     書いてよいのは lib/scrollFrame.ts だけ（a-v25 の K1）。※ spec-k5 の型の一覧は writeScroll を lib に置くと書いていないので、
//     keepView.ts が自分で書く作りだと、この検査が落ちる（食いちがい。報告に書いた）。
//   - `scrollIntoView(` の数：a-v25 は「3 件＝keepRow の 1・nearest の 2（MessagePane）」、spec-k5 は「nearest の 2 か所と focusAndReveal は
//     keepView の reveal を呼ぶ」と書き、数えると 2 件になる。食いちがうので、数えるのは「全部が messages/ と WorkspacePage の中・2 件以上 3 件以下」とし、
//     ちょうど 3 件の検査は todo にした。
//   - 引数なしの `.focus()` は、messages/ と WorkspacePage の非テストで 0 件。ただし「会話の枠の外の要素への focus」は、a-v25 の P5 が
//     「会話の枠の中の要素へ向くものだけ」と書いているので、FOCUS_OUTSIDE_FRAME に行を書いて許す（今は空。作る側が理由つきで足す）。
//   - 新しい分は li.msg-newer のボタンを押した時だけ読む。scroll（一番下から 80px 以内を含む）では ?after= を呼ばない。

const sources = import.meta.glob<string>(['./**/*.ts', './**/*.tsx', '!./**/*.test.ts', '!./**/*.test.tsx', '!./test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
})
const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

// コメントを消して、コードだけにする（コメントの中の言葉を数えない）。
function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:'"`])\/\/.*$/, '$1'))
    .join('\n')
}

const code = (path: string): string => codeOnly(sources[path] ?? '')
const paths = Object.keys(sources)
const messagesFiles = paths.filter((p) => p.startsWith('./messages/'))
const paneFiles = [...messagesFiles, './pages/WorkspacePage.tsx']

function count(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length
}

describe('機械の検査：作りの決まり', () => {
  it('stickToBottomRef と STICK_TO_BOTTOM_PX は、どこにもない（K2）', () => {
    const hits = paths.filter((p) => /stickToBottomRef|STICK_TO_BOTTOM_PX/.test(code(p)))
    expect(hits).toEqual([])
  })

  it('なくす決まりの名前：userScrolledRef・humanMotion・humanSeen・concealedRef・anchorRef（古い分の戻し）が、コードにない', () => {
    const hits = paths.filter((p) => /userScrolledRef|humanMotion|humanSeen|concealedRef/.test(code(p)))
    // anchorRef は、古い分の戻しの引数（MessagePane と useMiddleView）だけ。浮かぶ部品の起点 anchorRef={cardReturnRef} は別物なので見ない。
    for (const p of ['./messages/MessagePane.tsx', './messages/useMiddleView.ts']) {
      if (/\banchorRef\b/.test(code(p).replace(/anchorRef=\{cardReturnRef\}/g, ''))) {
        hits.push(p)
      }
    }
    expect(hits).toEqual([])
  })

  it('会話の枠の scrollTop・scrollTo・scrollBy を lib の外で読み書きしない（N15）。lib/scrollFrame.ts だけ', () => {
    const offenders = paneFiles.filter((p) => sources[p] !== undefined && /\.scrollTop\b|\bscrollTo\s*\(|\bscrollBy\s*\(/.test(code(p)))
    expect(offenders, 'この検査は a-v25 の K1 のとおり lib/scrollFrame.ts だけに書き手を置く。keepView.ts が書くなら、仕様（writeScroll の置き場）を先に決める').toEqual([])
    expect(sources['./lib/scrollFrame.ts']).toBeDefined()
  })

  it('会話の枠を動かす scrollIntoView( は、保つしくみ（messages/keepView.ts）の 1 か所だけ。messages/ と WorkspacePage のほかの所にはない（keepRow・reveal はそこを通る）', () => {
    const outside = paths.filter((p) => !paneFiles.includes(p) && /\.scrollIntoView\s*\(/.test(code(p)) && !p.startsWith('./search/') && !p.startsWith('./awayNotice/') && !p.startsWith('./channels/') && !p.startsWith('./emoji/') && !p.startsWith('./lib/') && !p.startsWith('./pages/PolicyPage'))
    expect(outside).toEqual([])
    const where = paneFiles.filter((p) => count(code(p), /\.scrollIntoView\s*\(/g) > 0)
    expect(where).toEqual(['./messages/keepView.ts'])
    expect(count(code('./messages/keepView.ts'), /\.scrollIntoView\s*\(/g)).toBe(1)
  })

  it('アプリの focus は位置を動かさない：messages/ と WorkspacePage の非テストに、引数なしの .focus() がない（N36・fixlist 9）', () => {
    // 会話の枠の外の要素（入力欄など）への focus を許すときは、「ファイル:その行の文字」を書き、理由をコメントに書く。
    const FOCUS_OUTSIDE_FRAME: string[] = []
    const offenders: string[] = []
    // 会話の行の中に出る部品（確かめの枠・名前の札）も見る（L-107）。確かめの枠の 2 つは、窓の中だけの Tab の折り返し。
    FOCUS_OUTSIDE_FRAME.push('./components/ConfirmBox.tsx:last.focus()', './components/ConfirmBox.tsx:first.focus()')
    for (const p of [...paneFiles, './components/ConfirmBox.tsx', './dms/MemberCard.tsx']) {
      expect(sources[p], p).toBeDefined()
      const lines = code(p).split('\n')
      lines.forEach((line, i) => {
        // 引数があっても、preventScroll: true と書いていないものは、枠を動かしうるので落とす。
        if (/\.focus\((?!\{ preventScroll: true \}\))/.test(line) && !FOCUS_OUTSIDE_FRAME.some((a) => `${p}:${line.trim()}` === a)) {
          offenders.push(`${p}:${i + 1}: ${line.trim()}`)
        }
      })
    }
    expect(offenders).toEqual([])
  })

  it('focus を呼ぶ関数が 2 つある：focusNoScroll（自動・返事のあと）と focusAndReveal（閉じて元へ戻す）', () => {
    const all = paths.map((p) => code(p)).join('\n')
    expect(all).toMatch(/function\s+focusNoScroll|const\s+focusNoScroll\s*=|focusNoScroll\s*[:(]/)
    expect(all).toMatch(/function\s+focusAndReveal|const\s+focusAndReveal\s*=|focusAndReveal\s*[:(]/)
  })

  it('MessagePane は keepView を 1 つ作り、枠の中に中身の箱 .msg-scroll-body を 1 つ置く（K0・K5）', () => {
    const pane = code('./messages/MessagePane.tsx')
    expect(pane).toMatch(/createKeepView\s*\(/)
    expect(count(pane, /createKeepView\s*\(/g)).toBe(1)
    expect(pane).toContain('msg-scroll-body')
    expect(pane).toContain('ws-messages')
  })

  it('新しい分の読み込み loadNewer は、ボタン（li.msg-newer）の onClick から呼ぶ 1 か所だけ（handleScroll から呼ばない・Q-485）', () => {
    const pane = code('./messages/MessagePane.tsx')
    expect(count(pane, /\bloadNewer\s*\(/g)).toBe(1)
    expect(pane).toMatch(/onClick=\{\(\)\s*=>\s*void loadNewer\(\)\}/)
  })

  it('index.css：overflow-anchor は .ws-messages の 1 か所だけ（none）・scroll-behavior は 0 件・column-reverse・中身の箱（K0）', () => {
    expect(count(css, /overflow-anchor/g)).toBe(1)
    expect(count(css, /scroll-behavior/g)).toBe(0)
    const block = (selector: string): string => {
      const m = css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`))
      return m?.[1] ?? ''
    }
    const frameBlock = block('.ws-messages')
    expect(frameBlock).toMatch(/overflow-anchor:\s*none/)
    expect(frameBlock).toMatch(/display:\s*flex/)
    expect(frameBlock).toMatch(/flex-direction:\s*column-reverse/)
    const bodyBlock = block('.msg-scroll-body')
    expect(bodyBlock).toMatch(/flex:\s*none/)
    expect(bodyBlock).toMatch(/margin-bottom:\s*auto/)
  })
})

// ---- 画面のテスト ----

let uninstallLayout: (() => void) | null = null
let uninstallRO: (() => void) | null = null

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
  // 枠は、最初から窓 500px・一番下（scrollTop 0）として登録する。
  uninstallLayout = installFakeLayout()
  setAutoFrame({ clientHeight: 500 })
  uninstallRO = installFakeResizeObserver()
})

afterEach(() => {
  uninstallRO?.()
  uninstallLayout?.()
  uninstallRO = null
  uninstallLayout = null
  removeWatch()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// 会話の枠（本流）を偽の枠として手に入れる（自動で登録した位置・記録を引きつぐ）。
function adopt(): FakeFrame {
  return createFakeFrame({ adopt: frame() })
}

// 人が動かした：入力 → 位置 → scroll の出来事。
function humanTo(f: FakeFrame, fromBottom: number): void {
  fireEvent.wheel(f.frame, { deltaY: -100 })
  f.userScrollTo(fromBottom)
  f.flushScroll()
}

const rect = (el: HTMLElement) => el.getBoundingClientRect()

describe('新しい分は、ボタンを押した時だけ読む（Q-485・N19）', () => {
  it('一番下から 80px 以内まで scroll しても、?after= を呼ばない（0 px でも 79px でも）', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const f = adopt()
    for (const d of [200, 80, 79, 10, 0]) {
      humanTo(f, d)
      await settleFor(30)
    }
    expect(w.afterCount()).toBe(0)
  }, 30000)

  it('ボタン li.msg-newer を押すと、1 回だけ ?after= を呼ぶ', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    adopt()
    await user.click(mainButton(J.NEWER))
    // 300 行の偽の枠は、箱を計るたびに全部の行を数え直すので遅い（約 6 秒）。待つ時間を長くする。
    await waitFor(() => expect(w.afterCount()).toBe(1), { timeout: 15000 })
  }, 30000)

  it('開いた直後の、画面が自分で動かした scroll（移った先を真ん中へ）でも、?after= を呼ばない', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    adopt()
    fireResize()
    await settleFor(100)
    expect(w.afterCount()).toBe(0)
  })
})

describe('既読は isWatching（枠が見えている clientHeight > 0 かつ fromBottom < 40。K3）', () => {
  it('開いた会話が一番下で見えている：未読の最新まで既読を送る', async () => {
    const w = makeJumpWorld({ count: 60, readSeq: 50 })
    await openAt('/w/3/c/7')
    await waitMainRow(60)
    await waitFor(() => expect(w.readSeqs().at(-1)).toBe(60))
  })

  it('枠が隠れている（clientHeight 0）間は既読を送らず、出たとき（settle の「出た」）に確かめて送る（N5）', async () => {
    setAutoFrame({ clientHeight: 500, hidden: true })
    const w = makeJumpWorld({ count: 60, readSeq: 50 })
    await openAt('/w/3/c/7')
    await waitMainRow(60)
    await settleFor(100)
    expect(w.readSeqs()).toEqual([])
    const f = adopt()
    f.show()
    fireResize()
    await waitFor(() => expect(w.readSeqs().at(-1)).toBe(60))
  })

  it('一番下から 40px 以上離れている間は送らない（画面を開いたとき一番上を見ている形）', async () => {
    setAutoFrame({ clientHeight: 500, fromBottom: 400 })
    const w = makeJumpWorld({ count: 60, readSeq: 50 })
    await openAt('/w/3/c/7')
    await waitMainRow(60)
    await settleFor(100)
    // 開いたときは一番下へ行く（followBottom auto）ので、そのあとの既読は送ってよい。ここでは、位置を上へ動かしたあと送らないことを見る。
    const f = adopt()
    const sent = w.readSeqs().length
    humanTo(f, 400)
    await settleFor(60)
    expect(w.readSeqs().length).toBe(sent)
  })
})

describe('移った先・編集の行が keepRow を呼ぶ（K6）', () => {
  it('移った先（?at=150）を窓の真ん中に出し、そのあと上の行・下の行が伸びても、移った先は動かない（N3）', async () => {
    makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    const target = await waitMainRow(150)
    const f = adopt()
    fireResize()
    await settleFor(60)
    const middle = (): number => rect(target).top + rect(target).height / 2 - (rect(f.frame).top + f.frame.clientHeight / 2)
    expect(Math.abs(middle()), '窓の真ん中').toBeLessThan(2)
    const before = f.topOf(target)
    // 上の行が伸びる・下の行が伸びる・見える行が縮む。
    f.setHeight(mainRow(140), 400)
    fireResize()
    expect(f.topOf(target)).toBeCloseTo(before, 0)
    f.setHeight(mainRow(160), 500)
    fireResize()
    expect(f.topOf(target)).toBeCloseTo(before, 0)
    f.setHeight(mainRow(149), 10)
    fireResize()
    expect(f.topOf(target)).toBeCloseTo(before, 0)
  })

  it('移った先は一番下の近くでも「ついていく」にしない：下に新しい行が足されても動かない', async () => {
    makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=297')
    const target = await waitMainRow(297)
    const f = adopt()
    fireResize()
    await settleFor(60)
    const before = f.topOf(target)
    f.setHeight(mainRow(300), 300)
    fireResize()
    expect(f.topOf(target)).toBeCloseTo(before, 0)
  })

  it('編集を開いた行（auto・nearest）を、見える所へ出す。待ちの間は書かない', async () => {
    // 発言は自分（太郎）のもの（trange の既定）：編集の「編集」ボタンが出る。
    makeJumpWorld({ count: 0, messages: trange(1, 60) })
    await openAt('/w/3/c/7')
    await waitMainRow(60)
    const f = adopt()
    fireResize()
    const user = userEvent.setup()
    // 一番下を見ている（窓の外の上にある行 15 の編集を開く）。
    const row = mainRow(15)
    expect(f.topOf(row), '準備：行 15 は窓の上に外れている').toBeLessThan(0)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    await waitFor(() => expect(within(row).getByRole('textbox')).toBeInTheDocument())
    fireResize()
    await settleFor(60)
    // 編集の行は、見える所（窓の上の端にそろう）まで出る。「ついていく」には戻らない。
    expect(f.topOf(row)).toBeGreaterThanOrEqual(-1)
    expect(f.topOf(row)).toBeLessThan(f.frame.clientHeight)
    expect(f.fromBottom()).toBeGreaterThan(2)
  })
})

describe('送る・もう一度送るは、押した時に followBottom(press)（fixlist 6）', () => {
  const MSG_POST = 'POST /api/workspaces/3/conversations/7/messages'

  it('上を読んでいる（人が動かした直後）時に送信を押すと、返事を待たずその場で一番下へ行く', async () => {
    const w = makeJumpWorld({ count: 60 })
    const hold = gate()
    w.base.on(MSG_POST, hold.handler)
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await waitMainRow(60)
    const f = adopt()
    fireResize()
    humanTo(f, 700)
    expect(f.fromBottom()).toBe(700)
    await user.type(box, 'いま送る')
    await user.click(screen.getByRole('button', { name: '送信' }))
    // 返事は止めたまま：それでも、押した時に一番下へ着いている。
    expect(f.fromBottom()).toBeLessThanOrEqual(2)
    hold.open()
  })

  it('送れなかったあと、上を読んでいる時に「もう一度送る」を押すと、その場で一番下へ行く', async () => {
    const w = makeJumpWorld({ count: 60 })
    w.base.on(MSG_POST, () => Promise.reject(new TypeError('Failed to fetch')))
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await waitMainRow(60)
    const f = adopt()
    fireResize()
    await user.type(box, '送れない文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    const retry = await screen.findByRole('button', { name: 'もう一度送る' })
    const hold = gate()
    w.base.on(MSG_POST, hold.handler)
    humanTo(f, 700)
    expect(f.fromBottom()).toBe(700)
    await user.click(retry)
    expect(f.fromBottom()).toBeLessThanOrEqual(2)
    hold.open()
  })

  it('途中を出している間の送信は、一番下へ引かない（条件 if (!flags.middle) は今のまま）', async () => {
    const w = makeJumpWorld({ count: 300 })
    const hold = gate()
    w.base.on(MSG_POST, hold.handler)
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const f = adopt()
    fireResize()
    await settleFor(60)
    const box = screen.getByRole('textbox', { name: 'メッセージ' })
    const before = f.fromBottom()
    await user.type(box, '途中で送る')
    await user.click(screen.getByRole('button', { name: '送信' }))
    expect(f.fromBottom()).toBeGreaterThan(Math.min(before, 50) - 1)
    hold.open()
  })
})

describe('偽の ResizeObserver（道具）', () => {
  it('MessagePane は枠または中身の箱を ResizeObserver で観察する（K5 の「呼ぶ時」）', async () => {
    makeJumpWorld({ count: 60 })
    await openAt('/w/3/c/7')
    await waitMainRow(60)
    const { isObserving } = await import('./test/fakeResizeObserver.ts')
    expect(isObserving(frame())).toBe(true)
  })
})
