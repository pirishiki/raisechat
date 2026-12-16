import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeXHR } from './test/attachWorld.tsx'
import { renderApp } from './test/helpers.tsx'
import {
  T,
  makeProfileWorld,
  pick,
  pickButton,
  profile,
  removeImageButton,
  replaceName,
  saveButton,
  sampleImg,
  section,
  settle,
  waitLoaded,
} from './test/profileWorld.tsx'

// Q-286：新しいアバターのアップロードを「やめる」・失敗したとき、見本に出している前の保存前の画像が、まだサーバーにあるかを
// HEAD /api/me/avatar-uploads/{id} で確かめる（checkAvatarUpload）。根拠は、requirements.md の Q-286、features.md の F-03
// 「画像を選び直したとき」、screen-design.md の S-08 の「アップロードをやめる」の段落。作った側のプログラムは、呼ぶ名前を確かめるためにだけ見た。
//
// 場面 × 結果（1 マス 1 テスト）：
//   a やめた・HEAD 404 → 保存済みの画像に戻る・文・保存で avatar を送らない／b 200 → そのまま／c 500・通信の失敗 → 何もしない
//   d 失敗（通信の失敗・500）→ 同じく確かめ、404 なら a と同じ
//   e 返事を待つ間に C を選んだ・保存を押した・画像を外した → 404 でも何も変えない（各 1 本）
//   f 保存済みの画像のまま（A を選んでいない）でやめた → HEAD を呼ばない
//   g 返事を待つ間に画面を離れた → 何も起きない・警告も出ない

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

const withAvatar = () => profile(1, 'taro', '山田 太郎', { avatar_url: '/api/users/1/avatar?v=1' })

// HEAD の呼び出しを受ける偽物。mode：数字＝その番号で返す・'network'＝通信の失敗・'wait'＝reply を呼ぶまで返さない。
type HeadMode = number | 'network' | 'wait'
function stubHead(mode: HeadMode) {
  const inner = globalThis.fetch
  const calls: string[] = []
  const waiting: ((res: Response) => void)[] = []
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'HEAD' && /^\/api\/me\/avatar-uploads\/\d+$/.test(String(input))) {
      calls.push(String(input))
      if (mode === 'network') {
        return Promise.reject(new TypeError('Failed to fetch'))
      }
      if (mode === 'wait') {
        return new Promise<Response>((resolve) => waiting.push(resolve))
      }
      return Promise.resolve(new Response(null, { status: mode }))
    }
    return inner(input, init)
  })
  return {
    calls,
    // 待たせていた返事を、番号 status で返す。
    reply: async (status: number) => {
      await act(async () => {
        for (const w of waiting.splice(0)) {
          w(new Response(null, { status }))
        }
        await Promise.resolve()
      })
    },
  }
}

// 保存済みの画像（前の画像）がある人が、画像 A を選んで保存前の画像にした状態まで進める。A の番号と、そのときの見本の src を返す。
async function withPickedA() {
  const s = makeProfileWorld({ me: withAvatar() })
  renderApp('/me')
  await waitLoaded()
  const saved = sampleImg()?.getAttribute('src')
  const idA = s.finishUpload(await pick(s))
  await within(section()).findByText(T.PICKED)
  const picked = sampleImg()?.getAttribute('src')
  expect(picked).not.toBe(saved)
  return { s, idA, saved, picked }
}

const unavailable = () => within(section()).queryByText(T.UNAVAILABLE)

