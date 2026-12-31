import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeXHR } from './test/attachWorld.tsx'
import { connect, findBox, networkDown, push, settle } from './test/editWorld.tsx'
import { currentLocation, json, renderApp } from './test/helpers.tsx'
import { freezeWhen } from './test/frozenOpen.ts'
import { READ_RETRY_STEPS_MS } from './lib/spreadReader.ts'
import {
  T,
  fileInputOfProfile,
  isInert,
  makeProfileWorld,
  nameBox,
  pick,
  pickButton,
  profile,
  removeImageButton,
  replaceName,
  replaceStatus,
  saveButton,
  sampleImg,
  section,
  srcInfo,
  statusBox,
  waitLoaded,
} from './test/profileWorld.tsx'

// 「かたまり 15：プロフィール」の画面のテスト（保存の返事と、ほかのタブの変更・読み直しの行き違い）。
// 根拠は設計書だけ：features.md の F-03「ほかのタブで変えたとき（Q-200）」「保存中のアバター」「保存していないアバター（Q-207）」、
// screen-design.md の S-08「保存する」を押すと…・「保存しないで移るときの確かめ」、requirements.md の Q-200・Q-208。
// 作った側のプログラム（ProfileSection.tsx）の中身は見ていない。
//
//   RV1 版の古い保存の返事／RV2 送らなかった欄／RV3 読み込み中の知らせ／RV4 読み直しの失敗
//   RV5 保存中のアバターのボタン／RV6 保存中に移る

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeXHR.instances = []
  localStorage.clear()
  sessionStorage.clear()
})

const SAVE = 'POST /api/me/profile'
const GET_ME_PROFILE = 'GET /api/me/profile'
const profileNotice = (userId: number) => ({ type: 'profile', user_id: userId })

// 止めておいて、あとで通す。通したあとは、偽物のサーバーの決まりの答えに任せる（undefined を返す）。
function gate() {
  let open: () => void = () => {}
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return {
    handler: async () => {
      await wait
      return undefined
    },
    open: () => open(),
  }
}

// 返事を自分で決めて止めておく。open(res) で、その返事を返す。
function holdWith() {
  let open: (res: Response) => void = () => {}
  const wait = new Promise<Response>((resolve) => {
    open = resolve
  })
  return { handler: () => wait.then((r) => r.clone()), open: (res: Response) => open(res) }
}

async function openMe(opts: Parameters<typeof makeProfileWorld>[0] = {}) {
  const s = makeProfileWorld(opts)
  renderApp('/me')
  await waitLoaded()
  // 自分の設定の画面でも、線がつながっていて知らせを受けられる。
  await connect()
  return s
}

const getCount = (s: { w: { count: (p: RegExp) => number } }) => s.w.count(/^GET \/api\/me\/profile$/)

// ======================================================================
// RV1・RV2：保存の返事を当てるとき
// ======================================================================

