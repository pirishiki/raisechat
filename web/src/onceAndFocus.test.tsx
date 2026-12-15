import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { currentLocation, json } from './test/helpers.tsx'
import { jumpTo } from './test/LocationProbe.tsx'
import {
  begin,
  browserBack,
  channelNav,
  connect,
  lastAction,
  listLink,
  mustBackToList,
  openWsList,
  push,
  setupMobileSuite,
  settleFor,
  waitKind,
  wsItem,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'

// 「新しいタブで開く押し方は数えない」「保存の確かめで残ったら、また押せる」「アプリの外から来た /me の戻る」
// 「別のまとまりへ移っただけの行のフォーカス」「ログイン切れの印は、ログインの画面の『誰の戻り先か』がその人のときだけ」のテスト。
// 根拠は設計書だけ（作りのコードは読んでいない）：
//   ・機能定義書 2.4 U-01 / F-03「保存しないで離れるとき」「アプリの中の移動」/ F-11「押したものが消えるとき（キーボード・読み上げ）」の一覧の列の行（Q-301）
//   ・要件定義書 Q-299・Q-300・Q-301・Q-328
//   ・画面設計書 4.2、4.8 表 1 の「自分の設定（S-08）」「ワークスペースの設定（S-07）」の行、S-05「知らせの枠と、フォーカス」、S-08
//
// 場面の一覧：
//   1. U-01「新しいタブで開く押し方（Ctrl）は数えない」：Ctrl 付きで押す → 場所は変わらない → ふつうに押すと移る
//      a. スマホの幅の一覧の、会話の行
//      b. ワークスペースの設定（S-07）の「戻る」
//      c. 自分の設定（S-08）の「戻る」（アプリの中から来たとき）
//      d. スマホの幅のワークスペースの一覧の、ほかのワークスペースの行
//      e. 足した場面：Ctrl 付きを 2 回続けても、ふつうの 1 回が効く（数えないので、使い切らない）
//   2. F-03＋U-01「確かめで『残る』を押したら、また押せる」（残る → もう一度戻る → また確かめが出る → 移る）
//   3. U-01「前の画面が行き先の『戻る』（S-08）で、アプリの外から来たときは『/』に置き換える」
//   4. F-11・Q-301「開いている会話の行が、別のまとまりへ移っただけ」は、移った先の同じ行へ（PC の幅）
//      a. 入っていない公開チャンネルを開いて、ほかのタブで入った   b. 入っているのを開いて、ほかのタブで抜けた
//      c. 比べ：開いていない行が「ほかのチャンネル」から移ったときは、同じまとまりの次の行
//         （listRowFocus.test.tsx の「場面 3」の最後のテスト「「ほかのチャンネル」から入って、入っているほうへ移った … → 次の行」と同じなので、ここには書かない）
//   5. Q-299「印を使うのは、ログインが切れて移ってきた（URL の『誰の戻り先か』がその人）ときだけ」
//      a. 同じ人でログインし直す → 会話に戻り、「←」は履歴を 1 つ戻る   b. for の付かない /login?next=… から → 印なし。「←」は置き換え

setupMobileSuite()

// 場所が変わるのを待つ（すぐ見ない。機械の検査 rules.test.ts の Q-269）。
const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))

// Ctrl を押しながら押す（新しいタブで開く押し方）。
async function ctrlClick(s: Scene, el: HTMLElement): Promise<void> {
  await s.user.keyboard('{Control>}')
  await s.user.click(el)
  await s.user.keyboard('{/Control}')
}

const withProfile = (mw: MobileWorld) => {
  mw.w.overrides['GET /api/me/profile'] = () =>
    json(200, { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 })
}
const meHeading = () => screen.findByRole('heading', { name: '自分の設定' })
const settingsHeading = () => screen.findByRole('heading', { name: /開発チーム.*の設定/ })
const backLink = () => screen.findByRole('link', { name: '戻る' })

// =====================================================================
// 1. 新しいタブで開く押し方は数えない
// =====================================================================

