import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { sincePress } from './lib/repeatPress.ts'
import { FakeXHR, T, amk, att, imgFailed, imgLoaded, makeAttachWorld, type AMsg } from './test/attachWorld.tsx'
import { changedNotice, connect, push, rows, settle } from './test/editWorld.tsx'
import { browserPush, currentLocation, inertLeft, json, reachableOutside, renderApp } from './test/helpers.tsx'
import { passTime, pressClick, pressDown, pressUp, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'

// 「最後に押してから何ミリ秒か」（sincePress）は、本物のまま、聞かれた回数だけを数える。
vi.mock('./lib/repeatPress.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./lib/repeatPress.ts')>()
  return { ...real, sincePress: vi.fn(real.sincePress) }
})

// 「かたまり 14：添付（画像・動画）」の画面のテスト（その 2：メッセージでの表示・読み込めなかったとき・画像を大きく見る）。
// 設計書（features.md の F-16「表示」「読み上げ」「読み込めなかったとき」「見られる人」「保存」「押したものが消えるとき」、
// screen-design.md の「メッセージの添付」「画像を大きく見る」、requirements.md の Q-179・Q-191）と、サーバーの返事の形だけを根拠に書いている。
// 作った側のプログラムは見ていない。場面の番号（[V1] など）は、報告の「場面の一覧」の表と同じ。

beforeEach(() => {
  resetAttachmentUploadsForTest()
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
  FakeXHR.instances = []
  // 添付の見本の店は、setup.ts が画面を片づけたあとにリセットする（ここで先に消すと、見本の「×」にあったフォーカスが
  // 消えたものとして、フォーカスの迷子の見張りに数えられるため）。
})

const A = att(10, 'a.png', { width: 640, height: 360 })
const B = att(11, 'b.png', { width: 300, height: 500 })
const V = att(12, 'v.mp4', { width: 1280, height: 720 })

async function open(messages: AMsg[], opts: { path?: string } = {}) {
  const aw = makeAttachWorld({ messages })
  renderApp(opts.path ?? '/w/3/c/7')
  await waitFor(() => expect(rows().length).toBeGreaterThan(0))
  return aw
}

function row(i = 0): HTMLElement {
  return rows()[i] as HTMLElement
}

// メッセージの並びを入れた枠（スクロールする所。Tab の止まり場所）。
function frame(): HTMLElement {
  const list = screen.getByRole('list', { name: 'メッセージの一覧' })
  return (list.closest('[tabindex]') ?? list) as HTMLElement
}

function bigButton(name: string, scope: HTMLElement = row()): HTMLElement {
  return within(scope).getByRole('button', { name: `${name} を大きく見る` })
}

async function openViewer(user: ReturnType<typeof userEvent.setup>, name: string, scope: HTMLElement = row()) {
  await user.click(bigButton(name, scope))
  return screen.findByRole('dialog')
}

function viewerImg(dialog: HTMLElement): HTMLImageElement {
  return dialog.querySelector('img') as HTMLImageElement
}

// ======================================================================
// I. メッセージでの表示（F-16「表示」「読み上げ」）
// ======================================================================

