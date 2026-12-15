/* oxlint-disable react/only-export-components */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useEffect, useRef, useState } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ConfirmBox, type ConfirmCloseReason } from './components/ConfirmBox.tsx'
import { allowFocusLoss } from './test/focusWatch.ts'
import { realArmTime } from './test/armTime.ts'

// このファイルのテストは、全部、本物の 0.5 秒（Q-331 ⑤。部品の表の 0.5 秒の列を確かめるため）。
realArmTime()

// 確かめの共通の部品 ConfirmBox のテスト（U-05・Q-331）。
// 根拠は設計書だけ（作りのコードは読んでいない）：
//   ・画面設計書 4.8「確かめの部品の表（ConfirmBox。U-05・Q-331）」の表と、その下の 4 つの箇条書き
//   ・機能定義書 U-05
//
// 表（4 行 × 6 列＝24 マス）の 1 マスを 1 本の it にする。it の名前は「<いまの状態> × <列の名前>：<表に書いた結果>」。
//
// 起きないマスと理由（it は作らない。空欄ではなく、起きないと決めたもの）：
//   ・開いて 0.5 秒未満 × 返事が届いた：まだ何も送っていない（元に戻せないボタンを受けていない）ので、返事は来ない
//   ・開いて 0.5 秒ちょうど・それ以上 × 返事が届いた：同じ。押すまでは送っていないので、返事は来ない
//   ・閉じた × 元に戻せないボタンを押す：もう画面にない（押せるボタンがない）
//   ・閉じた × 「やめる」を押す：同じ。もう画面にない
//   ・閉じた × Esc：確かめの中で押されたものだけを受けるが、中がもうない
//   ・閉じた × 日本語の変換中の Esc：同じ。中がもうない
//   ・閉じた × 画面ごと移った：閉じている確かめには、閉じるものがない（onClose を呼ぶ相手がいない）
//
// 試しの道具：Host が「使う側」のまねをする（開くボタン＋ ConfirmBox ＋ 返事待ち（busy）の持ち方）。
//   閉じるのは使う側：onClose で表示をやめる。返事は ctl.succeed()（成功：閉じる）・ctl.fail()（失敗：開いたまま文を出す）で起こす。
//   画面ごと移るのは、react-router の router.navigate で起こす（部品は場所（location.key）を見ているため）。
//
// 時間：vi.useFakeTimers()（本物の時間では進めない。テストが進めた分だけ）。0.5 秒は、確かめが画面に出た時から数える。
//   合否は「待ってから来なかった」で決めない。「受けない」「効かない」は、その場で（押した直後に）呼ばれていないこと、
//   さらにあとから必ず起きる目印（次に押した「やめる」で onClose が呼ばれた）の時点でも呼ばれていないことで確かめる。

const QUESTION = '本当に削除しますか？'
const ACT = '削除する'
const BUSY = '削除しています…'
const CANCEL = 'やめる'
const ERROR_TEXT = '削除できませんでした。'

// テストごとに作り直す、使う側の道具。
interface Ctl {
  onAct: Mock<() => void>
  onClose: Mock<(reason: ConfirmCloseReason) => void>
  outerKey: Mock<(event: unknown) => void>
  returnFocus: Mock<() => void>
  // 返事：成功（使う側が閉じる）／失敗（開いたまま文を出す）
  succeed: () => void
  fail: () => void
  // 戻す先。'opener'＝開いたボタン、'none'＝画面にない（null を返す）
  returnTo: 'opener' | 'none'
  initialFocus: 'question' | 'cancel' | undefined
  // 出し方（Q-332）。undefined＝ふだんの枠
  form: 'inline' | 'dialog' | undefined
  // true：押しても返事待ちにしない使う側（「移る」のように、押すと別の所で閉じる確かめのまね）
  noBusy: boolean
  // returnFocus が呼ばれた時に、問いの文がもう画面にないか
  questionGoneAtReturn: boolean[]
}

let ctl: Ctl

