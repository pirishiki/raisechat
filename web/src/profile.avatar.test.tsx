import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeXHR } from './test/attachWorld.tsx'
import { jiroUser, mk } from './test/editWorld.tsx'
import { currentLocation, renderApp } from './test/helpers.tsx'
import { freezeNow, freezeWhen } from './test/frozenOpen.ts'
import { passTime, pressOn, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import { AVATAR_RESPONSE_WAIT_MS, AVATAR_UPLOAD_STALL_MS } from './api/profiles.ts'
import {
  MB5,
  T,
  chooseFile,
  circleColor,
  imageFile,
  isInert,
  makeProfileWorld,
  nameBox,
  pick,
  pickButton,
  profile,
  removeImageButton,
  replaceName,
  saveButton,
  sample,
  sampleImg,
  section,
  settle,
  srcInfo,
  waitLoaded,
} from './test/profileWorld.tsx'

// 「かたまり 15：プロフィール」の画面のテスト（その 3：アバターを選ぶ・外す・アップロード・失敗・頭文字の丸）。
// 根拠は設計書（features.md の F-03「アバター画像」「アバターを選ぶ」「アバターを外す」「頭文字の丸」「アップロードの失敗」
// 「保存していないアバター」「使えなくなったアップロードで保存した」、screen-design.md の「2. 見た目の決まり」の「アバター」・S-08、
// requirements.md の Q-201〜Q-210）と、呼び出しの形（api15.md）だけ。作った側のプログラムは見ていない。
//
// 場面 × 状態 × 結果（1 マス 1 テスト。大事な順）：
//   [選ぶ]   A01 選ぶとすぐ送る（ファイルそのもの・誰のつもりか）／A02 アップロード中の見た目と保存の止まり方／A03 やめる→前の見本
//            A04 終わる→見本が替わる・文／A05 保存で upload_id だけを送る→見本が保存後の画像に
//   [失敗]   A06 届かない・サーバーの中の失敗・30 秒進まない→文と「もう一度」／A07 もう一度送る／A08 断り（種類・大きさ・縦横・全体の画素数）→「もう一度」なし
//            A09 画面が先に断る（GIF・SVG・HEIC・5MB ちょうど／こえ）
//   [外す]   A10 画像がある→外す→丸／A11 画像がない→「画像を外す」なし／A12 選んだあとに外す→消す呼び出し
//   [離れる] A13 保存前のアップロードを消す呼び出し／A14 アップロード中に離れる→やめる
//   [使えない] A15 409 → 文と見本が前に戻る／A16 2 つのタブ
//   [頭文字の丸] A17 見た目の 1 文字／A18 色は番号を 8 で割った余り／A19 画像が読めない→丸

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  unwatchPresses()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeXHR.instances = []
  localStorage.clear()
  sessionStorage.clear()
})

async function openMe(opts: Parameters<typeof makeProfileWorld>[0] = {}) {
  const s = makeProfileWorld(opts)
  renderApp('/me')
  await waitLoaded()
  return s
}

const withAvatar = (over = {}) => profile(1, 'taro', '山田 太郎', { avatar_url: '/api/users/1/avatar?v=1', ...over })
const redText = (text: string) => within(section()).getByText(text)
const retryButton = () => within(section()).queryByRole('button', { name: 'もう一度' })

// ======================================================================
// 選ぶ・アップロード中
// ======================================================================

