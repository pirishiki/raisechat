import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renderApp } from './test/helpers.tsx'
import { AFTER, J, LATEST_URL, type JumpCall, frame, mainIds, queryMainRow, replyIds } from './test/jumpWorld.tsx'
import {
  NOTICE,
  addSilently,
  arriveOther,
  arriveOwnOtherTab,
  arriveTombstone,
  columnOf,
  humanBottom,
  humanTo,
  installKit,
  nextSeq,
  noticeBtn,
  openMain,
  openThreadWorld,
  pushChanged,
  replyArrives,
  resync,
  settleFor,
  startReading,
  startSeq,
  statusAfter,
  fireResize,
  type Kit,
} from './test/hideWorld.tsx'
import { EVENTS, STATES, TABLE, allCells, cellTitle } from './test/hideMatrix.tsx'
import { makeJumpWorld } from './test/jumpWorld.tsx'
import { jiroUser, rep, tmk, trange } from './test/threadWorld.tsx'
import { connect, unreadLines, watch } from './test/unreadWorld.tsx'
import { adoptFrame } from './test/hideWorld.tsx'

// 「かたまり 18 ③ の 3 つ目：隠して知らせる（K10・L-69）」の、jsdom の画面のテストと、機械の検査、状態 × 出来事の表、くり返し。
// 根拠：font-d/spec-k10.md（基本）・a-v25.md の K10 の節と「読み足し」の節・fixlist-v25.md（直しが a-v25 に勝つ：1・2・3・4・8・10）。
// 作る前に書いたテスト：K10 はまだ無い。今のコードでは、隠す・知らせる・既読を描いた行まで・読み上げの場所のテストは落ちるのが正しい。
//   位置は偽の枠（test/fakeFrame.ts）の上で見る。本物のブラウザーでの位置は Playwright（このテストの外）。
//
// 仕様で決まっていなくて、このテストが決めた読み（報告にも書いた）：
//   R1 知らせのボタンの名前は「新しいメッセージ ↓」そのまま。読み上げの場所は「枠のあと・入力欄より前の role=status の最初のもの」。
//   R2 {row} の頼みで、その行が描かれている間（編集の行）は、隠したままで知らせも出す（fixlist 4 は {bottom} だけ「知らせは出さない」と書く）。
//   R3 つなぎ直し（resync）は、今の作りでは「取り直し（新しい分を足す）」で、一覧を丸ごと入れかえない。仕様の表は「丸ごと入れかえ（もう一度試す・resync）」と
//      まとめて書くが、ready の間に丸ごと入れかわるのは「最新のメッセージへ」（途中→最新）だけ。resync は隠したままにする（新しい行は隠す）。
//   R4 隠している間にサーバーで消された行が 0 件になったら、知らせは消える（hasHiddenReal が偽）。cut はそのまま。
//   R5 墓標の行（削除済みで返信が残る親）が cut より後ろに来ても、描かず、知らせにも数えない（fixlist 2）。
//   R6 枠が隠れている間は、知らせの要素を DOM に置かない（fixlist 10：「枠が見えている」は state の visible）。出たら出す。
//   R7 画面に関わる値は shown から作る：隠している行の日付の線・「ここから未読」の線は、描くまで出ない（fixlist 8）。

let kit: Kit | null = null

// ほかの人（次郎）の発言 1〜n（自分の発言は未読に数えないので、既読のテストはこれを使う）。
const othersRows = (n: number) => trange(1, n).map((m) => ({ ...m, user: jiroUser }))

beforeEach(() => {
  kit = installKit()
})

afterEach(() => {
  kit?.off()
  kit = null
})

const sources = import.meta.glob<string>(['./**/*.ts', './**/*.tsx', '!./**/*.test.ts', '!./**/*.test.tsx', '!./test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
})
const testSources = import.meta.glob<string>(['./*.test.tsx'], { query: '?raw', import: 'default', eager: true })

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
const paneFiles = paths.filter((p) => p.startsWith('./messages/') || p.startsWith('./lib/') || p === './pages/WorkspacePage.tsx')

function count(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length
}

// 関数（function 名・const 名 = ...）の中身（波かっこの対応で切り出す）。なければ null。
function bodyOf(text: string, name: string): { start: number; body: string } | null {
  const def = new RegExp(`(?:function\\s+${name}\\b|(?:const|let)\\s+${name}\\s*(?::[^=]+)?=)`).exec(text)
  if (def === null) {
    return null
  }
  const open = text.indexOf('{', def.index + def[0].length)
  if (open < 0) {
    return null
  }
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return { start: open, body: text.slice(open, i + 1) }
      }
    }
  }
  return null
}

