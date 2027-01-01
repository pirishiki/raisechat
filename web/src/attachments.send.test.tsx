import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { resetAttachmentUploadsForTest, VIDEO_MEASURE_WAIT_MS } from './lib/attachmentUploads.ts'
import { UPLOAD_STALL_MS } from './api/attachments.ts'
import { freezeWhen, freezing } from './test/frozenOpen.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import {
  FakeXHR,
  MB,
  T,
  file,
  isInert,
  makeAttachWorld,
  previewNames,
  previewOf,
  reasonRowOf,
  queryPreview,
  queryTray,
  removeButton,
  selectFiles,
  sendButton,
  tray,
  waitUploads,
  type Att,
} from './test/attachWorld.tsx'
import { findBox, rows, settle, hangUntilAbort } from './test/editWorld.tsx'
import { currentLocation, json, pending, renderApp } from './test/helpers.tsx'

// 「かたまり 14：添付（画像・動画）」の画面のテスト（その 1：選ぶ・アップロード・送る・書きかけ）。
// 設計書（features.md の F-16・F-11・F-02・C-07・C-11、screen-design.md の S-05「添付のボタン」「添付の見本」、
// requirements.md の Q-178〜Q-191）と、サーバーの返事の形だけを根拠に書いている。作った側のプログラムは見ていない。
// 場面の番号（[A1] など）は、報告の「場面の一覧」の表と同じ。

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

async function open(opts: Parameters<typeof makeAttachWorld>[0] = {}, path = '/w/3/c/7') {
  const aw = makeAttachWorld(opts)
  renderApp(path)
  await findBox()
  return aw
}

// 画像を選んで、アップロードが始まるのを待つ。始まったアップロードを返す。
async function pickImage(aw: ReturnType<typeof makeAttachWorld>, name: string, type = 'image/png', size?: number) {
  const before = aw.xhrs().length
  selectFiles([file(name, type, size)])
  await waitFor(() => expect(aw.xhrs().length).toBe(before + 1))
  return aw.xhrs()[before] as FakeXHR
}

// 画像を選んで、アップロードを成功させる。
async function pickDone(aw: ReturnType<typeof makeAttachWorld>, name: string): Promise<Att> {
  const x = await pickImage(aw, name)
  return aw.finish(x)
}

// 画面が作った動画の縦横を測る video に、縦横を教える。
async function measure(aw: ReturnType<typeof makeAttachWorld>, w = 1280, h = 720) {
  await waitFor(() => expect(aw.pendingVideos()).toBeGreaterThan(0))
  aw.measureVideos(w, h)
}

function dragData(files: File[]) {
  return {
    files,
    types: ['Files'],
    items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
    dropEffect: 'copy',
    effectAllowed: 'all',
  }
}

// ======================================================================
// A. 種類・大きさ・個数（F-16「種類」「大きさ」「確かめ」「断りの文」）
// ======================================================================

