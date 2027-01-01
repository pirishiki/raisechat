import { act, render, waitFor } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '../api/auth.ts'
import { AuthProvider } from './AuthProvider.tsx'
import { useAuth, type AuthContextValue } from './context.ts'
import { addFiles, composeSlot, readSlot, resetAttachmentUploadsForTest } from '../lib/attachmentUploads.ts'
import { createAppRouter } from '../lib/moveOrder.ts'
import { logoutMarkKey, resetTabGuard } from '../lib/tabGuard.ts'
import { att, FakeXHR, file, installBrowserStubs } from '../test/attachWorld.tsx'
import { installBrowser, resetBrowser } from '../test/browserHistory.tsx'
import { simulateLogoutWhileAway } from '../test/helpers.tsx'

// AuthProvider の後片づけ（PR 前のレビューの直し。Q-344・2026-12-17）：
//   - ログインできたら、S-03 の「ログインが切れた」の印（Q-308・Q-327）を消す（/login から入り直したときも）
//   - 自分でログアウトしたら、同じ印を消す（ログインが切れたのではない）
//   - 人が替わったら、前の人の「保存していない変えた欄」（Q-320）を捨てる。同じ人なら残す
//   - 同じ人が入り直したら、ログアウトしている間に変わった添付の書きかけを、覚えにも書く（画面と覚えをそろえる）
// 最初に聞く「ログインしているか」（fetchMe）は、ここで答えを決める。

const me = vi.hoisted(() => ({ user: null as User | null }))

vi.mock('../api/auth.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api/auth.ts')>()
  return {
    ...real,
    fetchMe: vi.fn(async () =>
      me.user === null
        ? { ok: false, error: { kind: 'http', status: 401, code: 'unauthenticated', message: 'ログインしてください' } }
        : { ok: true, data: me.user },
    ),
  }
})

const taro: User = { id: 1, loginId: 'taro', displayName: '山田 太郎' }
const jiro: User = { id: 2, loginId: 'jiro', displayName: '鈴木 次郎' }

const EXPIRED_KEY = 'raisechat:invite-expired'
const draftKey = (id: number) => `raisechat:profile-draft:${id}`

let auth: AuthContextValue | null = null
// 画面の外（テスト）から、今の状態と関数を見るための部品。描いたあとに写す（描く途中で外の変数を書きかえない）。
function Probe() {
  const value = useAuth()
  useLayoutEffect(() => {
    auth = value
  })
  return null
}

function mount() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  )
}

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  auth = null
})
afterEach(() => {
  me.user = null
})

describe('AuthProvider の後片づけ：S-03 の「ログインが切れた」の印', () => {
  it('ログインできたら消す（招待リンクを通らずに /login から入り直したときも）', async () => {
    sessionStorage.setItem(EXPIRED_KEY, JSON.stringify({ token: 'abc', how: 'check' }))
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('anonymous'))
    // ログインしていない間は、残す（S-03 を開き直したときに使う）
    expect(sessionStorage.getItem(EXPIRED_KEY)).not.toBeNull()
    act(() => auth?.setUser(taro))
    await waitFor(() => expect(sessionStorage.getItem(EXPIRED_KEY)).toBeNull())
  })

  it('自分でログアウトしたら消す（ログインが切れたのではない）', async () => {
    me.user = taro
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('authenticated'))
    sessionStorage.setItem(EXPIRED_KEY, JSON.stringify({ token: 'abc', how: 'check' }))
    act(() => auth?.setLoggedOut(1))
    await waitFor(() => expect(auth?.state).toEqual({ status: 'anonymous', loggedOut: true }))
    expect(sessionStorage.getItem(EXPIRED_KEY)).toBeNull()
  })
})

describe('AuthProvider の後片づけ：保存していない変えた欄（Q-320）', () => {
  it('別の人がログインしたら、前の人の分を捨てる', async () => {
    sessionStorage.setItem(draftKey(1), JSON.stringify({ displayName: '山田 太郎直し' }))
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('anonymous'))
    act(() => auth?.setUser(jiro))
    await waitFor(() => expect(sessionStorage.getItem(draftKey(1))).toBeNull())
  })

  it('同じ人がログインし直したら、残す（S-08 を開くと戻る）', async () => {
    sessionStorage.setItem(draftKey(1), JSON.stringify({ displayName: '山田 太郎直し' }))
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('anonymous'))
    act(() => auth?.setUser(taro))
    await waitFor(() => expect(auth?.state.status).toBe('authenticated'))
    expect(sessionStorage.getItem(draftKey(1))).not.toBeNull()
  })
})