describe('機械の検査：K10 の作りの決まり', () => {
  it('syncCut は 1 つだけ定義され、呼ばれている（K10・N20）', () => {
    const defs = paneFiles.filter((p) => /(?:function\s+syncCut\b|(?:const|let)\s+syncCut\s*(?::[^=]+)?=)/.test(code(p)))
    expect(defs, 'syncCut を定義しているファイル').toHaveLength(1)
    const calls = paneFiles.reduce((n, p) => n + count(code(p), /\bsyncCut\s*\(/g), 0)
    // 定義の 1 件をのぞいて、呼ぶ所が 1 件以上
    expect(calls).toBeGreaterThanOrEqual(2)
  })

  it('cut・前回の hiding・前回の listGen に書くのは syncCut の中だけ（書き手は 1 つ。N20・a-v25 の「書き手の決まり」）', () => {
    // 変数の名前は仕様が決めていないので、cut・前回の hiding・前回の listGen らしい名前を並べる（作る側が別の名前にしたら、ここに足す）。
    const NAMES = 'cut|cutRef|cutSeq|cutSeqRef|prevHiding|prevHidingRef|lastHiding|lastHidingRef|prevListGen|prevListGenRef|lastListGen|lastListGenRef|hidingRef|listGenRef'
    const assign = new RegExp(`\\b(?:${NAMES})\\b(?:\\.current)?\\s*=(?![=>])`, 'g')
    const offenders: string[] = []
    let writers = 0
    // 見る範囲：messages/ と WorkspacePage（lib の markdown.ts などの、別の意味の cut を拾わない）と、syncCut を定義しているファイル。
    const files = paneFiles.filter((p) => p.startsWith('./messages/') || p === './pages/WorkspacePage.tsx' || bodyOf(code(p), 'syncCut') !== null)
    for (const p of files) {
      const text = code(p)
      const sync = bodyOf(text, 'syncCut')
      for (const m of text.matchAll(assign)) {
        const lineStart = text.lastIndexOf('\n', m.index) + 1
        const line = text.slice(lineStart, text.indexOf('\n', m.index))
        // 宣言（const cutRef = useRef(...)・let cut = null）は書き込みではない
        if (/^\s*(?:const|let)\s/.test(line)) {
          continue
        }
        writers += 1
        const inside = sync !== null && m.index >= sync.start && m.index < sync.start + sync.body.length
        if (!inside) {
          offenders.push(`${p}:${line.trim()}`)
        }
      }
    }
    expect(writers, 'syncCut の中に cut への書き込みがある').toBeGreaterThan(0)
    expect(offenders).toEqual([])
  })

  it('syncCut は、描き直しのあとの layout effect の先頭で、keepView の settle より前に呼ぶ（K10・fixlist 3）', () => {
    const text = code('./messages/MessagePane.tsx')
    const effect = /useLayoutEffect\(\(\)\s*=>\s*\{((?:(?!useLayoutEffect)[\s\S])*?)\},\s*\[[^\]]*viewVersion[^\]]*\]\)/.exec(text)
    expect(effect, 'viewVersion を依存に持つ layout effect').not.toBeNull()
    const body = effect?.[1] ?? ''
    const sync = body.search(/\bsyncCut\s*\(/)
    const settle = body.search(/\.settle\s*\(/)
    expect(sync, 'layout effect の中で syncCut を呼ぶ').toBeGreaterThanOrEqual(0)
    expect(settle).toBeGreaterThan(sync)
    // 先頭＝その前に、ほかの文がない（観察の登録 ro.observe より前でもよいので、settle・checkRead・setState より前を見る）。
    expect(body.slice(0, sync)).not.toMatch(/settle|checkRead|setState/)
  })

  it('cut の最大は maxSeq 1 つ（削除済みもふくむ）・知らせは hasHiddenReal 1 つ（削除済みでない）・自分の行の判定は !m.deleted && m.userId === me && m.seq > cut（fixlist 2）', () => {
    const all = paneFiles.map((p) => code(p)).join('\n')
    expect(count(all, /(?:function\s+maxSeq\b|(?:const|let)\s+maxSeq\s*(?::[^=]+)?=)/g), 'maxSeq の定義').toBe(1)
    expect(count(all, /(?:function\s+hasHiddenReal\b|(?:const|let)\s+hasHiddenReal\s*(?::[^=]+)?=)/g), 'hasHiddenReal の定義').toBe(1)
    expect(all).toMatch(/!\s*\w+\.deleted\s*&&\s*\w+\.userId\s*===\s*[\w.]+\s*&&\s*\w+\.seq\s*>\s*cut/)
  })

  it('hiding は「コミットした状態の !(status===\'ready\' && hasNewer)」で見る（flags.middle で見ない。fixlist 1）', () => {
    const text = code('./messages/MessagePane.tsx')
    const hiding = bodyOf(text, 'hiding')
    expect(hiding, 'hiding() の定義').not.toBeNull()
    expect(hiding?.body ?? '').not.toMatch(/flags\.middle/)
    expect(hiding?.body ?? '').toMatch(/hasNewer/)
  })

  it('newerPress は loadNewer の中で立て、finally で消す（fixlist 7）', () => {
    const text = code('./messages/useMiddleView.ts')
    const loadNewer = bodyOf(text, 'loadNewer')
    expect(loadNewer, 'loadNewer の定義').not.toBeNull()
    expect(loadNewer?.body ?? '').toMatch(/newerPress/)
    expect(loadNewer?.body ?? '').toMatch(/\bfinally\b/)
  })

  it('知らせの読み上げの場所（role="status"）は、知らせの出入りの条件の外に置く（いつも DOM にある。K10）', () => {
    // 画面は、知らせの部品（NewNotice）を条件なしで置く。
    expect(code('./messages/MessagePane.tsx')).toMatch(/\n {6}<NewNotice\n/)
    // 部品の中では、入れ物のすぐ下に、丸の出入りの条件より先に role="status" を置く。
    expect(code('./messages/NewNotice.tsx')).toMatch(/className="msg-new-wrap"[^>]*>\s*(\{\s*\}\s*)?<p role="status"/)
  })
})

describe('機械の検査：作る側と決めてから書くもの（todo）', () => {
  it.todo(
    '描く部分の関数が state の messages を直接読まない（fixlist 8・a-v25 K10「機械の検査」）— 「描く部分の関数」がどれかを名前で決めていない（toRows・unreadLineBefore・renderRow・空の表示…のどれか）。作る側が名前の一覧を決めたら、その一覧を grep する検査にする',
  )
  it.todo(
    '隠す間が終わった描き直しのあとの順番：K5 の settle → K3b の未読の線 → K3 の既読（a-v25 K10 末尾「この順。テストにする」）— 3 つの呼び出しの順番は内部の呼び出しで、画面からは見えない。作る側が呼び出しの記録を出す道具を決めたらテストにする',
  )
  it.todo(
    'cut ありのまま listGen だけが変わる道（syncCut の 3 の 1 つ目）— 画面の道では、ready のまま丸ごと入れかわるのは「最新のメッセージへ」（途中→最新）だけで、その時は hiding が一度偽になる（R3）。hiding が真のまま listGen が変わる道が実際にあるかは、syncCut の単体テストで見る（関数が export されたら）',
  )
  it.todo('一覧が 0 件の時の cut は 0（fixlist 2）— 0 件の会話は人が上を読めない（読む行がない）ので画面では作れない。syncCut の単体テストで見る')
})

// ---- 画面のテスト ----

describe('隠して知らせる（K10・L-69）', () => {
  it('上を読んでいる間に、ほかの人の新着が来ても、描かない。知らせ「新しいメッセージ ↓」が出る（件数は出さない）', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const seq = nextSeq()
    await arriveOther(w, seq)
    // 取り込みは済んでいる（?after= が呼ばれた）のに、描かれていない。
    expect(w.afterCount()).toBeGreaterThan(0)
    expect(mainIds()).not.toContain(seq)
    const btn = noticeBtn(f)
    expect(btn).not.toBeNull()
    expect(btn?.textContent).toBe(NOTICE)
    expect(btn?.textContent).not.toMatch(/\d/)
  })

  it('一番下についていく間は、新着をすぐ描く。知らせは出ない', async () => {
    const { w, f } = await openMain(80)
    const seq = nextSeq()
    await arriveOther(w, seq)
    expect(mainIds()).toContain(seq)
    expect(noticeBtn(f)).toBeNull()
  })

  it('知らせを押すと、一番下へ行き、隠していた行を全部描く。知らせは消える', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const a = nextSeq()
    const b = nextSeq()
    await arriveOther(w, a)
    await arriveOther(w, b)
    expect(mainIds()).not.toContain(a)
    fireEvent.click(noticeBtn(f) as HTMLElement)
    await waitFor(() => expect(mainIds()).toEqual(expect.arrayContaining([a, b])))
    expect(f.fromBottom()).toBeLessThanOrEqual(2)
    expect(noticeBtn(f)).toBeNull()
    expect(mainIds().filter((id) => id === a || id === b)).toHaveLength(2)
  })

  it('隠している間は、既読を「描いた行まで」しか送らない（N30）。一番下へ戻って描いたら、そこまで送る', async () => {
    const { w, f } = await openMain(80, { messages: othersRows(80), readSeq: 50 })
    await waitFor(() => expect(w.readSeqs().at(-1)).toBe(80))
    await startReading(f, 20) // 帯（40px 未満）の中でも「覚えている」
    const seq = nextSeq()
    await arriveOther(w, seq)
    expect(mainIds()).not.toContain(seq)
    await settleFor(120)
    expect(Math.max(...w.readSeqs())).toBeLessThanOrEqual(80)
    // 窓にフォーカスが戻るなど、既読を確かめ直す合図が来ても、隠している行は既読にしない。
    fireResize()
    await settleFor(60)
    expect(Math.max(...w.readSeqs())).toBeLessThanOrEqual(80)
    // 押して描いたら、既読になる。
    fireEvent.click(noticeBtn(f) as HTMLElement)
    await waitFor(() => expect(w.readSeqs().at(-1)).toBe(seq))
  })

  it('自分の行（別のタブで書いたもの）が cut より後ろに来たら、隠していた行も全部描く（Q-488）。知らせは消える', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const other = nextSeq()
    await arriveOther(w, other)
    expect(mainIds()).not.toContain(other)
    const mine = nextSeq()
    await arriveOwnOtherTab(w, mine)
    await waitFor(() => expect(mainIds()).toEqual(expect.arrayContaining([other, mine])))
    expect(noticeBtn(f)).toBeNull()
  })

  it('自分の行でも、削除済みの行（墓標）では隠していた行を描かない（fixlist 2・Q1-A）', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const other = nextSeq()
    await arriveOther(w, other)
    const tomb = nextSeq()
    await arriveTombstone(w, tomb, { id: 1, display_name: '山田 太郎' })
    await settleFor(60)
    expect(mainIds()).not.toContain(other)
    expect(mainIds()).not.toContain(tomb)
    expect(noticeBtn(f)).not.toBeNull()
  })

  it('墓標の行（削除済み）だけが後ろに来た時は、描かず、知らせも出さない（R5・fixlist 2）', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const tomb = nextSeq()
    await arriveTombstone(w, tomb)
    await settleFor(60)
    expect(mainIds()).not.toContain(tomb)
    expect(noticeBtn(f)).toBeNull()
  })

  it('隠している行がサーバーで消された：全部消えたら知らせも消える。残りがあれば知らせは残る（R4）', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const a = nextSeq()
    const b = nextSeq()
    await arriveOther(w, a)
    await arriveOther(w, b)
    w.base.deleteExt(a)
    await pushChanged(w)
    expect(noticeBtn(f), 'b が残っている').not.toBeNull()
    w.base.deleteExt(b)
    await pushChanged(w)
    await waitFor(() => expect(noticeBtn(f)).toBeNull())
    expect(mainIds()).not.toContain(a)
    expect(mainIds()).not.toContain(b)
  })

  it('一番下へ人が戻ると、隠していた行が描かれて、知らせは消える', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const seq = nextSeq()
    await arriveOther(w, seq)
    humanBottom(f)
    await waitFor(() => expect(mainIds()).toContain(seq))
    expect(noticeBtn(f)).toBeNull()
  })

  it('つなぎ直し（resync）の取り直しで入った新しい行も、上を読んでいる間は描かない（R3）', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const seq = nextSeq()
    addSilently(w, seq)
    await resync(w)
    expect(mainIds()).not.toContain(seq)
    expect(noticeBtn(f)).not.toBeNull()
  })

  it('「最新のメッセージへ」で一覧を丸ごと入れかえたら、全部描く。知らせは出ない（丸ごと入れかえ・N34）', async () => {
    const w = makeJumpWorld({ count: 150 })
    const { openAt, waitMainRow } = await import('./test/jumpWorld.tsx')
    await openAt('/w/3/c/7?at=75')
    await waitMainRow(75)
    await connect()
    const f = adoptFrame()
    fireResize()
    await settleFor(60)
    const user = (await import('@testing-library/user-event')).default.setup()
    await user.click(screen.getByRole('button', { name: J.LATEST }))
    await waitFor(() => expect(mainIds().at(-1)).toBe(150), { timeout: 8000 })
    expect(noticeBtn(f)).toBeNull()
    expect(w.latestCount()).toBeGreaterThan(0)
  }, 30000)

  it('編集・リアクション・古い分の読み足しは、隠さない。隠している行は隠れたまま', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const seq = nextSeq()
    await arriveOther(w, seq)
    w.base.editExt(70, '直した本文')
    await pushChanged(w)
    await waitFor(() => expect(queryMainRow(70)?.textContent ?? '').toContain('直した本文'))
    expect(mainIds()).not.toContain(seq)
    const first = mainIds()[0] as number
    const older = screen.getAllByRole('button', { name: J.OLDER }).filter((b) => frame().contains(b))[0]
    fireEvent.click(older as HTMLElement)
    await waitFor(() => expect(mainIds()[0]).toBeLessThan(first), { timeout: 8000 })
    expect(mainIds()).not.toContain(seq)
    expect(noticeBtn(f)).not.toBeNull()
  })

  it('隠している行の編集は、描かれる時に新しい形で出る', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const seq = nextSeq()
    await arriveOther(w, seq)
    w.base.editExt(seq, '隠している間に直された')
    await pushChanged(w)
    fireEvent.click(noticeBtn(f) as HTMLElement)
    await waitFor(() => expect(queryMainRow(seq)?.textContent ?? '').toContain('隠している間に直された'))
  })

  it('枠が隠れている間は知らせを出さない。出たら、隠した行はそのままで知らせが出る（R6・fixlist 10）', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const seq = nextSeq()
    await arriveOther(w, seq)
    expect(noticeBtn(f)).not.toBeNull()
    f.hide()
    fireResize()
    await settleFor(40)
    expect(noticeBtn(f)).toBeNull()
    f.show()
    fireResize()
    await waitFor(() => expect(noticeBtn(f)).not.toBeNull())
    expect(mainIds()).not.toContain(seq)
  })

  it('隠している行の日付の線・未読の線は、描くまで出ない。描いたら日付の線は出る（未読の線は、描いたあとに見ているので引かない＝Q-463。R7・fixlist 8・G：日をまたぐ）', async () => {
    // 80 件はほかの人（既読済み）。次の日の新着を隠す。
    const w = makeJumpWorld({ count: 80, readSeq: 80 })
    startSeq(80)
    const { openAt, waitMainRow } = await import('./test/jumpWorld.tsx')
    await openAt('/w/3/c/7')
    await waitMainRow(80)
    await connect()
    const f = adoptFrame()
    fireResize()
    await settleFor(30)
    await startReading(f, 300)
    const dateLines = () => within(frame()).queryAllByRole('separator').length
    const before = dateLines()
    const seq = nextSeq()
    const lines = unreadLines()
    expect(lines.length).toBe(0)
    // 数日あとの新着（日付の線が要る）
    w.base.msgs.push(tmk(seq, { user: { id: 2, display_name: '鈴木 次郎' }, time: new Date(2027, 0, 5, 9, 0).toISOString() }))
    const { pushMessage } = await import('./test/hideWorld.tsx')
    const calls = w.afterCount()
    pushMessage(seq)
    await waitFor(() => expect(w.afterCount()).toBeGreaterThan(calls))
    await settleFor(60)
    expect(mainIds()).not.toContain(seq)
    expect(dateLines(), '隠している行の日付の線は描かない').toBe(before)
    expect(unreadLines().length, '隠している行の前の「ここから未読」は描かない').toBe(0)
    fireEvent.click(noticeBtn(f) as HTMLElement)
    await waitFor(() => expect(mainIds()).toContain(seq))
    expect(dateLines(), '描いたら日付の線も出る').toBeGreaterThan(before)
    await settleFor(60)
    expect(unreadLines().length, '描いたあとに見ているので、未読の線は引かない（Q-463）').toBe(0)
  })

  it('途中を出している間は、新着を足さず、知らせも出さない。最新まで読み足したあと、上を読んでいれば隠す', async () => {
    const { openMiddle } = await import('./test/hideWorld.tsx')
    const { w, f } = await openMiddle(150, 75)
    const seq = nextSeq()
    const before = w.afterCount()
    w.addNewer(seq, seq)
    const { pushMessage } = await import('./test/hideWorld.tsx')
    pushMessage(seq)
    await settleFor(120)
    expect(w.afterCount()).toBe(before)
    expect(noticeBtn(f)).toBeNull()
    expect(mainIds()).not.toContain(seq)
    // 新しい分のボタンで最新まで届くと、途中でなくなる。その後、上を読んでいる間の新着は隠す。
    for (let i = 0; i < 4 && screen.queryByRole('button', { name: J.NEWER }) !== null; i++) {
      fireEvent.click(screen.getByRole('button', { name: J.NEWER }))
      await waitFor(() => expect(screen.queryByRole('button', { name: /読み込んでいます/ })).toBeNull(), { timeout: 8000 })
      await settleFor(60)
    }
    await waitFor(() => expect(mainIds().at(-1)).toBe(seq), { timeout: 8000 })
    humanTo(f, 300)
    await settleFor(40)
    const next = nextSeq()
    await arriveOther(w, next)
    expect(mainIds()).not.toContain(next)
    expect(noticeBtn(f)).not.toBeNull()
  }, 60000)
})

