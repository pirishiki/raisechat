// 絵文字を選ぶ部品（窓）の「状態 × 出来事」の表のテスト（docs/matrix-emoji.md の 2.3。1 マス 1 本）。
//
// 期待する結果の根拠は文書だけ：matrix-emoji.md の 0・1・2.3・3 節、screen-design.md の「絵文字を選ぶ部品」、
// features.md の F-17「最近使った絵文字」「肌の色」。
//
// 部品は「開くボタン（anchor）・ほかの入力欄・行き先」を持つ小さな親（Host）と一緒に描く。
// 親は、選んだ文字・閉じた理由・onVanish を記録する。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLayoutEffect, useRef, useState } from 'react'
import { MemoryRouter, useNavigate, type NavigateFunction } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocationProbe } from '../test/LocationProbe.tsx'
import { stubNarrowScreen } from '../test/editWorld.tsx'
import { EmojiPicker } from './EmojiPicker.tsx'
import { refocusAfterOutsidePress, type PickerCloseReason } from './pickerClose.ts'

// 文書とサーバーの一覧は、ファイルから直接読む（?raw で読むと、文書を直したあとに Vite の古い覚えで止まることがある）。
const readDoc = (path: string) => readFileSync(resolve(process.cwd(), '..', path), 'utf8').replace(/\r\n/g, '\n')
const matrixDoc = readDoc('docs/matrix-emoji.md')
const serverList = readDoc('server/internal/message/emojis.txt')

// ---- データの読み込みを、止める・失敗させる合図（W1・W2） ----

const dataLoad = vi.hoisted(() => ({
  mode: 'ok' as 'ok' | 'hold' | 'fail',
  gates: [] as (() => void)[],
  reads: 0,
}))
// 読んだモジュールは覚えられるので、W1・W2 のたびに、同じ偽物を doMock で登録し直す（下の mount）。
const dataFactory = vi.hoisted(() => async (importOriginal: <T>() => Promise<T>) => {
  dataLoad.reads++
  if (dataLoad.mode === 'hold') {
    await new Promise<void>((resolve) => dataLoad.gates.push(resolve))
  }
  if (dataLoad.mode === 'fail') {
    throw new Error('読めない')
  }
  return importOriginal()
})
vi.mock('./emojiData.json', dataFactory)

// 止めていた読み込みを進める。result：読めた・読めなかった。
async function release(result: 'ok' | 'fail' = 'ok') {
  // 合図が来る（読み込みが始まる）まで待つ。
  await waitFor(() => expect(dataLoad.gates.length).toBeGreaterThan(0))
  dataLoad.mode = result
  await act(async () => {
    dataLoad.gates.splice(0).forEach((resolve) => resolve())
    await vi.dynamicImportSettled()
  })
}

// ---- 親 ----

const USER = 1

type Log = { picks: string[]; closes: PickerCloseReason[]; vanishes: number }
type Controls = {
  navigate: NavigateFunction
  // 入れ先がなくなる・書き換えられなくなる（開いている覚えも捨てる。R9）。
  removeTarget: () => void
  // 入れ先が戻る。
  restoreTarget: () => void
  // 開いたボタンだけが画面から消える（実際の画面では起きないはずの形。3 節）。
  removeAnchorOnly: () => void
}

type Note = {
  pick: (emoji: string) => void
  close: (reason: PickerCloseReason) => void
  vanish: () => void
}