describe('アバターを選ぶ（F-03「アバターを選ぶ」・S-08）', () => {
  it('[A01] 「画像を選ぶ」はボタン（キーボードで押せる）。ファイルを選ぶと、すぐ POST /api/me/avatar-uploads に、ファイルそのもの（multipart でない）を、誰のつもりかのヘッダーつきで送る', async () => {
    const s = await openMe()
    expect(pickButton().tagName).toBe('BUTTON')
    const f = imageFile('face.png', 'image/png')
    const x = await pick(s, f)
    expect(x.method).toBe('POST')
    expect(x.url.split('?')[0]).toBe('/api/me/avatar-uploads')
    expect(x.file).toBe(f)
    expect(x.body).not.toBeInstanceOf(FormData)
    expect(x.headers['x-raisechat-user']).toBe('1')
  })

  it('[A02] アップロード中：「アップロードしています…」・ボタンの名前が「アップロードをやめる」。「保存する」は押せず、「アップロードが終わると保存できます。」が出る', async () => {
    const s = await openMe()
    const x = await pick(s)
    x.progress(10, 100)
    expect(within(section()).getByText(T.UPLOADING)).toBeInTheDocument()
    expect(pickButton()).toHaveAccessibleName(T.UPLOAD_CANCEL)
    // 名前の欄を変えても、アップロード中は保存できない。
    const user = userEvent.setup()
    await replaceName(user, '別の名前')
    expect(isInert(saveButton())).toBe(true)
    expect(saveButton()).toHaveAccessibleDescription(new RegExp(T.WAIT_SAVE))
    expect(within(section()).getByText(T.WAIT_SAVE)).toBeInTheDocument()
    await user.click(saveButton())
    await settle()
    expect(s.saves).toHaveLength(0)
  })

  it('[A03] 「アップロードをやめる」で送るのをやめ（XHR を abort）、見本を前の画像に戻す。ボタンは「画像を選ぶ」に戻る。保存はできるようになる（変えた欄があれば）', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: withAvatar() })
    const before = sampleImg()?.getAttribute('src')
    const x = await pick(s)
    await user.click(pickButton())
    expect(x.aborted).toBe(true)
    expect(pickButton()).toHaveAccessibleName('画像を選ぶ')
    expect(within(section()).queryByText(T.UPLOADING)).not.toBeInTheDocument()
    expect(sampleImg()?.getAttribute('src')).toBe(before)
    expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
    expect(isInert(saveButton())).toBe(true)
  })

  it('[A03b] ボタンの役の印（data-press）が pick と stop で入れ替わり、「画像を選ぶ」のすぐあとの 2 回目は「アップロードをやめる」を動かさない（L-189・Q-815）', async () => {
    const PLACE = { clientX: 30, clientY: 200 }
    watchPresses()
    const s = await openMe()
    expect(pickButton()).toHaveAttribute('data-press', 'pick')
    await pressOn(pickButton(), PLACE)
    const x = await pick(s)
    expect(pickButton()).toHaveAccessibleName(T.UPLOAD_CANCEL)
    expect(pickButton()).toHaveAttribute('data-press', 'stop')
    passTime(100)
    await pressOn(pickButton(), PLACE)
    expect(x.aborted).toBe(false)
    expect(pickButton()).toHaveAccessibleName(T.UPLOAD_CANCEL)
    expect(stoppedPresses().map((p) => p.why)).toEqual(['again'])
    // 0.5 秒を過ぎたら受ける。印も戻る。
    passTime(501)
    await pressOn(pickButton(), PLACE)
    expect(x.aborted).toBe(true)
    expect(pickButton()).toHaveAttribute('data-press', 'pick')
  })

  it('[A03c] 「アップロードをやめる」のすぐあとの 2 回目は「画像を選ぶ」を動かさない（窓が開かない）', async () => {
    const PLACE = { clientX: 30, clientY: 200 }
    watchPresses()
    const s = await openMe()
    const x = await pick(s)
    const opened = vi.spyOn(HTMLInputElement.prototype, 'click')
    await pressOn(pickButton(), PLACE)
    expect(x.aborted).toBe(true)
    passTime(100)
    await pressOn(pickButton(), PLACE)
    expect(opened).not.toHaveBeenCalled()
    expect(stoppedPresses().map((p) => p.why)).toEqual(['again'])
  })

  it('[A04] 終わると、見本が新しい画像（保存前の見本の場所。&user= でなく ?user=自分の番号）に替わり、「画像を選びました。保存すると使われます。」が出る。「保存する」が押せる', async () => {
    const s = await openMe()
    const x = await pick(s)
    const id = s.finishUpload(x)
    expect(await within(section()).findByText(T.PICKED)).toBeInTheDocument()
    const img = sampleImg() as HTMLImageElement
    const { path, params } = srcInfo(img)
    expect(path).toBe(`/api/me/avatar-uploads/${id}`)
    expect(params.get('user')).toBe('1')
    expect(within(section()).queryByText(T.UPLOADING)).not.toBeInTheDocument()
    expect(isInert(saveButton())).toBe(false)
    expect(pickButton()).toHaveAccessibleName('画像を選ぶ')
    // 読み上げで知らせる。
    expect(screen.getByText(T.PICKED).closest('[role="status"], [role="alert"], [aria-live]')).not.toBeNull()
  })

  it('[A05] 保存すると avatar の upload_id だけを送る（ほかの欄は変えていなければ送らない）。保存後、見本はプロフィールの画像（/api/users/1/avatar?v=…&user=1）になる', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const x = await pick(s)
    const id = s.finishUpload(x)
    await within(section()).findByText(T.PICKED)
    await user.click(saveButton())
    await within(section()).findByText(T.SAVED)
    expect(s.saves).toEqual([{ avatar: { upload_id: id } }])
    const { path, params } = srcInfo(sampleImg() as HTMLImageElement)
    expect(path).toBe('/api/users/1/avatar')
    expect(params.get('v')).toBe('2')
    expect(params.get('user')).toBe('1')
    expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
  })

  it('[A05b] 表示名も変えて保存すると、display_name と avatar を 1 回で送る', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const id = s.finishUpload(await pick(s))
    await replaceName(user, '新しい名前')
    await user.click(saveButton())
    await within(section()).findByText(T.SAVED)
    expect(s.saves).toEqual([{ display_name: '新しい名前', avatar: { upload_id: id } }])
  })
})

