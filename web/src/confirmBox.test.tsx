/* oxlint-disable react/only-export-components */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ConfirmBox, type ConfirmCloseReason } from './components/ConfirmBox.tsx'
import { allowFocusLoss } from './test/focusWatch.ts'
import { realArmTime } from './test/armTime.ts'
import { setArmMsForTest } from './lib/useArmed.ts'

// このファイルのテストは、全部、本物の 0.5 秒（Q-331 ⑤。部品の表の 0.5 秒の列を確かめるため）。
realArmTime()

// 確かめの共通の部品 ConfirmBox のテスト（U-05・Q-331）。
// 根拠は設計書だけ（作りのコードは読んでいない）：
//   ・画面設計書 4.8「確かめの部品の表（ConfirmBox。U-05・Q-331）」の表と、その下の 4 つの箇条書き
//   ・機能定義書 U-05
//
// 表（6 行 × 10 列＝60 マス。うち起きない 14 マス）の 1 マスを 1 本の it にする。it の名前は「<いまの状態> × <列の名前>：<表に書いた結果>」。
//
// 起きないマスと理由（it は作らない。空欄ではなく、起きないと決めたもの）：
//   ・開いて 0.5 秒未満 × 返事が届いた：まだ何も送っていない（元に戻せないボタンを受けていない）ので、返事は来ない
//   ・開いて 0.5 秒ちょうど・それ以上 × 返事が届いた：同じ。押すまでは送っていないので、返事は来ない
//   ・失敗の文が出て開いたまま × 返事が届いた：返事はもう届いた。送り直すまで次の返事はない
//   ・開いている 5 行 × 開く：開くボタンの 2 回押しは使う側が受けない（Q-316）。部品には開く知らせが来ない
//   ・閉じた × 元に戻せないボタンを押す：もう画面にない（押せるボタンがない）
//   ・閉じた × 「やめる」を押す：同じ。もう画面にない
//   ・閉じた × Esc：確かめの中で押されたものだけを受けるが、中がもうない
//   ・閉じた × 日本語の変換中の Esc：同じ。中がもうない
//   ・閉じた × 画面ごと移った：閉じている確かめには、閉じるものがない（onClose を呼ぶ相手がいない）
//   ・閉じた × 使う側が閉じた：もう閉じている。部品には変わった知らせが来ない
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
// 窓の形のときだけ出る、問いの下の説明
const DETAIL = '元に戻せません。'

// テストごとに作り直す、使う側の道具。
interface Ctl {
  onAct: Mock<() => void>
  onClose: Mock<(reason: ConfirmCloseReason) => void>
  outerKey: Mock<(event: unknown) => void>
  returnFocus: Mock<() => void>
  // 返事：成功（使う側が閉じる）／失敗（開いたまま文を出す）
  succeed: () => void
  fail: () => void
  // 使う側が、自分で閉じる（ほかの人がメッセージを消した、など。onClose は通らない）
  closeFromOutside: () => void
  // 使う側が書き直される（幅が変わって、使う側の見た目が替わった、など）
  rerender: () => void
  // 使う側が、部品ごと画面から外す（開いたまま。ほかのタブで消されて、行ごと一覧から外れた、など）
  remove: () => void
  // 戻す先。'opener'＝開いたボタン、'none'＝画面にない（null を返す）
  returnTo: 'opener' | 'none'
  initialFocus: 'question' | 'cancel' | undefined
  // 出し方（Q-332）。undefined＝ふだんの枠
  form: 'inline' | 'dialog' | undefined
  // true：押しても返事待ちにしない使う側（「移る」のように、押すと別の所で閉じる確かめのまね）
  noBusy: boolean
  // returnFocus が呼ばれた時に、問いの文がもう画面にないか
  questionGoneAtReturn: boolean[]
  // 画面ごと移って閉じ、フォーカスの行き場がなくなったときに呼ばれる（Q-335）。使う側の行き先（「行き先」のボタン）へ移す
  onMoveFocusLost: Mock<() => void>
  // true：移った先の画面が、自分でフォーカスを置く（「ほか」へ。部品が閉じるより前に）
  placeOnMove: boolean
}

let ctl: Ctl

