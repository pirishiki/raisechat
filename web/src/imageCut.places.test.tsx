import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import {
  FakeXHR,
  T,
  amk,
  att,
  file,
  imgFailed,
  imgLoaded,
  isInert,
  makeAttachWorld,
  queryTray,
  removeButton,
  selectFiles,
  sendButton,
  waitUploads,
  type AMsg,
} from './test/attachWorld.tsx'
import { findBox, rows, saveButton, settle, startEdit, mk, jiroUser } from './test/editWorld.tsx'
import { currentLocation, json, renderApp } from './test/helpers.tsx'
import {
  T as PT,
  makeProfileWorld,
  pick,
  profile,
  sample,
  sampleImg,
  saveButton as profileSave,
  section,
  waitLoaded,
} from './test/profileWorld.tsx'
import { SIZE, deliver, entry, installFakeObserver } from './test/fakeImageReads.ts'

// 途中で切れた画像（L-179）：組み立てた画面で、場面の一覧の「部品 × 観点」の表（P1〜P5）を確かめる。
// 根拠は場面の一覧（matrix-image-cut.md）の K1〜K7 と表。切れ方は、偽の計測（test/fakeImageReads.ts）で流す。
// jsdom でできないもの（本物の読み込み直し・写し・見た目・2 回押しで別の物に当たる形・2 つのタブ）は書いていない。

beforeEach(() => {
  resetAttachmentUploadsForTest()
  localStorage.clear()
  sessionStorage.clear()
  installFakeObserver()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
  FakeXHR.instances = []
})

const A = att(10, 'a.png', { width: 640, height: 360 })
const B = att(11, 'b.png', { width: 300, height: 500 })

async function open(messages: AMsg[] = [], path = '/w/3/c/7') {
  const aw = makeAttachWorld({ messages })
  renderApp(path)
  if (messages.length > 0) {
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
  } else {
    await findBox()
  }
  return aw
}

function row(i = 0): HTMLElement {
  return rows()[i] as HTMLElement
}
const thumb = (name = 'a.png', scope: HTMLElement = row()) => within(scope).getByRole('img', { name: `画像：${name}` }) as HTMLImageElement
const bigButton = (name = 'a.png') => within(row()).getByRole('button', { name: `${name} を大きく見る` })
const retryIn = (scope: HTMLElement = row()) => within(scope).findByRole('button', { name: /もう一度/ })

function width(img: HTMLImageElement, w: number) {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, get: () => w })
}
// その画像の読み（画面を出す前に始まり、いま終わった）が切れた。Firefox と同じく、計測のすぐあとに onload が来る。
function cut(img: HTMLImageElement, o: { got?: number; type?: string; size?: number | null } = {}) {
  deliver(entry(img.getAttribute('src') ?? '', { got: o.got ?? SIZE / 2, start: 0, end: performance.now() + 1, type: o.type, size: o.size }))
  if (img.isConnected) {
    imgLoaded(img)
  }
}
// 計測が onload のあとに届く形（読みは onload より前に終わっている）。
function lateCut(img: HTMLImageElement) {
  const src = img.getAttribute('src') ?? ''
  const end = performance.now()
  imgLoaded(img)
  deliver(entry(src, { got: SIZE / 2, start: 0, end }))
}

// 「🖼 とファイル名」の形（手元の絵も、サーバーの絵も同じ）。
function expectNoPicture(name: string, scope: HTMLElement | Document = document) {
  const box = within(scope as HTMLElement).getByRole('img', { name: `画像：${name}` })
  expect(box.tagName).not.toBe('IMG')
  expect(box).toHaveTextContent('🖼')
  expect(box).toHaveTextContent(name)
}