// ======================================================================
// 失敗・断り
// ======================================================================

describe('アップロードの失敗（F-03「アップロードの失敗」）', () => {
  it('[A06a] 届かない：見本の下に赤い文「アップロードできませんでした。通信を確かめて、もう一度試してください。」と「もう一度」。ほかの欄の入力は残る', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '新しい名前')
    const x = await pick(s)
    x.networkError()
    expect(await within(section()).findByText(T.UP_NETWORK)).toBeInTheDocument()
    expect(retryButton()).toBeInTheDocument()
    expect(nameBox()).toHaveValue('新しい名前')
    expect(within(section()).queryByText(T.UPLOADING)).not.toBeInTheDocument()
    expect(pickButton()).toHaveAccessibleName('画像を選ぶ')
  })

  // C-14（L-222）。間の仕組みが、サーバーの代わりに 2xx を返した。
  it.each([200, 201])('[A06a2] サーバーのものでない %i：届かない時と同じ文と「もう一度」。選んだことにしない', async (status) => {
    const s = await openMe()
    const x = await pick(s)
    x.respond(status, 'HTML のつもり')
    expect(await within(section()).findByText(T.UP_NETWORK)).toBeInTheDocument()
    expect(retryButton()).toBeInTheDocument()
    expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
  })

  it('[A06b] サーバーの中の失敗（500）：「アップロードできませんでした。少ししてから、もう一度試してください。」と「もう一度」', async () => {
    const s = await openMe()
    const x = await pick(s)
    s.failUpload(x, 500, 'internal', 'サーバーでエラーが起きました。')
    expect(await within(section()).findByText(T.UP_SERVER)).toBeInTheDocument()
    expect(retryButton()).toBeInTheDocument()
  })

  it('[A06c] 30 秒のあいだ少しも進まないときは、届かなかったものとして同じ文と「もう一度」', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = await openMe()
    // 製品が「30 秒進まない」の待ちを置いた瞬間（選んで送り始めた瞬間）に印をつけ、30 秒のちょうど前後で見る（A06d と同じ。画面設計書 5・L-73・Q-563）。
    let x: FakeXHR | undefined
    const clock = await freezeWhen(async () => {
      x = await pick(s)
    }, { timer: AVATAR_UPLOAD_STALL_MS, site: 'profiles.ts' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(AVATAR_UPLOAD_STALL_MS) - 1)
    })
    // 30 秒の 1ms 前は、まだ失敗にしない（30 秒より早く切れる作りを見逃さない）。
    expect(within(section()).queryByText(T.UP_NETWORK)).not.toBeInTheDocument()
    expect(x!.aborted).toBe(false)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 30 秒ちょうどで、届かなかったものとする（時計を戻す前に見る）。
    expect(x!.aborted).toBe(true)
    expect(within(section()).getByText(T.UP_NETWORK)).toBeInTheDocument()
    clock.resume()
    expect(retryButton()).toBeInTheDocument()
  })

  it('[A06d] 進んでいる間は、30 秒をこえても失敗にしない（進むたびに数え直す）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = await openMe()
    // 製品が「30 秒進まない」の待ちを置いた瞬間（選んで送り始めた瞬間）に印をつける（画面設計書 5・L-73・Q-563）。
    // 印から数えないと、本物の時間で 30 秒が過ぎ、進む前に失敗になる。
    let x: FakeXHR | undefined
    const clock = await freezeWhen(async () => {
      x = await pick(s)
    }, { timer: AVATAR_UPLOAD_STALL_MS, site: 'profiles.ts' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(AVATAR_UPLOAD_STALL_MS) - 10_000)
    })
    x!.progress(50, 100)
    // 進んでから 30 秒の 1ms 前は、まだ失敗にしない（進むたびに数え直す）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AVATAR_UPLOAD_STALL_MS - 1)
    })
    expect(within(section()).queryByText(T.UP_NETWORK)).not.toBeInTheDocument()
    expect(within(section()).getByText(T.UPLOADING)).toBeInTheDocument()
    expect(x!.aborted).toBe(false)
    // 30 秒ちょうどで、届かなかったものとする。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(x!.aborted).toBe(true)
    clock.resume()
  })

  it('[A06e] 送り終えたあとは、サーバーが作るのを 30 秒をこえて待つ。120 秒たっても返事がなければ、届かなかったものとする', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = await openMe()
    // 選んだ瞬間に印をつける（画面設計書 5・L-73）。印から数えないと、送り終える前に本物の時間で 30 秒が過ぎうる。
    let x: FakeXHR | undefined
    const clock = await freezeWhen(async () => {
      freezeNow()
      x = await pick(s)
    })
    // 送り終えた（本文を全部送った。ここから先は進み具合の知らせが来ない）。
    act(() => {
      x!.upload.emit('load')
    })
    // 送り終えてから 120 秒の 1ms 前は、まだ待つ（30 秒をこえても失敗にしない）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AVATAR_RESPONSE_WAIT_MS - 1)
    })
    expect(within(section()).queryByText(T.UP_NETWORK)).not.toBeInTheDocument()
    expect(x!.aborted).toBe(false)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // xhr はやめる（サーバーは呼び出しが切られたのを見て、新しい画像を使わない。機能定義書の F-03「保存していないアバター」）。
    expect(x!.aborted).toBe(true)
    clock.resume()
    expect(await within(section()).findByText(T.UP_NETWORK)).toBeInTheDocument()
    expect(retryButton()).toBeInTheDocument()
  })

  it('[A07] 「もう一度」は、同じファイルをもう一度送る。成功すれば、失敗の文と「もう一度」は消えて、見本が替わる', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const f = imageFile('face.png', 'image/png')
    const x = await pick(s, f)
    x.networkError()
    await within(section()).findByText(T.UP_NETWORK)
    await user.click(retryButton() as HTMLElement)
    await waitFor(() => expect(s.xhrs()).toHaveLength(2))
    const y = s.xhrs()[1] as FakeXHR
    expect(y.file).toBe(f)
    s.finishUpload(y)
    expect(await within(section()).findByText(T.PICKED)).toBeInTheDocument()
    expect(within(section()).queryByText(T.UP_NETWORK)).not.toBeInTheDocument()
    expect(retryButton()).not.toBeInTheDocument()
  })

  it.each([
    ['種類（415）', 415, 'avatar_unsupported', T.UNSUPPORTED],
    ['大きさ（413）', 413, 'avatar_too_large', T.TOO_LARGE],
    ['全体の画素数（422。Q-190 のあとの決まり）', 422, 'avatar_too_many_pixels', T.TOO_MANY_PIXELS],
  ])('[A08] サーバーの断り：%s は、見本の下に赤い文。もう一度送っても通らないので「もう一度」は出さない。前の見本のまま', async (_label, status, code, text) => {
    const s = await openMe({ me: withAvatar() })
    const before = sampleImg()?.getAttribute('src')
    const x = await pick(s)
    s.failUpload(x, status, code, text)
    expect(await within(section()).findByText(text)).toBeInTheDocument()
    expect(retryButton()).not.toBeInTheDocument()
    expect(sampleImg()?.getAttribute('src')).toBe(before)
    expect(pickButton()).toHaveAccessibleName('画像を選ぶ')
    expect(isInert(saveButton())).toBe(true)
  })

  it('[A08b] 縦横は、画面では先に確かめない（大きな縦横でも、まずサーバーへ送る）', async () => {
    const s = await openMe()
    const x = await pick(s, imageFile('huge.png', 'image/png', 4 * 1024 * 1024))
    expect(x.sent).toBe(true)
    expect(within(section()).queryByText(T.TOO_MANY_PIXELS)).not.toBeInTheDocument()
  })
})

