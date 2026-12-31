import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXPECTED_USER_HEADER, UNAUTHENTICATED_EVENT } from './api/client.ts'
import { FakeXHR } from './test/attachWorld.tsx'
import { json, renderApp } from './test/helpers.tsx'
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
// GET /api/me/avatar-uploads/{id}（ほかの呼び出しと同じ入り口 request）で確かめる。
// 根拠は、requirements.md の Q-286、features.md の F-03「画像を選び直したとき」、
// screen-design.md の S-08 の「アップロードをやめる」の段落と、その下の表「確かめの返事 × そのときの状態（Q-286）」だけ。
// 作った側のプログラムは、呼ぶ名前（EXPECTED_USER_HEADER・UNAUTHENTICATED_EVENT）を確かめるためにだけ見た。
//
// 表の行（そのときの状態）× 列（確かめの返事）を 1 マス 1 本にする（行 8 × 列 5）。
//   行 1 前に選んだ保存前の画像のまま（やめた・失敗した直後）   行 2 返事を待つ間に次の画像を選んだ（アップロード中）
//   行 3 返事を待つ間に次の画像が入れ終わった                   行 4 返事を待つ間に保存を始めた
//   行 5 返事を待つ間に画像を外した                             行 6 返事を待つ間に画面を離れた
//   行 7 保存済みの画像のまま（確かめない）                     行 8 失敗が「もう一度」のない種類
//   列 a ある（200）／b ない（not_found の 404）／c 分からない（500・あいだの仕組みの 404・通信の失敗）
//   列 d ログイン切れ（401）・人が変わった（409 user_changed）／e ほかの断り（403 など）
// 表の外に足した場面：確かめの呼び出しの形（GET・誰のつもりかのヘッダー）／失敗の文を替えても「もう一度」が残る。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

// 画面全体の知らせ（UNAUTHENTICATED_EVENT）を数える。afterEach で外す。
const unlisteners: (() => void)[] = []
function countUnauth() {
  let n = 0
  const on = () => {
    n += 1
  }
  window.addEventListener(UNAUTHENTICATED_EVENT, on)
  unlisteners.push(() => window.removeEventListener(UNAUTHENTICATED_EVENT, on))
  return () => n
}

afterEach(() => {
  for (const off of unlisteners.splice(0)) {
    off()
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeXHR.instances = []
  localStorage.clear()
  sessionStorage.clear()
})

const withAvatar = () => profile(1, 'taro', '山田 太郎', { avatar_url: '/api/users/1/avatar?v=1' })

// 確かめの返事の種類。json がなければ中身のない返事、text があれば JSON でない文字（画像の中身・あいだの仕組みのエラーの画面）。type は Content-Type。
type Reply = { status: number; json?: unknown; text?: string; type?: string } | 'network'
const present: Reply = { status: 200, text: 'image-bytes', type: 'image/png' } // 種類は、本物のサーバー（profile.go）が付けるものと同じ
const gone: Reply = { status: 404, json: { code: 'not_found', message: '見つかりません' } }
const unauth: Reply = { status: 401, json: { code: 'unauthenticated', message: 'ログインしてください' } }
const userChanged: Reply = { status: 409, json: { code: 'user_changed', message: 'ログインしている人が変わっています' } }
const forbidden: Reply = { status: 403, json: { code: 'cross_origin', message: 'この呼び出しは受け付けられません' } }
const unknowns: [string, Reply][] = [
  ['500', { status: 500, json: { code: 'internal', message: 'サーバーでエラーが起きました。' } }],
  ['あいだの仕組みの 404（JSON でない）', { status: 404, text: '<html>Not Found</html>' }],
  ['404 だが code がない', { status: 404, json: { message: 'no route' } }],
  ['404 だが code が not_found でない', { status: 404, json: { code: 'conversation_not_found', message: 'x' } }],
  ['通信の失敗', 'network'],
]

function toResponse(r: Exclude<Reply, 'network'>): Response {
  if (r.json !== undefined) {
    return json(r.status, r.json)
  }
  return new Response(r.text ?? null, { status: r.status, headers: r.type === undefined ? undefined : { 'Content-Type': r.type } })
}

// 確かめ（GET /api/me/avatar-uploads/{id}）を受ける偽物。mode が 'wait' なら reply を呼ぶまで返さない。
type Mode = Reply | 'wait'
function stubCheck(mode: Mode) {
  const inner = globalThis.fetch
  const calls: { path: string; method: string; user: string | null }[] = []
  const waiting: ((r: Reply) => void)[] = []
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (/^\/api\/me\/avatar-uploads\/\d+$/.test(path)) {
      calls.push({ path, method: init?.method ?? 'GET', user: new Headers(init?.headers).get(EXPECTED_USER_HEADER) })
      const answer = (r: Reply) => (r === 'network' ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(toResponse(r)))
      if (mode === 'wait') {
        return new Promise<Response>((resolve, reject) => {
          waiting.push((r) => void answer(r).then(resolve, reject))
        })
      }
      return answer(mode)
    }
    return inner(input, init)
  })
  return {
    calls,
    // 待たせていた返事を返す。
    reply: async (r: Reply) => {
      await act(async () => {
        for (const w of waiting.splice(0)) {
          w(r)
        }
        await settle(20)
      })
    },
  }
}