describe('読み上げの場所（role="status"）は、いつも DOM にある（K10）', () => {
  it('読み込み中から、知らせの出入りのあいだ、同じ要素のまま。文字だけが入れかわる', async () => {
    const w = makeJumpWorld({ messages: trange(1, 80) })
    const hold = w.hold(LATEST_URL)
    renderApp('/w/3/c/7')
    await waitFor(() => expect(document.querySelector('.ws-messages')).not.toBeNull())
    const early = statusAfter(document.querySelector('.ws-messages') as HTMLElement)
    expect(early, '読み込み中にも読み上げの場所がある').not.toBeNull()
    hold.open()
    await screen.findByRole('region', { name: '会話のメッセージ' })
    await connect()
    const f = adoptFrame()
    fireResize()
    await settleFor(40)
    const same = statusAfter(f)
    expect(same).toBe(early)
    expect(same?.textContent).toBe('')
    await startReading(f, 300)
    const seq = nextSeq()
    await arriveOther(w, seq)
    expect(statusAfter(f)).toBe(early)
    expect(statusAfter(f)?.textContent).not.toBe('')
    fireEvent.click(noticeBtn(f) as HTMLElement)
    await waitFor(() => expect(noticeBtn(f)).toBeNull())
    expect(statusAfter(f)).toBe(early)
    expect(statusAfter(f)?.textContent).toBe('')
  }, 30000)
})