function Host() {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const openerRef = useRef<HTMLButtonElement>(null)
  // 返事の起こし方を、テストの側に渡す（描くたびに、今の open を見る形に付け替える）。
  useEffect(() => {
    ctl.succeed = () => {
      setBusy(false)
      setOpen(false)
    }
    ctl.fail = () => {
      setBusy(false)
      // 閉じている間に失敗が届いても、文は開いているときにだけ出す（使う側の決め）
      if (open) {
        setError(true)
      }
    }
  })
  return (
    <div data-testid="outer" onKeyDown={ctl.outerKey as unknown as React.KeyboardEventHandler}>
      <button
        ref={openerRef}
        type="button"
        onClick={() => {
          setError(false)
          setBusy(false)
          setOpen(true)
        }}
      >
        開く
      </button>
      <input aria-label="ほか" />
      {/* 部品は、出さない間も置いておき、open で開け閉めする（部品の受け口の決まり）。 */}
      <ConfirmBox
          open={open}
          question={QUESTION}
          actLabel={ACT}
          busyLabel={BUSY}
          cancelLabel={CANCEL}
          actKind="danger"
          busy={busy}
          initialFocus={ctl.initialFocus}
          form={ctl.form}
          onAct={() => {
            ctl.onAct()
            if (ctl.noBusy) {
              return
            }
            setError(false)
            setBusy(true)
          }}
          onClose={(reason: ConfirmCloseReason) => {
            ctl.onClose(reason)
            setOpen(false)
          }}
          returnFocus={() => {
            ctl.returnFocus()
            ctl.questionGoneAtReturn.push(screen.queryByText(QUESTION) === null)
            return ctl.returnTo === 'opener' ? openerRef.current : null
          }}
        >
          {error && <p role="alert">{ERROR_TEXT}</p>}
        </ConfirmBox>
    </div>
  )
}

// 出して、「開く」を押す（開く前に、開くボタンにフォーカスを置く＝人が押したのと同じ）。
function mount(opts: { returnTo?: 'opener' | 'none'; initialFocus?: 'question' | 'cancel'; form?: 'inline' | 'dialog'; noBusy?: boolean } = {}) {
  ctl = {
    onAct: vi.fn(),
    onClose: vi.fn(),
    outerKey: vi.fn(),
    returnFocus: vi.fn(),
    succeed: () => {},
    fail: () => {},
    returnTo: opts.returnTo ?? 'opener',
    initialFocus: opts.initialFocus,
    form: opts.form,
    noBusy: opts.noBusy ?? false,
    questionGoneAtReturn: [],
  }
  const router = createMemoryRouter([{ path: '*', element: <Host /> }], { initialEntries: ['/'] })
  render(<RouterProvider router={router} />)
  return router
}

const opener = () => screen.getByRole('button', { name: '開く' })
const other = () => screen.getByLabelText('ほか')
const question = () => screen.getByText(QUESTION)
const actButton = () => screen.getByRole('button', { name: ACT })
const busyButton = () => screen.getByRole('button', { name: BUSY })
const cancelButton = () => screen.getByRole('button', { name: CANCEL })
const gone = () => expect(screen.queryByText(QUESTION)).toBeNull()

function openBox() {
  act(() => opener().focus())
  fireEvent.click(opener())
  expect(question()).toBeInTheDocument()
}

// 時間を進める（部品の中の時計が動くよう、act の中で）。
async function wait(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
}

// 閉じたあとのフォーカスの戻しは、書き直しのあとに行われるので、少し進めてから確かめる。
const settle = () => wait(100)

// 日本語の変換中の Esc。
const composingEsc = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Escape', isComposing: true })
const esc = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Escape' })

// 画面ごと移る（戻る・進む・通知・切り替えのまね）。
async function moveAway(router: ReturnType<typeof createMemoryRouter>) {
  await act(async () => {
    await router.navigate('/elsewhere')
  })
}