describe('メッセージの添付の表示（F-16「表示」「読み上げ」・S-05「メッセージの添付」）', () => {
  it('[V1] 画像は「〇〇 を大きく見る」ボタンの中に、読み上げの名前「画像：〇〇」で出る。場所は、ファイルを見る呼び出し（?user=ログインしている人の番号）', async () => {
    await open([amk(1, [A, B])])

    const img = within(row()).getByRole('img', { name: '画像：a.png' })
    expect(img.getAttribute('src')).toContain('/api/attachments/10')
    expect(img.getAttribute('src')).toContain('user=1')
    expect(bigButton('a.png')).toContainElement(img)
    expect(within(row()).getByRole('img', { name: '画像：b.png' })).toBeInTheDocument()
    expect(bigButton('b.png')).toBeInTheDocument()
  })

  it('[V2] 動画は、その場で再生できる部品（操作を出す）で、読み上げの名前は「動画：〇〇」。自動では再生しない', async () => {
    await open([amk(1, [V])])

    const video = within(row()).getByLabelText('動画：v.mp4') as HTMLVideoElement
    expect(video.tagName).toBe('VIDEO')
    // 再生などの操作は、動画が出てから 0.5 秒あとに出る（続けて押した 2 回目で再生が始まらないように。L-189 の K11。出る前は [V13] が見る）。
    await waitFor(() => expect(video.controls).toBe(true), { timeout: 2000 })
    expect(video.autoplay).toBe(false)
    expect(video.getAttribute('src')).toContain('/api/attachments/12')
    expect(video.getAttribute('src')).toContain('user=1')
    // 動画を押しても、「大きく見る」にはならない（画像だけ）。
    expect(within(row()).queryByRole('button', { name: 'v.mp4 を大きく見る' })).not.toBeInTheDocument()
  })

  it('[V3] 本文の下に並ぶ（本文が先、添付があと）。本文が空の添付だけのメッセージでも出る', async () => {
    await open([amk(1, [A], { body: '本文です' }), amk(2, [B], { body: '' })])

    const text = within(row(0)).getByText('本文です')
    const button = bigButton('a.png', row(0))
    expect(text.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(bigButton('b.png', row(1))).toBeInTheDocument()
  })

  it('[V4] 読み込む前から、縦横の形の場所を空けておく（画像の縦横から。縦横が分からない動画は 16:9）', async () => {
    await open([amk(1, [A, att(13, 'noDims.mp4', { width: null, height: null })])])

    const html = bigButton('a.png').outerHTML + (bigButton('a.png').parentElement?.outerHTML ?? '')
    expect(html).toMatch(/aspect-ratio|640[^0-9]+360|width="640"/)
    const video = within(row()).getByLabelText('動画：noDims.mp4')
    const box = (video.closest('[style]') ?? video).outerHTML + (video.parentElement?.outerHTML ?? '')
    expect(box).toMatch(/16\s*\/\s*9|aspect-ratio/)
  })

  it('[V5] メッセージの添付は、読み込めたあとも、ボタンの名前が変わらない（押せる）', async () => {
    await open([amk(1, [A])])
    imgLoaded(within(row()).getByRole('img', { name: '画像：a.png' }))
    expect(bigButton('a.png')).toBeInTheDocument()
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
  })
})

// ======================================================================
// 読み込めなかったとき（F-16「読み込めなかったとき」・Q-191）
// ======================================================================

describe('読み込めなかったとき（F-16「読み込めなかったとき」・Q-191）', () => {
  it('[V6] 読めなかった画像だけ、場所に「読み込めませんでした」と「もう一度」が出る。ほかの添付・メッセージは今までどおり', async () => {
    await open([amk(1, [A, B]), amk(2, [], { body: 'となりの文' })])

    imgFailed(within(row(0)).getByRole('img', { name: '画像：a.png' }))

    expect(await within(row(0)).findByText(T.UNREADABLE)).toBeInTheDocument()
    expect(within(row(0)).getByRole('button', { name: /もう一度/ })).toBeInTheDocument()
    expect(within(row(0)).getByRole('img', { name: '画像：b.png' })).toBeInTheDocument()
    expect(within(row(0)).getAllByText(T.UNREADABLE)).toHaveLength(1)
    expect(within(row(1)).getByText('となりの文')).toBeInTheDocument()
  })

  it('[V7] 読めなかったとき、画面は同じ場所を最初の 1 バイト（Range: bytes=0-0）だけ読み直して理由を聞く', async () => {
    const aw = await open([amk(1, [A])])

    imgFailed(within(row()).getByRole('img', { name: '画像：a.png' }))

    await waitFor(() => expect(aw.gets.length).toBeGreaterThan(0))
    const probe = aw.gets[0]
    expect(probe?.url).toContain('/api/attachments/10')
    expect(probe?.url).toContain('user=1')
    expect(probe?.range).toBe('bytes=0-0')
  })

  it('[V8] 聞き直して「ログインが切れている」（401）なら、ほかの操作と同じく、ログインの画面へ移る', async () => {
    const aw = await open([amk(1, [A])])
    aw.w.me = null

    imgFailed(within(row()).getByRole('img', { name: '画像：a.png' }))

    await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
  })

  it('[V9] 聞き直しても理由が「見つかりません」（404）なら、ログインの画面へは移らず、「読み込めませんでした」のまま', async () => {
    const aw = await open([amk(1, [A])])
    aw.getAnswers[10] = json(404, { code: 'not_found', message: '見つかりません' })

    imgFailed(within(row()).getByRole('img', { name: '画像：a.png' }))

    await waitFor(() => expect(aw.gets.length).toBeGreaterThan(0))
    await settle()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(within(row()).getByText(T.UNREADABLE)).toBeInTheDocument()
  })

  it('[V10] 聞き直しの返事が、人が変わっている（C-11）ときも、確かめ直す（ログインしていなければログインの画面へ）', async () => {
    const aw = await open([amk(1, [A])])
    aw.getAnswers[10] = json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。画面を確かめ直します' })
    aw.w.me = null

    imgFailed(within(row()).getByRole('img', { name: '画像：a.png' }))

    await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
  })

  it('[V11] 「もう一度」を押すと、もう一度読み込む（「読み込めませんでした」が消え、画像が出る）。読めたらそのまま', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A])])
    imgFailed(within(row()).getByRole('img', { name: '画像：a.png' }))
    await user.click(await within(row()).findByRole('button', { name: /もう一度/ }))

    await waitFor(() => expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument())
    const img = within(row()).getByRole('img', { name: '画像：a.png' })
    imgLoaded(img)
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(bigButton('a.png')).toBeInTheDocument()
    // 押した「もう一度」は消えるので、フォーカスは同じ場所の画像のボタンへ（F-16「読み込めなかったとき」）。
    expect(bigButton('a.png')).toHaveFocus()
  })

  it('[V11b] 「もう一度」のあと、また読めなかったときは、フォーカスを新しく出た「もう一度」へ移す（迷子にしない。F-16）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A])])
    imgFailed(within(row()).getByRole('img', { name: '画像：a.png' }))
    await user.click(await within(row()).findByRole('button', { name: /もう一度/ }))
    await waitFor(() => expect(bigButton('a.png')).toHaveFocus())

    imgFailed(within(row()).getByRole('img', { name: '画像：a.png' }))

    const again = await within(row()).findByRole('button', { name: /もう一度/ })
    expect(again).toHaveFocus()
  })

  it('[V11c] フォーカスが添付の外にあるときに読めなかったときは、フォーカスを動かさない', async () => {
    await open([amk(1, [A])])
    const outside = screen.getAllByRole('textbox', { name: /メッセージ/ })[0] as HTMLElement
    outside.focus()

    imgFailed(within(row()).getByRole('img', { name: '画像：a.png' }))

    await within(row()).findByRole('button', { name: /もう一度/ })
    expect(outside).toHaveFocus()
  })

  it('[V12] 動画が読めなかったときも、その場所に「読み込めませんでした」と「もう一度」が出る', async () => {
    const aw = await open([amk(1, [V])])

    act(() => {
      fireEvent.error(within(row()).getByLabelText('動画：v.mp4'))
    })

    expect(await within(row()).findByText(T.UNREADABLE)).toBeInTheDocument()
    expect(within(row()).getByRole('button', { name: /もう一度/ })).toBeInTheDocument()
    await waitFor(() => expect(aw.gets.length).toBeGreaterThan(0))
    expect(aw.gets[0]?.range).toBe('bytes=0-0')
  })
})