describe('画面が先に断る（F-03「大きさと種類の名前は、画面が選んだときに先に確かめ」）', () => {
  it.each([
    ['GIF', 'a.gif', 'image/gif'],
    ['SVG', 'a.svg', 'image/svg+xml'],
    ['HEIC', 'a.heic', 'image/heic'],
    ['画像でないファイル', 'a.txt', 'text/plain'],
  ])('[A09a] %s は、送らずに「この種類の画像は使えません（JPEG・PNG・WebP）。」。「もう一度」は出さない', async (_label, name, type) => {
    const s = await openMe()
    act(() => {
      chooseFile(imageFile(name, type))
    })
    expect(await within(section()).findByText(T.UNSUPPORTED)).toBeInTheDocument()
    await settle()
    expect(s.xhrs()).toHaveLength(0)
    expect(retryButton()).not.toBeInTheDocument()
  })

  it.each([
    ['JPEG', 'a.jpg', 'image/jpeg'],
    ['PNG', 'a.png', 'image/png'],
    ['WebP', 'a.webp', 'image/webp'],
  ])('[A09b] %s は送る', async (_label, name, type) => {
    const s = await openMe()
    await pick(s, imageFile(name, type))
  })

  it('[A09c] 5MB（5,242,880 バイト）ちょうどは送る', async () => {
    const s = await openMe()
    const x = await pick(s, imageFile('a.png', 'image/png', MB5))
    expect(x.sent).toBe(true)
    expect(within(section()).queryByText(T.TOO_LARGE)).not.toBeInTheDocument()
  })

  it('[A09d] 5MB より 1 バイトでも大きければ、送らずに「画像が大きすぎます（5MB まで）。」。「もう一度」は出さない', async () => {
    const s = await openMe()
    act(() => {
      chooseFile(imageFile('a.png', 'image/png', MB5 + 1))
    })
    expect(await within(section()).findByText(T.TOO_LARGE)).toBeInTheDocument()
    await settle()
    expect(s.xhrs()).toHaveLength(0)
    expect(retryButton()).not.toBeInTheDocument()
  })

  it('[A09e] 断ったあとに、決まりに合う画像を選べば、断りの文は消えて送る', async () => {
    const s = await openMe()
    act(() => {
      chooseFile(imageFile('a.gif', 'image/gif'))
    })
    await within(section()).findByText(T.UNSUPPORTED)
    await pick(s, imageFile('a.png', 'image/png'))
    expect(within(section()).queryByText(T.UNSUPPORTED)).not.toBeInTheDocument()
  })
})