function Host({ Picker, note, expose }: { Picker: typeof EmojiPicker; note: Note; expose: (c: Controls) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [target, setTarget] = useState(true)
  const [anchorShown, setAnchorShown] = useState(true)
  // 窓が消えたあとで移る先（R9b：呼ぶのは書き直しの中なので、覚えておいて、書き直しのあとで移す）。
  const moveTo = useRef<'anchor' | 'dest' | null>(null)
  const anchorEl = useRef<HTMLElement | null>(null)
  const destEl = useRef<HTMLButtonElement | null>(null)
  const navigate = useNavigate()
  useLayoutEffect(() => {
    expose({
      navigate,
      removeTarget: () => {
        setTarget(false)
        setAnchor(null)
      },
      restoreTarget: () => setTarget(true),
      removeAnchorOnly: () => setAnchorShown(false),
    })
    const to = moveTo.current
    moveTo.current = null
    if (to === 'anchor' && anchorEl.current?.isConnected === true) {
      anchorEl.current.focus()
    } else if (to !== null) {
      destEl.current?.focus()
    }
  })
  return (
    <div>
      <p data-testid="blank">余白</p>
      <input aria-label="ほかの入力欄" />
      <button type="button" ref={destEl}>
        行き先
      </button>
      {target && anchorShown && (
        <button
          type="button"
          aria-label="絵文字を開く"
          onClick={(e) => {
            const el = e.currentTarget
            anchorEl.current = el
            setAnchor((a) => (a === null ? el : null))
          }}
        >
          開く
        </button>
      )}
      {target && anchor !== null && (
        <Picker
          userId={USER}
          anchor={anchor}
          onPick={(emoji) => {
            note.pick(emoji)
            moveTo.current = 'anchor'
            setAnchor(null)
          }}
          onClose={(reason) => {
            note.close(reason)
            if (reason === 'esc') {
              moveTo.current = 'anchor'
            }
            if (reason === 'outside') {
              refocusAfterOutsidePress(() => (anchorEl.current?.isConnected === true ? anchorEl.current : destEl.current)?.focus())
            }
            setAnchor(null)
          }}
          onVanish={() => {
            note.vanish()
            moveTo.current = 'dest'
          }}
        />
      )}
    </div>
  )
}

// ---- 画面の部品を引く（約 1,900 個のボタンがあるので、getByRole は使わず絞って引く） ----

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)
function must<T>(v: T | null | undefined, what: string): T {
  if (v === null || v === undefined) {
    throw new Error(`画面にない：${what}`)
  }
  return v
}
const dialog = () => $('[role="dialog"][aria-label="絵文字を選ぶ"]')
const theDialog = () => must(dialog(), '窓')
const search = () => must($<HTMLInputElement>('input[aria-label="絵文字を探す"]'), '探す欄')
const anchorButton = () => must($<HTMLButtonElement>('button[aria-label="絵文字を開く"]'), '開くボタン')
const otherInput = () => must($<HTMLInputElement>('input[aria-label="ほかの入力欄"]'), 'ほかの入力欄')
const dest = () => must(Array.from(document.querySelectorAll('button')).find((b) => b.textContent === '行き先'), '行き先')
const radiogroup = () => $('[role="radiogroup"][aria-label="肌の色"]')
const TONE_LABELS = ['元の色', '薄い肌色', 'やや薄い肌色', '中間の肌色', 'やや濃い肌色', '濃い肌色']
const radio = (name: string) => must($<HTMLInputElement>(`input[type="radio"][aria-label="${name}"]`), name)
const group = (name: string) => $(`[role="group"][aria-label="${name}"]`)
const cellsOf = (name: string) => Array.from(must(group(name), name).querySelectorAll('button'))
const allCells = () => Array.from(theDialog().querySelectorAll<HTMLButtonElement>('[role="group"] button'))
const texts = (buttons: Element[]) => buttons.map((b) => b.textContent ?? '')
const labels = (buttons: Element[]) => buttons.map((b) => b.getAttribute('aria-label'))
const cell = (label: string, within = '人と体') =>
  must(must(group(within), within).querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`), label)
const retryButton = () => Array.from(dialog()?.querySelectorAll('button') ?? []).find((b) => b.textContent === 'もう一度試す') ?? null
const groupTitles = () => Array.from(theDialog().querySelectorAll('[role="group"]')).map((g) => g.getAttribute('aria-label'))
const isLoading = () => dialog()?.textContent?.includes('読み込んでいます…') === true
const hasText = (s: string) => dialog()?.textContent?.includes(s) === true
const focused = () => document.activeElement
// 窓の中で、Tab の止まる所。
const tabStops = () =>
  Array.from(theDialog().querySelectorAll<HTMLInputElement>('input, button')).filter(
    (el) => el.tabIndex >= 0 && (el.type !== 'radio' || el.checked),
  )

const RECENT = '最近使った絵文字'
const RECENTS = ['🎉', '👍🏿', '😀']
const SMILEY = 'スマイリーと感情'
const FOUND = '見つかった絵文字'
const HIT = 'サムズ'
const NO_HIT = 'ぞぞぞぞ'

function seed(name: 'recent-emojis' | 'emoji-tone', v: unknown) {
  localStorage.setItem(`raisechat:${name}:${USER}`, JSON.stringify({ n: 0, v }))
}

const type = (value: string) => fireEvent.change(search(), { target: { value } })
const press = (key: string) => fireEvent.keyDown(must(focused(), 'フォーカス'), { key })

// ---- 窓を出す ----

type State = 'W1' | 'W2' | 'W3' | 'W4' | 'W5' | 'W6'
const STATES: State[] = ['W1', 'W2', 'W3', 'W4', 'W5', 'W6']

type World = {
  state: State
  log: Log
  ctl: Controls
  user: ReturnType<typeof userEvent.setup>
  // 列ごと作り直す。
  rebuild: () => void
}

async function mount(state: State, opts: { recent?: string[] | null; tone?: number; rect?: () => DOMRect } = {}): Promise<World> {
  const recent = opts.recent === undefined ? (state === 'W3' ? null : RECENTS) : opts.recent
  if (recent !== null) {
    seed('recent-emojis', recent)
  }
  if (opts.tone !== undefined) {
    seed('emoji-tone', opts.tone)
  }
  let Picker = EmojiPicker
  if (state === 'W1' || state === 'W2') {
    // 読んだ結果はモジュールの中に覚えられるので、毎回新しくする。
    vi.resetModules()
    vi.doMock('./emojiData.json', dataFactory)
    dataLoad.mode = state === 'W1' ? 'hold' : 'fail'
    Picker = (await import('./EmojiPicker.tsx')).EmojiPicker
  }
  const log: Log = { picks: [], closes: [], vanishes: 0 }
  const ctl: Partial<Controls> = {}
  const note: Note = {
    pick: (emoji) => log.picks.push(emoji),
    close: (reason) => log.closes.push(reason),
    vanish: () => {
      log.vanishes++
    },
  }
  const expose = (c: Controls) => Object.assign(ctl, c)
  const user = userEvent.setup()
  const tree = (key: string) => (
    <MemoryRouter initialEntries={['/a']}>
      <Host key={key} Picker={Picker} note={note} expose={expose} />
      <LocationProbe />
    </MemoryRouter>
  )
  const view = render(tree('a'))
  if (opts.rect !== undefined) {
    vi.spyOn(anchorButton(), 'getBoundingClientRect').mockImplementation(opts.rect)
  }
  anchorButton().focus()
  fireEvent.click(anchorButton())
  if (state === 'W1') {
    await waitFor(() => expect(dataLoad.gates.length).toBeGreaterThan(0))
    expect(isLoading()).toBe(true)
  } else if (state === 'W2') {
    await waitFor(() => expect(hasText('絵文字を読み込めませんでした。')).toBe(true))
  } else {
    await ready()
    if (state === 'W5') {
      type(HIT)
    }
    if (state === 'W6') {
      type(NO_HIT)
    }
  }
  expect(focused()).toBe(search())
  return { state, log, ctl: ctl as Controls, user, rebuild: () => view.rerender(tree('b')) }
}

async function ready() {
  await waitFor(() => expect(radiogroup()).not.toBeNull())
}

beforeEach(() => {
  localStorage.clear()
  dataLoad.mode = 'ok'
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})

afterEach(async () => {
  // 止めたままの読み込みを、次のテストに持ちこさない。
  dataLoad.mode = 'ok'
  await act(async () => {
    dataLoad.gates.splice(0).forEach((resolve) => resolve())
    await vi.dynamicImportSettled()
  })
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
})

// ---- 2.3 の表 ----

type Run = () => Promise<void>
// na：表で「—」のマス。reason は起きない理由（3 節）。run は、起こそうとして起きないことを確かめる。
type MatrixCell = { run: Run; na?: string }
type Row = Record<State, MatrixCell>

const does = (run: Run): MatrixCell => ({ run })
const never = (reason: string, run: Run): MatrixCell => ({ na: reason, run })

// 列を指定しない所は common。
function row(common: (s: State) => MatrixCell, over: Partial<Row> = {}): Row {
  return Object.fromEntries(STATES.map((s) => [s, over[s] ?? common(s)])) as Row
}

// ---- 行ごとの中身 ----

const READ_ONCE = '読むのは窓 1 つにつき 1 回（「もう一度試す」は W2 だけにある）'

// W2〜W6 で「読めた・読めなかった」がもう一度届くことはない。
const noSecondRead = (s: State, next: 'ok' | 'fail') =>
  never(READ_ONCE, async () => {
    await mount(s)
    const reads = dataLoad.reads
    const before = theDialog().textContent
    // 置き場の答えが変わっても、読み直さない。
    dataLoad.mode = next === 'ok' ? 'ok' : 'fail'
    await act(async () => {
      await vi.dynamicImportSettled()
    })
    fireEvent(window, new Event('resize'))
    fireEvent(window, new Event('online'))
    fireEvent(window, new Event('focus'))
    expect(dataLoad.reads).toBe(reads)
    expect(isLoading()).toBe(false)
    expect(theDialog().textContent).toBe(before)
    if (s !== 'W2') {
      expect(retryButton()).toBeNull()
    }
  })

async function expectFull(recent: boolean) {
  await ready()
  expect(group(SMILEY)).not.toBeNull()
  expect(group(RECENT) !== null).toBe(recent)
  if (recent) {
    expect(texts(cellsOf(RECENT))).toEqual(RECENTS)
    expect(groupTitles()[0]).toBe(RECENT)
  }
}

const loadedOk: Row = row((s) => noSecondRead(s, 'ok'), {
  W1: does(async () => {
    // 「最近」がなければ W3。
    await mount('W1', { recent: null })
    await release()
    await expectFull(false)
    expect(focused()).toBe(search())
  }),
})

const loadedNg: Row = row((s) => noSecondRead(s, 'fail'), {
  W1: does(async () => {
    await mount('W1')
    await release('fail')
    expect(hasText('絵文字を読み込めませんでした。')).toBe(true)
    expect(retryButton()).not.toBeNull()
    expect(radiogroup()).toBeNull()
    expect(focused()).toBe(search())
  }),
})

const noRetry = (s: State) =>
  never(READ_ONCE, async () => {
    await mount(s)
    expect(retryButton()).toBeNull()
  })

const retry: Row = row(noRetry, {
  W2: does(async () => {
    const w = await mount('W2')
    dataLoad.mode = 'hold'
    const button = must(retryButton(), 'もう一度試す')
    await w.user.click(button)
    expect(isLoading()).toBe(true)
    expect(focused()).toBe(search())
    // 2 回押し：1 回目でボタンが消える。
    expect(button.isConnected).toBe(false)
    expect(retryButton()).toBeNull()
    await release()
    await expectFull(true)
  }),
})

// 種類の並びから選ぶ。
const pickFromGroup = (s: State) =>
  does(async () => {
    const w = await mount(s, { tone: 3 })
    const where = s === 'W5' ? FOUND : '人と体'
    const button = cell('サムズアップ: 中間の肌色', where)
    expect(button.textContent).toBe('👍🏽')
    await w.user.click(button)
    expect(w.log.picks).toEqual(['👍🏽'])
    expect(w.log.closes).toEqual([])
    expect(w.log.vanishes).toBe(0)
    expect(dialog()).toBeNull()
    expect(focused()).toBe(anchorButton())
  })

const noCellsReason: Record<'W1' | 'W2' | 'W6', string> = {
  W1: '並びは、データを読めてから出す（読み込み中に Enter しても、何も選ばれない）',
  W2: '並びは、データを読めてから出す',
  W6: '当たりがないので、選ぶ並びがない',
}
const noCells = (s: 'W1' | 'W2' | 'W6') =>
  never(noCellsReason[s], async () => {
    const w = await mount(s)
    type(s === 'W6' ? NO_HIT : HIT)
    await w.user.keyboard('{Enter}')
    expect(theDialog().querySelectorAll('[role="group"] button')).toHaveLength(0)
    expect(w.log.picks).toEqual([])
    expect(w.log.closes).toEqual([])
    expect(dialog()).not.toBeNull()
  })

const chooseGroup: Row = row(pickFromGroup, { W1: noCells('W1'), W2: noCells('W2'), W6: noCells('W6') })

const noRecentGroup = (s: State, reason: string) =>
  never(reason, async () => {
    await mount(s)
    if (s === 'W1') {
      type(HIT)
    }
    expect(group(RECENT)).toBeNull()
  })

const chooseRecent: Row = row((s) => noRecentGroup(s, '「最近」を出していない'), {
  W1: noRecentGroup('W1', '並びは、データを読めてから出す'),
  W2: noRecentGroup('W2', '並びは、データを読めてから出す'),
  W3: noRecentGroup('W3', '「最近」が 0 個なので、見出しごと出さない'),
  W5: noRecentGroup('W5', '探している間は「最近」を隠す'),
  W6: noRecentGroup('W6', '探している間は「最近」を隠す'),
  W4: does(async () => {
    const w = await mount('W4', { tone: 3 })
    const button = cellsOf(RECENT)[1]
    expect(button.textContent).toBe('👍🏿')
    await w.user.click(button)
    // 出ている文字のまま（肌の色は当てない）。
    expect(w.log.picks).toEqual(['👍🏿'])
    expect(dialog()).toBeNull()
  }),
})

const noTone = (s: State) =>
  never('肌の色は、データを読めてから出す', async () => {
    await mount(s)
    type(HIT)
    expect(radiogroup()).toBeNull()
    expect(theDialog().querySelectorAll('input[type="radio"]')).toHaveLength(0)
  })

// 肌の色を選ぶ：窓・フォーカスはそのまま。
async function chooseTone(w: World, name: string) {
  await w.user.click(radio(name))
  expect(radio(name).checked).toBe(true)
  expect(focused()).toBe(radio(name))
  expect(dialog()).not.toBeNull()
  expect(w.log.closes).toEqual([])
  expect(w.log.picks).toEqual([])
}

const toneOnFull = (s: 'W3' | 'W4') =>
  does(async () => {
    const w = await mount(s)
    const recentBefore = s === 'W4' ? texts(cellsOf(RECENT)) : null
    await chooseTone(w, '中間の肌色')
    expect(cell('サムズアップ: 中間の肌色').textContent).toBe('👍🏽')
    if (recentBefore !== null) {
      expect(texts(cellsOf(RECENT))).toEqual(recentBefore)
    } else {
      expect(group(RECENT)).toBeNull()
    }
  })

const tone: Row = row(noTone, {
  W3: toneOnFull('W3'),
  W4: toneOnFull('W4'),
  W5: does(async () => {
    const w = await mount('W5')
    await chooseTone(w, '中間の肌色')
    expect(search().value).toBe(HIT)
    expect(texts(cellsOf(FOUND))).toContain('👍🏽')
    expect(texts(cellsOf(FOUND))).not.toContain('👍')
    type('')
    expect(texts(cellsOf(RECENT))).toEqual(RECENTS)
  }),
  W6: does(async () => {
    const w = await mount('W6')
    await chooseTone(w, '中間の肌色')
    expect(search().value).toBe(NO_HIT)
    expect(hasText('当てはまる絵文字はありません。')).toBe(true)
    expect(theDialog().querySelectorAll('[role="group"] button')).toHaveLength(0)
  }),
})

function expectFound() {
  expect(groupTitles()).toEqual([FOUND])
  expect(texts(cellsOf(FOUND))).toContain('👍')
  expect(hasText(RECENT)).toBe(false)
  expect(hasText(SMILEY)).toBe(false)
  expect(radiogroup()).not.toBeNull()
}
function expectNone() {
  expect(hasText('当てはまる絵文字はありません。')).toBe(true)
  expect(groupTitles()).toEqual([])
  expect(hasText(RECENT)).toBe(false)
  expect(radiogroup()).not.toBeNull()
}

const typeFull = (s: 'W3' | 'W4') =>
  does(async () => {
    const w = await mount(s)
    await w.user.type(search(), HIT)
    expectFound()
    type(NO_HIT)
    expectNone()
  })

const typeIn: Row = {
  W1: does(async () => {
    const w = await mount('W1')
    await w.user.type(search(), HIT)
    expect(search().value).toBe(HIT)
    await release()
    await ready()
    expect(search().value).toBe(HIT)
    expectFound()
  }),
  W2: does(async () => {
    const w = await mount('W2')
    await w.user.type(search(), HIT)
    expect(search().value).toBe(HIT)
    dataLoad.mode = 'ok'
    await w.user.click(must(retryButton(), 'もう一度試す'))
    await ready()
    expect(search().value).toBe(HIT)
    expectFound()
  }),
  W3: typeFull('W3'),
  W4: typeFull('W4'),
  W5: does(async () => {
    const w = await mount('W5')
    const before = cellsOf(FOUND).length
    expect(before).toBeGreaterThan(1)
    await w.user.type(search(), ' アップ')
    expect(labels(cellsOf(FOUND))).toEqual(['サムズアップ'])
  }),
  W6: does(async () => {
    const w = await mount('W6')
    type(`${HIT}ぞ`)
    expectNone()
    await w.user.type(search(), '{Backspace}')
    expectFound()
  }),
}

// 「探す文字を消す」。
async function eraseWhileNotReady(w: World) {
  await w.user.type(search(), HIT)
  await w.user.clear(search())
  expect(search().value).toBe('')
  expect(focused()).toBe(search())
}

const erase: Row = {
  W1: does(async () => {
    const w = await mount('W1')
    await eraseWhileNotReady(w)
    expect(isLoading()).toBe(true)
    await release()
    await expectFull(true)
  }),
  W2: does(async () => {
    const w = await mount('W2')
    await eraseWhileNotReady(w)
    dataLoad.mode = 'ok'
    await w.user.click(must(retryButton(), 'もう一度試す'))
    await expectFull(true)
  }),
  W3: does(async () => {
    const w = await mount('W3')
    const before = groupTitles()
    await w.user.type(search(), '  ')
    expect(groupTitles()).toEqual(before)
    await w.user.clear(search())
    expect(groupTitles()).toEqual(before)
    await expectFull(false)
  }),
  W4: does(async () => {
    const w = await mount('W4')
    const before = groupTitles()
    await w.user.type(search(), ' 　')
    expect(groupTitles()).toEqual(before)
    await w.user.clear(search())
    expect(groupTitles()).toEqual(before)
    await expectFull(true)
  }),
  W5: does(async () => {
    const w = await mount('W5')
    // 探している間に、ほかのタブが「最近」を書きかえる。
    seed('recent-emojis', ['🐶'])
    await w.user.clear(search())
    await expectFull(true)
  }),
  W6: does(async () => {
    const w = await mount('W6')
    seed('recent-emojis', ['🐶'])
    await w.user.clear(search())
    await expectFull(true)
    expect(hasText('当てはまる絵文字はありません。')).toBe(false)
  }),
}

const downNothing = (s: State) =>
  does(async () => {
    const w = await mount(s)
    await w.user.keyboard('{ArrowDown}')
    expect(focused()).toBe(search())
    expect(dialog()).not.toBeNull()
    expect(w.log.closes).toEqual([])
  })

const down: Row = {
  W1: downNothing('W1'),
  W2: downNothing('W2'),
  W3: does(async () => {
    const w = await mount('W3')
    await w.user.keyboard('{ArrowDown}')
    expect(focused()).toBe(cellsOf(SMILEY)[0])
    // 並びの中で最後にいた所へ。
    press('ArrowRight')
    press('ArrowRight')
    expect(focused()).toBe(cellsOf(SMILEY)[2])
    press('ArrowUp')
    expect(focused()).toBe(search())
    await w.user.keyboard('{ArrowDown}')
    expect(focused()).toBe(cellsOf(SMILEY)[2])
    // 探す文字を変えた直後は 1 つ目。
    search().focus()
    type(HIT)
    await w.user.keyboard('{ArrowDown}')
    expect(focused()).toBe(cellsOf(FOUND)[0])
  }),
  W4: does(async () => {
    const w = await mount('W4')
    await w.user.keyboard('{ArrowDown}')
    expect(focused()).toBe(cellsOf(RECENT)[0])
    press('ArrowRight')
    press('ArrowUp')
    expect(focused()).toBe(search())
    await w.user.keyboard('{ArrowDown}')
    expect(focused()).toBe(cellsOf(RECENT)[1])
  }),
  W5: does(async () => {
    const w = await mount('W4')
    // 並びの 3 つ目にいてから、探す文字を変える → 結果の 1 つ目。
    await w.user.keyboard('{ArrowDown}')
    press('ArrowRight')
    press('ArrowRight')
    search().focus()
    type(HIT)
    await w.user.keyboard('{ArrowDown}')
    expect(focused()).toBe(cellsOf(FOUND)[0])
  }),
  W6: downNothing('W6'),
}

// 探す欄から Tab を続けて、肌の色 → 並び（1 つ）。
async function tabThroughGrid(s: 'W3' | 'W4' | 'W5') {
  const w = await mount(s)
  const first = s === 'W3' ? cellsOf(SMILEY)[0] : s === 'W4' ? cellsOf(RECENT)[0] : cellsOf(FOUND)[0]
  expect(tabStops()).toEqual([search(), radio('元の色'), first])
  await w.user.tab()
  expect(focused()).toBe(radio('元の色'))
  await w.user.tab()
  expect(focused()).toBe(first)
}

const tab: Row = {
  W1: does(async () => {
    const w = await mount('W1')
    // jsdom にはページの外がないので、窓の中に次の止まる所がないことと、ページの外へ出た形（行き先なしの focusout）で閉じないことを見る。
    expect(tabStops()).toEqual([search()])
    fireEvent.focusOut(search(), { relatedTarget: null })
    expect(dialog()).not.toBeNull()
    expect(w.log.closes).toEqual([])
  }),
  W2: does(async () => {
    const w = await mount('W2')
    await w.user.tab()
    expect(focused()).toBe(must(retryButton(), 'もう一度試す'))
    expect(dialog()).not.toBeNull()
  }),
  W3: does(() => tabThroughGrid('W3')),
  W4: does(() => tabThroughGrid('W4')),
  W5: does(() => tabThroughGrid('W5')),
  W6: does(async () => {
    const w = await mount('W6')
    expect(tabStops()).toEqual([search(), radio('元の色')])
    await w.user.tab()
    expect(focused()).toBe(radio('元の色'))
    fireEvent.focusOut(radio('元の色'), { relatedTarget: null })
    expect(dialog()).not.toBeNull()
    expect(w.log.closes).toEqual([])
  }),
}

const toneArrows = (s: State) =>
  does(async () => {
    const w = await mount(s)
    const before = s === 'W6' ? [] : labels(allCells()).length
    await w.user.tab()
    expect(focused()).toBe(radio('元の色'))
    await w.user.keyboard('{ArrowRight}')
    expect(radio('薄い肌色').checked).toBe(true)
    expect(focused()).toBe(radio('薄い肌色'))
    await w.user.keyboard('{ArrowLeft}')
    expect(radio('元の色').checked).toBe(true)
    expect(focused()).toBe(radio('元の色'))
    if (s !== 'W6') {
      expect(allCells()).toHaveLength(before as number)
    }
    expect(w.log.closes).toEqual([])
  })

const radioArrows: Row = row(toneArrows, { W1: noTone('W1'), W2: noTone('W2') })

// 矢印：→ ← ↓ ↑ End Home と、一番上の ↑。
async function walk(cells: HTMLButtonElement[], all: HTMLButtonElement[]) {
  expect(focused()).toBe(cells[0])
  press('ArrowRight')
  expect(focused()).toBe(cells[1])
  press('ArrowRight')
  expect(focused()).toBe(cells[2])
  press('ArrowLeft')
  expect(focused()).toBe(cells[1])
  press('ArrowDown')
  expect(focused()).toBe(cells[9])
  press('ArrowUp')
  expect(focused()).toBe(cells[1])
  press('End')
  expect(focused()).toBe(all[all.length - 1])
  press('Home')
  expect(focused()).toBe(all[0])
  press('ArrowUp')
  expect(focused()).toBe(search())
}

const noGridKeys = (s: 'W1' | 'W6') =>
  never(s === 'W1' ? '並びは、データを読めてから出す' : '当たりがないので、並びがない', async () => {
    const w = await mount(s)
    await w.user.keyboard('{ArrowDown}{ArrowUp}{Home}{End}')
    expect(theDialog().querySelectorAll('[role="group"] button')).toHaveLength(0)
    expect(focused()).toBe(search())
    expect(w.log.closes).toEqual([])
  })

const gridArrows: Row = {
  W1: noGridKeys('W1'),
  W2: does(async () => {
    await mount('W2')
    const button = must(retryButton(), 'もう一度試す')
    button.focus()
    for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      // 何もしない：ブラウザーの動きも止めない。
      expect(fireEvent.keyDown(button, { key }), key).toBe(true)
      expect(focused()).toBe(button)
    }
  }),
  W3: does(async () => {
    const w = await mount('W3')
    await w.user.keyboard('{ArrowDown}')
    await walk(cellsOf(SMILEY), allCells())
  }),
  W4: does(async () => {
    const w = await mount('W4')
    await w.user.keyboard('{ArrowDown}')
    const recent = cellsOf(RECENT)
    const smiley = cellsOf(SMILEY)
    // 「最近」と種類の境目も、同じ列へ。
    press('ArrowRight')
    press('ArrowDown')
    expect(focused()).toBe(smiley[1])
    press('ArrowUp')
    expect(focused()).toBe(recent[1])
    press('Home')
    expect(focused()).toBe(recent[0])
    press('End')
    expect(focused()).toBe(allCells().at(-1))
    press('Home')
    press('ArrowUp')
    expect(focused()).toBe(search())
  }),
  W5: does(async () => {
    const w = await mount('W3')
    type('ハート')
    await w.user.keyboard('{ArrowDown}')
    expect(cellsOf(FOUND).length).toBeGreaterThan(10)
    await walk(cellsOf(FOUND), allCells())
  }),
  W6: noGridKeys('W6'),
}

const esc = (s: State) =>
  does(async () => {
    const w = await mount(s)
    await w.user.keyboard('{Escape}')
    expect(w.log.closes).toEqual(['esc'])
    expect(w.log.vanishes).toBe(0)
    expect(dialog()).toBeNull()
    expect(focused()).toBe(anchorButton())
  })

const outside = (s: State) =>
  does(async () => {
    // 押した所がフォーカスを取らない → 行き先へ。
    const w = await mount(s)
    await w.user.click(must($('[data-testid="blank"]'), '余白'))
    expect(dialog()).toBeNull()
    expect(w.log.closes).toEqual(['outside'])
    expect(w.log.vanishes).toBe(0)
    await waitFor(() => expect(focused()).toBe(anchorButton()))
    // 押した所がフォーカスを取る → そのまま。
    dataLoad.mode = 'ok'
    await w.user.click(anchorButton())
    expect(dialog()).not.toBeNull()
    await w.user.click(otherInput())
    expect(dialog()).toBeNull()
    expect(w.log.closes).toEqual(['outside', 'outside'])
    expect(focused()).toBe(otherInput())
  })

const again = (s: State) =>
  does(async () => {
    const w = await mount(s)
    await w.user.click(anchorButton())
    expect(dialog()).toBeNull()
    expect(focused()).toBe(anchorButton())
    expect(w.log.closes).toEqual([])
    expect(w.log.picks).toEqual([])
    expect(w.log.vanishes).toBe(0)
  })

const ANCHOR_ONLY =
  '「+」は窓が開いている間は残し、操作のボタンは見えなくなるだけ。入力欄・編集の欄・プロフィールのボタンは入れ先と一緒に消える（呼ぶ側の作り。部品だけでは起こせない）。万一消えても、置き場を動かさない'

const anchorGone = (s: State) =>
  never(ANCHOR_ONLY, async () => {
    let rect = new FakeRect(100, 100)
    const w = await mount(s, { rect: () => rect })
    const before = theDialog().getAttribute('style')
    act(() => w.ctl.removeAnchorOnly())
    rect = new FakeRect(0, 0, 0, 0)
    fireEvent(window, new Event('resize'))
    expect(dialog()).not.toBeNull()
    expect(theDialog().getAttribute('style')).toBe(before)
    expect(w.log.closes).toEqual([])
    expect(w.log.vanishes).toBe(0)
    await w.user.keyboard('{Escape}')
    expect(focused()).toBe(dest())
  })

const move = (s: State) =>
  does(async () => {
    const w = await mount(s)
    await act(async () => {
      await w.ctl.navigate('/b')
    })
    expect(dialog()).toBeNull()
    expect(w.log.closes).toEqual(['move'])
    expect(w.log.vanishes).toBe(0)
    // 部品は、移った先のフォーカスを取り上げない（どこへも移さない。開いたボタンへも戻さない）。
    expect(focused()).toBe(document.body)
    otherInput().focus()
    expect(focused()).toBe(otherInput())
  })

class FakeRect {
  left: number
  top: number
  width: number
  height: number
  constructor(left: number, top: number, width = 30, height = 20) {
    this.left = left
    this.top = top
    this.width = width
    this.height = height
  }
  get x() {
    return this.left
  }
  get y() {
    return this.top
  }
  get right() {
    return this.left + this.width
  }
  get bottom() {
    return this.top + this.height
  }
  toJSON() {
    return {}
  }
}

const resize = (s: State) =>
  does(async () => {
    let rect = new FakeRect(100, 100)
    const w = await mount(s, { rect: () => rect })
    const px = (name: 'left' | 'top') => parseFloat(theDialog().style[name])
    // 開いたボタンの近く。
    expect(Math.abs(px('left') - 100)).toBeLessThanOrEqual(8)
    expect(Math.abs(px('top') - 120)).toBeLessThanOrEqual(8)
    // ボタンが右下へ動いた：はみ出さない側に決め直す（幅 320・高さ 360）。
    rect = new FakeRect(window.innerWidth - 40, window.innerHeight - 40)
    fireEvent(window, new Event('resize'))
    expect(px('left')).toBeGreaterThan(400)
    expect(px('left') + 320).toBeLessThanOrEqual(window.innerWidth)
    expect(px('top')).toBeGreaterThanOrEqual(0)
    expect(px('top') + 360).toBeLessThanOrEqual(rect.top)
    // スマホの幅になった：画面の下に横いっぱい（置き場の数字を持たない）。
    stubNarrowScreen()
    fireEvent(window, new Event('resize'))
    expect(theDialog().style.left).toBe('')
    expect(theDialog().style.top).toBe('')
    expect(theDialog().className).toContain('narrow')
    // 開いたまま。
    expect(focused()).toBe(search())
    expect(w.log.closes).toEqual([])
    expect(w.log.vanishes).toBe(0)
  })

const targetGone = (s: State) =>
  does(async () => {
    const w = await mount(s)
    act(() => w.ctl.removeTarget())
    expect(dialog()).toBeNull()
    expect(w.log.vanishes).toBe(1)
    expect(w.log.closes).toEqual([])
    expect(focused()).toBe(dest())
    // 入れ先が戻っても開かない。
    act(() => w.ctl.restoreTarget())
    expect(anchorButton()).toBeInTheDocument()
    expect(dialog()).toBeNull()
  })

// 変換中のキーは、変換の操作（取り消す・候補を選ぶ）に使う。窓は何もしない。
const composingKeys = (s: State) =>
  does(async () => {
    const w = await mount(s)
    fireEvent.compositionStart(search())
    for (const key of ['Escape', 'ArrowDown']) {
      // ブラウザの動き（変換の操作）も止めない。
      expect(fireEvent.keyDown(search(), { key, isComposing: true, keyCode: 229 }), key).toBe(true)
      expect(dialog()).not.toBeNull()
      expect(focused()).toBe(search())
    }
    expect(w.log).toEqual({ picks: [], closes: [], vanishes: 0 })
    // 変換が終わったあとの Esc では、閉じる。
    fireEvent.compositionEnd(search())
    await w.user.keyboard('{Escape}')
    expect(w.log.closes).toEqual(['esc'])
  })

const pressInside = (s: State) =>
  does(async () => {
    const w = await mount(s)
    const spots = [theDialog(), ...theDialog().querySelectorAll<HTMLElement>('.emoji-grid, .emoji-group-title, .sub, .field-error')].slice(0, 4)
    expect(spots.length).toBeGreaterThan(1)
    for (const spot of spots) {
      act(() => search().focus())
      await w.user.click(spot)
      expect(dialog()).not.toBeNull()
      // フォーカスは窓の中に残る（body に落ちると、Esc が届かない）。
      expect(theDialog().contains(focused())).toBe(true)
      expect(focused()).not.toBe(search())
    }
    expect(w.log).toEqual({ picks: [], closes: [], vanishes: 0 })
    await w.user.keyboard('{Escape}')
    expect(w.log.closes).toEqual(['esc'])
    expect(dialog()).toBeNull()
    expect(focused()).toBe(anchorButton())
  })

const focusOut = (s: State) =>
  does(async () => {
    const w = await mount(s)
    // 開いたボタンは「中」に入れる。
    act(() => anchorButton().focus())
    expect(dialog()).not.toBeNull()
    act(() => otherInput().focus())
    expect(dialog()).toBeNull()
    expect(focused()).toBe(otherInput())
    expect(w.log).toEqual({ picks: [], closes: ['blur'], vanishes: 0 })
  })

const rebuilt = (s: State) =>
  does(async () => {
    const w = await mount(s)
    act(() => w.rebuild())
    await act(async () => {
      await vi.dynamicImportSettled()
    })
    expect(anchorButton()).toBeInTheDocument()
    expect(dialog()).toBeNull()
    // 何も選んだことにならない。
    expect(w.log.picks).toEqual([])
    expect(w.log.closes).toEqual([])
  })

// 行の名前は、文書の 2.3 の「出来事」の欄のまま。
const MATRIX: Record<string, Row> = {
  データを読めた: loadedOk,
  データを読めなかった: loadedNg,
  '「もう一度試す」': retry,
  種類の並びから選ぶ: chooseGroup,
  '「最近」から選ぶ': chooseRecent,
  肌の色を選ぶ: tone,
  探す文字を入れる: typeIn,
  探す文字を消す: erase,
  '探す欄で ↓': down,
  '探す欄で Tab': tab,
  肌の色で矢印: radioArrows,
  '並びで ↑↓←→・Home・End': gridArrows,
  Esc: row(esc),
  '変換中の Esc・↓（探す欄）': row(composingKeys),
  '中の余白・見出しを押す': row(pressInside),
  外を押す: row(outside),
  開いたボタンをもう一度押す: row(again),
  開いたボタンだけが消える: row(anchorGone),
  画面ごと移る: row(move),
  幅が変わる: row(resize),
  '入れ先がなくなる・書き換えられなくなる': row(targetGone),
  'フォーカスが窓と開いたボタンの外へ出る': row(focusOut),
  '読み込み直す・列が作り直される': row(rebuilt),
}

describe('2.3 窓（1 マス 1 本）', () => {
  for (const [name, cells] of Object.entries(MATRIX)) {
    for (const state of STATES) {
      const c = cells[state]
      it(`${name} × ${state}${c.na === undefined ? '' : '（起きない）'}`, c.run)
    }
  }

  it('文書の 2.3 の行・列・「—」の場所と、テストの表が同じ', () => {
    const section = matrixDoc.split('### 2.3 窓')[1].split('\n閉じている')[0]
    const lines = section.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| ---'))
    const split = (l: string) => l.split('|').slice(1, -1).map((c) => c.trim())
    expect(split(lines[0]).slice(1).map((h) => h.split(' ')[0])).toEqual(STATES)
    const docRows = lines.slice(1).map(split)
    expect(docRows.map((r) => r[0])).toEqual(Object.keys(MATRIX))
    for (const [name, ...cells] of docRows) {
      const inDoc = STATES.filter((_, i) => cells[i].startsWith('—'))
      const inTest = STATES.filter((s) => MATRIX[name][s].na !== undefined)
      expect(inTest, name).toEqual(inDoc)
    }
  })

  it('起きないマスには、全部に理由がある', () => {
    const notHappening = Object.entries(MATRIX).flatMap(([name, cells]) =>
      STATES.filter((s) => cells[s].na !== undefined).map((s) => [`${name} × ${s}`, cells[s].na] as const),
    )
    expect(notHappening.length).toBeGreaterThan(0)
    for (const [where, reason] of notHappening) {
      expect(reason, where).not.toBe('')
    }
  })

  it('閉じている（W0）× 開く：W1 になる。前に読んでいれば、すぐ W3・W4', async () => {
    const w = await mount('W1')
    await release()
    await ready()
    await w.user.keyboard('{Escape}')
    const reads = dataLoad.reads
    await w.user.click(anchorButton())
    await ready()
    expect(dataLoad.reads).toBe(reads)
    expect(group(RECENT)).not.toBeNull()
  })
})

// ---- 決まり ----

describe('決まり（0 節）', () => {
  it('R6・N5 開いている間「最近」は動かない（ほかのタブが書きかえても・肌の色を選んでも・探して消しても）', async () => {
    const w = await mount('W4')
    const before = texts(cellsOf(RECENT))
    seed('recent-emojis', ['🐶', '🐱'])
    fireEvent(window, new StorageEvent('storage', { key: `raisechat:recent-emojis:${USER}`, storageArea: localStorage }))
    fireEvent(window, new Event('focus'))
    fireEvent(window, new Event('resize'))
    await w.user.click(radio('濃い肌色'))
    type(HIT)
    type('')
    expect(texts(cellsOf(RECENT))).toEqual(before)
    // 開き直すと、ほかのタブの分が出る。
    await w.user.keyboard('{Escape}')
    await w.user.click(anchorButton())
    await ready()
    expect(texts(cellsOf(RECENT))).toEqual(['🐶', '🐱'])
  })

  it('R7 「最近」と種類の境目の ↑↓ は同じ列。短い行へは行の最後', async () => {
    const w = await mount('W4')
    await w.user.keyboard('{ArrowDown}')
    const recent = cellsOf(RECENT)
    const smiley = cellsOf(SMILEY)
    for (let col = 0; col < recent.length; col++) {
      act(() => recent[col].focus())
      press('ArrowDown')
      expect(focused()).toBe(smiley[col])
      press('ArrowUp')
      expect(focused()).toBe(recent[col])
    }
    act(() => smiley[4].focus())
    press('ArrowUp')
    expect(focused()).toBe(recent[2])
  })

  it('R7 「最近」が 2 行のとき、行の間と境目も同じ決まり', async () => {
    const seeded = ['🎉', '👍', '😀', '🐶', '🐱', '🍎', '🚗', '⚽', '💡', '✅']
    const w = await mount('W4', { recent: seeded })
    await w.user.keyboard('{ArrowDown}')
    const recent = cellsOf(RECENT)
    const smiley = cellsOf(SMILEY)
    expect(texts(recent)).toEqual(seeded)
    act(() => recent[1].focus())
    press('ArrowDown')
    expect(focused()).toBe(recent[9])
    press('ArrowDown')
    expect(focused()).toBe(smiley[1])
    press('ArrowUp')
    expect(focused()).toBe(recent[9])
    act(() => recent[5].focus())
    press('ArrowDown')
    expect(focused()).toBe(recent[9])
    act(() => smiley[5].focus())
    press('ArrowUp')
    expect(focused()).toBe(recent[9])
  })

  it('R8 肌の色を選ぶと 👍 が 👍🏽、☝️ が ☝🏽 になり、名前は「名前: 中間の肌色」。323 個が変わる', async () => {
    const w = await mount('W3')
    const before = texts(allCells())
    expect(cell('サムズアップ').textContent).toBe('👍')
    expect(cell('上指差し').textContent).toBe('☝️')
    await w.user.click(radio('中間の肌色'))
    expect(cell('サムズアップ: 中間の肌色').textContent).toBe('👍🏽')
    expect(cell('上指差し: 中間の肌色').textContent).toBe('☝🏽')
    const after = texts(allCells())
    expect(after).toHaveLength(before.length)
    expect(after.filter((t, i) => t !== before[i])).toHaveLength(323)
    expect(labels(allCells()).filter((l) => l?.endsWith(': 中間の肌色'))).toHaveLength(323)
    await w.user.click(radio('元の色'))
    expect(texts(allCells())).toEqual(before)
  })

  it('肌の色は 6 つで、名前と見本の手が決まりどおり。前に選んだ色で開く', async () => {
    await mount('W3', { tone: 5 })
    const radios = Array.from(must(radiogroup(), '肌の色').querySelectorAll('input'))
    expect(radios.map((r) => r.getAttribute('aria-label'))).toEqual(TONE_LABELS)
    expect(must(radiogroup(), '肌の色').textContent).toBe('✋✋🏻✋🏼✋🏽✋🏾✋🏿')
    expect(radio('濃い肌色').checked).toBe(true)
    expect(cell('サムズアップ: 濃い肌色').textContent).toBe('👍🏿')
  })

  it('N6 窓に出る文字は、どの肌の色でも、サーバーの一覧にある', async () => {
    const w = await mount('W3')
    const allowed = new Set(serverList.split(/\r?\n/).filter((l) => l !== ''))
    for (const name of TONE_LABELS) {
      await w.user.click(radio(name))
      expect(texts(allCells()).filter((t) => !allowed.has(t)), name).toEqual([])
    }
  })

  it('N6 出ている文字と、選んで渡る文字は同じ（肌の色ごと）', async () => {
    const w = await mount('W3')
    const shown: string[] = []
    for (const name of TONE_LABELS) {
      if (dialog() === null) {
        await w.user.click(anchorButton())
        await ready()
      }
      await w.user.click(radio(name))
      const button = cell(name === '元の色' ? '上指差し' : `上指差し: ${name}`)
      shown.push(button.textContent ?? '')
      await w.user.click(button)
    }
    expect(w.log.picks).toEqual(shown)
    expect(shown).toEqual(['☝️', '☝🏻', '☝🏼', '☝🏽', '☝🏾', '☝🏿'])
  })

  it('N11 肌の色を変えても、窓は閉じず、探す言葉・ラジオのフォーカスはそのまま、「最近」の文字は変わらない', async () => {
    const w = await mount('W4')
    const before = texts(cellsOf(RECENT))
    for (const name of TONE_LABELS.slice(1)) {
      await w.user.click(radio(name))
      expect(focused()).toBe(radio(name))
      expect(texts(cellsOf(RECENT))).toEqual(before)
    }
    type(HIT)
    await w.user.click(radio('薄い肌色'))
    expect(search().value).toBe(HIT)
    expect(focused()).toBe(radio('薄い肌色'))
    expect(dialog()).not.toBeNull()
    expect(w.log).toEqual({ picks: [], closes: [], vanishes: 0 })
  })

  it('S8 素早く 2 回選んでも、onPick は 1 回', async () => {
    const w = await mount('W3')
    const button = cell('サムズアップ')
    // 親が描き直して窓を消す前に、2 回目が届く形。
    act(() => {
      button.click()
      button.click()
    })
    expect(w.log.picks).toEqual(['👍'])
  })

  it('S8 1 つ選んだ直後に、ちがう絵文字を押しても、onPick は 1 回', async () => {
    const w = await mount('W3')
    const first = cell('サムズアップ')
    const second = cell('上指差し')
    act(() => {
      first.click()
      second.click()
    })
    expect(w.log.picks).toEqual(['👍'])
  })

  it('S9 肌の色を選んですぐ選ぶと、出ている色の文字が入る', async () => {
    const w = await mount('W3')
    const button = cell('サムズアップ')
    fireEvent.click(radio('中間の肌色'))
    expect(button.textContent).toBe('👍🏽')
    fireEvent.click(button)
    expect(w.log.picks).toEqual(['👍🏽'])
  })
})

// ---- フォーカスが外へ出る（screen-design.md「絵文字を選ぶ部品」） ----

describe('フォーカスが窓と開いたボタンの外へ出たら閉じる', () => {
  it('窓の中から、ほかの入力欄へ移る → 閉じる。移った先のまま', async () => {
    const w = await mount('W3')
    act(() => otherInput().focus())
    expect(dialog()).toBeNull()
    expect(w.log.closes).toEqual(['blur'])
    expect(w.log.vanishes).toBe(0)
    expect(focused()).toBe(otherInput())
  })

  it('探す欄 → Shift+Tab で開いたボタン（開いたまま）→ もう 1 回 Shift+Tab で外へ → 閉じる', async () => {
    const w = await mount('W3')
    await w.user.tab({ shift: true })
    expect(focused()).toBe(anchorButton())
    expect(dialog()).not.toBeNull()
    await w.user.tab({ shift: true })
    expect(focused()).toBe(dest())
    expect(dialog()).toBeNull()
    expect(w.log.closes).toEqual(['blur'])
  })
})

// ---- onVanish（R9b） ----

describe('onVanish', () => {
  const inside: [string, State, () => HTMLElement][] = [
    ['探す欄', 'W3', search],
    ['肌の色のラジオ', 'W3', () => radio('元の色')],
    ['並びのボタン', 'W3', () => cell('サムズアップ')],
    ['「もう一度試す」', 'W2', () => must(retryButton(), 'もう一度試す')],
    ['窓そのもの（余白を押した）', 'W3', theDialog],
  ]
  for (const [name, state, target] of inside) {
    it(`中（${name}）にフォーカスがあるまま親が消すと、1 回呼ばれる`, async () => {
      const w = await mount(state)
      act(() => target().focus())
      expect(focused()).toBe(target())
      act(() => w.ctl.removeTarget())
      expect(w.log.vanishes).toBe(1)
      expect(focused()).toBe(dest())
    })
  }

  it('フォーカスが外にあるときは、呼ばれない', async () => {
    const w = await mount('W3')
    // 開いたボタンへ移す（窓は閉じない）。
    act(() => anchorButton().focus())
    expect(dialog()).not.toBeNull()
    act(() => dest().focus())
    act(() => w.ctl.removeTarget())
    expect(w.log.vanishes).toBe(0)
  })

  it('選んだあとは、呼ばれない', async () => {
    const w = await mount('W3')
    const button = cell('サムズアップ')
    act(() => button.focus())
    // 親は、フォーカスが窓の中にあるまま窓を消す。
    act(() => button.click())
    expect(dialog()).toBeNull()
    expect(w.log.picks).toEqual(['👍'])
    expect(w.log.vanishes).toBe(0)
  })

  it('Esc で閉じたあとは、呼ばれない', async () => {
    const w = await mount('W3')
    await w.user.keyboard('{Escape}')
    expect(dialog()).toBeNull()
    expect(w.log.closes).toEqual(['esc'])
    expect(w.log.vanishes).toBe(0)
  })

  it('画面ごと移って閉じたあとは、呼ばれない', async () => {
    const w = await mount('W3')
    await act(async () => {
      await w.ctl.navigate('/b')
    })
    expect(w.log.vanishes).toBe(0)
    otherInput().focus()
  })
})