function Host() {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [, setTick] = useState(0)
  const [mounted, setMounted] = useState(true)
  const openerRef = useRef<HTMLButtonElement>(null)
  const otherRef = useRef<HTMLInputElement>(null)
  const targetRef = useRef<HTMLButtonElement>(null)
  // 移った先の画面が、自分でフォーカスを置くまね。場所が変わった書き直しの直後（部品の「移ったら閉じる」より前）に置く。
  const location = useLocation()
  const firstKeyRef = useRef(location.key)
  useLayoutEffect(() => {
    if (location.key !== firstKeyRef.current && ctl.placeOnMove) {
      otherRef.current?.focus()
    }
  }, [location.key])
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
    ctl.closeFromOutside = () => setOpen(false)
    ctl.rerender = () => setTick((n) => n + 1)
    ctl.remove = () => setMounted(false)
  })
  return (
    <div data-testid="outer" onKeyDown={ctl.outerKey as unknown as React.KeyboardEventHandler}>
      <button
        ref={openerRef}
        type="button"
        onClick={() => {
          // 返事待ち（busy）は消さない：同じものの返事を待つ間に開き直すと、返事待ちのまま開く（メッセージの削除と同じ）
          setError(false)
          setOpen(true)
        }}
      >
        開く
      </button>
      <input ref={otherRef} aria-label="ほか" />
      <button ref={targetRef} type="button">
        行き先
      </button>
      {/* 部品は、出さない間も置いておき、open で開け閉めする（部品の受け口の決まり）。ctl.remove で部品ごと外す。 */}
      {mounted && (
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
          detail={DETAIL}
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
          onMoveFocusLost={() => {
            ctl.onMoveFocusLost()
            targetRef.current?.focus()
          }}
        >
          {error && <p role="alert">{ERROR_TEXT}</p>}
        </ConfirmBox>
      )}
    </div>
  )
}

// 出して、「開く」を押す（開く前に、開くボタンにフォーカスを置く＝人が押したのと同じ）。
function mount(
  opts: { returnTo?: 'opener' | 'none'; initialFocus?: 'question' | 'cancel'; form?: 'inline' | 'dialog'; noBusy?: boolean; placeOnMove?: boolean } = {},
) {
  ctl = {
    onAct: vi.fn(),
    onClose: vi.fn(),
    outerKey: vi.fn(),
    returnFocus: vi.fn(),
    succeed: () => {},
    fail: () => {},
    closeFromOutside: () => {},
    rerender: () => {},
    remove: () => {},
    returnTo: opts.returnTo ?? 'opener',
    initialFocus: opts.initialFocus,
    form: opts.form,
    noBusy: opts.noBusy ?? false,
    questionGoneAtReturn: [],
    onMoveFocusLost: vi.fn(),
    placeOnMove: opts.placeOnMove ?? false,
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
const rescueTarget = () => screen.getByRole('button', { name: '行き先' })

// 画面ごと移って閉じ、中にあったフォーカスが、使う側の行き先へ移った（Q-335）。
function expectRescued() {
  expect(ctl.onMoveFocusLost).toHaveBeenCalledTimes(1)
  expect(rescueTarget()).toHaveFocus()
}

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

// 開いた時から返事待ちにする：送って返事待ちのまま、使う側が閉じ（画面ごと移って閉じたのと同じ）、同じものを開き直す。
// 開き直した確かめは、0.5 秒を数え直し、返事待ちのまま出る（メッセージの削除で、同じメッセージの窓を開き直したとき）。
async function enterReopenBusy() {
  await enterBusy()
  act(() => ctl.closeFromOutside())
  gone()
  openBox()
  looksDisabled(busyButton())
}

// 失敗の文が出て開いたままにする（返事待ち → 失敗）。
async function enterFailed() {
  await enterBusy()
  act(() => ctl.fail())
  expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
  looksEnabled(actButton())
}

// 幅が変わる（スマホの向きを変えた・窓の大きさを変えた）。
// 部品は幅を見ていないが、使う側は幅で見た目を替えることがあるので、使う側の書き直しも起こす。
function changeWidth() {
  act(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: window.innerWidth === 375 ? 1280 : 375 })
    window.dispatchEvent(new Event('resize'))
    ctl.rerender()
  })
}

// 使う側が自分で閉じたあと、部品がフォーカスを動かさなかったことを見る。
// 迷子の見張りは「人が次に触る時・テストの終わり」に判定するので、確かめたあと、使う側の決めた行き先（ここでは「ほか」）へ移す。
async function expectNoFocusMoveAfterOutsideClose() {
  gone()
  await settle()
  expect(ctl.onClose).not.toHaveBeenCalled()
  expect(ctl.returnFocus).not.toHaveBeenCalled()
  expect(opener()).not.toHaveFocus()
  act(() => other().focus())
}

// 使う側が、開いたままの部品を行ごと外したあと、部品が後に何も残さないことを見る（表の「部品ごと画面から消えた」の列）。
// 0.5 秒の時計・返事待ちが後を引いて、呼び出し（onClose・onAct・フォーカスの戻し）や React のエラーを起こさない。
// フォーカスの行き先は使う側とフォーカスの見張りが決めるので、確かめたあと、使う側の決めた行き先（「ほか」）へ移す。
async function expectNothingLeftAfterRemoved(after?: () => void) {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const calls = { close: ctl.onClose.mock.calls.length, act: ctl.onAct.mock.calls.length }
  act(() => ctl.remove())
  gone()
  if (after !== undefined) {
    act(after)
  }
  await wait(1000)
  expect(ctl.onClose.mock.calls.length).toBe(calls.close)
  expect(ctl.onAct.mock.calls.length).toBe(calls.act)
  expect(ctl.returnFocus).not.toHaveBeenCalled()
  expect(ctl.onMoveFocusLost).not.toHaveBeenCalled()
  expect(opener()).not.toHaveFocus()
  expect(rescueTarget()).not.toHaveFocus()
  expect(errors).not.toHaveBeenCalled()
  errors.mockRestore()
  act(() => other().focus())
}