describe('保存の返事を当てる（F-03「ほかのタブで変えたとき」・Q-200・Q-208）', () => {
  it('RV1：版の古い保存の返事：読み直しの返事（版が大きい）が先に着いたら、あとから着いた古い返事では欄を戻さない', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const hold = holdWith()
    s.w.on(SAVE, hold.handler)
    await replaceName(user, 'B（この画面で保存）')
    await user.click(saveButton())
    await within(section()).findByRole('button', { name: T.SAVING })
    // 保存の返事を待つ間に、ほかのタブで 2 回変わった（版は 3・表示名は C）。知らせが届き、読み直しの返事が先に着く。
    s.changeExt(1, { display_name: 'C1' })
    s.changeExt(1, { display_name: 'C（ほかのタブ）' })
    const before = getCount(s)
    push(profileNotice(1))
    await waitFor(() => expect(getCount(s)).toBe(before + 1))
    await settle()
    // そのあとで、版が小さい（2）保存の返事が着く。
    hold.open(json(200, profile(1, 'taro', 'B（この画面で保存）', { version: 2 })))
    await waitFor(() => expect(within(section()).queryByRole('button', { name: T.SAVING })).not.toBeInTheDocument())
    await settle()
    expect(nameBox()).toHaveValue('C（ほかのタブ）')
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
    expect(isInert(saveButton())).toBe(true)
  })

  it('RV2：送らなかった欄：保存の返事の値に替わり、変えた欄はない。遅れて着く同じ版の読み直しでは変わらない', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const hold = holdWith()
    s.w.on(SAVE, hold.handler)
    await replaceName(user, '新しい名前')
    await user.click(saveButton())
    await within(section()).findByRole('button', { name: T.SAVING })
    // 表示名だけ送った。返事（版 2）では、ほかのタブで変わったステータスの文が入っている。
    const reply = profile(1, 'taro', '新しい名前', { status_text: 'ほかのタブの文', version: 2 })
    hold.open(json(200, reply))
    await within(section()).findByText(T.SAVED)
    // 送った中身（偽物のサーバーは返事を自分で決めたので s.saves には残らない）は、呼び出しの記録で見る。
    expect(s.w.calls.filter((c) => c.method === 'POST' && c.path === '/api/me/profile').map((c) => c.body)).toEqual([{ base_version: 1, display_name: '新しい名前' }])
    expect(statusBox()).toHaveValue('ほかのタブの文')
    expect(nameBox()).toHaveValue('新しい名前')
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
    expect(isInert(saveButton())).toBe(true)
    // 遅れて、同じ版（2）の読み直しの返事が届く（中身が違っても、版が同じなら書き換えない）。
    s.w.on(GET_ME_PROFILE, () => json(200, profile(1, 'taro', '別の名前', { status_text: '同じ版の別の文', version: 2 })))
    const before = getCount(s)
    push(profileNotice(1))
    await waitFor(() => expect(getCount(s)).toBe(before + 1))
    await settle()
    expect(statusBox()).toHaveValue('ほかのタブの文')
    expect(nameBox()).toHaveValue('新しい名前')
    expect(isInert(saveButton())).toBe(true)
  })

  it('RV2b：返事を待つ間に、送った欄を前の値に打ち直したら、返事のあとも打ち直した値が残る（黙って送った値に戻さない）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const hold = holdWith()
    s.w.on(SAVE, hold.handler)
    await replaceName(user, '新しい名前')
    await user.click(saveButton())
    await within(section()).findByRole('button', { name: T.SAVING })
    // 待つ間に、前の名前へ打ち直す。
    await replaceName(user, '山田 太郎')
    hold.open(json(200, profile(1, 'taro', '新しい名前', { version: 2 })))
    await waitFor(() => expect(within(section()).queryByRole('button', { name: T.SAVING })).not.toBeInTheDocument())
    await settle()
    expect(nameBox()).toHaveValue('山田 太郎')
    // サーバーは「新しい名前」なので、打ち直した値は「変えた欄」として残る（保存すれば戻せる）。
    expect(isInert(saveButton())).toBe(false)
  })

  it('RV2c：返事を待つ間に書き換えた欄が断られたら、欄の下ではなく上に理由を出し、書き換えた値は残る（Q-548）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const hold = holdWith()
    s.w.on(SAVE, hold.handler)
    await replaceName(user, 'だめな名前')
    await user.click(saveButton())
    await within(section()).findByRole('button', { name: T.SAVING })
    await replaceName(user, 'よい名前')
    hold.open(json(422, { code: 'validation', message: '', fields: { display_name: '使えない文字があります' } }))
    expect(await within(section()).findByText('保存できませんでした。書き換える前の値：使えない文字があります')).toBeInTheDocument()
    expect(within(section()).queryByText('使えない文字があります')).toBeNull()
    expect(nameBox()).toHaveValue('よい名前')
    expect(nameBox()).not.toHaveAttribute('aria-invalid', 'true')
  })

  it('RV2d：書き換えていない欄が断られたら、今までどおり、その欄の下に理由を出す', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    s.w.on(SAVE, () => json(422, { code: 'validation', message: '', fields: { display_name: '使えない文字があります' } }))
    await replaceName(user, 'だめな名前')
    await user.click(saveButton())
    expect(await within(section()).findByText('使えない文字があります')).toBeInTheDocument()
    expect(nameBox()).toHaveAttribute('aria-invalid', 'true')
  })
})