describe('P1 会話の添付', () => {
  it('失敗：切れた画像だけ「読み込めませんでした」と「もう一度」。理由の聞き直しは 1 回（あとから onerror・計測が来ても）。同じメッセージのほかの画像は絵', async () => {
    const aw = await open([amk(1, [A, B])])
    const img = thumb()
    cut(img)

    expect(await within(row()).findByText(T.UNREADABLE)).toBeInTheDocument()
    expect(within(row()).getByRole('button', { name: /もう一度/ })).toBeInTheDocument()
    expect(within(row()).getAllByText(T.UNREADABLE)).toHaveLength(1)
    expect(thumb('b.png')).toBeInTheDocument()
    await waitFor(() => expect(aw.gets).toHaveLength(1))
    expect(aw.gets[0]?.range).toBe('bytes=0-0')
    cut(img)
    await settle()
    expect(aw.gets).toHaveLength(1)
  })

  it('幅が 0 の onload（Firefox の WebP）も、同じ形になり、聞き直しは 1 回', async () => {
    const aw = await open([amk(1, [A])])
    const img = thumb()
    width(img, 0)
    imgLoaded(img)

    expect(await within(row()).findByText(T.UNREADABLE)).toBeInTheDocument()
    await waitFor(() => expect(aw.gets).toHaveLength(1))
  })

  it('境目：量がちょうどなら絵（聞き直さない）', async () => {
    const aw = await open([amk(1, [A])])
    cut(thumb(), { got: SIZE })
    imgLoaded(thumb())
    await settle()
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(aw.gets).toHaveLength(0)
  })

  it('E5 聞き直しの 1 バイトの読み（fetch の計測）は、切れたとみなさない', async () => {
    await open([amk(1, [A])])
    cut(thumb(), { got: 1, type: 'fetch' })
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
  })

  it('フォーカス：画像のボタンにフォーカスがある時に切れたら「もう一度」へ。押すと &r=1 で読み直して画像のボタンへ。前の回の「切れた」は効かない（I4）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A])])
    bigButton().focus()
    const first = thumb()
    const firstSrc = first.getAttribute('src') ?? ''
    cut(first)

    const again = await retryIn()
    expect(again).toHaveFocus()
    await user.click(again)

    await waitFor(() => expect(bigButton()).toHaveFocus())
    const next = thumb()
    expect(next.getAttribute('src')).toContain('r=1')
    deliver(entry(firstSrc, { got: 500, start: 0, end: performance.now() + 1 }))
    imgLoaded(next)
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
  })

  it('B7 「もう一度」でまた切れたら、また「読み込めませんでした」。フォーカスは新しい「もう一度」、聞き直しは 2 回', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A])])
    cut(thumb())
    await user.click(await retryIn())
    await waitFor(() => expect(bigButton()).toHaveFocus())

    cut(thumb())

    expect(await retryIn()).toHaveFocus()
    await waitFor(() => expect(aw.gets).toHaveLength(2))
  })

  it('遅れ：onload のあとに「切れた」の計測が届いても、絵のまま（K3）', async () => {
    await open([amk(1, [A])])
    lateCut(thumb())
    await settle()
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(thumb()).toBeInTheDocument()
  })

  it('ログイン切れ：切れて、聞き直しが 401 なら、ログインの画面へ', async () => {
    const aw = await open([amk(1, [A])])
    aw.w.me = null
    cut(thumb())
    await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
  })

  it('人が替わったタブ（409）：聞き直しで確かめ直す', async () => {
    const aw = await open([amk(1, [A])])
    aw.getAnswers[10] = json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。画面を確かめ直します' })
    aw.w.me = null
    cut(thumb())
    await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
  })

  it('途中で離れる（E7）：会話を移ったあとに切れた計測が届いても、何も起きない（聞き直さない）', async () => {
    const aw = await open([amk(1, [A])])
    const src = thumb().getAttribute('src') ?? ''
    cleanup()
    deliver(entry(src, { got: 500, start: 0, end: performance.now() + 1 }))
    await settle()
    expect(aw.gets).toHaveLength(0)
  })
})