// 保存済みの画像（前の画像）がある人が、画像 A を選んで保存前の画像にした状態まで進める。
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
const retryButton = () => within(section()).queryByRole('button', { name: 'もう一度' })

// B をアップロード中にして「アップロードをやめる」を押し、確かめの呼び出しが出るまで待つ（返事は待たせたまま）。
async function cancelBAndWait() {
  const user = userEvent.setup()
  const base = await withPickedA()
  const head = stubCheck('wait')
  await pick(base.s)
  await user.click(pickButton())
  await waitFor(() => expect(head.calls).toHaveLength(1))
  return { user, head, ...base }
}

// 行ごとの、返事を待っている間の準備と、「何も変わらない」の確かめ・「ない」と分かったときの確かめ。
type Ctx = {
  head: ReturnType<typeof stubCheck>
  // 返事のあと、何も変わっていないこと
  unchanged: () => Promise<void> | void
  // 返事のあと、見本が保存済みの画像に戻り、文が出ていること（行 1・8 だけ）
  becameGone?: () => Promise<void> | void
  after?: () => Promise<void> | void
}
type Row = { id: string; title: string; prepare: () => Promise<Ctx>; goneEffect: boolean }

const rows: Row[] = [
  {
    id: '行1',
    title: '前に選んだ保存前の画像のまま（やめた・失敗した直後）',
    goneEffect: true,
    prepare: async () => {
      const user = userEvent.setup()
      const { head, s, saved, picked, idA } = await cancelBAndWait()
      return {
        head,
        unchanged: () => {
          expect(unavailable()).not.toBeInTheDocument()
          expect(sampleImg()?.getAttribute('src')).toBe(picked)
        },
        becameGone: async () => {
          expect(await within(section()).findByText(T.UNAVAILABLE)).toBeInTheDocument()
          expect(sampleImg()?.getAttribute('src')).toBe(saved)
          expect(within(section()).queryByText(T.PICKED)).not.toBeInTheDocument()
          // 名前を変えて保存：avatar は送らない（保存済みの画像のまま）。
          await replaceName(user, '新しい名前')
          await user.click(saveButton())
          await waitFor(() => expect(s.saves).toHaveLength(1))
          expect(s.saves[0]).not.toHaveProperty('avatar')
          expect(head.calls[0]?.path).toBe(`/api/me/avatar-uploads/${idA}`)
        },
      }
    },
  },
  {
    id: '行2',
    title: '返事を待つ間に、次の画像を選んだ（アップロード中）',
    goneEffect: false,
    prepare: async () => {
      const { head, s } = await cancelBAndWait()
      await pick(s) // C をアップロード中
      expect(within(section()).getByText(T.UPLOADING)).toBeInTheDocument()
      return {
        head,
        unchanged: () => {
          expect(unavailable()).not.toBeInTheDocument()
          expect(within(section()).getByText(T.UPLOADING)).toBeInTheDocument()
        },
      }
    },
  },
  {
    id: '行3',
    title: '返事を待つ間に、次の画像 C が入れ終わった（別の保存前の画像）',
    goneEffect: false,
    prepare: async () => {
      const { head, s } = await cancelBAndWait()
      const idC = s.finishUpload(await pick(s))
      await within(section()).findByText(T.PICKED)
      const srcC = sampleImg()?.getAttribute('src')
      expect(srcC).toContain(`/api/me/avatar-uploads/${idC}`)
      return {
        head,
        unchanged: () => {
          // 見本は新しい画像 C のまま
          expect(unavailable()).not.toBeInTheDocument()
          expect(sampleImg()?.getAttribute('src')).toBe(srcC)
          expect(within(section()).getByText(T.PICKED)).toBeInTheDocument()
        },
      }
    },
  },
  {
    id: '行4',
    title: '返事を待つ間に、保存を始めた',
    goneEffect: false,
    prepare: async () => {
      const user = userEvent.setup()
      const { head, s, picked } = await cancelBAndWait()
      // 保存の返事は、こちらが返すまで待たせる（保存している最中）。
      let release: (r: Response) => void = () => {}
      s.w.overrides['POST /api/me/profile'] = () => new Promise<Response>((resolve) => (release = resolve))
      await user.click(saveButton())
      await waitFor(() => expect(s.w.calls.some((c) => c.method === 'POST' && c.path === '/api/me/profile')).toBe(true))
      return {
        head,
        unchanged: () => {
          expect(unavailable()).not.toBeInTheDocument()
          expect(sampleImg()?.getAttribute('src')).toBe(picked)
        },
        after: async () => {
          release(json(200, s.profileOf(1)))
          await settle()
        },
      }
    },
  },
  {
    id: '行5',
    title: '返事を待つ間に、画像を外した',
    goneEffect: false,
    prepare: async () => {
      const user = userEvent.setup()
      const { head } = await cancelBAndWait()
      await user.click(removeImageButton() as HTMLElement)
      return {
        head,
        unchanged: () => {
          expect(unavailable()).not.toBeInTheDocument()
          expect(removeImageButton()).toBeNull() // 外したまま
        },
      }
    },
  },
  {
    id: '行6',
    title: '返事を待つ間に、画面を離れた',
    goneEffect: false,
    prepare: async () => {
      const { head } = await cancelBAndWait()
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      cleanup() // 画面を離れる（部品が外れる）
      return {
        head,
        unchanged: () => {
          expect(screen.queryByText(T.UNAVAILABLE)).not.toBeInTheDocument()
          // 警告も出ない
          expect(err).not.toHaveBeenCalled()
          expect(warn).not.toHaveBeenCalled()
        },
      }
    },
  },
  {
    id: '行8',
    title: 'アップロードの失敗が「もう一度」のない種類（形式が違う など）',
    goneEffect: true,
    prepare: async () => {
      const { s, saved, picked } = await withPickedA()
      const head = stubCheck('wait')
      const x = await pick(s)
      s.failUpload(x, 415, 'avatar_unsupported', T.UNSUPPORTED)
      await within(section()).findByText(T.UNSUPPORTED)
      await waitFor(() => expect(head.calls).toHaveLength(1))
      expect(retryButton()).toBeNull()
      return {
        head,
        unchanged: () => {
          expect(unavailable()).not.toBeInTheDocument()
          expect(within(section()).getAllByText(T.UNSUPPORTED).length).toBeGreaterThan(0)
          expect(sampleImg()?.getAttribute('src')).toBe(picked)
        },
        becameGone: () => {
          // 保存済みの画像に戻し、失敗の文をこの文に替える
          expect(within(section()).getAllByText(T.UNAVAILABLE).length).toBeGreaterThan(0)
          expect(within(section()).queryByText(T.UNSUPPORTED)).not.toBeInTheDocument()
          expect(sampleImg()?.getAttribute('src')).toBe(saved)
          expect(retryButton()).toBeNull()
        },
      }
    },
  },
]