// ======================================================================
// RV3・RV4：読み直し
// ======================================================================

describe('読み込み中・読み直しの失敗（F-03「ほかのタブで変えたとき」）', () => {
  it('RV3：最初の読み込み中に自分の profile の知らせが届いたら、読み終わったあとにもう一度読み、新しい値が欄に出る', async () => {
    const s = makeProfileWorld()
    const hold = holdWith()
    // 1 回目だけ止めて、古い値（版 1）を返す。2 回目からは偽物のサーバーの決まりの答え。
    let first = true
    s.w.on(GET_ME_PROFILE, () => {
      if (!first) {
        return undefined as unknown as Response
      }
      first = false
      return hold.handler()
    })
    renderApp('/me')
    await screen.findByRole('heading', { name: 'プロフィール' })
    await connect()
    await waitFor(() => expect(getCount(s)).toBe(1))
    // 読んでいる間に、ほかのタブで変わり、知らせが届く。
    s.changeExt(1, { display_name: '新しい値' })
    push(profileNotice(1))
    hold.open(json(200, profile(1, 'taro', '山田 太郎', { version: 1 })))
    await waitFor(() => expect(getCount(s)).toBe(2))
    await waitLoaded()
    await waitFor(() => expect(nameBox()).toHaveValue('新しい値'))
    await settle()
    expect(getCount(s)).toBe(2)
  })

  it('RV4：読み直しが通信の失敗なら、少し待ってもう一度読み、新しい値が欄に出る', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = await openMe()
    s.changeExt(1, { display_name: '新しい値' })
    let fails = 1
    s.w.on(GET_ME_PROFILE, (b, signal) => {
      if (fails > 0) {
        fails -= 1
        return networkDown(b, signal)
      }
      return undefined as unknown as Response
    })
    const before = getCount(s)
    // 失敗のあと、製品が読み直しの待ちを置いた瞬間に印をつける（画面設計書 5・L-73・Q-563）。印から数えないと、
    // 本物の時間で待ちが過ぎ、「まだ古い値」を確かめる前に読み直しが済んでしまう。
    const clock = await freezeWhen(async () => {
      push(profileNotice(1))
      await waitFor(() => expect(getCount(s)).toBe(before + 1))
    }, { timer: READ_RETRY_STEPS_MS[0], site: 'spreadReader.ts' })
    expect(nameBox()).toHaveValue('山田 太郎')
    // 待ちの 1ms 前はまだ読まない。ちょうどで、もう一度読む。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(READ_RETRY_STEPS_MS[0]) - 1)
    })
    expect(getCount(s)).toBe(before + 1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(getCount(s)).toBe(before + 2)
    clock.resume()
    await waitFor(() => expect(nameBox()).toHaveValue('新しい値'))
    expect(getCount(s)).toBe(before + 2)
  })

  it('RV4b：失敗が続いても、2・4・8・16・30・30 秒と間を空けて、読めるまで聞き直す。直ったら新しい値が出て、もう読まない（Q-587）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = await openMe()
    s.changeExt(1, { display_name: '新しい値' })
    let down = true
    s.w.on(GET_ME_PROFILE, (b, signal) => (down ? networkDown(b, signal) : (undefined as unknown as Response)))
    const before = getCount(s)
    const clock = await freezeWhen(async () => {
      push(profileNotice(1))
      await waitFor(() => expect(getCount(s)).toBe(before + 1))
    }, { timer: READ_RETRY_STEPS_MS[0], site: 'spreadReader.ts' })
    const steps = [...READ_RETRY_STEPS_MS, 30_000]
    for (const [i, step] of steps.entries()) {
      if (i === steps.length - 1) {
        down = false
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync((i === 0 ? clock.left(step) : step) - 1)
      })
      expect(getCount(s) - before).toBe(i + 1)
      expect(nameBox()).toHaveValue('山田 太郎')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(getCount(s) - before).toBe(i + 2)
    }
    clock.resume()
    await waitFor(() => expect(nameBox()).toHaveValue('新しい値'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(getCount(s) - before).toBe(steps.length + 1)
  })

  it('RV4c：聞き直しても変わらない失敗（4xx）では、聞き直さない（2.1「取り直しに失敗したとき」）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = await openMe()
    s.w.on(GET_ME_PROFILE, () => json(404, { code: 'not_found', message: '見つかりません' }))
    const before = getCount(s)
    push(profileNotice(1))
    await waitFor(() => expect(getCount(s)).toBe(before + 1))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(getCount(s)).toBe(before + 1)
    expect(nameBox()).toHaveValue('山田 太郎')
  })
})