// ほかのタブのログアウトを知ってから入り直すまでの間は、覚えに書かない（Q-67）。その間に変わった分を入り直した時に書かないと、
// 画面からは消えた（上がった）のに、読み込み直すと前の形で戻る。
describe('ログアウトしている間に変わった添付の書きかけ', () => {
  const SLOT = composeSlot({ conversationId: 7, parentId: 30 })
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))
  const xhr = () => FakeXHR.instances[0] as FakeXHR
  const shown = () => {
    const { items, interrupted } = readSlot(taro.id, SLOT)
    return [...items.map((i) => `${i.fileName}：${i.status}`), ...interrupted.map((f) => `${f.name}：途中だった`)]
  }
  const pick = async () => {
    act(() => addFiles({ userId: taro.id, workspaceId: 3, conversationId: 7 }, SLOT, [file('a.png', 'image/png')]))
    await settle()
  }
  // 遅れて着いた、ほかのタブのログアウトの知らせ（回数は simulateLogoutWhileAway がもう増やしている）。
  const noticeArrives = () =>
    act(() => {
      const key = logoutMarkKey(taro.id)
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(key), storageArea: localStorage }))
    })
  const start = async () => {
    me.user = taro
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('authenticated'))
  }
  const signInAgain = async () => {
    expect(auth?.state).toEqual({ status: 'anonymous', loggedOut: true })
    act(() => auth?.setUser(taro))
    await waitFor(() => expect(auth?.state.status).toBe('authenticated'))
  }

  beforeEach(() => {
    resetTabGuard()
    installBrowserStubs()
    resetAttachmentUploadsForTest()
  })
  afterEach(() => {
    resetAttachmentUploadsForTest()
    resetTabGuard()
  })

  // Q-1090：このタブがログアウトを知ったあとに生き延びた行は消さない。覚えにも書くので、読み込み直しても「途中だった」に戻らない。
  it('生き延びたファイルが断られたら、入り直しても断られた行のまま残り、読み込み直しても同じ', async () => {
    await start()
    await pick()
    simulateLogoutWhileAway(taro.id)
    // 知らせより先に、送った割合が届く。
    xhr().progress(1, 2)
    await settle()
    noticeArrives()
    act(() => xhr().respond(413, { code: 'attachment_too_large', message: 'x' }))
    await settle()
    await signInAgain()
    expect(shown()).toEqual(['a.png：refused'])
    resetAttachmentUploadsForTest()
    expect(shown()).toEqual(['a.png：refused'])
  })

  it('ログアウトのあとに選んだファイルが、その間に上がったら、読み込み直しても上がったまま残る', async () => {
    await start()
    simulateLogoutWhileAway(taro.id)
    await pick()
    noticeArrives()
    act(() => xhr().respond(201, { attachment: att(500, 'a.png') }))
    await settle()
    // 入り直すまでは、覚えに書かない。
    expect(sessionStorage.getItem(`raisechat:attachment-drafts:${taro.id}`)).not.toContain('500')
    await signInAgain()
    expect(shown()).toEqual(['a.png：done'])
    resetAttachmentUploadsForTest()
    expect(shown()).toEqual(['a.png：done'])
  })
})

// 待たせてある移動（lib/moveOrder.ts）は、人が替わったら捨てる（U-03）。捨てるのは前の人の分だけ。
describe('履歴が動いている途中に人が替わる', () => {
  afterEach(resetBrowser)
  it('N27：前の人が押して待っている移動は捨て、次の人の画面が出た瞬間に頼んだ置き換えは残る', async () => {
    const b = installBrowser('/0')
    const router = createAppRouter([{ path: '*', element: null }])
    await router.navigate('/a')
    // 次の人の画面の部品が、画面に出る直前（useLayoutEffect）に置き換えを頼む。
    function OnShow() {
      const { state } = useAuth()
      const id = state.status === 'authenticated' ? state.user.id : null
      useLayoutEffect(() => {
        if (id === jiro.id) {
          void router.navigate('/jiro', { replace: true })
        }
      }, [id])
      return null
    }
    me.user = taro
    render(<AuthProvider><Probe /><OnShow /></AuthProvider>)
    await waitFor(() => expect(auth?.state.status).toBe('authenticated'))
    // 止めた「戻る」を戻している途中で、前の人がリンクを押す。
    router.getBlocker('g', () => true)
    await new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => { router.deleteBlocker('g'); b.hold(); resolve() }, { once: true })
      window.history.back()
    })
    void router.navigate('/taro')
    me.user = jiro
    await act(async () => { await auth?.recheck() })
    expect(auth?.state.status === 'authenticated' && auth.state.user.id).toBe(2)
    b.release()
    await waitFor(() => expect(b.urls).toEqual(['/0', '/jiro']))
    expect(router.state.location.pathname).toBe('/jiro')
    router.dispose()
  })
})