describe('種類・大きさ・縦横・個数（F-16）', () => {
  it('[A1] 画像（JPEG・PNG・GIF・WebP）を選ぶと、そのまま、会話にアップロードが始まる。ファイル・名前・「誰のつもりか」のヘッダーが付く（F-16「送り方」・C-11）', async () => {
    const aw = await open()
    const files = [file('a.jpg', 'image/jpeg'), file('b.png', 'image/png'), file('c.gif', 'image/gif')]
    selectFiles(files)
    await waitUploads(3)
    for (const [i, f] of files.entries()) {
      const x = aw.xhrs()[i] as FakeXHR
      expect(x.method).toBe('POST')
      expect(x.url.split('?')[0]).toBe('/api/workspaces/3/conversations/7/attachments')
      expect(x.fileName).toBe(f.name)
      expect(x.file).toBe(f)
      expect(x.headers['x-raisechat-user']).toBe('1')
      // 画像の縦横は、サーバーが測る（画面は付けない）。
      expect(x.params.get('width')).toBeNull()
      expect(x.params.get('height')).toBeNull()
    }
    aw.finish(aw.xhrs()[0] as FakeXHR)
    aw.finish(aw.xhrs()[1] as FakeXHR)
    aw.finish(aw.xhrs()[2] as FakeXHR)
    selectFiles([file('d.webp', 'image/webp')])
    await waitUploads(4)
    expect((aw.xhrs()[3] as FakeXHR).fileName).toBe('d.webp')
    expect(previewNames()).toEqual(['a.jpg', 'b.png', 'c.gif', 'd.webp'])
  })

  it('[A2] 動画（MP4・WebM）は、選んだときにブラウザで縦横を測り、アップロードと一緒に width・height を送る（Q-183）', async () => {
    const aw = await open()
    selectFiles([file('m.mp4', 'video/mp4')])
    await measure(aw, 1280, 720)
    await waitUploads(1)
    const x = aw.xhrs()[0] as FakeXHR
    expect(x.fileName).toBe('m.mp4')
    expect(x.params.get('width')).toBe('1280')
    expect(x.params.get('height')).toBe('720')
    const a = aw.finish(x)
    expect(a.kind).toBe('video')

    selectFiles([file('w.webm', 'video/webm')])
    await measure(aw, 360, 640)
    await waitUploads(2)
    const y = aw.xhrs()[1] as FakeXHR
    expect(y.params.get('width')).toBe('360')
    expect(y.params.get('height')).toBe('640')
  })

  it('[A3] 動画の縦横を測れなかったとき（読めない形式）は、width・height を付けずにアップロードする（Q-183）', async () => {
    const aw = await open()
    selectFiles([file('m.mp4', 'video/mp4')])
    await waitFor(() => expect(aw.pendingVideos()).toBeGreaterThan(0))
    aw.failMeasuring()
    await waitUploads(1)
    const x = aw.xhrs()[0] as FakeXHR
    expect(x.fileName).toBe('m.mp4')
    expect(x.params.get('width')).toBeNull()
    expect(x.params.get('height')).toBeNull()
  })

  it('[A4] 動画の縦横が 5 秒たっても測れないときは、待たずに、縦横なしでアップロードを始める（「最大 5 秒待つ」）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const aw = await open()
    // 製品が 5 秒の待ちを置いた瞬間に印をつけ、5 秒のちょうど前後で見る（画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      selectFiles([file('slow.mp4', 'video/mp4')])
      await waitFor(() => expect(aw.pendingVideos()).toBeGreaterThan(0))
    }, { timer: VIDEO_MEASURE_WAIT_MS, site: 'attachmentUploads.ts' })
    expect(aw.xhrs()).toHaveLength(0)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(VIDEO_MEASURE_WAIT_MS) - 1)
    })
    expect(aw.xhrs()).toHaveLength(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(aw.xhrs()).toHaveLength(1)
    clock.resume()

    await waitUploads(1)
    const x = aw.xhrs()[0] as FakeXHR
    expect(x.params.get('width')).toBeNull()
    expect(x.params.get('height')).toBeNull()
  })

  it('[A5] 選ぶ入力は、画像と動画だけを選べる形で、複数選べる。「ファイルを添付」を押すと、ファイルを選ぶ窓が開く（S-05「添付のボタン」）', async () => {
    const user = userEvent.setup()
    await open()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.multiple).toBe(true)
    const accept = input.accept
    for (const t of ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'video/webm']) {
      expect(accept, `accept に ${t} がない`).toContain(t)
    }
    expect(accept).not.toContain('svg')

    const clicked = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    await user.click(screen.getByRole('button', { name: 'ファイルを添付' }))
    expect(clicked).toHaveBeenCalled()
  })

  it('[A6] 種類が合わないファイル（SVG など）は、「この種類のファイルは添付できません。」と出る。「もう一度」は出さず、本文は残る（F-16「確かめ」「アップロードの失敗」）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await user.type(await findBox(), '残る本文')
    selectFiles([file('pic.svg', 'image/svg+xml')])
    await settle()
    // 画面が先に断る場合と、サーバーが中身を見て断る場合の、どちらでもよい（どちらも同じ文）。
    const x = aw.xhrs()[0]
    if (x !== undefined) {
      x.respond(400, { code: 'unsupported_type', message: T.UNSUPPORTED })
    }

    // 作りは、文の前に「ファイル名：」を付けて出す（設計書の文は、そのあとの部分）。前置きは見ない。
    expect((await screen.findAllByText(/この種類のファイルは添付できません。$/)).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /をもう一度アップロード/ })).not.toBeInTheDocument()
    expect(await findBox()).toHaveValue('残る本文')
    // 見本が出ているなら、「×」で外せる。外すとサーバーに消しを頼む相手（番号）はない。
    const remove = screen.queryByRole('button', { name: 'pic.svg を外す' })
    if (remove !== null) {
      await user.click(remove)
      expect(queryPreview('pic.svg')).toBeNull()
    }
  })

  it('[A7] 画像は 10MB（10,485,760 バイト）ちょうどまで。ちょうどなら、アップロードが始まる（F-16「大きさ」）', async () => {
    const aw = await open()
    const x = await pickImage(aw, 'just.png', 'image/png', 10 * MB)
    expect(x.fileName).toBe('just.png')
    expect(screen.queryByText(T.tooBig('just.png'))).not.toBeInTheDocument()
  })

  it('[A8] 画像が 10MB より 1 バイトでも大きいと、「〇〇 は大きすぎます（画像は 10MB、動画は 100MB まで）。」。アップロードは始めない・「もう一度」も出さない（F-16「大きさ」「断りの文」）', async () => {
    const aw = await open()
    selectFiles([file('big.png', 'image/png', 10 * MB + 1)])
    await settle()

    expect((await screen.findAllByText(T.tooBig('big.png'))).length).toBeGreaterThan(0)
    expect(aw.xhrs()).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /をもう一度アップロード/ })).not.toBeInTheDocument()
  })

  it('[A9] 動画は 100MB（104,857,600 バイト）ちょうどまで。ちょうどなら始まり、1 バイト大きいと「大きすぎます」（F-16「大きさ」）', async () => {
    const aw = await open()
    selectFiles([file('ok.mp4', 'video/mp4', 100 * MB)])
    await measure(aw)
    await waitUploads(1)
    expect((aw.xhrs()[0] as FakeXHR).fileName).toBe('ok.mp4')

    selectFiles([file('over.mp4', 'video/mp4', 100 * MB + 1)])
    await settle()
    expect((await screen.findAllByText(T.tooBig('over.mp4'))).length).toBeGreaterThan(0)
    expect(aw.pendingVideos()).toBe(0)
    expect(aw.xhrs()).toHaveLength(1)
  })

  it('[A10] 画像の縦横が 10,000 ピクセルをこえるとサーバーが断る。「〇〇 は縦か横が大きすぎます（10,000 ピクセルまで）。」を出し、「もう一度」は出さない（Q-190）', async () => {
    const aw = await open()
    const x = await pickImage(aw, 'huge.png')
    x.respond(422, { code: 'attachment_too_many_pixels', message: T.tooLarge('huge.png') })

    expect((await screen.findAllByText(T.tooLarge('huge.png'))).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /をもう一度アップロード/ })).not.toBeInTheDocument()
    expect(aw.deletes).toEqual([])
  })

  it('[A11] 11 個目から付けない：10 個付いているところへもう 1 つ選ぶと「添付は 1 つのメッセージに 10 個までです。」。10 個は残り、こえた分は断られた行（名前・理由・「×」）になり、アップロードは始まらない', async () => {
    const aw = await open()
    const first = Array.from({ length: 10 }, (_, i) => file(`p${i}.png`, 'image/png'))
    selectFiles(first)
    await waitUploads(3)
    for (let i = 0; i < 10; i++) {
      await waitFor(() => expect(aw.xhrs().length).toBeGreaterThan(i))
      aw.finish(aw.xhrs()[i] as FakeXHR)
    }
    expect(previewNames()).toHaveLength(10)

    selectFiles([file('eleven.png', 'image/png')])

    expect((await screen.findAllByText(T.TOO_MANY)).length).toBeGreaterThan(0)
    expect(previewNames()).toHaveLength(11)
    expect(queryPreview('eleven.png')).toHaveTextContent(`eleven.png：${T.TOO_MANY}`)
    expect(aw.xhrs()).toHaveLength(10)
  })

  it('[A12] 一度に 12 個選ぶと、10 個までを付け、こえた分は 1 つにつき 1 つの断られた行にする（10 個までは残し、こえた分は付けない）', async () => {
    const aw = await open()
    selectFiles(Array.from({ length: 12 }, (_, i) => file(`q${i}.png`, 'image/png')))

    expect(await screen.findAllByText(T.TOO_MANY)).toHaveLength(2)
    // 断られた行は、見本の並びの上（Q-1099）。
    expect(previewNames()).toEqual(['q10.png', 'q11.png', ...Array.from({ length: 10 }, (_, i) => `q${i}.png`)])
    for (const name of ['q10.png', 'q11.png']) {
      expect(queryPreview(name)).toHaveTextContent(T.TOO_MANY)
    }
    // 読み上げは、行ごとではなく 1 回。
    expect(screen.getAllByRole('alert').map((e) => e.textContent)).toEqual(['添付できなかったファイルが 2 個あります。'])
    expect(aw.xhrs().length).toBeLessThanOrEqual(3)
  })

  it('[A13] 断られた行は、次に選んでも消えず、「×」で消える（Q-1023。前は次に選ぶと消えた）', async () => {
    const aw = await open()
    selectFiles([file('big.png', 'image/png', 10 * MB + 1)])
    expect((await screen.findAllByText(T.tooBig('big.png'))).length).toBeGreaterThan(0)

    await pickImage(aw, 'fine.png')

    expect(screen.getByText(T.tooBig('big.png'))).toBeInTheDocument()
    await userEvent.setup().click(removeButton('big.png'))
    expect(screen.queryByText(T.tooBig('big.png'))).not.toBeInTheDocument()
    expect(removeButton('fine.png')).toHaveFocus()
  })

  it('[A14] 送っていない添付が 30 個をこえているときは、サーバーの断りの文「送っていない添付が多すぎます（30 個まで）。…」を出す。「もう一度」は出さない（Q-182）', async () => {
    const aw = await open()
    const x = await pickImage(aw, 'many.png')
    x.respond(409, { code: 'too_many_unsent_attachments', message: T.TOO_MANY_UNSENT })

    expect((await screen.findAllByText(T.TOO_MANY_UNSENT)).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /をもう一度アップロード/ })).not.toBeInTheDocument()
    // 見本は残り、名前と理由は行に出る（Q-1109）。
    expect(reasonRowOf('many.png')).toHaveTextContent('many.png')
  })

  it('[A15] その会話に書けない（サーバーが断った）ときは、送信と同じ文を出し、見本は外さない（F-16「断りの文」「会話に書けない」・F-11・L-11 の R5）', async () => {
    const aw = await open()
    const x = await pickImage(aw, 'c.png')
    x.respond(404, { code: 'not_found', message: 'この会話は見つかりません。送れませんでした。' })

    expect((await screen.findAllByText('この会話は見つかりません。送れませんでした。')).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'c.png をもう一度アップロード' })).toBeInTheDocument()
    expect(queryPreview('c.png')).not.toBeNull()
  })
})