// ======================================================================
// 外す
// ======================================================================

describe('アバターを外す（F-03「アバターを外す」）', () => {
  it('[A10] 画像があるとき「画像を外す」を押すと、見本が頭文字の丸になり、「画像を外す」は消える。保存すると avatar: {remove: true} だけを送る。保存後も丸のまま', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: withAvatar() })
    expect(sampleImg()).not.toBeNull()
    await user.click(removeImageButton() as HTMLElement)
    expect(sampleImg()).toBeNull()
    expect(sample('山田 太郎')).toHaveTextContent('山')
    expect(removeImageButton()).not.toBeInTheDocument()
    expect(isInert(saveButton())).toBe(false)
    await user.click(saveButton())
    await within(section()).findByText(T.SAVED)
    expect(s.saves).toEqual([{ avatar: { remove: true } }])
    expect(sampleImg()).toBeNull()
    expect(s.profileOf(1).avatar_url).toBeNull()
    expect(removeImageButton()).not.toBeInTheDocument()
  })

  it('[A10b] 外したあと保存しないで画面を移ると、確かめが出る（変えた欄がある）', async () => {
    const user = userEvent.setup()
    makeProfileWorld({ me: withAvatar() })
    renderApp('/w/3/c/7')
    await user.click(await screen.findByRole('link', { name: '自分の設定（山田 太郎）' }))
    await waitLoaded()
    await user.click(removeImageButton() as HTMLElement)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    expect(await screen.findByText(T.LEAVE_CONFIRM)).toBeInTheDocument()
  })

  it('[A11] 画像がない（最初から・外したあと）ときは「画像を外す」を出さない', async () => {
    await openMe()
    expect(removeImageButton()).not.toBeInTheDocument()
  })

  it('[A12] 画像を選んだあとに「画像を外す」を押すと、保存前のアップロードを消すよう頼む（POST …/avatar-uploads/〇〇/delete）。見本は丸に戻り、保存は remove を送る（元の画像があったとき）', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: withAvatar() })
    const id = s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    await user.click(removeImageButton() as HTMLElement)
    await waitFor(() => expect(s.uploadDeletes).toEqual([id]))
    expect(sampleImg()).toBeNull()
    expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
    await user.click(saveButton())
    await within(section()).findByText(T.SAVED)
    expect(s.saves).toEqual([{ avatar: { remove: true } }])
  })

  it('[A12f] 「画像を外す」を押したその場で、フォーカスが「画像を選ぶ」へ移る（ボタンが消えてからの隙間がない）', async () => {
    const s = await openMe({ me: withAvatar() })
    s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    const remove = removeImageButton() as HTMLElement
    remove.focus()
    // 描画のあとの処理（requestAnimationFrame）を待たずに見る。CI では、その隙間をフォーカスの見張りが見て落ちた。
    fireEvent.click(remove)
    expect(removeImageButton()).toBeNull()
    expect(pickButton()).toHaveFocus()
  })

  it('[A12b] 消す呼び出しが失敗しても、画面には出さない（見本は丸に戻る）', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: withAvatar() })
    s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    s.w.on('POST /api/me/avatar-uploads/7/delete', () => Promise.reject(new TypeError('Failed to fetch')))
    await user.click(removeImageButton() as HTMLElement)
    await settle()
    expect(sampleImg()).toBeNull()
    expect(within(section()).queryByRole('alert')).not.toBeInTheDocument()
  })
})