describe('知らせが消える時のフォーカス・2 回押し', () => {
  it('知らせにフォーカスがあって、押して消えたら、フォーカスは枠へ移る（ほかの消えるボタンと同じ）', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    await arriveOther(w, nextSeq())
    const btn = noticeBtn(f) as HTMLElement
    btn.focus()
    expect(btn).toHaveFocus()
    fireEvent.click(btn)
    await waitFor(() => expect(noticeBtn(f)).toBeNull())
    expect(f.frame).toHaveFocus()
  })

  it('知らせにフォーカスがあって、自分の行で全部描いて消えた時も、フォーカスは枠へ移る', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    await arriveOther(w, nextSeq())
    const btn = noticeBtn(f) as HTMLElement
    btn.focus()
    await arriveOwnOtherTab(w, nextSeq())
    await waitFor(() => expect(noticeBtn(f)).toBeNull())
    expect(f.frame).toHaveFocus()
  })

  it('枠が 60px より低い間は、知らせを画面から外す。フォーカスは枠へ移り、60px に戻れば、また出る（L-109・R11） /B8', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    await arriveOther(w, nextSeq())
    ;(noticeBtn(f) as HTMLElement).focus()
    f.setClientHeight(59)
    fireResize()
    await waitFor(() => expect(noticeBtn(f)).toBeNull())
    expect(statusAfter(f)?.textContent).toBe('')
    expect(f.frame).toHaveFocus()
    f.setClientHeight(60)
    fireResize()
    await waitFor(() => expect(noticeBtn(f)).not.toBeNull())
  })

  it('丸の上で回したホイールは、回した分だけ枠を動かす。元の動きは止める（2 倍動かさない）。Ctrl を押しながらなら触らない（L-109・R12）', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    await arriveOther(w, nextSeq())
    const btn = noticeBtn(f) as HTMLElement
    // 単位は、px・行（1 行 16px）・画面（枠の高さ 500px）。
    for (const [deltaY, deltaMode, moved] of [[-100, 0, 100], [-3, 1, 48], [-1, 2, 500]]) {
      const before = f.fromBottom()
      expect(fireEvent.wheel(btn, { deltaY, deltaMode })).toBe(false)
      expect(f.fromBottom() - before).toBe(moved)
    }
    const before = f.fromBottom()
    // 拡大・横の動き・履歴の移動には触らない。
    for (const key of ['ctrlKey', 'shiftKey', 'altKey', 'metaKey']) {
      expect(fireEvent.wheel(btn, { deltaY: -100, [key]: true })).toBe(true)
    }
    // 横だけなら、動かさないが止める。止められない（もうブラウザーが動かしている）なら、重ねて動かさない。
    expect(fireEvent.wheel(btn, { deltaX: 50, deltaY: 0 })).toBe(false)
    fireEvent.wheel(btn, { deltaY: -100, cancelable: false })
    expect(f.fromBottom()).toBe(before)
    // 動かした先で保つ（あとの置き直しで、元の場所へ戻らない）。
    await settleFor(700)
    expect(f.fromBottom()).toBe(before)
  })

  it('同じ描き直しの前に 2 回押しても、一番下へ書くのは 1 回・行は二重に描かれない', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    const a = nextSeq()
    await arriveOther(w, a)
    const btn = noticeBtn(f) as HTMLElement
    f.clearRecords()
    const { act } = await import('@testing-library/react')
    act(() => {
      btn.click()
      btn.click()
    })
    await settleFor(80)
    expect(f.writes.filter((v) => v === 0).length).toBe(1)
    expect(mainIds().filter((id) => id === a)).toHaveLength(1)
    expect(noticeBtn(f)).toBeNull()
  })

  it('消えたあとの古い知らせ（取り外された要素）への click は何も起こさない', async () => {
    const { w, f } = await openMain(80)
    await startReading(f, 300)
    await arriveOther(w, nextSeq())
    const old = noticeBtn(f) as HTMLElement
    fireEvent.click(old)
    await waitFor(() => expect(noticeBtn(f)).toBeNull())
    // 上を読み直して、また新着を隠す。古い要素の click は、新しい隠す間に影響しない。
    humanTo(f, 300)
    await settleFor(40)
    const seq = nextSeq()
    await arriveOther(w, seq)
    f.clearRecords()
    old.click()
    await settleFor(40)
    expect(mainIds()).not.toContain(seq)
    expect(f.writes).toEqual([])
    expect(noticeBtn(f)).not.toBeNull()
  })
})