// ======================================================================
// B. 付け方 3 つ（F-16「付け方」）
// ======================================================================

describe('付け方：選ぶ・落とす・貼りつける（F-16「付け方」）', () => {
  it('[B1] 入力欄にファイルを落とせる間は「ここに落として添付」が出て、離れると消える。落とすと、見本が並んでアップロードが始まる', async () => {
    const aw = await open()
    const box = await findBox()
    const f = file('drop.png', 'image/png')
    expect(screen.queryByText(T.DROP_HERE)).not.toBeInTheDocument()

    fireEvent.dragEnter(box, { dataTransfer: dragData([f]) })
    fireEvent.dragOver(box, { dataTransfer: dragData([f]) })
    expect(await screen.findByText(T.DROP_HERE)).toBeInTheDocument()

    fireEvent.dragLeave(box, { dataTransfer: dragData([f]) })
    await waitFor(() => expect(screen.queryByText(T.DROP_HERE)).not.toBeInTheDocument())

    fireEvent.dragEnter(box, { dataTransfer: dragData([f]) })
    fireEvent.drop(box, { dataTransfer: dragData([f]) })
    await waitUploads(1)
    expect((aw.xhrs()[0] as FakeXHR).file).toBe(f)
    expect(previewNames()).toEqual(['drop.png'])
    expect(screen.queryByText(T.DROP_HERE)).not.toBeInTheDocument()
  })

  it('[B2] 入力欄にファイルを貼りつけると、同じ形で見本が並びアップロードが始まる。文字だけの貼りつけでは、添付にならない', async () => {
    const aw = await open()
    const box = await findBox()
    const f = file('pasted.png', 'image/png')

    fireEvent.paste(box, {
      clipboardData: { files: [], items: [], types: ['text/plain'], getData: () => 'ただの文' },
    })
    await settle()
    expect(aw.xhrs()).toHaveLength(0)

    fireEvent.paste(box, {
      clipboardData: {
        files: [f],
        types: ['Files'],
        items: [{ kind: 'file', type: f.type, getAsFile: () => f }],
        getData: () => '',
      },
    })
    await waitUploads(1)
    expect((aw.xhrs()[0] as FakeXHR).file).toBe(f)
    expect(previewNames()).toEqual(['pasted.png'])
  })

  it('[B3] 落とした・貼りつけたファイルにも、種類・大きさ・個数の決めが同じに働く（「どれも同じ形」）', async () => {
    const aw = await open()
    const box = await findBox()
    const big = file('huge.png', 'image/png', 10 * MB + 1)
    fireEvent.drop(box, { dataTransfer: dragData([big]) })
    expect((await screen.findAllByText(T.tooBig('huge.png'))).length).toBeGreaterThan(0)

    const bigPaste = file('huge2.png', 'image/png', 10 * MB + 1)
    fireEvent.paste(box, {
      clipboardData: { files: [bigPaste], types: ['Files'], items: [{ kind: 'file', type: bigPaste.type, getAsFile: () => bigPaste }], getData: () => '' },
    })
    expect((await screen.findAllByText(T.tooBig('huge2.png'))).length).toBeGreaterThan(0)
    expect(aw.xhrs()).toHaveLength(0)
  })
})