// ======================================================================
// 離れる・使えなくなった
// ======================================================================

describe('保存しないで画面を離れる・使えなくなったアップロード（Q-908）', () => {
  async function enter(user: ReturnType<typeof userEvent.setup>, opts: Parameters<typeof makeProfileWorld>[0] = {}) {
    const s = makeProfileWorld(opts)
    renderApp('/w/3/c/7')
    await user.click(await screen.findByRole('link', { name: '自分の設定（山田 太郎）' }))
    await waitLoaded()
    return s
  }

  it('[A13a] 保存しないで画面を離れる（「移る」）と、使わなくなったアップロードを消すよう頼む', async () => {
    const user = userEvent.setup()
    const s = await enter(user)
    const id = s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await user.click(await screen.findByRole('button', { name: '移る' }))
    await waitFor(() => expect(s.uploadDeletes).toEqual([id]))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('[A13b] 「残る」を押して残ったときは、消す呼び出しをしない。そのあと保存すれば使われる', async () => {
    const user = userEvent.setup()
    const s = await enter(user)
    const id = s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await user.click(await screen.findByRole('button', { name: '残る' }))
    await settle()
    expect(s.uploadDeletes).toEqual([])
    await user.click(saveButton())
    await within(section()).findByText(T.SAVED)
    expect(s.saves).toEqual([{ avatar: { upload_id: id } }])
  })

  it('[A13c] 保存してから離れるときは、消す呼び出しをしない（保存したアップロードはアバターになった）', async () => {
    const user = userEvent.setup()
    const s = await enter(user)
    s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    await user.click(saveButton())
    await within(section()).findByText(T.SAVED)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(s.uploadDeletes).toEqual([])
  })

  it('[A14] アップロード中に離れる（「移る」）と、送るのをやめる（XHR を abort）', async () => {
    const user = userEvent.setup()
    const s = await enter(user)
    const x = await pick(s)
    await replaceName(user, '別の名前')
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await user.click(await screen.findByRole('button', { name: '移る' }))
    await waitFor(() => expect(x.aborted).toBe(true))
  })

  it('[A14b] 設定の画面そのものを消した（タブを閉じるのと同じ）ときも、途中のアップロードは abort する', async () => {
    const s = await openMe()
    const x = await pick(s)
    cleanup()
    expect(x.aborted).toBe(true)
  })

  it('[A15] 使えなくなったアップロードで保存した（409 avatar_upload_unavailable）：「選んだ画像が使えなくなりました。もう一度選んでください。」を見本の下に出し、見本を保存前のアバターに戻す。ほかの欄は変わらず、入力も残る', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: withAvatar() })
    const before = sampleImg()?.getAttribute('src')
    const id = s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    await replaceName(user, '新しい名前')
    s.expireUpload(id)
    await user.click(saveButton())
    expect(await within(section()).findByText(T.UNAVAILABLE)).toBeInTheDocument()
    expect(sampleImg()?.getAttribute('src')).toBe(before)
    // 断られた欄（アバター）へフォーカス：「画像を選ぶ」（S-08）。
    await waitFor(() => expect(within(section()).getByRole('button', { name: '画像を選ぶ' })).toHaveFocus())
    expect(nameBox()).toHaveValue('新しい名前')
    expect(s.saves).toHaveLength(0)
    expect(s.profileOf(1).display_name).toBe('山田 太郎')
    expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
    // 見本の下に出す（画像の見本より後ろ・表示名の欄より前）。
    const msg = redText(T.UNAVAILABLE)
    expect((sampleImg() as HTMLImageElement).compareDocumentPosition(msg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(nameBox().compareDocumentPosition(msg) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
  })

  it('[A15b] 断られたあと、もう一度選んで保存すれば通る（表示名の変更も、そのときに一緒に送る）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const id = s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    await replaceName(user, '新しい名前')
    s.expireUpload(id)
    await user.click(saveButton())
    await within(section()).findByText(T.UNAVAILABLE)
    const id2 = s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    expect(within(section()).queryByText(T.UNAVAILABLE)).not.toBeInTheDocument()
    await user.click(saveButton())
    await within(section()).findByText(T.SAVED)
    expect(s.saves).toEqual([{ display_name: '新しい名前', avatar: { upload_id: id2 } }])
  })

  // 2 つのタブで続けて選ぶ：送っただけでは、先のタブの画像は消えない。消えるのは、あとの画像を保存した時だけ。
  async function pickInTwoTabs() {
    const s = await openMe()
    const first = s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    // もう 1 つのタブが、続けてアップロードを終えた。
    const other = new FakeXHR()
    other.open('POST', '/api/me/avatar-uploads')
    other.send(new File([new Uint8Array(1)], 'b.png'))
    const second = s.finishUpload(other)
    expect(second).not.toBe(first)
    return { s, first, second }
  }

  it('[A16] 2 つのタブで続けて選んだとき：先のタブの画像は消えないので、先のタブで保存すると、先のタブで選んだ画像になる', async () => {
    const user = userEvent.setup()
    const { s, first } = await pickInTwoTabs()
    await user.click(saveButton())
    expect(await within(section()).findByText(T.SAVED)).toBeInTheDocument()
    expect(s.savedUploadId).toBe(first)
    expect(within(section()).queryByText(T.UNAVAILABLE)).not.toBeInTheDocument()
  })

  it('[A16c] あとのタブの画像が保存されたあと、先のタブで保存すると「使えなくなりました」（黙って別の画像にならない）', async () => {
    const user = userEvent.setup()
    const { s, second } = await pickInTwoTabs()
    const saved = await fetch('/api/me/profile', { method: 'POST', body: JSON.stringify({ base_version: s.profileOf(1).version, avatar: { upload_id: second } }) })
    expect(saved.status).toBe(200)
    await user.click(saveButton())
    expect(await within(section()).findByText(T.UNAVAILABLE)).toBeInTheDocument()
    expect(s.savedUploadId).toBe(second)
  })

  it('[A16b] 保存を 2 回押しても（返事を待つ間）、同じアップロードの保存は 1 回だけ送る', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    s.finishUpload(await pick(s))
    await within(section()).findByText(T.PICKED)
    await user.click(saveButton())
    fireEvent.click(saveButton())
    await within(section()).findByText(T.SAVED)
    expect(s.saves).toHaveLength(1)
  })
})