// ======================================================================
// 動画の操作を、出てから 0.5 秒は出さない（docs/matrix-double-press.md の K11・Q-847・Q-848）
// ======================================================================

describe('動画の操作は、出てから 0.5 秒・最後に押してから 0.5 秒は出さない（L-189 の K11・Q-848）', () => {
  const PLACE = { clientX: 60, clientY: 300 }
  const video = () => within(row()).getByLabelText('動画：v.mp4') as HTMLVideoElement
  const again = () => within(row()).getByRole('button', { name: /もう一度/ })
  // 見張りの時計と予約の時計を、一緒に 1 ミリ秒ずつ進める。
  function tick(ms: number) {
    for (let i = 0; i < ms; i++) {
      passTime(1)
      act(() => {
        vi.advanceTimersByTime(1)
      })
    }
  }
  function tap(el: Element, type: string) {
    act(() => {
      pressDown(el, PLACE, type)
      pressUp(el, PLACE, type)
      pressClick(el, PLACE, type)
    })
  }
  async function broken() {
    act(() => {
      fireEvent.error(video())
    })
    await within(row()).findByRole('button', { name: /もう一度/ })
  }
  // 動画が出る瞬間をテストが決められるように、「もう一度」で作り直した動画を見る（ここから時計は偽物）。
  async function shownNow(type = 'touch') {
    watchPresses()
    await open([amk(1, [V])])
    await broken()
    vi.useFakeTimers()
    tap(again(), type)
    expect(video().controls).toBe(false)
  }
  afterEach(() => unwatchPresses())

  it('[V13] 出てから 0・499 ミリ秒は操作がなく、500 ミリ秒で出る。自動では再生しない', async () => {
    await shownNow()
    tick(499)
    expect(video().controls).toBe(false)
    // 予約を 1 つはさむ分（1 ミリ秒まで）だけ、あとになる。
    tick(2)
    expect(video().controls).toBe(true)
    expect(video().autoplay).toBe(false)
  })

  it('[V13b] 「もう一度」で作り直すたびに、また 0 から数える', async () => {
    await shownNow()
    tick(501)
    expect(video().controls).toBe(true)
    act(() => {
      fireEvent.error(video())
    })
    // 前の「もう一度」から 0.5 秒を過ぎてから押す（過ぎていなければ、見張りが 2 回目として捨てる）。
    tick(10)
    tap(again(), 'touch')
    expect(video().controls).toBe(false)
    tick(499)
    expect(video().controls).toBe(false)
    tick(2)
    expect(video().controls).toBe(true)
  })

  it('[V13c] 操作のない間も、キーボードのフォーカスを受ける（tabIndex 0）。「もう一度」を押したフォーカスは、操作のない動画へ移る', async () => {
    watchPresses()
    await open([amk(1, [V])])
    expect(video().getAttribute('tabindex')).toBe('0')
    await broken()
    vi.useFakeTimers()
    act(() => again().focus())
    tap(again(), 'mouse')
    expect(video().controls).toBe(false)
    expect(video()).toHaveFocus()
  })

  it.each(['touch', 'mouse'])('[V14a] 0.5 秒たった時に押したまま（%s）なら出さない。離してすぐも出さず、離してから 0.5 秒で出す', async (type) => {
    await shownNow()
    tick(450)
    act(() => pressDown(video(), PLACE, type))
    tick(800)
    expect(video().controls).toBe(false)
    act(() => {
      pressUp(video(), PLACE, type)
      pressClick(video(), PLACE, type)
    })
    expect(video().controls).toBe(false)
    tick(499)
    expect(video().controls).toBe(false)
    tick(2)
    expect(video().controls).toBe(true)
  })

  it('[V14b] 待つ間に別の所を押しても、最後に押してから 0.5 秒は出さない。静かになれば出し、出たあとの押しでは引っこめない', async () => {
    await shownNow()
    tick(480)
    tap(document.body, 'touch')
    tick(499)
    expect(video().controls).toBe(false)
    tick(2)
    expect(video().controls).toBe(true)
    tap(document.body, 'touch')
    tick(1)
    expect(video().controls).toBe(true)
  })

  it.each(['touch', 'mouse'])('[V14c] 「もう一度」を続けて押した 2 回目（%s）は捨てる。捨てた押しのあとも、0.5 秒は出さない', async (type) => {
    await shownNow(type)
    tick(300)
    tap(video(), type)
    expect(stoppedPresses().map((s) => s.why)).toEqual(['again'])
    tick(499)
    expect(video().controls).toBe(false)
    tick(2)
    expect(video().controls).toBe(true)
  })

  it('[V14d] 待つ間に画面を離れたら、予約を残さない', async () => {
    await shownNow()
    tick(100)
    cleanup()
    vi.mocked(sincePress).mockClear()
    tick(1000)
    expect(sincePress).not.toHaveBeenCalled()
  })

  it('[V14e] 「もう一度」の処理が詰まった時も、処理が終わってから 0.5 秒は出さない（見張りの数え始めと同じか、あとになる）', async () => {
    await open([amk(1, [V])])
    await broken()
    fireEvent.click(again())
    const player = video()
    let shownAt = 0
    const watch = new MutationObserver(() => {
      shownAt = performance.now()
    })
    watch.observe(player, { attributes: true, attributeFilter: ['controls'] })
    // 0.2 秒、ほかの処理で詰まる。見張りの「1 回目が終わった」の印は、このあとに付く。
    const from = performance.now()
    while (performance.now() - from < 200) {
      // 待つだけ
    }
    const ended = performance.now()
    await waitFor(() => expect(player.controls).toBe(true))
    await waitFor(() => expect(shownAt).toBeGreaterThan(0))
    watch.disconnect()
    // 予約の時計は 1 ミリ秒まで早く来ることがある。
    expect(shownAt - ended).toBeGreaterThanOrEqual(499)
  })
})