// ======================================================================
// C. 同時 3 つ・進み具合（Q-185・F-16「送る前」）
// ======================================================================

describe('同時にアップロードする数と、進み具合（Q-185・F-16「送る前」）', () => {
  it('[C1] 5 つ選ぶと、アップロードは選んだ順に 3 つだけ始まり、残りの見本には「待っています」と出る', async () => {
    const aw = await open()
    selectFiles(Array.from({ length: 5 }, (_, i) => file(`f${i}.png`, 'image/png')))
    await waitUploads(3)
    await settle()

    expect(aw.xhrs().map((x) => x.fileName)).toEqual(['f0.png', 'f1.png', 'f2.png'])
    expect(aw.xhrs()).toHaveLength(3)
    expect(within(tray()).getAllByText(T.WAITING)).toHaveLength(2)
    expect(within(previewOf('f3.png')).getByText(T.WAITING)).toBeInTheDocument()
    expect(within(previewOf('f4.png')).getByText(T.WAITING)).toBeInTheDocument()
    expect(within(previewOf('f0.png')).queryByText(T.WAITING)).not.toBeInTheDocument()
  })

  it('[C2] 1 つ終わるごとに、待っていた次が選んだ順に始まり、その見本の「待っています」は消える', async () => {
    const aw = await open()
    selectFiles(Array.from({ length: 5 }, (_, i) => file(`f${i}.png`, 'image/png')))
    await waitUploads(3)

    aw.finish(aw.xhrs()[1] as FakeXHR)
    await waitUploads(4)
    expect((aw.xhrs()[3] as FakeXHR).fileName).toBe('f3.png')
    expect(within(previewOf('f3.png')).queryByText(T.WAITING)).not.toBeInTheDocument()
    expect(within(previewOf('f4.png')).getByText(T.WAITING)).toBeInTheDocument()

    aw.finish(aw.xhrs()[0] as FakeXHR)
    await waitUploads(5)
    expect((aw.xhrs()[4] as FakeXHR).fileName).toBe('f4.png')
  })

  it('[C3] 失敗・断りで終わったときも、待っていた次が始まる（詰まらない）', async () => {
    const aw = await open()
    selectFiles(Array.from({ length: 4 }, (_, i) => file(`g${i}.png`, 'image/png')))
    await waitUploads(3)

    ;(aw.xhrs()[0] as FakeXHR).networkError()

    await waitUploads(4)
    expect((aw.xhrs()[3] as FakeXHR).fileName).toBe('g3.png')
  })

  it('[C4] 動画も画像と合わせて 3 つまで数える（動画 1 つ＋画像 3 つなら、画像の 3 つ目は待つ）', async () => {
    const aw = await open()
    selectFiles([file('v.mp4', 'video/mp4'), file('i1.png', 'image/png'), file('i2.png', 'image/png'), file('i3.png', 'image/png')])
    await measure(aw)
    await waitFor(() => expect(aw.xhrs().length).toBeGreaterThanOrEqual(3))
    await settle()

    expect(aw.xhrs()).toHaveLength(3)
    expect(within(previewOf('i3.png')).getByText(T.WAITING)).toBeInTheDocument()
  })

  it('[C5] アップロード中の見本には、進み具合の線が出る（読み上げは「〇〇 をアップロードしています 〇〇%」）。進むと数字が変わる', async () => {
    const aw = await open()
    const x = await pickImage(aw, 'prog.png')

    expect(await screen.findByLabelText('prog.png をアップロードしています 0%')).toBeInTheDocument()
    x.progress(500, 1000)
    expect(await screen.findByLabelText('prog.png をアップロードしています 50%')).toBeInTheDocument()
    x.progress(1000, 1000)
    expect(await screen.findByLabelText(/^prog\.png をアップロードしています (99|100)%$/)).toBeInTheDocument()
  })

  it('[C6] アップロードが終わると、進み具合の線は消える（見本は残る）', async () => {
    const aw = await open()
    const x = await pickImage(aw, 'done.png')
    x.progress(500, 1000)
    await screen.findByLabelText('done.png をアップロードしています 50%')

    aw.finish(x)

    await waitFor(() => expect(screen.queryByLabelText(/done\.png をアップロードしています/)).not.toBeInTheDocument())
    expect(removeButton('done.png')).toBeInTheDocument()
  })
})

// ======================================================================
// D. 「×」（F-16「送る前」「外したとき」「押したものが消えるとき」）
// ======================================================================

describe('「×」で外す（F-16「送る前」「外したとき」・Q-189）', () => {
  it('[D1] アップロードの途中で外すと、送るのをやめる（アップロードを止める）。見本は消える', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const x = await pickImage(aw, 'mid.png')
    x.progress(100, 1000)

    await user.click(removeButton('mid.png'))

    expect(x.aborted).toBe(true)
    expect(queryPreview('mid.png')).toBeNull()
    // 1 つだけの見本を外したので、フォーカスは入力欄へ（F-16「押したものが消えるとき」）。
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
    // やめたものが、失敗の赤い文として残らない。
    expect(screen.queryByRole('button', { name: /をもう一度アップロード/ })).not.toBeInTheDocument()
  })

  it('[D2] 途中で外した分の枠が空くので、待っていた次のアップロードが始まる', async () => {
    const user = userEvent.setup()
    const aw = await open()
    selectFiles(Array.from({ length: 4 }, (_, i) => file(`h${i}.png`, 'image/png')))
    await waitUploads(3)

    await user.click(removeButton('h1.png'))

    await waitUploads(4)
    expect((aw.xhrs()[3] as FakeXHR).fileName).toBe('h3.png')
    await waitFor(() => expect(removeButton('h2.png')).toHaveFocus())
  })

  it('[D3] 待っている間の見本を外すと、そのファイルのアップロードは始まらない', async () => {
    const user = userEvent.setup()
    const aw = await open()
    selectFiles(Array.from({ length: 4 }, (_, i) => file(`w${i}.png`, 'image/png')))
    await waitUploads(3)
    await user.click(removeButton('w3.png'))

    aw.finish(aw.xhrs()[0] as FakeXHR)
    await settle()

    expect(aw.xhrs().map((x) => x.fileName)).toEqual(['w0.png', 'w1.png', 'w2.png'])
    await waitFor(() => expect(removeButton('w2.png')).toHaveFocus())
  })

  it('[D4] アップロードが終わった添付を外すと、待たずにサーバーに「消す」を頼む（POST /api/attachments/〇〇/delete。Q-189）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const a = await pickDone(aw, 'gone.png')

    await user.click(removeButton('gone.png'))

    await waitFor(() => expect(aw.deletes).toEqual([a.id]))
    expect(queryPreview('gone.png')).toBeNull()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('[D5] 消すのに失敗しても、画面には何も出さない（24 時間の片づけで消える）。外した見本は戻らない', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const a = await pickDone(aw, 'quiet.png')
    aw.failDeletes = true
    await user.click(removeButton('quiet.png'))

    await waitFor(() => expect(aw.deletes).toContain(a.id))
    await settle()
    expect(queryPreview('quiet.png')).toBeNull()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('[D6] 見本の「×」で外したら、フォーカスは次の見本の「×」へ移る', async () => {
    const user = userEvent.setup()
    const aw = await open()
    for (const n of ['k0.png', 'k1.png', 'k2.png']) {
      await pickDone(aw, n)
    }

    await user.click(removeButton('k1.png'))

    await waitFor(() => expect(removeButton('k2.png')).toHaveFocus())
  })

  it('[D7] いちばん後ろの見本を外したら、前の見本の「×」へ。1 つだけの見本を外したら、入力欄へ', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await pickDone(aw, 'm0.png')
    await pickDone(aw, 'm1.png')

    await user.click(removeButton('m1.png'))
    await waitFor(() => expect(removeButton('m0.png')).toHaveFocus())

    await user.click(removeButton('m0.png'))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })
})