describe('P2 大きく見る', () => {
  async function openViewer(user: ReturnType<typeof userEvent.setup>, name = 'a.png') {
    await user.click(bigButton(name))
    return screen.findByRole('dialog')
  }
  const viewerImg = (d: HTMLElement) => d.querySelector('img') as HTMLImageElement

  it('失敗：「読み込めませんでした」。聞き直しは 1 回。E4/S3 読み終えたサムネは、あとから始まった読みの「切れた」でそのまま', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A])])
    imgLoaded(thumb())
    const loaded = performance.now()
    const dialog = await openViewer(user)
    const img = viewerImg(dialog)

    deliver(entry(img.getAttribute('src') ?? '', { got: 500, start: loaded + 0.001, end: performance.now() + 1 }))
    imgLoaded(img)

    expect(await within(dialog).findByText(T.UNREADABLE)).toBeInTheDocument()
    await waitFor(() => expect(aw.gets).toHaveLength(1))
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(thumb()).toBeInTheDocument()
  })

  it('遅れ：onload のあとに「切れた」の計測が届いても、絵のまま（K3）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A])])
    const dialog = await openViewer(user)
    lateCut(viewerImg(dialog))
    await settle()
    expect(within(dialog).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(viewerImg(dialog)).toBeInTheDocument()
  })

  it('途中で状態が変わる：開いたあとにサムネが切れたと分かると、サムネは「もう一度」に替わり、閉じるとフォーカスはメッセージの枠へ', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A])])
    const small = thumb()
    const dialog = await openViewer(user)
    // 大きく見る画面の画像には、まだ onload が来ていない（K3）。
    cut(small)
    expect(within(dialog).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(within(row()).getByText(T.UNREADABLE)).toBeInTheDocument()

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const list = screen.getByRole('list', { name: 'メッセージの一覧' })
    const frame = (list.closest('[tabindex]') ?? list) as HTMLElement
    await waitFor(() => expect(frame.contains(document.activeElement)).toBe(true))
    expect(document.activeElement).not.toBe(document.body)
  })

  it('前・次：読めなかった画像から次へ移ると次は絵、戻ると読み直す。前の読みの「切れた」が遅れて届いても効かない（E6）', async () => {
    const user = userEvent.setup()
    await open([amk(1, [A, B])])
    imgLoaded(thumb('a.png'))
    imgLoaded(thumb('b.png'))
    const dialog = await openViewer(user)
    const src = viewerImg(dialog).getAttribute('src') ?? ''
    cut(viewerImg(dialog))
    await within(dialog).findByText(T.UNREADABLE)

    await user.keyboard('{ArrowRight}')
    const next = await screen.findByRole('dialog', { name: 'b.png（2／2）' })
    const oldEnd = performance.now()
    imgLoaded(viewerImg(next))
    expect(within(next).queryByText(T.UNREADABLE)).not.toBeInTheDocument()

    await user.keyboard('{ArrowLeft}')
    const back = await screen.findByRole('dialog', { name: 'a.png（1／2）' })
    deliver(entry(src, { got: 500, start: 0, end: oldEnd }))
    cut(viewerImg(back), { got: SIZE })
    expect(within(back).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(viewerImg(back)).not.toBeNull()
  })

  it('途中で離れる：閉じたあとに切れた計測が届いても、聞き直さない', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A])])
    imgLoaded(thumb())
    const loaded = performance.now()
    const dialog = await openViewer(user)
    const src = viewerImg(dialog).getAttribute('src') ?? ''
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    deliver(entry(src, { got: 500, start: loaded + 0.001, end: performance.now() + 1 }))
    await settle()

    expect(aw.gets).toHaveLength(0)
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
  })
})