describe('U-01：新しいタブで開く押し方（Ctrl）は数えない', () => {
  it('1a. スマホの幅の一覧の、会話の行：Ctrl 付きでは場所が変わらず、そのあとのふつうの押しで会話へ移る', async () => {
    const s = begin(['/w/3/c/7', '/w/3'], { index: 1 })
    await waitKind('list')
    await ctrlClick(s, listLink('random'))
    await settleFor(80)
    await loc('/w/3')
    await waitKind('list')
    await s.user.click(listLink('random'))
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })

  it('1b. ワークスペースの設定（S-07）の「戻る」：Ctrl 付きでは場所が変わらず、そのあとのふつうの押しで戻る', async () => {
    const s = begin(['/w/3', '/w/3/settings'], { index: 1, world: { owner: true } })
    await settingsHeading()
    await ctrlClick(s, await backLink())
    await settleFor(80)
    await loc('/w/3/settings')
    await s.user.click(await backLink())
    await loc('/w/3')
    await waitKind('list')
  })

  it('1b-2. S-07 の「戻る」：ふつうの押しで「置き換え」になる場面（直接開いた）でも、Ctrl 付きは数えない', async () => {
    const s = begin('/w/3/settings', { world: { owner: true } })
    await settingsHeading()
    await ctrlClick(s, await backLink())
    await settleFor(80)
    await loc('/w/3/settings')
    await s.user.click(await backLink())
    await loc('/w/3')
    expect(lastAction()).toBe('REPLACE')
  })

  it('1c. 自分の設定（S-08）の「戻る」（アプリの中から来た）：Ctrl 付きでは場所が変わらず、そのあとのふつうの押しで前の場所へ戻る', async () => {
    const s = begin(['/w/3/c/8', '/me'], { index: 1, prepare: withProfile })
    await meHeading()
    await ctrlClick(s, await backLink())
    await settleFor(80)
    await loc('/me')
    await s.user.click(await backLink())
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })

  it('1d. スマホの幅のワークスペースの一覧の、ほかのワークスペースの行：Ctrl 付きでは場所が変わらず、ふつうの押しで移る', async () => {
    const s = begin(['/w/3/c/7', '/w/3'], { index: 1 })
    await waitKind('list')
    await openWsList(s)
    await ctrlClick(s, wsItem(/^デザイン/) as HTMLElement)
    await settleFor(80)
    await loc('/w/3')
    // 一覧はまだ開いている（移っていない）ので、そのまま、ふつうに押す。
    await s.user.click(wsItem(/^デザイン/) as HTMLElement)
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/4/))
  })

  it('1e. 足した場面：Ctrl 付きを続けて 2 回押しても、数えないので、そのあとのふつうの 1 回は効く', async () => {
    const s = begin(['/w/3/c/8', '/me'], { index: 1, prepare: withProfile })
    await meHeading()
    const back = await backLink()
    await ctrlClick(s, back)
    await ctrlClick(s, back)
    await settleFor(80)
    await loc('/me')
    await s.user.click(back)
    await loc('/w/3/c/8')
  })
})

// =====================================================================
// 2. 確かめで「残る」を押したら、また押せる
// =====================================================================

describe('F-03＋U-01：保存していない変更の確かめで「残る」を押したら、移るのは取りやめ。また押せる', () => {
  it('2. 変える → 「戻る」→ 確かめ → 「残る」→ もう一度「戻る」→ また確かめ → 「移る」→ 前の場所', async () => {
    const s = begin(['/w/3/c/8', '/me'], { index: 1, prepare: withProfile })
    await meHeading()
    const input = await screen.findByLabelText(/^表示名/)
    await waitFor(() => expect(input).toHaveValue('山田 太郎'))
    await s.user.type(input, '追記')
    const CONFIRM = '保存していない変更があります。移ると消えます。'

    await s.user.click(await backLink())
    expect(await screen.findByText(CONFIRM)).toBeInTheDocument()
    await s.user.click(screen.getByRole('button', { name: '残る' }))
    await waitFor(() => expect(screen.queryByText(CONFIRM)).toBeNull())
    await loc('/me')
    expect(input).toHaveValue('山田 太郎追記')

    // もう一度押す：黙って何もしない、にならない。
    await s.user.click(await backLink())
    expect(await screen.findByText(CONFIRM)).toBeInTheDocument()
    await loc('/me')

    await s.user.click(screen.getByRole('button', { name: '移る' }))
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })
})

// =====================================================================
// 3. アプリの外から来た S-08 の「戻る」は「/」に置き換える
// =====================================================================

describe('U-01：S-08 の「戻る」は、アプリの外から来たとき「/」に置き換える', () => {
  it('3. /me を履歴の最初の 1 件として開く → 「戻る」→ 「/」（から一覧）へ。履歴に足さず置き換えた', async () => {
    const s = begin('/me', { prepare: withProfile })
    await meHeading()
    await s.user.click(await backLink())
    await waitFor(() => expect(currentLocation()).toMatch(/^\/(w\/3)?$/))
    await waitKind('list')
    // 「/」に着いたあと一覧の画面へ置き換わる動きもふくめて、最後の動きは REPLACE（足していない）。
    expect(lastAction()).toBe('REPLACE')
    // 履歴が足されていないので、ブラウザの「戻る」で /me に戻れない（履歴の外へ出る＝動かない）。
    await browserBack()
    await settleFor(80)
    expect(currentLocation()).not.toBe('/me')
  })
})

// =====================================================================
// 4. 開いている会話の行が、別のまとまりへ移っただけ（PC の幅）
// =====================================================================