// ======================================================================
// RV5：保存中のアバター
// ======================================================================

describe('保存中のアバター（F-03「保存中のアバター」・S-08）', () => {
  it('RV5：返事を待つ間、アバターのボタンは押せない見た目で理由が出る。押しても何も起きず、返事のあと選んだ画像がアバターになる', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const x = await pick(s)
    s.finishUpload(x)
    await within(section()).findByText(T.PICKED)
    const hold = gate()
    s.w.on(SAVE, hold.handler)
    await user.click(saveButton())
    await within(section()).findByRole('button', { name: T.SAVING })

    const WAIT = '保存が終わると、画像を変えられます。'
    const note = within(section()).getByText(WAIT)
    expect(note).toBeInTheDocument()
    const remove = removeImageButton()
    expect(remove).not.toBeNull()
    for (const b of [pickButton(), remove as HTMLElement]) {
      expect(b).toHaveAttribute('aria-disabled', 'true')
      // aria-describedby の先が、その文。
      const id = b.getAttribute('aria-describedby')
      expect(id).not.toBeNull()
      expect(document.getElementById(id as string)).toBe(note)
    }
    const srcBefore = sampleImg()?.getAttribute('src')
    // 押してもファイル選びは開かず、下書きも変わらない。
    const openPicker = vi.spyOn(fileInputOfProfile(), 'click')
    await user.click(pickButton())
    await user.click(remove as HTMLElement)
    await settle()
    expect(openPicker).not.toHaveBeenCalled()
    expect(sampleImg()?.getAttribute('src')).toBe(srcBefore)
    expect(within(section()).getByText(WAIT)).toBeInTheDocument()
    expect(s.saves).toHaveLength(0)

    hold.open()
    await within(section()).findByText(T.SAVED)
    // 返事のあと、選んだ画像がアバターになる（外す押しが紛れ込まず、保存は 1 回・変えた欄はない）。
    expect(s.saves).toHaveLength(1)
    expect(s.saves[0]).toHaveProperty('avatar.upload_id')
    const img = sampleImg()
    expect(img).not.toBeNull()
    expect(srcInfo(img as HTMLImageElement).path).toBe('/api/users/1/avatar')
    expect(s.profileOf(1).avatar_url).not.toBeNull()
    expect(isInert(saveButton())).toBe(true)
    expect(within(section()).queryByText(WAIT)).not.toBeInTheDocument()
  })
})

// ======================================================================
// RV6：保存中に移る
// ======================================================================