describe('P3 アバター', () => {
  const avatarMessages = () =>
    makeProfileWorld({
      messages: [mk(1, { user: jiroUser }), mk(2)],
      people: [profile(2, 'jiro', '鈴木 次郎', { avatar_url: '/api/users/2/avatar?v=1' })],
    })

  async function listAvatar() {
    renderApp('/w/3/c/7')
    await screen.findByText('本文1')
    const list = screen.getByRole('list', { name: 'メッセージの一覧' })
    await waitFor(() => expect(list.querySelector('img[src*="/api/users/2/avatar"]')).not.toBeNull())
    return { list, img: () => list.querySelector<HTMLImageElement>('img[src*="/api/users/2/avatar"]') }
  }

  it('失敗：切れたら頭文字の丸（読み上げない）', async () => {
    avatarMessages()
    const { list, img } = await listAvatar()
    cut(img() as HTMLImageElement)
    await waitFor(() => expect(img()).toBeNull())
    expect(list.querySelector('.avatar-initial')).toHaveTextContent('鈴')
    expect(within(list).queryByRole('img', { name: /アバター/ })).not.toBeInTheDocument()
  })

  it('幅が 0 の onload でも頭文字の丸', async () => {
    avatarMessages()
    const { img } = await listAvatar()
    const el = img() as HTMLImageElement
    width(el, 0)
    imgLoaded(el)
    expect(img()).toBeNull()
  })

  it('B10 同じ人の画面の出し直し：前の読みの「切れた」が遅れて届いても、新しい画面の絵は残る', async () => {
    avatarMessages()
    const first = await listAvatar()
    const src = (first.img() as HTMLImageElement).getAttribute('src') ?? ''
    cleanup()
    const oldEnd = performance.now()
    const second = await listAvatar()
    deliver(entry(src, { got: 500, start: 0, end: oldEnd }))
    cut(second.img() as HTMLImageElement, { got: SIZE })
    expect(second.img()).not.toBeNull()
  })

  it('保存前の見本が切れたら頭文字の丸。「画像を選びました」は残り、保存できる', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld()
    renderApp('/me')
    await waitLoaded()
    const x = await pick(s)
    s.finishUpload(x)
    expect(await within(section()).findByText(PT.PICKED)).toBeInTheDocument()

    cut(sampleImg() as HTMLImageElement)

    expect(sampleImg()).toBeNull()
    expect(sample('山田 太郎')).toHaveTextContent('山')
    expect(within(section()).getByText(PT.PICKED)).toBeInTheDocument()
    expect(isInert(profileSave())).toBe(false)
    await user.click(profileSave())
    await waitFor(() => expect(s.saves).toHaveLength(1))
  })
})

describe('P4 送る前の見本', () => {
  async function pickDone(aw: ReturnType<typeof makeAttachWorld>, name: string) {
    const before = aw.xhrs().length
    selectFiles([file(name, 'image/png')])
    await waitUploads(before + 1)
    return aw.finish(aw.xhrs()[before] as FakeXHR)
  }
  const previewImg = (name: string) => screen.getByRole('img', { name: `画像：${name}` }) as HTMLImageElement

  it('手元の絵（blob）が開けない（onerror）→「🖼 とファイル名」。今までどおり送れる', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const a = await pickDone(aw, 'a.png')
    expect(previewImg('a.png').getAttribute('src')).toMatch(/^blob:/)

    imgFailed(previewImg('a.png'))

    expectNoPicture('a.png')
    expect(removeButton('a.png')).toBeInTheDocument()
    expect(isInert(sendButton())).toBe(false)
    await user.click(sendButton())
    await waitFor(() => expect(aw.sends).toHaveLength(1))
    expect(aw.sends[0]?.body.attachment_ids).toEqual([a.id])
  })

  it('手元の絵が幅 0 で読めた（onload）時も「🖼 とファイル名」。アップロード中でも進み具合はそのまま', async () => {
    const aw = await open()
    selectFiles([file('a.png', 'image/png')])
    await waitUploads(1)
    const img = previewImg('a.png')
    width(img, 0)
    imgLoaded(img)
    expectNoPicture('a.png')
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    expect(aw.xhrs()[0]?.aborted).toBe(false)
  })

  async function reopenWithServerPreview() {
    const aw = await open()
    const a = await pickDone(aw, 'reload.png')
    cleanup()
    resetOutboxInFlight()
    resetAttachmentUploadsForTest()
    renderApp('/w/3/c/7')
    await findBox()
    await screen.findByRole('button', { name: 'reload.png を外す' })
    const img = previewImg('reload.png')
    expect(img.getAttribute('src')).toContain(`/api/attachments/${a.id}`)
    return { aw, a, img }
  }

  it('読み込み直したあとのサーバーの絵が切れた →「🖼 とファイル名」。送れる', async () => {
    const user = userEvent.setup()
    const { aw, a, img } = await reopenWithServerPreview()

    cut(img)

    expectNoPicture('reload.png')
    await user.click(sendButton())
    await waitFor(() => expect(aw.sends).toHaveLength(1))
    expect(aw.sends[0]?.body.attachment_ids).toEqual([a.id])
  })

  it('サーバーの絵の境目：ちょうどなら絵のまま', async () => {
    const { img } = await reopenWithServerPreview()
    cut(img, { got: SIZE })
    imgLoaded(img)
    expect(previewImg('reload.png').tagName).toBe('IMG')
  })

  it('途中で離れる：見本を「×」で外したあとに切れた計測が届いても、何も起きない', async () => {
    const user = userEvent.setup()
    const { img } = await reopenWithServerPreview()
    const src = img.getAttribute('src') ?? ''
    await user.click(removeButton('reload.png'))
    deliver(entry(src, { got: 500, start: 0, end: performance.now() + 1 }))
    expect(queryTray()).toBeNull()
  })
})