// 表の「部品ごと画面から消えた」の列（ふだんの枠・窓の形の両方）。行の順は表と同じ。その状態にしてから外し、外したあとに起こすこと（after）。
const REMOVED_ROWS: { enter: () => Promise<void>; after?: () => void }[] = [
  // 開いて 0.5 秒未満
  {
    enter: async () => {
      openBox()
      await wait(100)
    },
  },
  // 開いて 0.5 秒ちょうど・それ以上
  {
    enter: async () => {
      openBox()
      await wait(500)
    },
  },
  // 返事待ち：外したあとに失敗の返事が届く
  { enter: enterBusy, after: () => ctl.fail() },
  // 開いた時から返事待ち：外したあとに成功の返事が届く
  { enter: enterReopenBusy, after: () => ctl.succeed() },
  // 失敗の文が出て開いたまま
  { enter: enterFailed },
  // 閉じた
  {
    enter: async () => {
      openBox()
      act(() => ctl.closeFromOutside())
      act(() => other().focus())
    },
  },
]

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
    const router = mount()
    openBox()
    await wait(300)
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    // 中（問いの文）にあったフォーカスは行き場がなくなるので、使う側の行き先へ（Q-335）
    expectRescued()
    expect(ctl.onAct).not.toHaveBeenCalled()
  })

  it('開いて 0.5 秒未満 × 使う側が閉じた：閉じる。部品はフォーカスを動かさない（行き先は使う側が決める）', async () => {
    mount()
    openBox()
    await wait(300)
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
    expect(ctl.onAct).not.toHaveBeenCalled()
  })

  it('開いて 0.5 秒未満 × 幅が変わった：開いたまま。0.5 秒は数え直さない。フォーカスもそのまま', async () => {
    mount()
    openBox()
    await wait(300)
    changeWidth()
    expect(question()).toHaveFocus()
    // 数え直していれば、ここから 500ms まで受けない。数え直さないので、開いてから 500ms ちょうどで受ける
    await wait(199)
    fireEvent.click(actButton())
    expect(ctl.onAct).not.toHaveBeenCalled()
    await wait(1)
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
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
    const router = mount()
    openBox()
    await wait(500)
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    // 中（問いの文）にあったフォーカスは行き場がなくなるので、使う側の行き先へ（Q-335）
    expectRescued()
    expect(ctl.onAct).not.toHaveBeenCalled()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 画面ごと移った：フォーカスが中になかった（人がほかへ移していた）ら、行き先へは移さない', async () => {
    const router = mount()
    openBox()
    await wait(500)
    act(() => other().focus())
    await moveAway(router)
    gone()
    expect(ctl.onMoveFocusLost).not.toHaveBeenCalled()
    expect(other()).toHaveFocus()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 画面ごと移った：移った先の画面がフォーカスを置いていたら、取り上げない', async () => {
    const router = mount({ placeOnMove: true })
    openBox()
    await wait(500)
    expect(question()).toHaveFocus()
    await moveAway(router)
    gone()
    expect(ctl.onMoveFocusLost).not.toHaveBeenCalled()
    expect(other()).toHaveFocus()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 使う側が閉じた：閉じる。部品はフォーカスを動かさない', async () => {
    mount()
    openBox()
    await wait(500)
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
    expect(ctl.onAct).not.toHaveBeenCalled()
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 幅が変わった：開いたまま。押せるまま。フォーカスもそのまま', async () => {
    mount()
    openBox()
    await wait(500)
    changeWidth()
    expect(question()).toHaveFocus()
    looksEnabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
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
    const router = mount()
    await enterBusy()
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    // 中（問いの文）にあったフォーカスは行き場がなくなるので、使う側の行き先へ（Q-335）
    expectRescued()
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

  it('返事待ち × 使う側が閉じた：閉じる（送ったものは取り消さない）。部品はフォーカスを動かさない', async () => {
    mount()
    await enterBusy()
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('返事待ち × 幅が変わった：返事待ちのまま。フォーカスもそのまま', async () => {
    mount()
    await enterBusy()
    changeWidth()
    looksDisabled(busyButton())
    expect(question()).toHaveFocus()
    // 返事待ちのままなので、「やめる」はまだ効かない
    fireEvent.click(cancelButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(question()).toBeInTheDocument()
  })
})

describe('いまの状態：開いた時から返事待ち', () => {
  it('開いた時から返事待ち × 元に戻せないボタンを押す：受けない（ボタンは「〇〇しています…」）', async () => {
    mount()
    await enterReopenBusy()
    await wait(1000)
    fireEvent.click(busyButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('開いた時から返事待ち × 「やめる」を押す：効かない（開いたまま）', async () => {
    mount()
    await enterReopenBusy()
    fireEvent.click(cancelButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(question()).toBeInTheDocument()
    // 目印：返事（失敗）のあとの「やめる」で初めて onClose が呼ばれる
    act(() => ctl.fail())
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
  })

  it('開いた時から返事待ち × Esc：効かない（開いたまま）', async () => {
    mount()
    await enterReopenBusy()
    esc(cancelButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(question()).toBeInTheDocument()
    act(() => ctl.fail())
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
  })

  it('開いた時から返事待ち × 日本語の変換中の Esc：変換の取り消しだけ', async () => {
    mount()
    await enterReopenBusy()
    composingEsc(cancelButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(question()).toBeInTheDocument()
  })

  it('開いた時から返事待ち × 画面ごと移った：閉じる（送ったものは取り消さない）。フォーカスは使う側の行き先へ', async () => {
    const router = mount()
    await enterReopenBusy()
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    expectRescued()
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('開いた時から返事待ち × 返事が届いた（失敗）：開いたまま文を出す。開いてから 0.5 秒たつまでは、送り直しを受けない', async () => {
    mount()
    await enterReopenBusy()
    await wait(200)
    act(() => ctl.fail())
    expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
    looksDisabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
    // 開き直してから 500ms ちょうどで受ける
    await wait(300)
    looksEnabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(2)
  })

  it('開いた時から返事待ち × 返事が届いた（成功）：使う側が閉じる', async () => {
    allowFocusLoss('成功で閉じるのは使う側。フォーカスを戻す先は使う側が決める（この試しの使う側は決めない）')
    mount()
    await enterReopenBusy()
    act(() => ctl.succeed())
    gone()
    expect(ctl.onClose).not.toHaveBeenCalled()
  })

  it('開いた時から返事待ち × 使う側が閉じた：閉じる（送ったものは取り消さない）。部品はフォーカスを動かさない', async () => {
    mount()
    await enterReopenBusy()
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('開いた時から返事待ち × 幅が変わった：返事待ちのまま。フォーカスもそのまま', async () => {
    mount()
    await enterReopenBusy()
    changeWidth()
    looksDisabled(busyButton())
    expect(question()).toHaveFocus()
  })
})

describe('いまの状態：失敗の文が出て開いたまま', () => {
  it('失敗の文が出て開いたまま × 元に戻せないボタンを押す：送り直す（返事待ちへ）。開き直して 0.5 秒たつ前に失敗が届いたときは、0.5 秒たつまで受けない', async () => {
    mount()
    await enterFailed()
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(2)
    looksDisabled(busyButton())
  })

  it('失敗の文が出て開いたまま × 元に戻せないボタンを押す（開き直して 0.5 秒たつ前に失敗が届いた）：0.5 秒たつまで受けない（ボタンは薄い）。たったら送り直す', async () => {
    mount()
    await enterReopenBusy()
    await wait(100)
    act(() => ctl.fail())
    expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
    looksDisabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
    // 開き直してから 500ms ちょうどで受ける（失敗が届いた時からではない）
    await wait(399)
    looksDisabled(actButton())
    await wait(1)
    looksEnabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(2)
  })

  it('失敗の文が出て開いたまま × 「やめる」を押す（開き直して 0.5 秒たつ前に失敗が届いた）：閉じる。開いたボタンへフォーカス', async () => {
    mount()
    await enterReopenBusy()
    act(() => ctl.fail())
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
  })

  it('失敗の文が出て開いたまま × 「やめる」を押す：閉じる。開いたボタンへフォーカス', async () => {
    mount()
    await enterFailed()
    fireEvent.click(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
  })

  it('失敗の文が出て開いたまま × Esc：「やめる」と同じ', async () => {
    mount()
    await enterFailed()
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
  })

  it('失敗の文が出て開いたまま × 日本語の変換中の Esc：変換の取り消しだけ', async () => {
    mount()
    await enterFailed()
    composingEsc(cancelButton())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
    // 目印：次の Esc（変換中でない）で初めて onClose が呼ばれる
    esc(cancelButton())
    expect(ctl.onClose.mock.calls).toEqual([['escape']])
  })

  it('失敗の文が出て開いたまま × 画面ごと移った：閉じる', async () => {
    const router = mount()
    await enterFailed()
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    // 中（問いの文）にあったフォーカスは行き場がなくなるので、使う側の行き先へ（Q-335）
    expectRescued()
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('失敗の文が出て開いたまま × 使う側が閉じた：閉じる。部品はフォーカスを動かさない', async () => {
    mount()
    await enterFailed()
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
  })

  it('失敗の文が出て開いたまま × 幅が変わった：開いたまま。失敗の文も残る', async () => {
    mount()
    await enterFailed()
    changeWidth()
    expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
    looksEnabled(actButton())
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

  it('閉じた × 幅が変わった：何もしない（画面に出てこない）', async () => {
    mount()
    openBox()
    fireEvent.click(cancelButton())
    gone()
    await settle()
    expect(opener()).toHaveFocus()
    changeWidth()
    gone()
    expect(opener()).toHaveFocus()
    expect(ctl.onClose).toHaveBeenCalledTimes(1)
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

describe('いまの状態：閉じた × 開く（表の下の決まり：0.5 秒は、確かめが画面に出た時から数える）', () => {
  it('閉じた × 開く：開き直す。0.5 秒を数え直す（300ms で受けず、開き直してから 500ms ちょうどで受ける）', async () => {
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

  it('閉じた × 開く：開く前にどれだけ時間がたっていても、画面に出た時から数える（出てすぐは受けない）', async () => {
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

// 窓の形（Q-332）の表（画面設計書 4.8「確かめの部品の表」の 2 つ目の表）。テストの名前の頭は「窓の形・」（1 つ目の表と同じ状態・列の名前があるため）。
// 開いている 5 行 × 8 列＝40 マスと、閉じた × 開く・幅が変わった・部品ごと画面から消えた の 3 マス＝43 マスを 1 本ずつ。
// 起きないマス：開いている 5 行 × 開く（開くボタンの 2 回押しは使う側が受けない・窓の間は後ろを押せない）、
//   閉じた × 幕・Tab・Shift+Tab・文字・画面ごと移った・使う側が閉じた（窓も幕も、もう画面にない）。
describe('窓の形（Q-332）', () => {
  const backdrop = () => document.querySelector<HTMLElement>('.dialog-backdrop') as HTMLElement
  const dialog = () => screen.getByRole('alertdialog')
  const tab = (el: HTMLElement, shift = false) => fireEvent.keyDown(el, { key: 'Tab', shiftKey: shift })
  // 最初のボタン（返事待ちの間は「〇〇しています…」）。
  const firstButton = () => screen.queryByRole('button', { name: BUSY }) ?? actButton()

  // 窓の形で出して、その状態にする。
  async function enter(state: 'under' | 'armed' | 'busy' | 'reopen' | 'failed') {
    const router = mount({ form: 'dialog' })
    if (state === 'under') {
      openBox()
      await wait(100)
    } else if (state === 'armed') {
      openBox()
      await wait(500)
    } else if (state === 'busy') {
      await enterBusy()
    } else if (state === 'reopen') {
      await enterReopenBusy()
    } else {
      await enterFailed()
    }
    expect(dialog()).toBeInTheDocument()
    return router
  }

  async function expectBackdropCancels() {
    fireEvent.mouseDown(backdrop())
    expect(ctl.onClose.mock.calls).toEqual([['cancel']])
    gone()
    await settle()
    expect(opener()).toHaveFocus()
  }

  function expectBackdropIgnored() {
    const before = document.activeElement
    expect(dialog().contains(before)).toBe(true)
    // 幕の押しの既定の動き（フォーカスを外して body に落とす）を止めている
    expect(fireEvent.mouseDown(backdrop())).toBe(false)
    expect(document.activeElement).toBe(before)
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(dialog()).toBeInTheDocument()
  }

  function expectTabWraps() {
    act(() => cancelButton().focus())
    tab(cancelButton())
    expect(firstButton()).toHaveFocus()
  }

  function expectShiftTabWraps() {
    act(() => firstButton().focus())
    tab(firstButton(), true)
    expect(cancelButton()).toHaveFocus()
  }

  // 窓の中の文字（問いの下の説明）を押す。
  // ブラウザは、押した所から外へたどって最初の「フォーカスを置ける所」へフォーカスを移す（なければ body に落とす）。
  // jsdom はこの動きをしないので、①押しの既定の動きを止めていない ②たどった先が窓の中にある、を見て、そこへ移して確かめる。
  function pressText() {
    const text = screen.getByText(DETAIL)
    const notPrevented = fireEvent.mouseDown(text)
    expect(notPrevented).toBe(true)
    const target = text.closest<HTMLElement>('[tabindex]')
    expect(target).not.toBeNull()
    act(() => target!.focus())
    expect(ctl.onClose).not.toHaveBeenCalled()
    expect(dialog()).toBeInTheDocument()
    expect(dialog().contains(document.activeElement)).toBe(true)
  }

  async function expectMoveRescued(router: ReturnType<typeof createMemoryRouter>) {
    const acted = ctl.onAct.mock.calls.length
    expect(dialog().contains(document.activeElement)).toBe(true)
    await moveAway(router)
    expect(ctl.onClose.mock.calls).toEqual([['move']])
    gone()
    expectRescued()
    // 送ったものは取り消さない・送り直さない
    expect(ctl.onAct).toHaveBeenCalledTimes(acted)
  }

  function expectWidthKeeps(state: 'under' | 'armed' | 'busy' | 'reopen' | 'failed') {
    const before = document.activeElement
    changeWidth()
    expect(dialog()).toBeInTheDocument()
    expect(document.activeElement).toBe(before)
    if (state === 'busy' || state === 'reopen') {
      looksDisabled(busyButton())
    } else if (state === 'failed') {
      expect(screen.getByText(ERROR_TEXT)).toBeInTheDocument()
    }
  }

  it('窓は警告の窓で、問いが窓の名前', () => {
    mount({ form: 'dialog' })
    openBox()
    expect(screen.getByRole('alertdialog', { name: QUESTION })).toHaveAttribute('aria-modal', 'true')
  })

  it('問いの文（開いたときのフォーカスの場所）で Shift+Tab：最後のボタンへ回る', async () => {
    mount({ form: 'dialog' })
    openBox()
    expect(question()).toHaveFocus()
    tab(question(), true)
    expect(cancelButton()).toHaveFocus()
  })

  it('窓の形・開いて 0.5 秒未満 × 後ろの暗い幕を押す：「やめる」と同じ（閉じて、開いたボタンへフォーカス）', async () => {
    await enter('under')
    await expectBackdropCancels()
  })

  it('窓の形・開いて 0.5 秒未満 × 最後のボタンで Tab：最初のボタンへ回る（窓の外へ出ない）', async () => {
    await enter('under')
    expectTabWraps()
  })

  it('窓の形・開いて 0.5 秒未満 × 最初のボタンで Shift+Tab：最後のボタンへ回る', async () => {
    await enter('under')
    expectShiftTabWraps()
  })

  it('窓の形・開いて 0.5 秒未満 × 窓の中の文字を押す：閉じない。フォーカスは窓の中に残る', async () => {
    await enter('under')
    pressText()
  })

  it('窓の形・開いて 0.5 秒未満 × 画面ごと移った：閉じる。窓の中にあったフォーカスは使う側の行き先へ（Q-335）', async () => {
    const router = await enter('under')
    await expectMoveRescued(router)
  })

  it('窓の形・開いて 0.5 秒未満 × 使う側が閉じた：閉じる。部品はフォーカスを動かさない', async () => {
    await enter('under')
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
  })

  it('窓の形・開いて 0.5 秒未満 × 幅が変わった：開いたまま。フォーカスもそのまま', async () => {
    await enter('under')
    expectWidthKeeps('under')
  })

  it('窓の形・開いて 0.5 秒ちょうど・それ以上 × 後ろの暗い幕を押す：「やめる」と同じ（閉じて、開いたボタンへフォーカス）', async () => {
    await enter('armed')
    await expectBackdropCancels()
  })

  it('窓の形・開いて 0.5 秒ちょうど・それ以上 × 最後のボタンで Tab：最初のボタンへ回る（窓の外へ出ない）', async () => {
    await enter('armed')
    expectTabWraps()
  })

  it('窓の形・開いて 0.5 秒ちょうど・それ以上 × 最初のボタンで Shift+Tab：最後のボタンへ回る', async () => {
    await enter('armed')
    expectShiftTabWraps()
  })

  it('窓の形・開いて 0.5 秒ちょうど・それ以上 × 窓の中の文字を押す：閉じない。フォーカスは窓の中に残る', async () => {
    await enter('armed')
    pressText()
  })

  it('窓の形・開いて 0.5 秒ちょうど・それ以上 × 画面ごと移った：閉じる。窓の中にあったフォーカスは使う側の行き先へ（Q-335）', async () => {
    const router = await enter('armed')
    await expectMoveRescued(router)
  })

  it('窓の形・開いて 0.5 秒ちょうど・それ以上 × 使う側が閉じた：閉じる。部品はフォーカスを動かさない', async () => {
    await enter('armed')
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
  })

  it('窓の形・開いて 0.5 秒ちょうど・それ以上 × 幅が変わった：開いたまま。フォーカスもそのまま', async () => {
    await enter('armed')
    expectWidthKeeps('armed')
  })

  it('窓の形・返事待ち × 後ろの暗い幕を押す：効かない（開いたまま。フォーカスも動かない）', async () => {
    await enter('busy')
    expectBackdropIgnored()
  })

  it('窓の形・返事待ち × 最後のボタンで Tab：最初のボタンへ回る（窓の外へ出ない）', async () => {
    await enter('busy')
    expectTabWraps()
  })

  it('窓の形・返事待ち × 最初のボタンで Shift+Tab：最後のボタンへ回る', async () => {
    await enter('busy')
    expectShiftTabWraps()
  })

  it('窓の形・返事待ち × 窓の中の文字を押す：閉じない。フォーカスは窓の中に残る', async () => {
    await enter('busy')
    pressText()
  })

  it('窓の形・返事待ち × 画面ごと移った：閉じる（送ったものは取り消さない）。窓の中にあったフォーカスは使う側の行き先へ', async () => {
    const router = await enter('busy')
    await expectMoveRescued(router)
  })

  it('窓の形・返事待ち × 使う側が閉じた：閉じる。部品はフォーカスを動かさない', async () => {
    await enter('busy')
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
  })

  it('窓の形・返事待ち × 幅が変わった：返事待ちのまま。フォーカスもそのまま', async () => {
    await enter('busy')
    expectWidthKeeps('busy')
  })

  it('窓の形・開いた時から返事待ち × 後ろの暗い幕を押す：効かない（開いたまま。フォーカスも動かない）', async () => {
    await enter('reopen')
    expectBackdropIgnored()
  })

  it('窓の形・開いた時から返事待ち × 最後のボタンで Tab：最初のボタンへ回る（窓の外へ出ない）', async () => {
    await enter('reopen')
    expectTabWraps()
  })

  it('窓の形・開いた時から返事待ち × 最初のボタンで Shift+Tab：最後のボタンへ回る', async () => {
    await enter('reopen')
    expectShiftTabWraps()
  })

  it('窓の形・開いた時から返事待ち × 窓の中の文字を押す：閉じない。フォーカスは窓の中に残る', async () => {
    await enter('reopen')
    pressText()
  })

  it('窓の形・開いた時から返事待ち × 画面ごと移った：閉じる（送ったものは取り消さない）。窓の中にあったフォーカスは使う側の行き先へ', async () => {
    const router = await enter('reopen')
    await expectMoveRescued(router)
  })

  it('窓の形・開いた時から返事待ち × 使う側が閉じた：閉じる。部品はフォーカスを動かさない', async () => {
    await enter('reopen')
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
  })

  it('窓の形・開いた時から返事待ち × 幅が変わった：返事待ちのまま。フォーカスもそのまま', async () => {
    await enter('reopen')
    expectWidthKeeps('reopen')
  })

  it('窓の形・失敗の文が出て開いたまま × 後ろの暗い幕を押す：「やめる」と同じ（閉じて、開いたボタンへフォーカス）', async () => {
    await enter('failed')
    await expectBackdropCancels()
  })

  it('窓の形・失敗の文が出て開いたまま × 最後のボタンで Tab：最初のボタンへ回る（窓の外へ出ない）', async () => {
    await enter('failed')
    expectTabWraps()
  })

  it('窓の形・失敗の文が出て開いたまま × 最初のボタンで Shift+Tab：最後のボタンへ回る', async () => {
    await enter('failed')
    expectShiftTabWraps()
  })

  it('窓の形・失敗の文が出て開いたまま × 窓の中の文字を押す：閉じない。フォーカスは窓の中に残る', async () => {
    await enter('failed')
    pressText()
  })

  it('窓の形・失敗の文が出て開いたまま × 画面ごと移った：閉じる。窓の中にあったフォーカスは使う側の行き先へ（Q-335）', async () => {
    const router = await enter('failed')
    await expectMoveRescued(router)
  })

  it('窓の形・失敗の文が出て開いたまま × 使う側が閉じた：閉じる。部品はフォーカスを動かさない', async () => {
    await enter('failed')
    act(() => ctl.closeFromOutside())
    await expectNoFocusMoveAfterOutsideClose()
  })

  it('窓の形・失敗の文が出て開いたまま × 幅が変わった：開いたまま。失敗の文も残る', async () => {
    await enter('failed')
    expectWidthKeeps('failed')
  })

  it('窓の形・閉じた × 開く：窓の形で開き直す。0.5 秒を数え直す', async () => {
    mount({ form: 'dialog' })
    openBox()
    await wait(2000)
    fireEvent.click(cancelButton())
    gone()
    openBox()
    expect(dialog()).toBeInTheDocument()
    looksDisabled(actButton())
    await wait(499)
    fireEvent.click(actButton())
    expect(ctl.onAct).not.toHaveBeenCalled()
    await wait(1)
    fireEvent.click(actButton())
    expect(ctl.onAct).toHaveBeenCalledTimes(1)
  })

  it('窓の形・閉じた × 幅が変わった：何もしない（画面に出てこない）', async () => {
    mount({ form: 'dialog' })
    openBox()
    fireEvent.click(cancelButton())
    gone()
    await settle()
    changeWidth()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(opener()).toHaveFocus()
  })

  describe('窓の形・部品ごと画面から消えた', () => {
    it('窓の形・開いて 0.5 秒未満 × 部品ごと画面から消えた：後に何も残さない（0.5 秒の時計も止める）。部品はフォーカスを動かさない', async () => {
      mount({ form: 'dialog' })
      await REMOVED_ROWS[0].enter()
      await expectNothingLeftAfterRemoved(REMOVED_ROWS[0].after)
    })

    it('窓の形・開いて 0.5 秒ちょうど・それ以上 × 部品ごと画面から消えた：後に何も残さない。部品はフォーカスを動かさない', async () => {
      mount({ form: 'dialog' })
      await REMOVED_ROWS[1].enter()
      await expectNothingLeftAfterRemoved(REMOVED_ROWS[1].after)
    })

    it('窓の形・返事待ち × 部品ごと画面から消えた：後に何も残さない（送ったものは取り消さない。あとから届いた返事でも何もしない）。部品はフォーカスを動かさない', async () => {
      mount({ form: 'dialog' })
      await REMOVED_ROWS[2].enter()
      await expectNothingLeftAfterRemoved(REMOVED_ROWS[2].after)
    })

    it('窓の形・開いた時から返事待ち × 部品ごと画面から消えた：後に何も残さない（0.5 秒の時計も止める。送ったものは取り消さない）。部品はフォーカスを動かさない', async () => {
      mount({ form: 'dialog' })
      await REMOVED_ROWS[3].enter()
      await expectNothingLeftAfterRemoved(REMOVED_ROWS[3].after)
    })

    it('窓の形・失敗の文が出て開いたまま × 部品ごと画面から消えた：後に何も残さない。部品はフォーカスを動かさない', async () => {
      mount({ form: 'dialog' })
      await REMOVED_ROWS[4].enter()
      await expectNothingLeftAfterRemoved(REMOVED_ROWS[4].after)
    })

    it('窓の形・閉じた × 部品ごと画面から消えた：何もしない（もともと画面に出ていない）', async () => {
      mount({ form: 'dialog' })
      await REMOVED_ROWS[5].enter()
      await expectNothingLeftAfterRemoved(REMOVED_ROWS[5].after)
    })
  })
})

// 使う側が、開いたままの部品を行ごと外した（ほかのタブで消されて、行ごと一覧から外れた、など。画面設計書 4.8）。
describe('部品ごと画面から消えた（開いたまま、使う側が行ごと外した）', () => {
  it('開いて 0.5 秒未満 × 部品ごと画面から消えた：後に何も残さない（0.5 秒の時計も止める）。部品はフォーカスを動かさない', async () => {
    mount()
    await REMOVED_ROWS[0].enter()
    await expectNothingLeftAfterRemoved(REMOVED_ROWS[0].after)
  })

  it('開いて 0.5 秒ちょうど・それ以上 × 部品ごと画面から消えた：後に何も残さない。部品はフォーカスを動かさない', async () => {
    mount()
    await REMOVED_ROWS[1].enter()
    await expectNothingLeftAfterRemoved(REMOVED_ROWS[1].after)
  })

  it('返事待ち × 部品ごと画面から消えた：後に何も残さない（送ったものは取り消さない。あとから届いた返事でも何もしない）。部品はフォーカスを動かさない', async () => {
    mount()
    await REMOVED_ROWS[2].enter()
    await expectNothingLeftAfterRemoved(REMOVED_ROWS[2].after)
  })

  it('開いた時から返事待ち × 部品ごと画面から消えた：後に何も残さない（0.5 秒の時計も止める。送ったものは取り消さない）。部品はフォーカスを動かさない', async () => {
    mount()
    await REMOVED_ROWS[3].enter()
    await expectNothingLeftAfterRemoved(REMOVED_ROWS[3].after)
  })

  it('失敗の文が出て開いたまま × 部品ごと画面から消えた：後に何も残さない。部品はフォーカスを動かさない', async () => {
    mount()
    await REMOVED_ROWS[4].enter()
    await expectNothingLeftAfterRemoved(REMOVED_ROWS[4].after)
  })

  it('閉じた × 部品ごと画面から消えた：何もしない（もともと画面に出ていない）', async () => {
    mount()
    await REMOVED_ROWS[5].enter()
    await expectNothingLeftAfterRemoved(REMOVED_ROWS[5].after)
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

// 0.5 秒を変える関数（setArmMsForTest）は、テストの外では効かない（Claude のレビューの指摘）。
describe('0.5 秒を変える関数は、テストの外（本番の画面）では効かない', () => {
  it('MODE が production のときに 0 にしようとしても、0.5 秒のまま（開いてすぐは押せない）', async () => {
    vi.stubEnv('MODE', 'production')
    try {
      setArmMsForTest(0)
    } finally {
      vi.unstubAllEnvs()
    }
    mount()
    openBox()
    looksDisabled(actButton())
    fireEvent.click(actButton())
    expect(ctl.onAct).not.toHaveBeenCalled()
    await wait(500)
    looksEnabled(actButton())
  })
})