describe('保存中に移る（S-08「保存しないで移るときの確かめ」）', () => {
  // メインの画面から自分の設定へ行く（アプリの中の移動）。
  async function enterFromChat(user: ReturnType<typeof userEvent.setup>) {
    const s = makeProfileWorld()
    renderApp('/w/3/c/7')
    await user.click(await screen.findByRole('link', { name: '自分の設定（山田 太郎）' }))
    await waitLoaded()
    return s
  }
  const confirmText = () => screen.queryByText(T.LEAVE_CONFIRM)
  // 保存を押して、返事を待つ状態にする。
  async function startSave(s: Awaited<ReturnType<typeof enterFromChat>>, user: ReturnType<typeof userEvent.setup>, override?: ReturnType<typeof holdWith>) {
    const hold = override ?? holdWith()
    s.w.on(SAVE, hold.handler)
    await replaceName(user, '新しい名前')
    await user.click(saveButton())
    await within(section()).findByRole('button', { name: T.SAVING })
    return hold
  }
  // 行き先の画面（メッセージの入力欄）が出るまで待つ（リンクを押した直後は、フォーカスは body のまま。移ったあとの画面が出きるのを待ってから終える）。
  async function waitArrived() {
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await findBox()
  }

  it('RV6a：返事を待つ間は確かめを出さず、成功の返事が着いたら、確かめなしで移る', async () => {
    const user = userEvent.setup()
    const s = await enterFromChat(user)
    const hold = await startSave(s, user)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await settle()
    expect(confirmText()).not.toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    hold.open(json(200, profile(1, 'taro', '新しい名前', { version: 2 })))
    await waitArrived()
    expect(confirmText()).not.toBeInTheDocument()
    expect(s.profileOf(1).display_name).toBe('山田 太郎')
  })

  it('RV6b：返事を待つ間にさらに別の欄を書き換えていたら、返事のあとに確かめが出る（まだ移らない）', async () => {
    const user = userEvent.setup()
    const s = await enterFromChat(user)
    const hold = await startSave(s, user)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await settle()
    expect(confirmText()).not.toBeInTheDocument()
    await replaceStatus(user, '会議中')
    hold.open(json(200, profile(1, 'taro', '新しい名前', { version: 2 })))
    expect(await screen.findByText(T.LEAVE_CONFIRM)).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    // 保存した欄は返事の値に、あとから書いた欄は残る。
    expect(nameBox()).toHaveValue('新しい名前')
    expect(statusBox()).toHaveValue('会議中')
    expect(screen.getByRole('button', { name: '移る' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '残る' })).toBeInTheDocument()
  })

  it('RV6d：返事を待つ間に、送った欄を元の値へ打ち直して離れようとしたら、返事のあとに確かめが出る（打ち直した値を黙って捨てない。Q-548）', async () => {
    const user = userEvent.setup()
    const s = await enterFromChat(user)
    const hold = await startSave(s, user)
    await replaceName(user, '山田 太郎')
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await settle()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    hold.open(json(200, profile(1, 'taro', '新しい名前', { version: 2 })))
    expect(await screen.findByText(T.LEAVE_CONFIRM)).toBeInTheDocument()
    expect(nameBox()).toHaveValue('山田 太郎')
  })

  // 元の値へ打ち直すと「保存する」が押せないので、「もう一度」と言わない短い文になる（Q-928）。
  it.each([
    ['サーバーの中の失敗', () => json(500, { code: 'internal', message: '' }), '保存できませんでした。'],
    ['届かない', () => { throw new TypeError('Failed to fetch') }, '保存できませんでした。通信を確かめてください。'],
    ['欄の断り', () => json(422, { code: 'validation', message: '', fields: { display_name: '使えない文字があります' } }), '保存できませんでした。書き換える前の値：使えない文字があります'],
  ])('RV6e：元の値へ打ち直して離れようとしたあと、保存が失敗（%s）したら、画面に残って理由を見せる。もう一度押せば移れる', async (_n, fail, text) => {
    const user = userEvent.setup()
    const s = await enterFromChat(user)
    let open = () => {}
    const wait = new Promise<void>((r) => { open = r })
    s.w.on(SAVE, () => wait.then(fail))
    await replaceName(user, '新しい名前')
    await user.click(saveButton())
    await within(section()).findByRole('button', { name: T.SAVING })
    await replaceName(user, '山田 太郎')
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await settle()
    open()
    expect(await within(section()).findByText(text)).toBeInTheDocument()
    await settle()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    expect(confirmText()).not.toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await waitArrived()
  })

  it('RV6c：保存が失敗したときも、返事のあとに確かめが出る', async () => {
    const user = userEvent.setup()
    const s = await enterFromChat(user)
    const hold = await startSave(s, user)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await settle()
    expect(confirmText()).not.toBeInTheDocument()
    hold.open(json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' }))
    expect(await screen.findByText(T.LEAVE_CONFIRM)).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    expect(nameBox()).toHaveValue('新しい名前')
    expect(within(section()).getByText(T.SAVE_SERVER)).toBeInTheDocument()
  })
})