// ======================================================================
// 画像を大きく見る（screen-design.md「画像を大きく見る」・F-16「押したものが消えるとき」）
// ======================================================================

describe('画像を大きく見る（S-05「画像を大きく見る」）', () => {
  it('[V13] 画像を押すと、読み上げの名前「〇〇（何枚目／全部で何枚）」の画面が開く。ファイル名・「保存」・「閉じる」があり、フォーカスは「閉じる」', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])

    const dialog = await openViewer(user, 'a.png')

    expect(screen.getByRole('dialog', { name: 'a.png（1／2）' })).toBe(dialog)
    expect(within(dialog).getByText('a.png')).toBeInTheDocument()
    expect(within(dialog).getByText('保存')).toBeInTheDocument()
    const close = within(dialog).getByRole('button', { name: '閉じる' })
    await waitFor(() => expect(close).toHaveFocus())
    expect(viewerImg(dialog).getAttribute('src')).toContain('/api/attachments/10')
  })

  it('[V14] 同じメッセージに画像が 2 つ以上あれば、「前の画像」「次の画像」と ← → で移る。端で止まる（回らない）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])
    const dialog = await openViewer(user, 'a.png')

    await user.click(within(dialog).getByRole('button', { name: '次の画像' }))
    expect(await screen.findByRole('dialog', { name: 'b.png（2／2）' })).toBeInTheDocument()
    expect(viewerImg(screen.getByRole('dialog')).getAttribute('src')).toContain('/api/attachments/11')

    // 一番後ろで → を押しても、止まる。
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('dialog', { name: 'b.png（2／2）' })).toBeInTheDocument()

    await user.keyboard('{ArrowLeft}')
    expect(await screen.findByRole('dialog', { name: 'a.png（1／2）' })).toBeInTheDocument()
    // 一番前で ← を押しても、止まる。
    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('dialog', { name: 'a.png（1／2）' })).toBeInTheDocument()

    await user.keyboard('{ArrowRight}')
    expect(await screen.findByRole('dialog', { name: 'b.png（2／2）' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '前の画像' }))
    expect(await screen.findByRole('dialog', { name: 'a.png（1／2）' })).toBeInTheDocument()
  })

  it('[V15] 画像が 1 つだけのメッセージでは、「前の画像」「次の画像」は出ない。数えるのは画像だけ（動画は数えない）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A]), amk(2, [A, V, B])])
    let dialog = await openViewer(user, 'a.png', row(0))
    expect(dialog).toHaveAccessibleName('a.png（1／1）')
    expect(within(dialog).queryByRole('button', { name: '前の画像' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '次の画像' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    dialog = await openViewer(user, 'b.png', row(1))
    expect(dialog).toHaveAccessibleName('b.png（2／2）')
  })

  it('[V16] Esc で閉じる。閉じたら、開いた画像のボタンへフォーカスが戻る', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])
    await openViewer(user, 'b.png')

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(bigButton('b.png')).toHaveFocus()
  })

  it('[V16b] 前・次で別の画像へ移ってから閉じても、フォーカスは最初に押した画像のボタンへ戻る（窓を開いたボタンへ戻す）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])
    await openViewer(user, 'a.png')
    await user.keyboard('{ArrowRight}')
    await screen.findByRole('dialog', { name: /^b\.png/ })

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(bigButton('a.png')).toHaveFocus()
  })

  it('[V17] 「閉じる」で閉じる。フォーカスは、開いた画像のボタンへ', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])
    const dialog = await openViewer(user, 'a.png')

    await user.click(within(dialog).getByRole('button', { name: '閉じる' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(bigButton('a.png')).toHaveFocus()
  })

  it('[V18] 幕（暗い背景）を押すと閉じる。画像そのものを押しても閉じない。フォーカスは開いた画像のボタンへ', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A])])
    const dialog = await openViewer(user, 'a.png')

    // 画像の上では閉じない。
    await user.click(viewerImg(dialog))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // 幕：開いている窓そのもの、またはその外側の枠。
    await user.click(dialog)
    if (screen.queryByRole('dialog') !== null && dialog.parentElement !== null) {
      await user.click(dialog.parentElement)
    }

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(bigButton('a.png')).toHaveFocus()
  })

  it('[V19] Tab は、開いている画面の中だけを回る（外のボタンへ出ない。Shift+Tab も）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])
    const dialog = await openViewer(user, 'a.png')
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '閉じる' })).toHaveFocus())

    for (let i = 0; i < 9; i++) {
      await user.tab()
      expect(dialog.contains(document.activeElement), `Tab ${i + 1} 回目で、画面の外へフォーカスが出た`).toBe(true)
    }
    for (let i = 0; i < 9; i++) {
      await user.tab({ shift: true })
      expect(dialog.contains(document.activeElement), `Shift+Tab ${i + 1} 回目で、画面の外へフォーカスが出た`).toBe(true)
    }
  })

  it('[V20] 開いている間に、その画像がほかの画面で外されたら、閉じて、メッセージの枠へフォーカスを移す', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B]), amk(2, [], { body: 'となり' })])
    await connect()
    await openViewer(user, 'a.png')

    const change = aw.changeAttachmentsExt(1, [B])
    push(changedNotice(change))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    // 「メッセージの枠」：メッセージの並びを入れた、Tab の止まる枠（枠そのもの・中の行のどちらでもよい）。
    await waitFor(() => expect(frame().contains(document.activeElement)).toBe(true))
    expect(within(row(0)).queryByRole('button', { name: 'a.png を大きく見る' })).not.toBeInTheDocument()
    expect(bigButton('b.png')).toBeInTheDocument()
  })

  it('[V20c] 開いている間に、添付が全部外されても、閉じてメッセージの枠へ。あとで画像が足されても、幕は出ず、入力中のフォーカスを取らない', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A]), amk(2, [], { body: 'となり' })])
    await connect()
    await openViewer(user, 'a.png')

    push(changedNotice(aw.changeAttachmentsExt(1, [])))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(frame().contains(document.activeElement)).toBe(true))
    expect(within(row(0)).queryByRole('button', { name: 'a.png を大きく見る' })).not.toBeInTheDocument()

    // 入力欄で打っている間に、同じメッセージへ画像が足し直された。
    const input = screen.getByRole('textbox', { name: 'メッセージ' })
    await user.click(input)
    await user.keyboard('打っている途中')
    push(changedNotice(aw.changeAttachmentsExt(1, [A])))
    await waitFor(() => expect(bigButton('a.png')).toBeInTheDocument())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(input).toHaveFocus()
  })

  it('[V20b] 開いている間に、同じ会話のまま画面ごと移った（通知・戻る）ら、閉じる。幕の中にあったフォーカスは、メッセージの枠へ（U-05 ④・Q-335）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A]), amk(2, [], { body: 'となり' })])
    await openViewer(user, 'a.png')
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)

    await browserPush('/w/3/c/7')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    // 画像のあったメッセージの行（メッセージの枠）へ。開いたボタンへは戻さない（移った先のフォーカスを取り上げない決まり）。
    expect(document.activeElement).toBe(rows()[0])
  })

  it('[V21d] 開いている間に、会話でただ 1 つのメッセージが消されて 0 件になったら、閉じて、フォーカスは入力欄へ（枠は Tab の止まり場所でないため。F-13・L-170）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A])])
    await connect()
    await openViewer(user, 'a.png')

    aw.w.deleteExt(1)
    push(changedNotice(aw.w.lastChange))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await settle(100)
    expect(screen.queryByRole('list', { name: 'メッセージの一覧' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus()
  })

  it('[V21] 開いている間に、そのメッセージが消されたら、閉じる。フォーカスは、次のメッセージ（F-13「押したものが消えるとき」と同じ順）へ', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A]), amk(2, [], { body: '次のメッセージ' })])
    await connect()
    await openViewer(user, 'a.png')

    aw.w.deleteExt(1)
    push(changedNotice(aw.w.lastChange))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(frame().contains(document.activeElement)).toBe(true))
    expect(document.activeElement).not.toBe(document.body)
    expect(within(row(0)).getByText('次のメッセージ')).toBeInTheDocument()
  })

  it('[V22] 大きく見る画面の画像が読めなかったときは、画像の場所に「読み込めませんでした」と出し、同じように聞き直す', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A])])
    const dialog = await openViewer(user, 'a.png')

    imgFailed(viewerImg(dialog))

    expect(await within(dialog).findByText(T.UNREADABLE)).toBeInTheDocument()
    await waitFor(() => expect(aw.gets.length).toBeGreaterThan(0))
    expect(aw.gets[0]?.range).toBe('bytes=0-0')
  })

  it('[V23] 大きく見る画面の画像が読めず、聞き直しで 401 なら、ログインの画面へ移る', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A])])
    const dialog = await openViewer(user, 'a.png')
    aw.w.me = null

    imgFailed(viewerImg(dialog))

    await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
  })

  it('[V24] 前・次で移った先は読み直す：読めなかった画像から次へ移ると、次の画像は「読み込めませんでした」なしで出る', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])
    const dialog = await openViewer(user, 'a.png')
    imgFailed(viewerImg(dialog))
    await within(dialog).findByText(T.UNREADABLE)

    await user.keyboard('{ArrowRight}')

    const next = await screen.findByRole('dialog', { name: 'b.png（2／2）' })
    expect(within(next).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(viewerImg(next).getAttribute('src')).toContain('/api/attachments/11')
  })

  it('[V24b] 読めなかった画像から次へ移り、また戻ってきたら、その画像も読み直す（「読み込めませんでした」のままにしない）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])
    const dialog = await openViewer(user, 'a.png')
    imgFailed(viewerImg(dialog))
    await within(dialog).findByText(T.UNREADABLE)

    await user.keyboard('{ArrowRight}')
    await screen.findByRole('dialog', { name: 'b.png（2／2）' })
    await user.keyboard('{ArrowLeft}')

    const back = await screen.findByRole('dialog', { name: 'a.png（1／2）' })
    expect(within(back).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(viewerImg(back).getAttribute('src')).toContain('/api/attachments/10')
  })

  it('[V24c] 大きく見る画面の幕は、フォーカスを受けられる（画像を押しても、フォーカスが幕の外へ抜けない）。Tab の順には入らない', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A])])
    const dialog = await openViewer(user, 'a.png')
    expect(dialog.getAttribute('tabindex')).toBe('-1')
  })

  it('[V25] 「保存」は、元のファイル名でダウンロードする（?download=1 つきの場所・download にファイル名）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A])])
    const dialog = await openViewer(user, 'a.png')

    const save = within(dialog).getByText('保存').closest('a, button') as HTMLElement
    expect(save).not.toBeNull()
    expect(save.getAttribute('href')).toContain('/api/attachments/10')
    expect(save.getAttribute('href')).toContain('download=1')
    expect(save.getAttribute('href')).toContain('user=1')
    expect(save.getAttribute('download')).toBe('a.png')
  })

  it('[V25b] 名前の最後（拡張子）が中身と違う添付は、「保存」の名前を中身に合わせる（Q-194。中身が PNG の「a.jpg」は「a.png」）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [att(10, 'a.jpg', { content_type: 'image/png' })])])
    const dialog = await openViewer(user, 'a.jpg')

    const save = within(dialog).getByText('保存').closest('a, button') as HTMLElement
    expect(save.getAttribute('download')).toBe('a.png')
  })

  it('[V26] 「保存」を押したときは、ログインが切れていないかを、最初の 1 バイト（Range）の読み直しで聞く。401 ならログインの画面へ移る', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A])])
    const dialog = await openViewer(user, 'a.png')
    // ダウンロードの移動は、この環境では動かない（動かなくてよい）。
    const save = within(dialog).getByText('保存').closest('a, button') as HTMLElement
    save.addEventListener('click', (e) => e.preventDefault())
    aw.w.me = null

    await user.click(save)

    await waitFor(() => expect(aw.gets.length).toBeGreaterThan(0))
    expect(aw.gets[0]?.range).toBe('bytes=0-0')
    await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
  })

  it('[V27] 「保存」を押して、ログインが切れていなければ、画面はそのまま（大きく見る画面も開いたまま）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A])])
    const dialog = await openViewer(user, 'a.png')
    const save = within(dialog).getByText('保存').closest('a, button') as HTMLElement
    save.addEventListener('click', (e) => e.preventDefault())

    await user.click(save)

    await waitFor(() => expect(aw.gets.length).toBeGreaterThan(0))
    await settle()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })
})