describe('保存前の画像が、まだサーバーにあるかの確かめ（Q-286）：表の全マス', () => {
  for (const row of rows) {
    describe(`${row.id} ${row.title}`, () => {
      // 列 a：ある（200）→ 何もしない
      it(`[${row.id}×a] ある（200）→ 何もしない`, async () => {
        const c = await row.prepare()
        await c.head.reply(present)
        await c.unchanged()
        await c.after?.()
      })

      // 列 b：ない（not_found の 404）→ 行 1・8 だけ保存済みの画像に戻して文。ほかの行は何もしない
      it(`[${row.id}×b] ない（not_found の 404）→ ${row.goneEffect ? '保存済みの画像に戻し、文を出す' : '何もしない'}`, async () => {
        const c = await row.prepare()
        await c.head.reply(gone)
        if (row.goneEffect) {
          await c.becameGone?.()
        } else {
          await c.unchanged()
        }
        await c.after?.()
      })

      // 列 c：分からない → 何もしない
      it.each(unknowns)(`[${row.id}×c] 分からない（%s）→ 何もしない`, async (_name, r) => {
        const c = await row.prepare()
        await c.head.reply(r)
        await c.unchanged()
        await c.after?.()
      })

      // 列 d：ログイン切れ・人が変わった → 何もしない。画面全体の知らせが 1 回出る（行 6 の画面を離れたあとも出る）
      it.each([
        ['401 unauthenticated', unauth],
        ['409 user_changed', userChanged],
      ] as [string, Reply][])(`[${row.id}×d] %s → 何もしない（知らせは出る）`, async (_name, r) => {
        const count = countUnauth()
        const c = await row.prepare()
        await c.head.reply(r)
        await c.unchanged()
        expect(count()).toBe(1)
        await c.after?.()
      })

      // 列 e：ほかの断り（403）→ 何もしない。画面全体の知らせは出さない
      it(`[${row.id}×e] ほかの断り（403）→ 何もしない`, async () => {
        const count = countUnauth()
        const c = await row.prepare()
        await c.head.reply(forbidden)
        await c.unchanged()
        expect(count()).toBe(0)
        await c.after?.()
      })
    })
  }

  // 行 7：保存済みの画像のまま（前に選んだ保存前の画像がない）→ どの返事でも確かめない（呼び出しが 0 回）。
  describe('行7 保存済みの画像のまま（A を選んでいない）', () => {
    const columns: [string, Reply][] = [
      ['a ある（200）', present],
      ['b ない（not_found の 404）', gone],
      ['c 分からない（500）', { status: 500, json: { code: 'internal', message: 'x' } }],
      ['d ログイン切れ（401）', unauth],
      ['e ほかの断り（403）', forbidden],
    ]
    it.each(columns)('[行7×%s] 確かめない（呼び出しが 0 回・文も出ない・知らせも出ない）', async (_name, r) => {
      const count = countUnauth()
      const user = userEvent.setup()
      const s = makeProfileWorld({ me: withAvatar() })
      renderApp('/me')
      await waitLoaded()
      const head = stubCheck(r)
      await pick(s)
      await user.click(pickButton()) // やめる
      await settle()
      expect(head.calls).toHaveLength(0)
      expect(unavailable()).not.toBeInTheDocument()
      expect(count()).toBe(0)
    })

    it('[行7×失敗] 失敗（通信の失敗）のときも、保存済みの画像のままなら確かめない', async () => {
      const s = makeProfileWorld({ me: withAvatar() })
      renderApp('/me')
      await waitLoaded()
      const head = stubCheck(gone)
      const x = await pick(s)
      x.networkError()
      await within(section()).findByText(T.UP_NETWORK)
      await settle()
      expect(head.calls).toHaveLength(0)
      expect(unavailable()).not.toBeInTheDocument()
    })
  })
})