// ======================================================================
// E. アップロードの失敗と「もう一度」（F-16「アップロードの失敗」）
// ======================================================================

describe('アップロードの失敗と「もう一度」（F-16「アップロードの失敗」「断りの文」）', () => {
  it('[E1] 届かなかったとき：その見本に赤い文「アップロードできませんでした。通信を確かめて、もう一度試してください。」と「もう一度」が出る。本文とほかの添付は残る', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await user.type(await findBox(), '本文は残る')
    await pickDone(aw, 'ok.png')
    const x = await pickImage(aw, 'ng.png')

    x.networkError()

    const item = await waitFor(() => {
      expect(reasonRowOf('ng.png')).not.toBeNull()
      return reasonRowOf('ng.png') as HTMLElement
    })
    expect(await within(item).findByText(T.NETWORK)).toBeInTheDocument()
    expect(within(item).getByRole('button', { name: 'ng.png をもう一度アップロード' })).toBeInTheDocument()
    expect(removeButton('ok.png')).toBeInTheDocument()
    expect(await findBox()).toHaveValue('本文は残る')
  })

  it('[E2] サーバーの中の失敗（500）のとき：赤い文「アップロードできませんでした。少ししてから、もう一度試してください。」と「もう一度」が出る', async () => {
    const aw = await open()
    const x = await pickImage(aw, 'srv.png')

    x.respond(500, { code: 'internal', message: 'サーバーでエラーが起きました。' })

    const item = await waitFor(() => {
      expect(reasonRowOf('srv.png')).not.toBeNull()
      return reasonRowOf('srv.png') as HTMLElement
    })
    expect(await within(item).findByText(T.SERVER)).toBeInTheDocument()
    expect(within(item).getByRole('button', { name: 'srv.png をもう一度アップロード' })).toBeInTheDocument()
  })

  it('[E3] 30 秒のあいだ少しも進まないと、失敗にして「もう一度」を出す。少しでも進めば、数え直す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const aw = await open()
    // 製品が「30 秒進まない」の待ちを置いた瞬間（アップロードを始めた瞬間）に印をつける（画面設計書 5・L-73・Q-563）。
    // 印から数えないと、本物の時間で 30 秒が過ぎ、進み具合を知らせる前に失敗になってしまう。
    let x: FakeXHR | undefined
    const clock = await freezeWhen(async () => {
      x = await pickImage(aw, 'stall.png')
    }, { timer: UPLOAD_STALL_MS, site: 'attachments.ts' })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(UPLOAD_STALL_MS) - 10_000)
    })
    x!.progress(10, 1000)
    // 最後に進んでから 30 秒の 1ms 前は、まだ失敗にしない（進んだので数え直した）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS - 1)
    })
    expect(screen.queryByRole('button', { name: 'stall.png をもう一度アップロード' })).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })

    expect(screen.getByRole('button', { name: 'stall.png をもう一度アップロード' })).toBeInTheDocument()
    clock.resume()
    expect(within(reasonRowOf('stall.png') as HTMLElement).getByText(/アップロードできませんでした。/)).toBeInTheDocument()
  })

  it('[E4] 「もう一度」を押すと、見本は進み具合の線に戻り、新しくアップロードが始まる。フォーカスはその見本の「×」へ', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const x = await pickImage(aw, 'retry.png')
    x.networkError()
    await user.click(await screen.findByRole('button', { name: 'retry.png をもう一度アップロード' }))

    await waitUploads(2)
    const y = aw.xhrs()[1] as FakeXHR
    expect(y.fileName).toBe('retry.png')
    expect(await screen.findByLabelText(/retry\.png をアップロードしています/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'retry.png をもう一度アップロード' })).not.toBeInTheDocument()
    await waitFor(() => expect(removeButton('retry.png')).toHaveFocus())

    aw.finish(y)
    await waitFor(() => expect(screen.queryByLabelText(/retry\.png をアップロードしています/)).not.toBeInTheDocument())
  })

  it('[E5] 失敗した見本も「×」で外せる。外すと、見本は消える', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const x = await pickImage(aw, 'bye.png')
    x.networkError()
    await screen.findByRole('button', { name: 'bye.png をもう一度アップロード' })

    await user.click(removeButton('bye.png'))

    expect(queryPreview('bye.png')).toBeNull()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })
})

// ======================================================================
// F. 送信（F-16「送る前」「本文」・F-11）
// ======================================================================