describe('スレッドの列にも、本流とは別に知らせが出る（K10）', () => {
  it('スレッドの列で上を読んでいる間に、ほかの人の返信が来ても描かず、スレッドの列に知らせが出る。本流には出ない', async () => {
    const { w, mainF, threadF } = await openThreadWorld(30)
    await startReading(threadF, 300)
    const id = await replyArrives(w)
    expect(replyIds()).not.toContain(id)
    expect(noticeBtn(threadF)).not.toBeNull()
    expect(noticeBtn(mainF), '本流には出ない').toBeNull()
    expect(columnOf(threadF)).not.toBe(columnOf(mainF))
    // 押すと、スレッドの列だけ一番下へ行って描く。
    fireEvent.click(noticeBtn(threadF) as HTMLElement)
    await waitFor(() => expect(replyIds()).toContain(id))
    expect(noticeBtn(threadF)).toBeNull()
    expect(threadF.fromBottom()).toBeLessThanOrEqual(2)
  }, 30000)

  it('本流とスレッドの列で、別々に隠す・別々に出す', async () => {
    const { w, mainF, threadF } = await openThreadWorld(30)
    await startReading(threadF, 300)
    await startReading(mainF, 300)
    const reply = await replyArrives(w)
    const seq = nextSeq()
    await arriveOther(w, seq)
    expect(noticeBtn(threadF)).not.toBeNull()
    expect(noticeBtn(mainF)).not.toBeNull()
    // スレッドの知らせを押しても、本流の隠した行は描かない。
    fireEvent.click(noticeBtn(threadF) as HTMLElement)
    await waitFor(() => expect(replyIds()).toContain(reply))
    expect(mainIds()).not.toContain(seq)
    expect(noticeBtn(mainF)).not.toBeNull()
    fireEvent.click(noticeBtn(mainF) as HTMLElement)
    await waitFor(() => expect(mainIds()).toContain(seq))
  }, 30000)

  it('スレッドの列で、自分の返信が別のタブから来たら、隠していた返信も全部描く', async () => {
    const { w, threadF } = await openThreadWorld(30)
    await startReading(threadF, 300)
    const other = await replyArrives(w)
    expect(replyIds()).not.toContain(other)
    const mine = await replyArrives(w, { id: 1, display_name: '山田 太郎' })
    await waitFor(() => expect(replyIds()).toEqual(expect.arrayContaining([other, mine])))
    expect(noticeBtn(threadF)).toBeNull()
  }, 30000)
})

// ---- 状態 × 出来事の表（spec-k10.md）----