// 押せない見た目（aria-disabled）。
const looksDisabled = (el: HTMLElement) => expect(el).toHaveAttribute('aria-disabled', 'true')
const looksEnabled = (el: HTMLElement) => expect(el).not.toHaveAttribute('aria-disabled', 'true')

// 返事待ちにする（0.5 秒たってから押す）。
async function enterBusy() {
  openBox()
  await wait(500)
  fireEvent.click(actButton())
  expect(ctl.onAct).toHaveBeenCalledTimes(1)
  busyButton()
}

beforeEach(() => {
  // 時計は止めておき、テストが進めた分だけ進める（本物の時間では進めない）。
  // 本物の時間でも進めると、PC が重いときに「499ms」の確かめの間に 1ms 以上進み、境目の結果がぶれる。
  vi.useFakeTimers()
})
afterEach(async () => {
  // テストの終わりの前に、閉じたあとのフォーカスの戻し（書き直しのあと）を終わらせる（迷子の見張りは、その後に判定するため）
  await act(async () => {
    vi.advanceTimersByTime(100)
  })
  vi.useRealTimers()
})

describe('いまの状態：開いて 0.5 秒未満', () => {
  // 時間は、開いた直後から 1 回だけ進める（細かく分けて進めると、時計の進みがずれて境目がぶれる）。
  it.each([0, 300, 499])('開いて 0.5 秒未満 × 元に戻せないボタンを押す：受けない（ボタンは薄い。Q-330）。開いて %ims', async (ms) => {
    mount()
    openBox()
    await wait(ms)
    looksDisabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).not.toHaveBeenCalled()
  })

  it('開いて 0.5 秒未満 × 元に戻せないボタンを押す：開いて 500ms ちょうどで、薄くなくなり受ける', async () => {
    mount()
    openBox()
    await wait(500)
    looksEnabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('開いて 0.5 秒未満 × 元に戻せないボタンを押す：受けないあいだ onAct は 1 度も呼ばれない（あとから起きる目印＝「やめる」の時点でも 0 回）', async () => {
    mount()
    openBox()
    await wait(300)
    fireEvent.click(actButton())
    fireEvent.click(actButton())
    // 目印：次に押した「やめる」で onClose が呼ばれる
    fireEvent.click(cancelButton())
    expect(ctl.onClose).toHaveBeenCalledTimes(1)
    expect(ctl.onAct).not.toHaveBeenCalled()
  })

  it('開いて 0.5 秒未満 × 「やめる」を押す：閉じる。開いたボタンへフォーカス', async () => {
    mount()
    openBox()
    await wait(300)
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
  })

  it('開いて 0.5 秒未満 × Esc：「やめる」と同じ（reason は escape・閉じる・開いたボタンへフォーカス）', async () => {
    mount()
    openBox()
    await wait(300)
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
  })

  it('開いて 0.5 秒未満 × 日本語の変換中の Esc：変換の取り消しだけ（閉じない）', async () => {
    mount()
    openBox()
    await wait(300)
    composingEsc(cancelButton())
    composingEsc(question())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(question()).toBeInTheDocument()
    // 目印：次に押した「やめる」だけが onClose を呼ぶ（変換中の Esc は 1 度も呼んでいない）
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
  })

  it('開いて 0.5 秒未満 × 画面ごと移った：閉じる（reason は move）', async () => {
    allowFocusLoss('画面ごと移るので、戻す先の決まったフォーカスはない（次の画面の頭から進む）')
    const router = mount()
    openBox()
    await wait(300)
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    expect(ctl.onAct).not.toHaveBeenCalled()
  })
})

describe('いまの状態：開いて 0.5 秒ちょうど・それ以上', () => {
  it('開いて 0.5 秒ちょうど・それ以上 × 元に戻せないボタンを押す：送る（返事待ちへ。ボタンは「〇〇しています…」）', async () => {
    mount()
    openBox()
    await wait(500)
    looksEnabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
    // 返事待ち：ボタンの文が替わり、押せない見た目になる
    expect(screen.queryByRole('button', { name: ACT })).toBeNull()
    looksDisabled(busyButton())
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 元に戻せないボタンを押す：0.5 秒よりずっとあとでも送る', async () => {
    mount()
    openBox()
    await wait(5000)
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 「やめる」を押す：閉じる。開いたボタンへフォーカス', async () => {
    mount()
    openBox()
    await wait(500)
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
    expect(ctl.onAct).not.toHaveBeenCalled()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × Esc：「やめる」と同じ', async () => {
    mount()
    openBox()
    await wait(500)
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
    expect(ctl.onAct).not.toHaveBeenCalled()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 日本語の変換中の Esc：変換の取り消しだけ', async () => {
    mount()
    openBox()
    await wait(500)
    composingEsc(cancelButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(question()).toBeInTheDocument()
    // 目印：次の Esc（変換中でない）で初めて onClose が呼ばれる
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 画面ごと移った：閉じる', async () => {
    allowFocusLoss('画面ごと移るので、戻す先の決まったフォーカスはない（次の画面の頭から進む）')
    const router = mount()
    openBox()
    await wait(500)
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    expect(ctl.onAct).not.toHaveBeenCalled()
  })
})

describe('いまの状態：返事待ち', () => {
  it('返事待ち × 元に戻せないボタンを押す：受けない（2 回押しで二重に送らない）', async () => {
    mount()
    await enterBusy()
    fireEvent.click(busyButton())
    fireEvent.click(busyButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
    // 目印：失敗で返事待ちが終わったあと「やめる」を押すと onClose が呼ばれる。その時点でも onAct は 1 回のまま
    act(() => ctl.fail())
    fireEvent.click(cancelButton())
    expect(ctl.onClose).toHaveBeenCalledTimes(1)
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('返事待ち × 「やめる」を押す：効かない（開いたまま）', async () => {
    mount()
    await enterBusy()
    fireEvent.click(cancelButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(screen.getByText(QUESTION)).toBeInTheDocument()
    // 目印：失敗で返事待ちが終わったあとの「やめる」だけが onClose を呼ぶ（返事待ちの間の 1 回は数に入らない）
    act(() => ctl.fail())
    expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
  })

  it('返事待ち × Esc：効かない（開いたまま）', async () => {
    mount()
    await enterBusy()
    esc(busyButton())
    esc(cancelButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(screen.getByText(QUESTION)).toBeInTheDocument()
    // 目印：返事待ちが終わったあとの Esc だけが onClose を呼ぶ
    act(() => ctl.fail())
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
  })

  it('返事待ち × 日本語の変換中の Esc：変換の取り消しだけ', async () => {
    mount()
    await enterBusy()
    composingEsc(busyButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(screen.getByText(QUESTION)).toBeInTheDocument()
    // 目印：返事待ちが終わったあとの「やめる」で初めて onClose が呼ばれる
    act(() => ctl.fail())
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
  })

  it('返事待ち × 画面ごと移った：閉じる（送ったものは取り消さない）', async () => {
    allowFocusLoss('画面ごと移るので、戻す先の決まったフォーカスはない（次の画面の頭から進む）')
    const router = mount()
    await enterBusy()
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    // 送ったものは取り消さない＝送り直しも取り消しもしない（onAct は最初の 1 回のまま）
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('返事待ち × 返事が届いた（成功）：使う側が閉じる', async () => {
    allowFocusLoss('成功で閉じるのは使う側。フォーカスを戻す先は使う側が決める（この試しの使う側は決めない）')
    mount()
    await enterBusy()
    act(() => ctl.succeed())
    gone()
    // 閉じたのは使う側。部品が onClose を呼ぶわけではない
    expect(ctl.onClose).not.toHaveBeenCalled()
  })

  it('返事待ち × 返事が届いた（失敗）：開いたまま文を出す。もう一度送れる', async () => {
    mount()
    await enterBusy()
    act(() => ctl.fail())
    expect(question()).toBeInTheDocument()
    expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
    expect(ctl.onClose).not.toHaveBeenCalled()
    // 返事待ちが終わり、ボタンが元の文・押せる見た目に戻る（0.5 秒はとうに過ぎている）
    expect(screen.queryByRole('button', { name: BUSY })).toBeNull()
    looksEnabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(2)
  })
})

describe('いまの状態：閉じた（画面から消えた）', () => {
  it('閉じた × 返事が届いた：何もしない。画面もフォーカスも動かさない（U-02）', async () => {
    const router = mount()
    await enterBusy()
    // 返事待ちの間に、まず戻れる状態にして「やめる」で閉じる
    act(() => ctl.fail())
    fireEvent.click(cancelButton())
    gone()
    // 人が、ほかの入力欄へフォーカスを移した
    act(() => other().focus())
    const closeCalls = ctl.onClose.mock.calls.length
    // 閉じたあとに、成功の返事も失敗の返事も届く
    act(() => ctl.succeed())
    act(() => ctl.fail())
    gone()
    expect(screen.queryByText(ERROR_TEXT)).toBeNull()
    await settle()
    expect(other()).toHaveFocus()
    expect(ctl.onClose.mock.calls.length).toBe(closeCalls)
    expect(router.state.location.pathname).toBe('/')
  })

  it('閉じた × 返事が届いた：画面ごと移って閉じたあとの返事も、画面もフォーカスも動かさない', async () => {
    allowFocusLoss('画面ごと移るので、戻す先の決まったフォーカスはない（次の画面の頭から進む）')
    const router = mount()
    await enterBusy()
    await moveAway(router)
    gone()
    act(() => other().focus())
    act(() => ctl.succeed())
    act(() => ctl.fail())
    gone()
    await settle()
    expect(other()).toHaveFocus()
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    expect(router.state.location.pathname).toBe('/elsewhere')
  })
})

describe('表の下の決まり：開いたときのフォーカス', () => {
  it('開いたときのフォーカスは問いの文', async () => {
    mount()
    openBox()
    expect(question()).toHaveFocus()
  })

  it('initialFocus が cancel のとき（@channel の確かめ）は「やめる」（Enter のうっかりで送らない）', async () => {
    mount({ initialFocus: 'cancel' })
    openBox()
    expect(cancelButton()).toHaveFocus()
    // Enter を押した人のうっかり：フォーカスのあるボタンが押されても、送るボタンではない
    await wait(1000)
    expect(ctl.onAct).not.toHaveBeenCalled()
  })
})

describe('表の下の決まり：Esc は確かめの中で押されたものだけを受け、外側には渡さない', () => {
  it('確かめの中の Esc は、外側（スレッドの列・窓のまね）の keydown に渡さない', async () => {
    mount()
    const docListener = vi.fn()
    document.addEventListener('keydown', docListener)
    try {
      openBox()
      await wait(500)
      esc(cancelButton())
      expect(ctl.onClose.mock.calls).toEqual([['escape']])
      // 外側に Esc が届いていない
      expect(ctl.outerKey).not.toHaveBeenCalled()
      const escOnDoc = docListener.mock.calls.filter(([e]) => (e as KeyboardEvent).key === 'Escape')
      expect(escOnDoc).toHaveLength(0)
    } finally {
      document.removeEventListener('keydown', docListener)
    }
  })

  it('確かめの外で押された Esc は受けない（閉じない）', async () => {
    mount()
    openBox()
    await wait(500)
    esc(other())
    esc(opener())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(question()).toBeInTheDocument()
    // 目印：確かめの中の Esc で初めて onClose が呼ばれる
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
  })
})

describe('表の下の決まり：「やめる」・Esc のあとに戻す先', () => {
  it('returnFocus は、閉じて書き直したあと（問いの文が画面にないとき）に呼ばれる', async () => {
    mount()
    openBox()
    await wait(500)
    fireEvent.click(cancelButton())
    await settle()
    expect(ctl.returnFocus).toHaveBeenCalledTimes(1)
    expect(ctl.questionGoneAtReturn).toEqual([true])
    await settle()
    expect(opener()).toHaveFocus()
  })

  it('戻す先が画面にない（returnFocus が null）：エラーにならず閉じ、どこへも動かさない（「やめる」）', async () => {
    allowFocusLoss('戻す先が画面にないとき、動かさない決まり（フォーカスはページの頭に落ちる）')
    mount({ returnTo: 'none' })
    openBox()
    await wait(500)
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    gone()
    await settle()
    expect(opener()).not.toHaveFocus()
    await settle()
    expect(other()).not.toHaveFocus()
  })

  it('戻す先が画面にない（returnFocus が null）：エラーにならず閉じ、どこへも動かさない（Esc）', async () => {
    allowFocusLoss('戻す先が画面にないとき、動かさない決まり（フォーカスはページの頭に落ちる）')
    mount({ returnTo: 'none' })
    openBox()
    await wait(500)
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
    gone()
    await settle()
    expect(opener()).not.toHaveFocus()
    await settle()
    expect(other()).not.toHaveFocus()
  })

  it('人が自分でほかへフォーカスを移していたら、動かさない（「やめる」）', async () => {
    mount()
    openBox()
    await wait(500)
    act(() => other().focus())
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    gone()
    await settle()
    expect(other()).toHaveFocus()
    await settle()
    expect(opener()).not.toHaveFocus()
  })

  it('人が自分でほかへフォーカスを移していたら、動かさない（Esc）', async () => {
    mount()
    openBox()
    await wait(500)
    act(() => other().focus())
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
    gone()
    await settle()
    expect(other()).toHaveFocus()
    await settle()
    expect(opener()).not.toHaveFocus()
  })
})

describe('表の下の決まり：0.5 秒は、確かめが画面に出た時から数える。閉じて開き直したら数え直す', () => {
  it('閉じて開き直すと、0.5 秒を数え直す（300ms で受けず、開き直してから 500ms ちょうどで受ける）', async () => {
    mount()
    openBox()
    // 前の確かめでは 0.5 秒をとうに過ぎている
    await wait(2000)
    looksEnabled(actButton())
    fireEvent.click(cancelButton())
    gone()
    // 開き直す
    openBox()
    looksDisabled(actButton())
    await wait(300)
    fireEvent.click(actButton())
    expect(ctl.onAct).not.toHaveBeenCalled()
    await wait(199)
    fireEvent.click(actButton())
    expect(ctl.onAct).not.toHaveBeenCalled()
    await wait(1)
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('開く前にどれだけ時間がたっていても、画面に出た時から数える（出てすぐは受けない）', async () => {
    mount()
    // 確かめを出す前に、時間がたっている
    await wait(3000)
    openBox()
    looksDisabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).not.toHaveBeenCalled()
    // 目印：「やめる」の時点でも呼ばれていない
    fireEvent.click(cancelButton())
    expect(ctl.onClose).toHaveBeenCalledTimes(1)
    expect(ctl.onAct).not.toHaveBeenCalled()
  })
})

// 窓の形（Q-332）の表（画面設計書 4.8「確かめの部品の表」の 2 つ目の表）。3 行 × 3 列＝9 マスを 1 本ずつ。
// 起きないマス：閉じた × どの列も（窓も幕も、もう画面にない）。
describe('窓の形（Q-332）', () => {
  const backdrop = () => document.querySelector<HTMLElement>('.dialog-backdrop') as HTMLElement
  const dialog = () => screen.getByRole('alertdialog')
  const tab = (el: HTMLElement, shift = false) => fireEvent.keyDown(el, { key: 'Tab', shiftKey: shift })

  it('窓は警告の窓で、問いが窓の名前', () => {
    mount({ form: 'dialog' })
    openBox()
    expect(screen.getByRole('alertdialog', { name: QUESTION })).toHaveAttribute('aria-modal', 'true')
  })

  it('開いて 0.5 秒未満 × 後ろの暗い幕を押す：「やめる」と同じ（閉じて、開いたボタンへフォーカス）', async () => {
    mount({ form: 'dialog' })
    openBox()
    await wait(100)
    fireEvent.mouseDown(backdrop())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
  })

  it('開いて 0.5 秒未満 × 最後のボタンで Tab：最初のボタンへ回る', async () => {
    mount({ form: 'dialog' })
    openBox()
    act(() => cancelButton().focus())
    tab(cancelButton())
    expect(actButton()).toHaveFocus()
  })

  it('開いて 0.5 秒未満 × 最初のボタンで Shift+Tab：最後のボタンへ回る', async () => {
    mount({ form: 'dialog' })
    openBox()
    act(() => actButton().focus())
    tab(actButton(), true)
    expect(cancelButton()).toHaveFocus()
  })

  it('問いの文（開いたときのフォーカスの場所）で Shift+Tab：最後のボタンへ回る', async () => {
    mount({ form: 'dialog' })
    openBox()
    expect(question()).toHaveFocus()
    tab(question(), true)
    expect(cancelButton()).toHaveFocus()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 後ろの暗い幕を押す：「やめる」と同じ', async () => {
    mount({ form: 'dialog' })
    openBox()
    await wait(500)
    fireEvent.mouseDown(backdrop())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    expect(ctl.onAct).not.toHaveBeenCalled()
    gone()
    await settle()
    expect(opener()).toHaveFocus()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 最後のボタンで Tab：最初のボタンへ回る', async () => {
    mount({ form: 'dialog' })
    openBox()
    await wait(500)
    act(() => cancelButton().focus())
    tab(cancelButton())
    expect(actButton()).toHaveFocus()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 最初のボタンで Shift+Tab：最後のボタンへ回る', async () => {
    mount({ form: 'dialog' })
    openBox()
    await wait(500)
    act(() => actButton().focus())
    tab(actButton(), true)
    expect(cancelButton()).toHaveFocus()
  })

  it('返事待ち × 後ろの暗い幕を押す：効かない（開いたまま）', async () => {
    mount({ form: 'dialog' })
    await enterBusy()
    fireEvent.mouseDown(backdrop())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(dialog()).toBeInTheDocument()
    // あとから必ず起きる目印：返事（成功）で閉じたときにも、幕の押しは数えられていない
    act(() => ctl.succeed())
    gone()
    expect(ctl.onClose).not.toHaveBeenCalled()
    allowFocusLoss('成功で閉じるのは使う側。フォーカスを戻す先は使う側が決める（この試しの使う側は決めない）')
  })

  it('返事待ち × 最後のボタンで Tab：最初のボタンへ回る', async () => {
    mount({ form: 'dialog' })
    await enterBusy()
    act(() => cancelButton().focus())
    tab(cancelButton())
    expect(busyButton()).toHaveFocus()
  })

  it('返事待ち × 最初のボタンで Shift+Tab：最後のボタンへ回る', async () => {
    mount({ form: 'dialog' })
    await enterBusy()
    act(() => busyButton().focus())
    tab(busyButton(), true)
    expect(cancelButton()).toHaveFocus()
  })

  it('窓の中（幕でないところ）を押しても閉じない', async () => {
    mount({ form: 'dialog' })
    openBox()
    fireEvent.mouseDown(dialog())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(dialog()).toBeInTheDocument()
  })
})

describe('返事待ちにしない確かめの 2 回押し（U-05 ②）', () => {
  it('押しても画面が書き直されないうちの 2 回目は受けない（「移る」のすばやい 2 回押し）', async () => {
    mount({ noBusy: true })
    openBox()
    await wait(500)
    fireEvent.click(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('画面が書き直されたあとは、また押せる（押せないまま残らない）', async () => {
    mount({ noBusy: true })
    openBox()
    await wait(500)
    fireEvent.click(actButton())
    // 使う側が失敗の文を出した＝書き直し。
    act(() => ctl.fail())
    expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(2)
  })
})