// ======================================================================
// 見られる人・サーバーから来る形
// ======================================================================

describe('添付つきのメッセージの読み込み（F-16「表示」）', () => {
  it('[V28] 添付のないメッセージ（attachments が空）は、添付の枠を出さない。添付が付いていても、本文の表示は今までどおり', async () => {
    await open([amk(1, [], { body: '普通の文' }), amk(2, [A], { body: '添付つき' })])

    expect(within(row(0)).queryByRole('button', { name: /を大きく見る/ })).not.toBeInTheDocument()
    expect(within(row(0)).getByText('普通の文')).toBeInTheDocument()
    expect(within(row(1)).getByText('添付つき')).toBeInTheDocument()
  })

  it('[V29] 添付つきのメッセージが、すぐ届く知らせ（message_changed）で添付が変わったら、画面の添付も変わる', async () => {
    const aw = await open([amk(1, [A])])
    await connect()

    const change = aw.changeAttachmentsExt(1, [A, B])
    push(changedNotice(change))

    await waitFor(() => expect(within(row()).getByRole('button', { name: 'b.png を大きく見る' })).toBeInTheDocument())
  })
})

// 後ろを暗くした窓を開いている間、後ろの画面は読み上げ・Tab・押しで届かない（inert）。閉じたら inert は残さない（U-05 ⑥・Q-336）。
describe('画像を大きく見る幕を開いている間、後ろの画面は inert（U-05 ⑥・Q-336）', () => {
  it('幕の外の文字と押せるものは、全部 inert の中。Esc で閉じたら inert は残らない', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A]), amk(2, [], { body: 'となり' })])
    const dialog = await openViewer(user, 'a.png')
    expect(reachableOutside(dialog)).toEqual([])

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(inertLeft()).toBe(0)
  })
})