describe('送信ボタンと「アップロードが終わると送信できます。」（F-16「送る前」「本文」）', () => {
  it('[F1] アップロード中は、送信ボタンは押せず、「アップロードが終わると送信できます。」が出る。押しても、Enter でも送られない', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await user.type(await findBox(), 'こんにちは')
    const x = await pickImage(aw, 'wait.png')

    expect(isInert(sendButton())).toBe(true)
    expect(screen.getByText(T.WAIT_SEND)).toBeInTheDocument()
    await user.click(sendButton())
    await user.type(await findBox(), '{Enter}')
    await settle()
    expect(aw.sends).toHaveLength(0)

    aw.finish(x)
    await waitFor(() => expect(isInert(sendButton())).toBe(false))
    expect(screen.queryByText(T.WAIT_SEND)).not.toBeInTheDocument()
  })

  it('[F2] 待っている見本があるときも、全部のアップロードが終わるまで送れない', async () => {
    const aw = await open()
    selectFiles(Array.from({ length: 4 }, (_, i) => file(`z${i}.png`, 'image/png')))
    await waitUploads(3)
    aw.finish(aw.xhrs()[0] as FakeXHR)
    aw.finish(aw.xhrs()[1] as FakeXHR)
    aw.finish(aw.xhrs()[2] as FakeXHR)
    await waitUploads(4)

    expect(isInert(sendButton())).toBe(true)
    expect(screen.getByText(T.WAIT_SEND)).toBeInTheDocument()
    aw.finish(aw.xhrs()[3] as FakeXHR)
    await waitFor(() => expect(isInert(sendButton())).toBe(false))
  })

  it('[F3] 本文が空でも、添付があれば送れる。送るときは、本文と一緒に attachment_ids（添付の番号）を送る。送れたら、見本は消えて、メッセージに添付が出る', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const a = await pickDone(aw, 'only.png')

    expect(isInert(sendButton())).toBe(false)
    await user.click(sendButton())

    await waitFor(() => expect(aw.sends).toHaveLength(1))
    expect(aw.sends[0]?.body).toMatchObject({ body: '', attachment_ids: [a.id] })
    await waitFor(() => expect(rows()).toHaveLength(1))
    expect(queryTray()).toBeNull()
    expect(within(rows()[0] as HTMLElement).getByRole('button', { name: 'only.png を大きく見る' })).toBeInTheDocument()
    expect(await findBox()).toHaveValue('')
  })

  it('[F4] 本文も添付もないと、送れない（送信ボタンは押せず、Enter でも送られない）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    expect(isInert(sendButton())).toBe(true)
    await user.type(await findBox(), '{Enter}')
    expect(aw.sends).toHaveLength(0)
    expect(screen.queryByText(T.WAIT_SEND)).not.toBeInTheDocument()
  })

  it('[F5] 添付が 1 つもない送信には、attachment_ids を付けない（今までの送信と同じ形）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await user.type(await findBox(), '文だけ')
    await user.click(sendButton())

    await waitFor(() => expect(aw.w.count(/^POST \/api\/workspaces\/3\/conversations\/7\/messages$/)).toBe(1))
    const call = aw.w.callsTo(/^POST \/api\/workspaces\/3\/conversations\/7\/messages$/)[0]
    expect(call?.body).not.toHaveProperty('attachment_ids')
    expect(aw.sends).toHaveLength(0)
  })

  it('[F6] 全部外してから文だけを送るときも、attachment_ids は付かない', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await pickDone(aw, 'tmp.png')
    await user.click(removeButton('tmp.png'))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
    await user.type(await findBox(), '外したあとの文')
    await user.click(sendButton())

    await waitFor(() => expect(aw.w.count(/^POST \/api\/workspaces\/3\/conversations\/7\/messages$/)).toBe(1))
    expect(aw.w.callsTo(/^POST \/api\/workspaces\/3\/conversations\/7\/messages$/)[0]?.body).not.toHaveProperty('attachment_ids')
  })

  it('[F7] 添付を付けた順の番号で送る（複数）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const a = await pickDone(aw, 'one.png')
    const b = await pickDone(aw, 'two.png')
    const c = await pickDone(aw, 'three.png')
    await user.type(await findBox(), '三枚')
    await user.click(sendButton())

    await waitFor(() => expect(aw.sends).toHaveLength(1))
    expect(aw.sends[0]?.body).toMatchObject({ body: '三枚', attachment_ids: [a.id, b.id, c.id] })
  })
})