describe('F-11・Q-301：開いている会話の行が別のまとまりへ移っただけなら、フォーカスは移った先の同じ行へ', () => {
  const hrefOf = (id: number) => `/w/3/c/${id}`
  // 「ほかのチャンネル」の行（リンク）と、それ以外の（入っている）チャンネルの行。
  function rowsOf(group: 'main' | 'other'): HTMLAnchorElement[] {
    const nav = channelNav()
    if (nav === null) {
      throw new Error('一覧（チャンネルの nav）が出ていない')
    }
    const otherList = within(nav).queryByRole('list', { name: 'ほかのチャンネル' })
    const others = otherList === null ? [] : (within(otherList).queryAllByRole('link') as HTMLAnchorElement[])
    const all = within(nav).queryAllByRole('link') as HTMLAnchorElement[]
    return group === 'other' ? others : all.filter((a) => !others.includes(a))
  }
  const rowOf = (group: 'main' | 'other', id: number) => rowsOf(group).find((a) => a.getAttribute('href') === hrefOf(id))
  const expectFocusOn = (group: 'main' | 'other', id: number) =>
    waitFor(() => {
      const row = rowOf(group, id)
      expect(row, `${group} に ${id} の行がない`).toBeDefined()
      expect(row).toHaveFocus()
    })

  // ほかのタブで、チャンネルに入った（joined = true）・抜けた（joined = false）。
  async function changeMembership(s: Scene, id: number, joined: boolean): Promise<void> {
    const ch = s.mw.w.channels.find((c) => c.id === id)
    if (ch === undefined) {
      throw new Error('そのチャンネルがない')
    }
    ch.joined = joined
    await connect()
    push({ type: 'channels', workspace_id: 3 })
  }

  it('4a. 入っていない公開チャンネル（lounge）を開いて行にフォーカス → ほかのタブで入った → 「チャンネル」のまとまりの同じ行へ。場所は変わらない', async () => {
    const s = begin('/w/3/c/10', { narrow: false })
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await waitFor(() => expect(rowOf('other', 10)).toBeDefined())
    act(() => rowOf('other', 10)?.focus())
    expect(rowOf('other', 10)).toHaveFocus()

    await changeMembership(s, 10, true)
    await waitFor(() => expect(rowOf('other', 10)).toBeUndefined())
    await waitFor(() => expect(rowOf('main', 10)).toBeDefined())
    await expectFocusOn('main', 10)
    await settleFor(100)
    await expectFocusOn('main', 10)
    await loc('/w/3/c/10')
  })

  it('4b. 入っている公開チャンネル（dev）を開いて行にフォーカス → ほかのタブで抜けた → 「ほかのチャンネル」の同じ行へ。場所は変わらない', async () => {
    const s = begin('/w/3/c/9', { narrow: false })
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await waitFor(() => expect(rowOf('main', 9)).toBeDefined())
    act(() => rowOf('main', 9)?.focus())
    expect(rowOf('main', 9)).toHaveFocus()

    await changeMembership(s, 9, false)
    await waitFor(() => expect(rowOf('main', 9)).toBeUndefined())
    await waitFor(() => expect(rowOf('other', 9)).toBeDefined())
    await expectFocusOn('other', 9)
    await settleFor(100)
    await expectFocusOn('other', 9)
    await loc('/w/3/c/9')
  })
})

// =====================================================================
// 5. ログイン切れの印は、ログインの画面の「誰の戻り先か」がその人のときだけ
// =====================================================================

describe('Q-299：印を使うのは、ログインが切れて移ってきたときだけ', () => {
  // 一覧から会話 8 を開いたところ（一覧から来た印つき）。履歴は [/w/3/c/7, /w/3, /w/3/c/8]。
  async function openRandomFromList(): Promise<Scene> {
    const s = begin(['/w/3/c/7', '/w/3'], { index: 1 })
    await waitKind('list')
    await s.user.click(listLink('random'))
    await loc('/w/3/c/8')
    await waitKind('conversation')
    return s
  }

  // ログインが切れる：ログインし直すまで 401 になり、一覧を読み直させる知らせでそれに気づかせる。
  async function expire(s: Scene): Promise<void> {
    await connect()
    s.mw.expireLogin()
    push({ type: 'channels', workspace_id: 3 })
    push({ type: 'members', workspace_id: 3 })
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
  }

  async function submitLogin(s: Scene): Promise<void> {
    await s.user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await s.user.type(screen.getByLabelText('パスワード'), 'password1234')
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
  }

  it('5a. 同じ人でログインし直す：会話に戻り、「一覧から来た」の印も戻るので、「←」は履歴を 1 つ戻る', async () => {
    const s = await openRandomFromList()
    await expire(s)
    await waitFor(() => expect(currentLocation()).toMatch(/for=/))
    await submitLogin(s)
    await loc('/w/3/c/8')
    await waitKind('conversation')
    await s.user.click(mustBackToList())
    await loc('/w/3')
    expect(lastAction()).toBe('POP')
  })

  it('5b. ログインの画面の URL を for の付かない /login?next=… に変えてログイン：会話に着くが古い印は付かない。「←」は置き換え', async () => {
    const s = await openRandomFromList()
    await expire(s)
    // 自分で開いたリンクから来たのと同じ：誰の戻り先かが付かない。
    act(() => {
      jumpTo('/login?next=/w/3/c/8', undefined, true)
    })
    await waitFor(() => expect(currentLocation()).toBe('/login?next=/w/3/c/8'))
    await submitLogin(s)
    await loc('/w/3/c/8')
    await waitKind('conversation')
    await s.user.click(mustBackToList())
    await loc('/w/3')
    expect(lastAction()).toBe('REPLACE')
  })
})