describe('保存前の画像が、まだサーバーにあるかの確かめ（Q-286）', () => {
  it('[R-a] A を選んだあと B をアップロード中に「アップロードをやめる」→ HEAD が 404 → 見本が保存済みの画像に戻り、文が出る。保存しても avatar を送らない', async () => {
    const user = userEvent.setup()
    const { s, idA, saved } = await withPickedA()
    const head = stubHead(404)
    await pick(s)
    await user.click(pickButton())
    expect(await within(section()).findByText(T.UNAVAILABLE)).toBeInTheDocument()
    expect(head.calls).toEqual([`/api/me/avatar-uploads/${idA}`])
    expect(sampleImg()?.getAttribute('src')).toBe(saved)
    expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
    // 名前を変えて保存：avatar は送らない。
    await replaceName(user, '新しい名前')
    await user.click(saveButton())
    await waitFor(() => expect(s.saves).toHaveLength(1))
    expect(s.saves[0]).not.toHaveProperty('avatar')
  })

  it('[R-b] 同じで HEAD が 200 → 見本は A のまま、文は出ない', async () => {
    const user = userEvent.setup()
    const { s, picked } = await withPickedA()
    const head = stubHead(200)
    await pick(s)
    await user.click(pickButton())
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await settle()
    expect(unavailable()).not.toBeInTheDocument()
    expect(sampleImg()?.getAttribute('src')).toBe(picked)
  })

  it.each([
    ['500', 500 as HeadMode],
    ['通信の失敗', 'network' as HeadMode],
  ])('[R-c] HEAD が %s → 何もしない（見本は A のまま・文は出ない）', async (_name, mode) => {
    const user = userEvent.setup()
    const { s, picked } = await withPickedA()
    const head = stubHead(mode)
    await pick(s)
    await user.click(pickButton())
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await settle()
    expect(unavailable()).not.toBeInTheDocument()
    expect(sampleImg()?.getAttribute('src')).toBe(picked)
  })

  it.each([
    ['通信の失敗', (_s: ReturnType<typeof makeProfileWorld>, x: FakeXHR) => x.networkError()],
    ['サーバーの中の失敗（500）', (s: ReturnType<typeof makeProfileWorld>, x: FakeXHR) => s.failUpload(x, 500, 'internal', 'サーバーでエラーが起きました。')],
  ])('[R-d] B のアップロードが失敗（%s）→ 同じく確かめ、404 なら a と同じ', async (_name, fail) => {
    const { s, saved } = await withPickedA()
    const head = stubHead(404)
    const x = await pick(s)
    fail(s, x)
    expect(await within(section()).findByText(T.UNAVAILABLE)).toBeInTheDocument()
    expect(head.calls).toHaveLength(1)
    expect(sampleImg()?.getAttribute('src')).toBe(saved)
    expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
  })

  it('[R-d3] B の失敗（通信の失敗）で HEAD が 404 → 見本は保存済みの画像に戻る（文の出方は R-d で別に見る）', async () => {
    const { s, saved } = await withPickedA()
    const head = stubHead(404)
    const x = await pick(s)
    x.networkError()
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await waitFor(() => expect(sampleImg()?.getAttribute('src')).toBe(saved))
    expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
  })

  it('[R-d2] B の失敗でも、HEAD が 200 なら、見本は A のまま・文は出ない', async () => {
    const { s, picked } = await withPickedA()
    const head = stubHead(200)
    const x = await pick(s)
    x.networkError()
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await settle()
    expect(unavailable()).not.toBeInTheDocument()
    expect(sampleImg()?.getAttribute('src')).toBe(picked)
  })

  it('[R-e1] 返事を待つ間に次の画像 C を選んだ（アップロード中）→ 返事が 404 でも何も変えない', async () => {
    const user = userEvent.setup()
    const { s } = await withPickedA()
    const head = stubHead('wait')
    await pick(s)
    await user.click(pickButton())
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await pick(s) // C をアップロード中
    expect(within(section()).getByText(T.UPLOADING)).toBeInTheDocument()
    await head.reply(404)
    await settle()
    expect(unavailable()).not.toBeInTheDocument()
    expect(within(section()).getByText(T.UPLOADING)).toBeInTheDocument()
  })

  it('[R-e2] 返事を待つ間に保存を押した → 返事が 404 でも何も変えない', async () => {
    const user = userEvent.setup()
    const { s, picked } = await withPickedA()
    const head = stubHead('wait')
    // 保存の返事は、こちらが返すまで待たせる（保存している最中）。
    let release: (r: Response) => void = () => {}
    s.w.overrides['POST /api/me/profile'] = () => new Promise<Response>((resolve) => (release = resolve))
    await pick(s)
    await user.click(pickButton())
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await user.click(saveButton()) // A を保存する（保存中）
    await waitFor(() => expect(s.w.calls.some((c) => c.method === 'POST' && c.path === '/api/me/profile')).toBe(true))
    await head.reply(404)
    await settle()
    expect(unavailable()).not.toBeInTheDocument()
    expect(sampleImg()?.getAttribute('src')).toBe(picked)
    release(new Response(null, { status: 204 }))
  })

  it('[R-e3] 返事を待つ間に画像を外した → 返事が 404 でも何も変えない（外したまま・文は出ない）', async () => {
    const user = userEvent.setup()
    const { s } = await withPickedA()
    const head = stubHead('wait')
    await pick(s)
    await user.click(pickButton())
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await user.click(removeImageButton() as HTMLElement)
    await head.reply(404)
    await settle()
    expect(unavailable()).not.toBeInTheDocument()
    expect(removeImageButton()).toBeNull()
  })

  it('[R-f] 保存済みの画像のまま（A を選んでいない）でやめた → HEAD を呼ばない', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld({ me: withAvatar() })
    renderApp('/me')
    await waitLoaded()
    const head = stubHead(404)
    await pick(s)
    await user.click(pickButton())
    await settle()
    expect(head.calls).toHaveLength(0)
    expect(unavailable()).not.toBeInTheDocument()
  })

  it('[R-g] 返事を待つ間に画面を離れた → 何も起きず、警告も出ない', async () => {
    const user = userEvent.setup()
    const { s } = await withPickedA()
    const head = stubHead('wait')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await pick(s)
    await user.click(pickButton())
    await waitFor(() => expect(head.calls).toHaveLength(1))
    cleanup() // 画面を離れる（部品が外れる）
    await head.reply(404)
    await settle()
    expect(screen.queryByText(T.UNAVAILABLE)).not.toBeInTheDocument()
    expect(err).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })
})