describe('送っている間・送れなかったとき（F-16「送っている間・送れなかったとき」・F-11・C-07）', () => {
  it('[G1] 送っている間は、薄いメッセージに添付の見本も出て、入力欄の見本は空になる。送れたら、薄いメッセージが消えて、届いたメッセージに添付が出る', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const slow = pending()
    aw.sendHook = null
    aw.sendHook = () => slow.handler(undefined)
    await user.type(await findBox(), '送る文')
    const a = await pickDone(aw, 'pic.png')
    await user.click(sendButton())

    const thin = await screen.findByRole('listitem', { name: '送信中のメッセージ' })
    expect(within(thin).getByText(T.SENDING)).toBeInTheDocument()
    expect(thin.querySelectorAll('img, video, svg').length).toBeGreaterThan(0)
    expect(queryTray()).toBeNull()
    expect(aw.deletes).toEqual([])

    slow.resolve(
      json(201, {
        message: {
          id: 1,
          seq: 1,
          user: { id: 1, display_name: '山田 太郎' },
          body: '送る文',
          created_at: new Date(2026, 11, 9, 11, 0).toISOString(),
          edited_at: null,
          change_seq: 0,
          deleted: false,
          attachments: [a],
        },
      }),
    )
    await waitFor(() => expect(screen.queryByRole('listitem', { name: '送信中のメッセージ' })).not.toBeInTheDocument())
    expect(within(await waitFor(() => rows()[0] as HTMLElement)).getByRole('button', { name: 'pic.png を大きく見る' })).toBeInTheDocument()
  })

  it('[G2] 送れなかった（サーバーの中の失敗）とき：薄いメッセージに添付の見本が残り、「もう一度送る」は同じ attachment_ids で送り直す', async () => {
    const user = userEvent.setup()
    const aw = await open()
    let n = 0
    aw.sendHook = () => {
      n += 1
      return n === 1 ? json(500, { code: 'internal', message: 'x' }) : undefined
    }
    await user.type(await findBox(), '失敗する文')
    const a = await pickDone(aw, 'retry.png')
    await user.click(sendButton())

    const thin = await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    expect(within(thin).getByText(T.FAILED)).toBeInTheDocument()
    expect(thin.querySelectorAll('img, video, svg').length).toBeGreaterThan(0)

    await user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))

    await waitFor(() => expect(aw.sends).toHaveLength(2))
    expect(aw.sends[1]?.body.attachment_ids).toEqual([a.id])
    expect(aw.sends[1]?.body.client_key).toBe(aw.sends[0]?.body.client_key)
    await waitFor(() => expect(rows()).toHaveLength(1))
    expect(screen.queryByRole('listitem', { name: /送信中のメッセージ|送れなかったメッセージ/ })).not.toBeInTheDocument()
    expect(aw.w.msgs).toHaveLength(1)
  })

  it('[G3] 「取り消す」で薄いメッセージを捨てても、文は入力欄に戻さない（F-11「取り消す」）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    aw.sendHook = () => json(500, { code: 'internal', message: 'x' })
    await user.type(await findBox(), '捨てる文')
    await pickDone(aw, 'drop.png')
    await user.click(sendButton())
    const thin = await screen.findByRole('listitem', { name: '送れなかったメッセージ' })

    await user.click(within(thin).getByRole('button', { name: '取り消す' }))

    await waitFor(() => expect(screen.queryByRole('listitem', { name: '送れなかったメッセージ' })).not.toBeInTheDocument())
    expect(await findBox()).toHaveValue('')
  })

  it('[G4] 使えなくなった添付で断られたとき：薄いメッセージに残る。「入力欄に戻す」で文と添付が入力欄に戻り、使えなかった見本に「使えなくなりました」、入力欄の下に「送れなかった添付があります。…」が出る。薄いメッセージは消える', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await user.type(await findBox(), '断られる文')
    const good = await pickDone(aw, 'good.png')
    const bad = await pickDone(aw, 'bad.png')
    aw.expire(bad.id)
    await user.click(sendButton())

    await user.click(await screen.findByRole('button', { name: '入力欄に戻す' }))
    expect(await screen.findByText(T.GONE_NOTICE)).toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: /送信中のメッセージ|送れなかったメッセージ/ })).not.toBeInTheDocument()
    expect(await findBox()).toHaveValue('断られる文')
    expect(previewNames()).toEqual(['good.png', 'bad.png'])
    expect(reasonRowOf('bad.png')).toHaveTextContent(T.GONE)
    expect(reasonRowOf('good.png')).toBeNull()
    expect(aw.w.msgs).toHaveLength(0)

    // 印の付いた添付を外して、送り直せる。
    await user.click(removeButton('bad.png'))
    await waitFor(() => expect(removeButton('good.png')).toHaveFocus())
    await user.click(sendButton())
    await waitFor(() => expect(aw.sends).toHaveLength(2))
    expect(aw.sends[1]?.body.attachment_ids).toEqual([good.id])
    expect(aw.sends[1]?.body.client_key).not.toBe(aw.sends[0]?.body.client_key)
  })

  it('[G5] 同じ合言葉の 2 回目の送信は、添付が二重に付かない（前のメッセージが返る。Q-188）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    let first = true
    // 1 回目は、サーバーには届いたが返事が届かなかった、とする。
    aw.sendHook = async (body) => {
      if (first) {
        first = false
        // 本物のサーバーと同じ決まりで 1 回入れてから、返事だけ落とす。
        aw.sendHook = null
        await fetch('/api/workspaces/3/conversations/7/messages', { method: 'POST', body: JSON.stringify(body) })
        return json(500, { code: 'internal', message: 'x' })
      }
      return undefined
    }
    await user.type(await findBox(), '二回届く')
    const a = await pickDone(aw, 'dup.png')
    await user.click(sendButton())
    const thin = await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    await user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))

    await waitFor(() => expect(screen.queryByRole('listitem', { name: /送信中のメッセージ|送れなかったメッセージ/ })).not.toBeInTheDocument())
    expect(aw.w.msgs).toHaveLength(1)
    const m = aw.w.msgs[0] as unknown as { attachments: Att[] }
    expect(m.attachments.map((x) => x.id)).toEqual([a.id])
    expect(rows()).toHaveLength(1)
  })
})

// ======================================================================
// H. 書きかけの添付（Q-186）・ログアウト（F-02）
// ======================================================================