describe('P5 編集中の見本', () => {
  async function editing(loadThumb: boolean) {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' })])
    aw.atts.set(A.id, { ...A, conversation_id: aw.w.cid, owner: 1, message_id: 1, expired: false })
    const small = thumb()
    const src = small.getAttribute('src') ?? ''
    if (loadThumb) imgLoaded(small)
    const before = performance.now()
    await startEdit(user, row())
    await waitFor(() => expect(removeButton('a.png', row())).toBeInTheDocument())
    return { user, aw, src, before }
  }
  const kept = () => within(row()).getByRole('img', { name: '画像：a.png' }) as HTMLImageElement

  it('失敗：切れたら「🖼 とファイル名」。今までどおり保存でき、添付は残る', async () => {
    const { user, aw } = await editing(true)
    const img = kept()
    expect(img.tagName).toBe('IMG')

    cut(img)

    expectNoPicture('a.png', row())
    expect(removeButton('a.png', row())).toBeInTheDocument()
    const box = within(row()).getByRole('textbox')
    await user.type(box, '追記')
    await user.click(saveButton(row()))
    // 添付の組を変えていないので、送るのは文の直しだけ（添付の組を送るなら、元の添付のまま）。
    const sent = () => aw.w.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages/' + aw.w.msgs[0]?.id + '/edit'))
    await waitFor(() => expect(sent()).toHaveLength(1))
    const ids = ((sent()[0]?.body ?? {}) as { attachment_ids?: number[] }).attachment_ids
    if (ids !== undefined) expect(ids).toEqual([A.id])
    await waitFor(() => expect(within(row()).queryByRole('textbox')).not.toBeInTheDocument())
    expect(within(row()).getByRole('button', { name: 'a.png を大きく見る' })).toBeInTheDocument()
  })

  it('B8・B23 編集を始める前に終わったサムネの読みの「切れた」が、あとから届いても、見本は絵', async () => {
    const { src, before } = await editing(true)
    deliver(entry(src, { got: 500, start: 0, end: before }))
    cut(kept(), { got: SIZE })
    expect(kept().tagName).toBe('IMG')
  })

  it('B19 読んでいる途中のサムネから編集に入り、引きついだ読みが切れる → 見本が「🖼 とファイル名」', async () => {
    await editing(false)
    cut(kept())
    expectNoPicture('a.png', row())
  })

  it('途中で離れる：キャンセルしたあとに切れた計測が届いても、何も起きない（聞き直さない）', async () => {
    const { user, aw, src, before } = await editing(true)
    await user.click(within(row()).getByRole('button', { name: 'キャンセル' }))
    await waitFor(() => expect(within(row()).queryByRole('textbox')).not.toBeInTheDocument())
    // 見本の読み（編集の間に始まって終わった）の計測。出し直したサムネより前に終わっている。
    deliver(entry(src, { got: 500, start: before + 0.001, end: before + 0.002 }))
    await settle()
    expect(within(row()).queryByText(T.UNREADABLE)).not.toBeInTheDocument()
    expect(aw.gets).toHaveLength(0)
  })
})