// ======================================================================
// 頭文字の丸
// ======================================================================

describe('頭文字の丸（F-03「頭文字の丸」・Q-203・「2. 見た目の決まり」の「アバター」）', () => {
  it.each([
    ['山田 太郎', '山'],
    ['taro', 't'],
    ['😀 にこにこ', '😀'],
    ['👨‍👩‍👧 かぞく', '👨‍👩‍👧'],
    ['🇯🇵 にほん', '🇯🇵'],
    ['é', 'é'],
    ['é', 'é'],
    ['👍🏽 いいね', '👍🏽'],
  ])('[A17] 表示名「%s」の丸には、見た目の 1 文字「%s」を出す（絵文字・結合文字も 1 文字）', async (name, first) => {
    await openMe({ me: profile(1, 'taro', name) })
    expect(sampleImg()).toBeNull()
    expect(sample(name)).toHaveTextContent(new RegExp(`^${first}$`, 'u'))
  })

  async function colorOf(id: number, name = '山田 太郎'): Promise<string> {
    const s = makeProfileWorld({ me: profile(id, `user${id}`, name) })
    renderApp('/me')
    await waitLoaded()
    const el = sample(name)
    const c = circleColor(el)
    expect(s.myId).toBe(id)
    cleanup()
    // 1 つのテストの中で世界を何度も作るので、見張り（createElement など）と差し替えを毎回外す（重なると呼び出しが深くなりすぎる）。
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    FakeXHR.instances = []
    return c
  }

  it('[A18a] 色は、ユーザーの番号を 8 で割った余りで決まる（番号 1 と 9 と 17 は同じ色）。色は入っている（空でない）', async () => {
    const c1 = await colorOf(1)
    expect(c1).not.toBe('')
    expect(await colorOf(9)).toBe(c1)
    expect(await colorOf(17)).toBe(c1)
  })

  it('[A18b] 余りが違えば、色が違う（連続した 8 つの番号で、8 色すべて別）', async () => {
    const colors: string[] = []
    for (let id = 8; id < 16; id++) {
      colors.push(await colorOf(id))
    }
    expect(new Set(colors).size).toBe(8)
  })

  it('[A18c] 同じ人なら、表示名が違っても同じ色（表示名を変えても色は変わらない）', async () => {
    expect(await colorOf(3, 'あいう')).toBe(await colorOf(3, 'Zeta'))
  })

  it('[A18d] 表示名を変えて保存しても、丸の色は変わらず、1 文字目だけが変わる', async () => {
    const user = userEvent.setup()
    await openMe({ me: profile(3, 'user3', '山田 太郎') })
    const before = circleColor(sample('山田 太郎'))
    await replaceName(user, 'Zeta')
    await user.click(saveButton())
    await within(section()).findByText(T.SAVED)
    const after = sample('Zeta')
    expect(circleColor(after)).toBe(before)
    expect(after).toHaveTextContent('Z')
  })

  it('[A19a] 見本の画像が読めなかったときは、壊れた画像の印を出さず、頭文字の丸にする', async () => {
    await openMe({ me: withAvatar() })
    const img = sampleImg() as HTMLImageElement
    act(() => {
      fireEvent.error(img)
    })
    expect(sampleImg()).toBeNull()
    expect(sample('山田 太郎')).toHaveTextContent('山')
  })

  it('[A19b] ほかの場所（メッセージの一覧）でも、読めない画像は頭文字の丸にする。画像は読み上げない（すぐ横に表示名があるため）', async () => {
    const s = makeProfileWorld({
      messages: [mk(1, { user: jiroUser }), mk(2)],
      people: [profile(2, 'jiro', '鈴木 次郎', { avatar_url: '/api/users/2/avatar?v=1' })],
    })
    renderApp('/w/3/c/7')
    await screen.findByText('本文1')
    const list = screen.getByRole('list', { name: 'メッセージの一覧' })
    await waitFor(() => expect(list.querySelector('img[src*="/api/users/2/avatar"]')).not.toBeNull())
    const img = list.querySelector('img[src*="/api/users/2/avatar"]') as HTMLImageElement
    const { params } = srcInfo(img)
    expect(params.get('user')).toBe('1')
    expect(within(list).queryByRole('img', { name: /アバター/ })).not.toBeInTheDocument()
    act(() => {
      fireEvent.error(img)
    })
    expect(list.querySelector('img[src*="/api/users/2/avatar"]')).toBeNull()
    expect(s.myId).toBe(1)
  })
})