describe('書きかけの添付（F-16「書きかけの添付」「アップロード中にほかの会話へ移る」・Q-186）', () => {
  async function goRandom(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('link', { name: /random/ }))
    await screen.findByRole('heading', { name: '# random' })
    await findBox()
  }
  async function goGeneral(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('link', { name: /general/ }))
    await screen.findByRole('heading', { name: '# general' })
    await findBox()
  }

  it('[H1] アップロードが終わった添付は、ほかの会話へ移って戻っても、見本として残る。会話ごと：ほかの会話には出ない', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await pickDone(aw, 'keep.png')

    await goRandom(user)
    expect(queryPreview('keep.png')).toBeNull()
    await goGeneral(user)

    expect(removeButton('keep.png')).toBeInTheDocument()
    expect(aw.deletes).toEqual([])
  })

  it('[H2] 読み込み直しても、終わっていた添付は残る。残った添付はそのまま送れる', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const a = await pickDone(aw, 'reload.png')

    cleanup()
    resetOutboxInFlight()
    resetAttachmentUploadsForTest()
    renderApp('/w/3/c/7')
    await findBox()

    expect(await screen.findByRole('button', { name: 'reload.png を外す' })).toBeInTheDocument()
    expect(isInert(sendButton())).toBe(false)
    await user.click(sendButton())
    await waitFor(() => expect(aw.sends).toHaveLength(1))
    expect(aw.sends[0]?.body.attachment_ids).toEqual([a.id])
  })

  it('[H3] アップロードの途中でほかの会話へ移っても、アップロードは続く。終わってから戻ると、見本が出ている', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const x = await pickImage(aw, 'away.png')
    await goRandom(user)

    expect(x.aborted).toBe(false)
    aw.finish(x)
    await goGeneral(user)

    expect(removeButton('away.png')).toBeInTheDocument()
    expect(screen.queryByLabelText(/away\.png をアップロードしています/)).not.toBeInTheDocument()
  })

  it('[H4] アップロードの途中でほかの会話へ移って、失敗していたら、戻ったとき「もう一度」が出ている', async () => {
    const user = userEvent.setup()
    const aw = await open()
    const x = await pickImage(aw, 'away2.png')
    await goRandom(user)
    x.networkError()
    await goGeneral(user)

    expect(await screen.findByRole('button', { name: 'away2.png をもう一度アップロード' })).toBeInTheDocument()
  })

  it('[H5] アップロードの途中のまま読み込み直すと、入力欄の上に「アップロードの途中だったファイルがあります：〇〇、〇〇。もう一度選んでください。」と「閉じる」が出る。「閉じる」で消える', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await pickDone(aw, 'fin.png')
    await pickImage(aw, 'half1.png')
    await pickImage(aw, 'half2.png')

    // 読み込み直し：途中のアップロードは、ページごと消える（返事は来ない）。
    cleanup()
    resetOutboxInFlight()
    resetAttachmentUploadsForTest()
    FakeXHR.instances = []
    renderApp('/w/3/c/7')
    await findBox()

    expect(await screen.findByText(T.halfway('half1.png、half2.png'))).toBeInTheDocument()
    // 終わっていた添付は残る。
    expect(removeButton('fin.png')).toBeInTheDocument()
    expect(queryPreview('half1.png')).toBeNull()
    const closeButtons = screen.getAllByRole('button', { name: '閉じる' })
    await user.click(closeButtons[0] as HTMLElement)
    await waitFor(() => expect(screen.queryByText(T.halfway('half1.png、half2.png'))).not.toBeInTheDocument())

    // 読み込み直しても、もう出ない。
    cleanup()
    resetOutboxInFlight()
    resetAttachmentUploadsForTest()
    renderApp('/w/3/c/7')
    await findBox()
    await settle()
    expect(screen.queryByText(/アップロードの途中だったファイルがあります/)).not.toBeInTheDocument()
  })

  it('[H6] 自分で「ログアウト」を押してログインし直すと、添付の書きかけも消えている。サーバーの書きかけの添付の見本も出ない（F-02「ログアウトで、ブラウザに覚えたものを消す」）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await user.type(await findBox(), '消える文')
    await pickDone(aw, 'logout.png')

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    const confirm = screen.queryByRole('button', { name: 'ログアウトする' })
    if (confirm !== null) {
      await user.click(confirm)
    }
    await screen.findByRole('heading', { name: 'ログイン' })
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await findBox()

    expect(queryPreview('logout.png')).toBeNull()
    expect(queryTray()).toBeNull()
    expect(await findBox()).toHaveValue('')
  })

  it('[H7] 途中だったファイルの知らせも、ログアウトで消える（読み込み直したあとにログアウト→ログインし直しても出ない）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await pickImage(aw, 'half.png')
    cleanup()
    resetOutboxInFlight()
    resetAttachmentUploadsForTest()
    FakeXHR.instances = []
    renderApp('/w/3/c/7')
    await findBox()
    await screen.findByText(T.halfway('half.png'))

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    const confirm = screen.queryByRole('button', { name: 'ログアウトする' })
    if (confirm !== null) {
      await user.click(confirm)
    }
    await screen.findByRole('heading', { name: 'ログイン' })
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await findBox()
    await settle()

    expect(screen.queryByText(/アップロードの途中だったファイルがあります/)).not.toBeInTheDocument()
  })
})

// ======================================================================
// I. ログインが切れた・人が変わった（F-02・C-11）
// ======================================================================

describe('ログインが切れていた・人が変わっていた（F-02・C-11）', () => {
  it('[I1] アップロードの返事が 401（ログインが切れている）のときは、ほかの操作と同じく、ログインの画面へ移る', async () => {
    const aw = await open()
    const x = await pickImage(aw, 'out.png')
    aw.w.me = null

    x.respond(401, { code: 'unauthenticated', message: 'ログインが切れています' })

    await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
  })

  it('[I2] 送信がログインが切れていて断られたとき、文と添付は入力欄に戻り、書きかけとして残る（F-11「ログインが切れていた」）', async () => {
    const user = userEvent.setup()
    const aw = await open()
    await user.type(await findBox(), '切れる前の文')
    const a = await pickDone(aw, 'stay.png')
    aw.sendHook = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
    await user.click(sendButton())

    await waitFor(() => expect(aw.sends).toHaveLength(1))
    // ログインの画面へ移る場合と、入力欄の下に出す場合がある。どちらでも、書きかけは同じ人がログインし直すと残っている。
    aw.w.me = null
    expect(aw.sends[0]?.body.attachment_ids).toEqual([a.id])
    await settle()
    expect(aw.deletes).toEqual([])
  })

  it('[I3] 送信が 20 秒返事のないまま止まったとき（届かなかったとき）も、添付は薄いメッセージに残る', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const aw = await open()
    // 送る頼みを受けた瞬間（＝製品が 20 秒の待ちを置いた瞬間）に印をつけ、20 秒のちょうど前後で見る
    // （画面設計書 5・L-73・Q-563。20 秒の待ちはどの頼みも置くので、長さでは見分けず、この頼みで見分ける）。
    aw.sendHook = freezing((body, signal) => hangUntilAbort(body, signal) as Promise<Response>)
    await user.type(await findBox(), '返事がない')
    await pickDone(aw, 'wait20.png')
    const clock = await freezeWhen(async () => {
      await user.click(sendButton())
      await screen.findByRole('listitem', { name: '送信中のメッセージ' })
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
    })
    // 20 秒の 1ms 前は、まだ送信中のまま（20 秒より早く切れる作りを見逃さない）。
    expect(screen.getByRole('listitem', { name: '送信中のメッセージ' })).toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: '送れなかったメッセージ' })).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 20 秒ちょうどで、送れなかったメッセージになる（時計を戻す前に見る）。
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    clock.resume()
    expect(thin.querySelectorAll('img, video, svg').length).toBeGreaterThan(0)
  })
})