describe('状態 × 出来事の表：空きがない', () => {
  const cells = allCells()

  it('表は、状態 25 行 × 出来事 40 列の全マスが埋まっている（空欄と「起きない」を区別する）', () => {
    expect(STATES.map((s) => s.id)).toEqual([
      'S1', 'S2', 'S3', 'S4', 'S5a', 'S5b', 'S5c', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11', 'S12',
      'S13', 'S14', 'S15', 'S16', 'S16b', 'S17', 'S18', 'S19', 'S20', 'S21', 'S22',
    ])
    expect(EVENTS).toHaveLength(40)
    for (const s of STATES) {
      expect(Object.keys(TABLE[s.id]).sort(), `${s.id} の行`).toEqual(EVENTS.map((e) => e.id).sort())
      for (const e of EVENTS) {
        expect(TABLE[s.id][e.id], `${s.id}×${e.id}`).toBeTruthy()
      }
    }
    expect(cells).toHaveLength(STATES.length * EVENTS.length)
  })

  it('起こりえないマスと後回しのマスは、全部に理由が書いてある。理由は 1 マスごとに、時系列か決まりの名前を含む', () => {
    const todos = cells.filter((c) => c.kind === 'todo' || c.kind === 'later')
    expect(todos.length).toBeGreaterThan(0)
    for (const c of todos) {
      expect(c.reason.length, `${c.state}×${c.event} の理由`).toBeGreaterThan(30)
    }
  })

  it('別のファイルで見るマスは、そのファイルに [状態×出来事] の見出しのテストがある', () => {
    const others = cells.filter((c) => c.kind === 'other')
    expect(others.length).toBe(4)
    for (const c of others) {
      const src = Object.entries(testSources).find(([p]) => p.endsWith(c.file))?.[1] ?? ''
      expect(src, `${c.file} の中に ${cellTitle(c.state, c.event)}`).toContain(cellTitle(c.state, c.event))
    }
  })

  it('テストにするマスの数と、todo にするマスの数と、別のファイルのマスの数を足すと、全マス', () => {
    const t = cells.filter((c) => c.kind === 'test').length
    const d = cells.filter((c) => c.kind === 'todo').length
    const o = cells.filter((c) => c.kind === 'other').length
    const l = cells.filter((c) => c.kind === 'later').length
    expect(t + d + o + l).toBe(1000)
    // 表の本体（hideMatrixTable.ts）から数えた数：テスト 720・起こりえない 208・別のファイル 4・後回し 68
    expect([t, d, o, l]).toEqual([720, 208, 4, 68])
  })

  it('全マスのテストは、状態ごとのファイル（hideMatrix.s*.pane.test.tsx）が、全部の状態を 1 回ずつ受け持つ', () => {
    const owned: string[] = []
    for (const [path, src] of Object.entries(testSources)) {
      if (!/hideMatrix\.s\d+[a-z]?(-s\d+)?\.pane\.test\.tsx$/.test(path)) {
        continue
      }
      const m = /registerStates\(\[([^\]]*)\]\)/.exec(src)
      owned.push(...(m?.[1] ?? '').split(',').map((s) => s.trim().replace(/'/g, '')).filter((s) => s !== ''))
    }
    expect(owned.sort()).toEqual(STATES.map((s) => s.id).sort())
  })
})

// 1 マス 1 本のテストは、状態ごとに分けた hideMatrix.s*.pane.test.tsx にある（同時に走らせる。Q-508）。

// ---- くり返し（出来事を乱数で並べる）----
// 毎回確かめる決まり：
//   ① 描く行は、一覧の先頭（最初に描いた行）からの続き（cut があれば cut まで。なければ全部）
//   ② 隠した行は 1 つも落ちない（一番下へ戻したあと、サーバーにある行は全部描かれている。描いた行は、消された以外、消えない）
//   ③ 知らせは、隠す間で・後ろに本物の行があり・枠が見えている時だけ出る。その時は必ず出る
//   ④ 既読は、描いた行まで（描いた一番大きい番号を、越えない）
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('くり返し：出来事を乱数で並べて、不変条件（N1〜N15）を毎回確かめる', () => {
  const STEPS = 14
  for (const seed of [11, 23, 37, 41]) {
    it(`seed ${seed}：${STEPS} 手`, async () => {
      const { pushMessage } = await import('./test/hideWorld.tsx')
      const rand = rng(seed)
      // 45 は初めはない（N14：境目より前の番号の行が、あとから届く場面のため。届いたら描く）。
      const { w, f } = await openMain(80, { messages: othersRows(80).filter((m) => m.seq !== 45), readSeq: 50 })
      let lateIn = false
      const FIRST = 30 // 最初に描かれる一番古い行（新しい 50 件。45 がない分、30 から）
      const tombstones = new Set<number>()
      const everDrawn = new Set<number>(mainIds())
      let reading = false
      let cut: number | null = null
      let visible = true
      const alive = (): number[] =>
        w.base.msgs
          .filter((m) => m.parent_id === null && (!m.deleted || w.base.liveReplies(m.id).length > 0))
          .map((m) => m.seq)
          .sort((x, y) => x - y)
      const maxAlive = (): number => Math.max(0, ...alive())
      const log: string[] = []
      const check = async (step: string) => {
        await settleFor(40)
        const a = alive()
        const expected = a.filter((s) => s >= FIRST && (cut === null || s <= cut))
        const ids = mainIds()
        const where = `seed ${seed} / ${log.join(' → ')} / ${step}`
        // ① 描く行は、先頭からの続き
        expect(ids, `① 先頭からの続き：${where}`).toEqual(expected)
        // ② 一度描いた行は、消された以外は消えない
        for (const id of everDrawn) {
          if (a.includes(id)) {
            expect(ids, `② 描いた行が落ちた ${id}：${where}`).toContain(id)
          }
        }
        ids.forEach((id) => everDrawn.add(id))
        // ③ 知らせ
        const hiddenReal = a.some((s) => cut !== null && s > cut && !tombstones.has(s))
        const shouldShow = reading && cut !== null && visible && hiddenReal
        await waitFor(() => expect(noticeBtn(f) !== null, `③ 知らせ ${shouldShow ? '出る' : '出ない'}：${where}`).toBe(shouldShow), { timeout: 3000 })
        // N12 送った既読の番号は戻らない・N13 ほかの会話の出来事で、この会話の既読を変えない（ほかの会話の既読は 1 つも送らない）
        const allReads = w.readSeqs()
        allReads.reduce((p, c) => {
          expect(c, `N12 既読の番号は戻らない：${where}`).toBeGreaterThanOrEqual(p)
          return Math.max(p, c)
        }, 0)
        expect(w.readSeqs(8), `N13 ほかの会話の既読は送らない：${where}`).toEqual([])
        // ④ 既読は描いた行まで
        const reads = w.readSeqs()
        if (reads.length > 0) {
          expect(Math.max(...reads), `④ 既読は描いた行まで：${where}`).toBeLessThanOrEqual(Math.max(...ids))
        }
      }
      await check('初め')
      for (let i = 0; i < STEPS; i++) {
        const r = rand()
        if (r < 0.28) {
          const seq = nextSeq()
          log.push(`他人${seq}`)
          await arriveOther(w, seq)
        } else if (r < 0.34) {
          const seq = nextSeq()
          log.push(`自分${seq}`)
          await arriveOwnOtherTab(w, seq)
          if (reading) {
            cut = maxAlive()
          }
        } else if (r < 0.4) {
          const seq = nextSeq()
          log.push(`墓標${seq}`)
          tombstones.add(seq)
          await arriveTombstone(w, seq)
        } else if (r < 0.48) {
          const live = alive().filter((s) => s >= FIRST && !tombstones.has(s) && !w.base.find(s)?.deleted)
          const target = live[Math.floor(rand() * live.length)]
          if (target === undefined) {
            continue
          }
          log.push(`消す${target}`)
          w.base.deleteExt(target)
          await pushChanged(w)
        } else if (r < 0.6) {
          if (!visible) {
            continue
          }
          log.push('上へ')
          if (!reading) {
            humanTo(f, 300)
            reading = true
            cut = maxAlive()
          } else {
            humanTo(f, 200 + Math.floor(rand() * 200))
          }
        } else if (r < 0.68) {
          if (!visible) {
            continue
          }
          log.push('下へ')
          humanBottom(f)
          reading = false
          cut = null
        } else if (r < 0.8) {
          const btn = noticeBtn(f)
          if (btn === null) {
            continue
          }
          log.push('押す')
          fireEvent.click(btn)
          reading = false
          cut = null
        } else if (r < 0.88) {
          log.push(visible ? '隠れる' : '出る')
          if (visible) {
            f.hide()
          } else {
            f.show()
          }
          fireResize()
          visible = !visible
        } else if (r < 0.92) {
          const seq = nextSeq()
          log.push(`取り直し${seq}`)
          addSilently(w, seq)
          await resync(w)
        } else if (r < 0.96) {
          // N13：ほかの会話（8）の新着の知らせ。この会話の描く行・知らせ・既読は変わらない。
          log.push('ほかの会話の新着')
          pushMessage(5000, 8)
          await settleFor(60)
        } else if (!lateIn) {
          // N14（Q-501）：境目より前の番号（45）の行が、あとから届く。届き方は「取り直しの返事の中」（送ったあとの取り直しで、
          // 自分の行より前に、ほかの人の行が入る形）。描く（知らせは出さない）。
          lateIn = true
          log.push('遅れて 45（取り直しの返事の中）')
          let used = false
          const afterCalls: string[] = []
          const row45 = tmk(45, { user: jiroUser })
          w.base.msgs.push(row45)
          w.when(
            AFTER,
            async () => {
              // 規則の関数が受け取るのは、要求の本体だけ（GET は空）。呼び出しの中身（URL）は w.lastCall から取る。
              const call: JumpCall = w.lastCall
              used = true
              afterCalls.push(call.url)
              const res = await w.dispatchDefault(call)
              const body = (await res.json()) as { messages: unknown[] }
              body.messages = [JSON.parse(JSON.stringify({ ...row45, reply_count: 0, last_reply_at: null })), ...body.messages]
              return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
            },
            1,
          )
          await resync(w)
          expect(used, 'N14 の準備：取り直しの返事に 45 を入れた').toBe(true)
          if (process.env.HM_TRACE === '1') {
            // 切り分けの記録：取り直しの URL・一覧にまぜた結果（45 が入ったか）。
            console.log(
              'N14 記録',
              `seed ${seed}`,
              '差しこんだ呼び出し',
              JSON.stringify(afterCalls),
              'after= の全呼び出し',
              JSON.stringify(w.queries().filter((q) => q.startsWith('after='))),
              '描いている行の 43〜47',
              JSON.stringify(mainIds().filter((id) => id >= 43 && id <= 47)),
              'cut',
              cut,
              'ほかの未読を隠している',
              reading,
            )
          }
        } else {
          log.push('取り直し（何も足さない）')
          await resync(w)
        }
        await check(`${i + 1} 手目`)
      }
      // 終わりに、一番下へ戻す：隠した行は 1 つも落ちず、全部描かれる。
      if (!visible) {
        f.show()
        fireResize()
        visible = true
      }
      humanBottom(f)
      reading = false
      cut = null
      log.push('終わりに下へ')
      await check('終わり')
      const last = alive().at(-1) as number
      expect(mainIds().at(-1), '② 一番下へ戻したら、サーバーの一番新しい行まで描かれる').toBe(last)
    }, 120000)
  }
})

// N15：本流とスレッドの列は、それぞれ別に隠して、別に知らせる。出来事を乱数で並べ、毎回、列ごとに ①（先頭からの続き）・②（落ちない）・③（知らせ）を確かめる。
describe('くり返し：本流とスレッドの列を乱数で並べて、列ごとに別に隠す（N15）', () => {
  const STEPS = 14
  for (const seed of [5, 17, 29]) {
    it(`seed ${seed}：${STEPS} 手`, async () => {
      const rand = rng(seed)
      const { w, mainF, threadF } = await openThreadWorld(60)
      type Col = { f: typeof mainF; reading: boolean; cut: number | null; drawn: Set<number> }
      const main: Col = { f: mainF, reading: false, cut: null, drawn: new Set(mainIds()) }
      const thread: Col = { f: threadF, reading: false, cut: null, drawn: new Set(replyIds()) }
      const aliveMain = (): number[] => w.base.msgs.filter((m) => m.parent_id === null && (!m.deleted || w.base.liveReplies(m.id).length > 0)).sort((a, b) => a.seq - b.seq).map((m) => m.id)
      const aliveReplies = (): { id: number; seq: number }[] =>
        w.base.liveReplies(10).map((m) => ({ id: m.id, seq: m.seq }))
      const log: string[] = []
      const check = async (step: string) => {
        await settleFor(60)
        const where = `seed ${seed} / ${log.join(' → ')} / ${step}`
        // 本流：先頭（最初に描いた行）からの続き（cut まで）。
        const mids = mainIds()
        const mainAlive = aliveMain()
        const mainStart = mids[0] ?? 1
        const mainCut = main.cut
        expect(mids, `N15 ① 本流が先頭からの続き：${where}`).toEqual(mainAlive.filter((id) => id >= mainStart && (mainCut === null || id <= mainCut)))
        mids.forEach((id) => main.drawn.add(id))
        for (const id of main.drawn) {
          if (mainAlive.includes(id)) {
            expect(mids, `N2 本流の描いた行が落ちた ${id}：${where}`).toContain(id)
          }
        }
        // スレッドの列：先頭からの続き（cut の返信の seq まで）。
        const rids = replyIds()
        const rep = aliveReplies()
        const cutSeq = thread.cut
        const startIdx = rep.findIndex((r) => r.id === rids[0])
        const wantReplies = rep.filter((r, i) => (rids.length === 0 ? false : i >= startIdx) && (cutSeq === null || r.seq <= cutSeq)).map((r) => r.id)
        expect(rids, `N15 ① スレッドの列が先頭からの続き：${where}`).toEqual(wantReplies)
        rids.forEach((id) => thread.drawn.add(id))
        // ③ 知らせは、列ごとに別（片方の出来事で、もう片方の知らせは変わらない）。
        const mainHidden = main.cut !== null && mainAlive.some((id) => id > (main.cut as number))
        const threadHidden = thread.cut !== null && rep.some((r) => r.seq > (thread.cut as number))
        await waitFor(() => expect(noticeBtn(mainF) !== null, `N15 ③ 本流の知らせ：${where}`).toBe(main.reading && mainHidden), { timeout: 3000 })
        await waitFor(() => expect(noticeBtn(threadF) !== null, `N15 ③ スレッドの列の知らせ：${where}`).toBe(thread.reading && threadHidden), { timeout: 3000 })
      }
      await check('初め')
      for (let i = 0; i < STEPS; i++) {
        const r = rand()
        if (r < 0.2) {
          const seq = nextSeq()
          log.push(`本流に他人${seq}`)
          await arriveOther(w, seq)
        } else if (r < 0.4) {
          log.push('スレッドに他人の返信')
          await replyArrives(w)
        } else if (r < 0.5) {
          log.push('本流を上へ')
          if (!main.reading) {
            humanTo(mainF, 300)
            main.reading = true
            main.cut = Math.max(...aliveMain())
          } else {
            humanTo(mainF, 200 + Math.floor(rand() * 200))
          }
        } else if (r < 0.6) {
          log.push('スレッドを上へ')
          if (!thread.reading) {
            humanTo(threadF, 300)
            thread.reading = true
            thread.cut = Math.max(...aliveReplies().map((x) => x.seq))
          } else {
            humanTo(threadF, 200 + Math.floor(rand() * 200))
          }
        } else if (r < 0.7) {
          log.push('本流を下へ')
          humanBottom(mainF)
          main.reading = false
          main.cut = null
        } else if (r < 0.8) {
          log.push('スレッドを下へ')
          humanBottom(threadF)
          thread.reading = false
          thread.cut = null
        } else if (r < 0.9) {
          const btn = noticeBtn(mainF)
          if (btn === null) {
            continue
          }
          log.push('本流の知らせを押す')
          fireEvent.click(btn)
          main.reading = false
          main.cut = null
        } else {
          const btn = noticeBtn(threadF)
          if (btn === null) {
            continue
          }
          log.push('スレッドの知らせを押す')
          fireEvent.click(btn)
          thread.reading = false
          thread.cut = null
        }
        await check(`${i + 1} 手目`)
      }
      humanBottom(mainF)
      humanBottom(threadF)
      main.reading = false
      main.cut = null
      thread.reading = false
      thread.cut = null
      log.push('終わりに両方下へ')
      await check('終わり')
      expect(mainIds().at(-1), 'N2 本流：一番新しい行まで描かれる').toBe(aliveMain().at(-1))
      expect(replyIds().at(-1), 'N2 スレッドの列：一番新しい返信まで描かれる').toBe(aliveReplies().at(-1)?.id)
    }, 120000)
  }
})

// Q-526 ①：開いている一覧の新しい側が全部消されて 0 件になっても、古い分がまだあるなら「まだメッセージがありません」にしない。
describe('0 件になっても古い分があるなら、読み込むボタンを出す（Q-526 ①）', () => {
  it('開いた最新 50 件が全部ほかの人に消された → 「さらに古いメッセージを読み込む」が出て、「まだメッセージがありません」は出ない', async () => {
    const { w } = await openMain(80)
    // 決まりの根拠：F-11「見ている所を保つ」の「古い分」。会話が空なのではなく、まだ読んでいない古い分があるだけ。
    for (let i = 31; i <= 80; i++) w.base.deleteExt(i)
    await pushChanged(w)
    await waitFor(() => expect(screen.queryAllByRole('button', { name: J.OLDER }).length).toBeGreaterThan(0))
    expect(screen.queryByText(/まだメッセージがありません/)).toBeNull()
  })

  // 0 件のときは、知っている一番新しい番号の次より前を読む（useMiddleView.ts の loadOlder。Q-526 ①）。
  // 前は「messages.length === 0 なら何もしない」で、出たボタンを押しても黙って何もしなかった。
  it('開いた最新 50 件が全部消された → 出てきた「さらに古いメッセージを読み込む」を押すと、古い行が出る', async () => {
    const { w } = await openMain(80)
    for (let i = 31; i <= 80; i++) w.base.deleteExt(i)
    await pushChanged(w)
    await waitFor(() => expect(screen.queryAllByRole('button', { name: J.OLDER }).length).toBeGreaterThan(0))
    fireEvent.click(screen.getAllByRole('button', { name: J.OLDER })[0]!)
    await waitFor(() => expect(mainIds().length).toBeGreaterThan(0), { timeout: 2000 })
    expect(mainIds().every((id) => id <= 30)).toBe(true)
  })
})

// PR 前のレビューの指摘 1：新着の「ここから未読」の線は、届いた時には決めず、描いたあとの位置で決める（Q-463・K3b）。
describe('新着の未読の線は、描いたあとに決める（Q-463・レビューの指摘 1）', () => {
  it('帯の中（見ている扱い）で隠した → 窓のフォーカスが外れる → 一番下へ戻って描いた：見ていないので線を引き、既読にしない', async () => {
    const { w, f } = await openMain(80, { messages: othersRows(80), readSeq: 80 })
    await settleFor(60)
    expect(unreadLines()).toHaveLength(0)
    await startReading(f, 20)
    const seq = nextSeq()
    await arriveOther(w, seq)
    expect(mainIds()).not.toContain(seq)
    watch.focus = false
    humanBottom(f)
    await waitFor(() => expect(mainIds()).toContain(seq))
    await settleFor(60)
    expect(unreadLines()).toHaveLength(1)
    expect(Math.max(...w.readSeqs())).toBeLessThanOrEqual(80)
  })

  it('見ている間に一番下で届いた行は、線を引かない（今のまま）', async () => {
    const { w } = await openMain(80, { messages: othersRows(80), readSeq: 80 })
    await settleFor(60)
    expect(unreadLines()).toHaveLength(0)
    const seq = nextSeq()
    await arriveOther(w, seq)
    await waitFor(() => expect(mainIds()).toContain(seq))
    await settleFor(60)
    expect(unreadLines()).toHaveLength(0)
  })
})

// PR 前のレビューの指摘 4：送った文が隠れたまま（削除済みで cut より後ろ）でも、届いたことは分かる（薄いメッセージを片づける）。
describe('送った文が別のタブで消された（レビューの指摘 4）', () => {
  it('返事を待つ間に上を読み、その文が別のタブで消された：「送っています…」は片づき、返事が失敗しても「送れませんでした」にしない', async () => {
    const { deferred, pushMessage, waitFetched } = await import('./test/hideWorld.tsx')
    const { w, f } = await openMain(80)
    const hold = deferred()
    let key = ''
    w.base.on('POST /api/workspaces/3/conversations/7/messages', async (body) => {
      key = (body as { client_key: string }).client_key
      await hold.wait
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: '消される文' } })
    fireEvent.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(key).not.toBe(''))
    await settleFor(10)
    humanTo(f, 300)
    await settleFor(20)
    // 別のタブで、その文に返信が付いたあと、文が消された（返信が残るので、サーバーは削除済みの行〔墓標〕として返す）。
    const seq = nextSeq()
    w.base.msgs.push(tmk(seq, { deleted: true, body: '', client_key: key }))
    w.base.msgs.push(rep(1000 + seq, seq))
    const before = w.afterCount()
    pushMessage(seq)
    await waitFetched(w, before)
    await waitFor(() => expect(screen.queryByText('送っています…')).toBeNull())
    hold.open()
    await settleFor(150)
    expect(screen.queryByText('送れませんでした')).toBeNull()
  })
})

// Q-442・Q-500：送れた返事では一番下へ動かさない（一番下へ行くのは送った時だけ）。
describe('送れた返事では動かさない（Q-442・Q-500）', () => {
  it('送る → すぐ上へ戻って読む → 返事が届く：一番下へ書かず、読んでいる位置のまま。自分の行は描かれている', async () => {
    const { deferred } = await import('./test/hideWorld.tsx')
    const { w, f } = await openMain(80)
    const hold = deferred()
    w.base.on('POST /api/workspaces/3/conversations/7/messages', async () => {
      await hold.wait
      return undefined as unknown as Response
    })
    const seq = nextSeq()
    fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: '送る文' } })
    fireEvent.click(screen.getByRole('button', { name: '送信' }))
    await settleFor(10)
    humanTo(f, 300)
    await settleFor(20)
    f.clearRecords()
    hold.open()
    await waitFor(() => expect(mainIds()).toContain(seq))
    // 人の動きの待ち（400ms）が終わるのを過ぎても、一番下へは書かない。
    await settleFor(600)
    expect(f.writes.filter((v) => v === 0)).toEqual([])
    expect(f.fromBottom()).toBeGreaterThan(200)
  })
})