describe('確かめの呼び出しの形（Q-286）', () => {
  it('GET /api/me/avatar-uploads/{前に選んだ画像の番号}。画面の人のヘッダー（X-RaiseChat-User）が付く', async () => {
    const { head, idA } = await cancelBAndWait()
    expect(head.calls).toEqual([{ path: `/api/me/avatar-uploads/${idA}`, method: 'GET', user: '1' }])
    await head.reply(present)
  })

  it('HEAD は使わない（ほかの呼び出しと同じ入り口の GET だけ）', async () => {
    const { head } = await cancelBAndWait()
    expect(head.calls.every((c) => c.method === 'GET')).toBe(true)
    await head.reply(present)
  })

  it('失敗（通信の失敗）のあとにも、同じ GET が 1 回出る', async () => {
    const { s, idA } = await withPickedA()
    const head = stubCheck(present)
    const x = await pick(s)
    x.networkError()
    await waitFor(() => expect(head.calls).toHaveLength(1))
    expect(head.calls[0]?.path).toBe(`/api/me/avatar-uploads/${idA}`)
    expect(head.calls[0]?.method).toBe('GET')
  })
})

describe('失敗の文を替えたとき、「もう一度」のボタンが残る（Q-286）', () => {
  it.each([
    ['通信の失敗', (_s: ReturnType<typeof makeProfileWorld>, x: FakeXHR) => x.networkError(), T.UP_NETWORK],
    ['サーバーのものでない 200（C-14）', (_s: ReturnType<typeof makeProfileWorld>, x: FakeXHR) => x.respond(200, 'HTML のつもり'), T.UP_NETWORK],
    ['サーバーの中の失敗（500）', (s: ReturnType<typeof makeProfileWorld>, x: FakeXHR) => s.failUpload(x, 500, 'internal', 'サーバーでエラーが起きました。'), T.UP_SERVER],
  ])('%s のあと not_found の 404 → 文は「使えなくなりました」に替わり、「もう一度」は残る。見本は保存済みの画像', async (_name, fail, failText) => {
    const { s, saved } = await withPickedA()
    const head = stubCheck(gone)
    const x = await pick(s)
    fail(s, x)
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await waitFor(() => expect(within(section()).getAllByText(T.UNAVAILABLE).length).toBeGreaterThan(0))
    expect(within(section()).queryByText(failText)).not.toBeInTheDocument()
    expect(retryButton()).not.toBeNull()
    expect(sampleImg()?.getAttribute('src')).toBe(saved)
  })

  it('失敗のあと 200（ある）→ 失敗の文と「もう一度」はそのまま', async () => {
    const { s, picked } = await withPickedA()
    const head = stubCheck(present)
    const x = await pick(s)
    x.networkError()
    await waitFor(() => expect(head.calls).toHaveLength(1))
    await settle()
    expect(within(section()).getByText(T.UP_NETWORK)).toBeInTheDocument()
    expect(retryButton()).not.toBeNull()
    expect(unavailable()).not.toBeInTheDocument()
    expect(sampleImg()?.getAttribute('src')).toBe(picked)
  })
})
