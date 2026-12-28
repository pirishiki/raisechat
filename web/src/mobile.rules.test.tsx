import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, json, pending } from './test/helpers.tsx'
import { rowAct } from './test/rowAct.ts'
import { jumpTo } from './test/LocationProbe.tsx'
import { lastSocket } from './test/fakeWebSocket.ts'
import {
  backToConv,
  backToList,
  begin,
  browserBack,
  channelNav,
  connect,
  isPc,
  lastAction,
  listLink,
  makeMobileWorld,
  me,
  mk,
  mustBackToConv,
  mustBackToList,
  openDmDialog,
  openWsList,
  pickButton,
  push,
  pushTo,
  rail,
  renderMobile,
  setupMobileSuite,
  settleFor,
  switchButton,
  waitKind,
  wsItem,
  watch,
  type Scene,
} from './test/mobileWorld.tsx'
import { notice, uc, unreadLines, uws } from './test/unreadWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の決まりのテスト（組み合わせの表に入らないもの）。
// 根拠は、画面設計書の「4.1〜4.7」「4.9」と、S-05 の「いつもと違う状態」「スレッドの列の細かいところ」、S-06 の「スマホの幅」、
// 機能定義書の F-14（スマホの幅・押したものが消えるとき）と F-02（ログインしたあとの行き先）だけ。
// 表のマスは mobile.matrix.test.tsx。決まりごとに 1 本。

setupMobileSuite()

const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))
const NOTICE_8 = '#random は削除されました'

async function openFromList(s: Scene, name = 'random', id = 8) {
  await waitKind('list')
  await s.user.click(listLink(name))
  await loc(`/w/3/c/${id}`)
  await waitKind('conversation')
}

function expectAbove(first: HTMLElement, second: HTMLElement) {
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
}

// 「←」で一覧の画面へ戻り、一覧の行へフォーカスを置く（この節のテストは、フォーカスではなく、残るものを確かめる。フォーカスの行き先は組み合わせの表で確かめる）。
async function leaveToList(s: Scene, name = 'random') {
  await s.user.click(mustBackToList())
  await waitKind('list')
  act(() => listLink(name).focus())
}

// Tab を n 回押して、フォーカスが通った要素を順に返す。
async function tabbed(s: Scene, n = 40): Promise<Element[]> {
  const seen: Element[] = []
  for (let i = 0; i < n; i++) {
    await s.user.tab()
    if (document.activeElement !== null) {
      seen.push(document.activeElement)
    }
  }
  return seen
}

// =====================================================================
// 4.1 どの画面を出すか
// =====================================================================

describe('4.1 どの画面を出すか', () => {
  it('/w/:id では、最後に開いていた会話へ移さず、一覧の画面を出す', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    await settleFor(80)
    await loc('/w/3')
    expect(s.vp.narrow).toBe(true)
  })

  it('一覧の画面を開いても、「最後に開いていた会話」の覚え書きは変えない', async () => {
    begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    // ブラウザ（同じ localStorage・sessionStorage）を PC の幅で開き直す。
    cleanup()
    const next = begin('/w/3', { narrow: false })
    expect(next.vp.narrow).toBe(false)
    await loc('/w/3/c/8')
  })

  it('会話を開いたときは、今までどおり覚える（PC の幅で開いたときに使う）', async () => {
    const s = begin('/w/3')
    await openFromList(s, 'dev', 9)
    cleanup()
    begin('/w/3', { narrow: false })
    await loc('/w/3/c/9')
  })

  it('「/」は、ワークスペースの一覧の画面に着く', async () => {
    begin('/')
    await loc('/w/3')
    await waitKind('list')
  })

  it('ログインのあとは、ワークスペースの一覧の画面に着く（F-02「ログインしたあとの行き先」）', async () => {
    const s = begin('/login', { world: { loggedIn: false } })
    await s.user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await s.user.type(screen.getByLabelText('パスワード'), 'password1234')
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await loc('/w/3')
    await waitKind('list')
  })

  it('設定の画面（S-07）の「戻る」は、ワークスペースの一覧の画面に着く', async () => {
    const s = begin('/w/3/settings', { world: { owner: true } })
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3')
    await waitKind('list')
  })

  it('退出の画面の「〇〇へ移る」は、そのワークスペースの一覧の画面に着く', async () => {
    const s = begin('/w/3/c/7', { prepare: (mw) => mw.kick(3) })
    await waitKind('exit')
    await s.user.click(await screen.findByRole('link', { name: '「デザイン」へ移る' }))
    await loc('/w/4')
    await waitKind('list')
  })

  it('読み込み中のワークスペースは、一覧の場所に「読み込んでいます…」を出す', async () => {
    const hold = pending()
    begin('/w/3', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = hold.handler
      },
    })
    await screen.findByRole('button', { name: 'ワークスペースを選ぶ' })
    expect(await screen.findByText('読み込んでいます…')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
    hold.resolve(makeMobileWorld().detail3())
  })

  it('今出ていない画面の中身には、Tab で入れない（会話の画面から、一覧の列に入れない）', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    const lists = screen.queryAllByRole('navigation', { name: 'チャンネル', hidden: true })
    const seen = await tabbed(s)
    for (const el of seen) {
      for (const nav of lists) {
        expect(nav.contains(el)).toBe(false)
      }
    }
  })

  it('今出ていない画面の中身には、Tab で入れない（一覧の画面から、会話の入力欄に入れない）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    const boxes = screen.queryAllByRole('textbox', { name: 'メッセージ', hidden: true })
    const seen = await tabbed(s)
    for (const el of seen) {
      for (const box of boxes) {
        expect(box === el).toBe(false)
      }
    }
  })

  it('今出ていない画面の中身には、Tab で入れない（スレッドの画面から、会話の列に入れない）', async () => {
    const s = begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    const boxes = screen.queryAllByRole('textbox', { name: 'メッセージ', hidden: true })
    const seen = await tabbed(s)
    for (const el of seen) {
      for (const box of boxes) {
        expect(box === el).toBe(false)
      }
    }
  })

  it('一覧の画面にいる間は、どの会話も既読にしない（会話の画面では既読にする）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await settleFor(150)
    expect(s.mw.w.reads(7)).toEqual([])
    expect(s.mw.w.reads(8)).toEqual([])
    // 比べるために、会話の画面では既読を送る。
    await s.user.click(listLink('general'))
    await waitFor(() => expect(s.mw.w.reads(7)).toEqual([5]))
  })
})

// =====================================================================
// 4.2 「←」と、ブラウザの「戻る」
// =====================================================================

describe('4.2 「←」と、ブラウザの「戻る」', () => {
  it('「←」を続けて 2 回押しても、戻るのは 1 回だけ（アプリの外へ出ない）', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    await s.user.click(listLink('general'))
    await loc('/w/3/c/7')
    await waitKind('conversation')
    const back = mustBackToList()
    act(() => {
      fireEvent.click(back)
      fireEvent.click(back)
    })
    await loc('/w/3')
    await settleFor(100)
    await loc('/w/3')
    await waitKind('list')
  })

  it('一覧の行（会話）を続けて 2 回押しても、履歴に積むのは 1 つだけ（「←」で同じ会話に戻らない）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    const link = listLink('random')
    act(() => {
      fireEvent.click(link)
      fireEvent.click(link)
    })
    await loc('/w/3/c/8')
    await waitKind('conversation')
    await s.user.click(mustBackToList())
    await loc('/w/3')
    await waitKind('list')
  })

  it('「DM を始める」の窓から DM を開いたときは、「←」は今の場所を一覧の画面に置き換える', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    const dialog = await openDmDialog(s)
    await s.user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))
    await loc('/w/3/c/20')
    await waitKind('conversation')
    await s.user.click(mustBackToList())
    await loc('/w/3')
    expect(lastAction()).toBe('REPLACE')
  })

  it('検索の結果を押して移った会話では、「←」は今の場所を一覧の画面に置き換える', async () => {
    const s = begin('/w/3/search?q=会議')
    await waitKind('search')
    const card = await waitFor(() => {
      const li = [...document.querySelectorAll('li')].reverse().find((el) => (el.textContent ?? '').includes('会議の件') && el.querySelector('a') !== null)
      if (li === undefined) {
        throw new Error('検索の結果の札がない')
      }
      return li
    })
    await s.user.click(card.querySelector('a') as HTMLElement)
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/8/))
    await waitKind('conversation')
    await s.user.click(mustBackToList())
    await loc('/w/3')
    expect(lastAction()).toBe('REPLACE')
  })

  it('「←」の横に、ほかの会話の「DM の未読＋メンションの数」を出す。読み上げの名前は「一覧へ戻る（DM の未読とメンション 〇〇 件）」', async () => {
    watch.focus = false
    const s = begin('/w/3/c/8', { world: { unread: [uws(3, uc('dm', 21, 3))] } })
    await waitKind('conversation')
    await waitFor(() => expect(mustBackToList()).toHaveAccessibleName('一覧へ戻る（DM の未読とメンション 3 件）'))
    expect(mustBackToList().textContent).toContain('3')
    expect(s.mw.w.unreadCalls()).toBeGreaterThan(0)
  })

  it('「←」の横の数は、100 以上のとき「99+」', async () => {
    watch.focus = false
    begin('/w/3/c/8', { world: { unread: [uws(3, uc('dm', 21, 100))] } })
    await waitKind('conversation')
    await waitFor(() => expect(mustBackToList().textContent).toContain('99+'))
  })

  it('「←」の横の数は、0 のときは出さない（名前は「一覧へ戻る」だけ）', async () => {
    watch.focus = false
    const s = begin('/w/3/c/8', { world: { unread: [] } })
    await waitKind('conversation')
    await waitFor(() => expect(s.mw.w.unreadCalls()).toBeGreaterThan(0))
    await settleFor(60)
    expect(mustBackToList()).toHaveAccessibleName('一覧へ戻る')
    expect(mustBackToList().textContent).not.toMatch(/\d/)
  })

  it('「←」の横の数は、未読をまだ読めていないときは出さない（0 と見せない）', async () => {
    watch.focus = false
    const hold = pending()
    begin('/w/3/c/8', {
      prepare: (mw) => {
        mw.w.unreadHandler = hold.handler
      },
    })
    await waitKind('conversation')
    await settleFor(80)
    expect(mustBackToList()).toHaveAccessibleName('一覧へ戻る')
    expect(mustBackToList().textContent).not.toMatch(/\d/)
    hold.resolve(json(200, { workspaces: [] }))
  })

  it('「←」の横の数は、未読を読めなかったときは出さない（0 と見せない）', async () => {
    watch.focus = false
    const s = begin('/w/3/c/8', {
      prepare: (mw) => {
        mw.w.unreadHandler = () => json(500, { code: 'internal', message: 'x' })
      },
    })
    await waitKind('conversation')
    await waitFor(() => expect(s.mw.w.unreadCalls()).toBeGreaterThan(0))
    await settleFor(60)
    expect(mustBackToList()).toHaveAccessibleName('一覧へ戻る')
    expect(mustBackToList().textContent).not.toMatch(/\d/)
  })

  it('「←」の横の数は、今開いている会話の分を数えない（ほかの会話だけ）', async () => {
    watch.focus = false
    begin('/w/3/c/20', { world: { unread: [uws(3, uc('dm', 20, 4), uc('dm', 21, 2))] } })
    await waitKind('conversation')
    await waitFor(() => expect(mustBackToList()).toHaveAccessibleName('一覧へ戻る（DM の未読とメンション 2 件）'))
  })

  it('一覧 → 会話：フォーカスは会話の名前（PC の幅で会話を開いたときと同じ）', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toHaveFocus())
  })

  it('「DM を始める」の窓から開いた DM は、フォーカスが入力欄（今までどおり）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    const dialog = await openDmDialog(s)
    await s.user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))
    await loc('/w/3/c/20')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })
})

// =====================================================================
// 4.3 ワークスペースの切り替え
// =====================================================================

describe('4.3 ワークスペースの切り替え', () => {
  it('一覧の上のワークスペースの名前は、見出しの中に置いたボタンで、名前の右に「▾」がある', async () => {
    begin('/w/3')
    await waitKind('list')
    const button = await screen.findByRole('button', { name: /^開発チーム（ワークスペースを切り替える）/ })
    expect(button.closest('h1, h2, [role="heading"]')).not.toBeNull()
    expect(button.textContent).toContain('▾')
  })

  it('ほかのワークスペースに未読があれば、ボタンの右に点か数字を出し、読み上げにも足す（DM の未読・メンションの合計）', async () => {
    begin('/w/3', { world: { unread: [uws(4, uc('dm', 31, 5))] } })
    await waitKind('list')
    const button = await screen.findByRole('button', { name: /（ワークスペースを切り替える）/ })
    await waitFor(() => expect(button.textContent).toContain('5'))
    await waitFor(() => expect(button.getAttribute('aria-label') ?? button.textContent ?? '').toMatch(/5 件/))
  })

  it('ほかのワークスペースに未読だけがあるときは、読み上げに「未読あり」を足す', async () => {
    begin('/w/3', { world: { unread: [uws(4, uc('channel', 30, 2))] } })
    await waitKind('list')
    await waitFor(() => expect(screen.getByRole('button', { name: /（ワークスペースを切り替える）/ }).getAttribute('aria-label') ?? '').toMatch(/未読/))
  })

  it('押すと、入っているワークスペースの一覧と、一番下に「ワークスペースを作る」。今のワークスペースは「開いている」の印（aria-current）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    const now = wsItem(/^開発チーム/)
    const other = wsItem(/^デザイン/)
    expect(now).not.toBeNull()
    expect(other).not.toBeNull()
    expect(now?.getAttribute('aria-current') ?? null).not.toBeNull()
    expect(other?.getAttribute('aria-current') ?? null).toBeNull()
    expectAbove(other as HTMLElement, wsItem('ワークスペースを作る') as HTMLElement)
  })

  it('今のワークスペースを選んだときは、閉じるだけ（移らない）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    await s.user.click(wsItem(/^開発チーム/) as HTMLElement)
    await waitFor(() => expect(wsItem('ワークスペースを作る')).toBeNull())
    await loc('/w/3')
    await waitKind('list')
  })

  it('ワークスペースを続けて 2 回押しても、移るのは 1 回（履歴に積むのは 1 つ）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    const item = wsItem(/^デザイン/) as HTMLElement
    act(() => {
      fireEvent.click(item)
      fireEvent.click(item)
    })
    await loc('/w/4')
    await waitKind('list')
    await browserBack()
    await loc('/w/3')
  })

  it('Esc で閉じ、フォーカスは名前のボタンへ戻す', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(wsItem('ワークスペースを作る')).toBeNull())
    await waitFor(() => expect(switchButton()).toHaveFocus())
  })

  it('名前のボタンをもう一度押すと閉じ、フォーカスは名前のボタンに残る', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    await s.user.click(switchButton() as HTMLElement)
    await waitFor(() => expect(wsItem('ワークスペースを作る')).toBeNull())
    await waitFor(() => expect(switchButton()).toHaveFocus())
  })

  it('外を押すと閉じる', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    await s.user.click(document.body)
    await waitFor(() => expect(wsItem('ワークスペースを作る')).toBeNull())
  })

  it('Tab で一覧の外へ出ると閉じる', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    act(() => (wsItem('ワークスペースを作る') as HTMLElement).focus())
    await s.user.tab()
    await waitFor(() => expect(wsItem('ワークスペースを作る')).toBeNull())
  })

  // 同じ一覧の画面のまま移った（同じワークスペースへの通知・戻る）。一覧の画面は作り直されないので、部品が自分で閉じる（U-05 ④）。
  it('開いたまま、同じ一覧の画面のまま移った（通知）ら閉じ、一覧の中にあったフォーカスは名前のボタンへ（Q-335）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    act(() => (wsItem('ワークスペースを作る') as HTMLElement).focus())
    await pushTo('/w/3')
    await waitFor(() => expect(wsItem('ワークスペースを作る')).toBeNull())
    expect(switchButton()).toHaveFocus()
    expect(switchButton()).toHaveAttribute('aria-expanded', 'false')
  })

  it('開いたまま、同じ一覧の画面のまま「戻る」で移ったら閉じる（フォーカスが名前のボタンにあれば、そのまま）', async () => {
    const s = begin(['/w/3', '/w/3'], { index: 1 })
    await waitKind('list')
    await openWsList(s)
    act(() => (switchButton() as HTMLElement).focus())
    await browserBack()
    await waitFor(() => expect(wsItem('ワークスペースを作る')).toBeNull())
    expect(switchButton()).toHaveFocus()
  })

  // 履歴を置きかえるだけの移り方（幅が変わって URL を直す・印を付け直す、など）は、人が移ったのではないので閉じない（useCloseOnMove）。
  it('開いたまま、履歴を置きかえるだけの移り方（REPLACE）が起きても、閉じない', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    act(() => (wsItem('ワークスペースを作る') as HTMLElement).focus())
    await act(async () => {
      jumpTo('/w/3', undefined, true)
    })
    await settleFor()
    expect(wsItem('ワークスペースを作る')).not.toBeNull()
    expect(wsItem('ワークスペースを作る')).toHaveFocus()
  })

  it('ほかのワークスペースを選んだら、閉じて移る。フォーカスは body に落ちない（Q-335）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    await s.user.click(wsItem(/^デザイン/) as HTMLElement)
    await loc('/w/4')
    await waitKind('list')
    expect(wsItem('ワークスペースを作る')).toBeNull()
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    expect(document.activeElement?.isConnected).toBe(true)
  })

  it('開いている間に、ワークスペースの一覧が変わった（ほかのタブで入った）ら、その場で直す', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    await openWsList(s)
    s.mw.w.workspaces = [...s.mw.w.workspaces, { id: 5, name: '営業', is_owner: false }]
    push({ type: 'members', workspace_id: 5 })
    await waitFor(() => expect(wsItem(/^営業/)).not.toBeNull())
  })

  it('開いている間に、未読が変わったら、その場で直す', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    await openWsList(s)
    s.mw.w.unread = [uws(4, uc('dm', 31, 5))]
    push(notice(1, 30, 4))
    await waitFor(() => expect(wsItem(/^デザイン/)?.textContent ?? '').toContain('5'))
  })

  it('フォーカスのあった行が消えたら、フォーカスは名前のボタンへ', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    await openWsList(s)
    act(() => (wsItem(/^デザイン/) as HTMLElement).focus())
    s.mw.w.workspaces = s.mw.w.workspaces.filter((x) => x.id !== 4)
    push({ type: 'members', workspace_id: 4 })
    await waitFor(() => expect(wsItem(/^デザイン/)).toBeNull())
    await waitFor(() => expect(switchButton()).toHaveFocus())
  })

  it('ワークスペースの一覧を読み込めなかったときは、一覧の中に理由と「もう一度試す」を出す', async () => {
    // 最初から一覧を読めなかった（読めたあとの読み直しの失敗では、前に読めた一覧を消さないので、一覧が出たまま。ワークスペースの列と同じ）。
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces'] = () => json(500, { code: 'internal', message: 'x' })
      },
    })
    await waitKind('list')
    await openWsList(s)
    expect(await screen.findByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
  })

  it('会話の場所でワークスペースを読めず「もう一度試す」で読めたら、フォーカスは会話の名前（隠れた一覧の列の名前ではない）', async () => {
    const s = begin('/w/3/c/8', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = () => json(500, { code: 'internal', message: 'x' })
      },
    })
    const retryButton = await screen.findByRole('button', { name: 'もう一度試す' })
    delete s.mw.w.overrides['GET /api/workspaces/3']
    await s.user.click(retryButton)
    await waitKind('conversation')
    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toHaveFocus())
  })

  it('ワークスペースの一覧で、読めないワークスペースを選んだら、フォーカスは「もう一度試す」（「ワークスペースを選ぶ」ではない）', async () => {
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/4'] = () => json(500, { code: 'internal', message: 'x' })
      },
    })
    await waitKind('list')
    await openWsList(s)
    await s.user.click(await waitFor(() => wsItem(/^デザイン/) ?? Promise.reject(new Error('一覧にデザインがない'))))
    await loc('/w/4')
    await waitFor(() => expect(screen.getByRole('button', { name: 'もう一度試す' })).toHaveFocus())
  })

  it('名前を出せない画面では、上に「ワークスペースを選ぶ」ボタンを置き、押すと同じ一覧を出す', async () => {
    const s = begin('/w/3/c/7', { prepare: (mw) => mw.kick(3) })
    await waitKind('exit')
    await s.user.click(pickButton() as HTMLElement)
    await waitFor(() => expect(wsItem('ワークスペースを作る')).not.toBeNull())
    expect(wsItem(/^デザイン/)).not.toBeNull()
  })
})

// =====================================================================
// 4.4 知らせの枠
// =====================================================================

describe('4.4 知らせの枠', () => {
  it('知らせの枠は、一覧の画面の一番上（ワークスペースの名前より前）に出す', async () => {
    const s = begin('/w/3/c/8')
    await s.user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '書きかけ')
    await s.user.click(mustBackToList())
    await waitKind('list')
    await connect()
    s.mw.deleteChannelAndNotify(8)
    const found = await screen.findByText(NOTICE_8)
    expectAbove(found, screen.getByRole('button', { name: /（ワークスペースを切り替える）/ }))
  })

  it('知らせの枠は、スレッドの画面の一番上にも出す（開いていないチャンネルが消されて、書きかけが残っているとき）', async () => {
    const s = begin('/w/3/c/8')
    await s.user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '書きかけ')
    await pushTo('/w/3/c/9?thread=2')
    await waitKind('thread')
    await connect()
    s.mw.deleteChannelAndNotify(8)
    const found = await screen.findByText(NOTICE_8)
    expectAbove(found, screen.getByRole('heading', { name: 'スレッド' }))
    await loc('/w/3/c/9?thread=2')
  })

  it('スレッドの画面でも、開いていたチャンネルが消えたら、知らせの文へフォーカスを移す', async () => {
    const s = begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    await connect()
    s.mw.deleteChannelAndNotify(8)
    // 移る先（全員のチャンネル）に着いてから確かめる（着く前は、スレッドの画面の上の枠にフォーカスがある）。
    await loc('/w/3/c/7')
    await waitFor(() => expect(screen.getByText(NOTICE_8)).toHaveFocus())
  })

  it('退出になったら、どの画面でも退出の画面にし、フォーカスはその見出しへ', async () => {
    const s = begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
    await waitFor(() => expect(screen.getByRole('heading', { name: /退出になりました/ })).toHaveFocus())
  })

  it('PC の幅では、知らせの枠は今までどおり、会話の列の上だけ（一覧の列より後ろ）', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await screen.findByRole('textbox', { name: 'メッセージ' })
    await connect()
    s.mw.deleteChannelAndNotify(8)
    const found = await screen.findByText(NOTICE_8)
    expectAbove(channelNav() as HTMLElement, found)
  })

  const places: [string, string, () => HTMLElement][] = [
    ['一覧の画面', '/w/3', () => channelNav() as HTMLElement],
    ['会話の画面', '/w/3/c/8', () => screen.getByRole('textbox', { name: 'メッセージ' })],
    ['スレッドの画面', '/w/3/c/8?thread=2', () => screen.getByRole('heading', { name: 'スレッド' })],
    ['検索の結果の画面', '/w/3/search?q=会議', () => screen.getByRole('heading', { name: '検索の結果' })],
  ]
  it.each(places)('「接続が切れています」の帯は、%s でも上に出す', async (_name, path, main) => {
    begin(path)
    await waitFor(() => expect(main()).toBeInTheDocument())
    await connect()
    act(() => lastSocket().serverClose(1006))
    const banner = await screen.findByText(/接続が切れています/)
    expectAbove(banner, main())
  })
})

// =====================================================================
// 4.5 画面を行き来しても消えないもの
// =====================================================================

describe('4.5 画面を行き来しても消えないもの', () => {
  it('書きかけは、「←」で一覧に戻っても残り、会話に戻ると出る', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await s.user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '書きかけ')
    await leaveToList(s)
    await s.user.click(listLink('random'))
    await waitKind('conversation')
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toHaveValue('書きかけ')
  })

  it('送っている途中の文は、「←」で一覧に戻っても残り、会話に戻ると「送信中のメッセージ」が出る。返事が来たら普通のメッセージになる', async () => {
    const hold = pending()
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.sendHandler = hold.handler
      },
    })
    await openFromList(s)
    await s.user.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'おくる文')
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('listitem', { name: '送信中のメッセージ' })
    await leaveToList(s)
    await s.user.click(listLink('random'))
    await waitKind('conversation')
    expect(await screen.findByRole('listitem', { name: '送信中のメッセージ' })).toBeInTheDocument()
    hold.resolve(json(201, { message: { ...mk(5, me), body: 'おくる文' } }))
    await waitFor(() => expect(screen.queryByRole('listitem', { name: '送信中のメッセージ' })).toBeNull())
    expect(screen.getByText('おくる文')).toBeInTheDocument()
  })

  it('送れなかった文は、「←」で一覧に戻っても残り、会話に戻ると「送れなかったメッセージ」が出る', async () => {
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.sendHandler = () => json(500, { code: 'internal', message: 'x' })
      },
    })
    await openFromList(s)
    await s.user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '失敗する文')
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    await leaveToList(s)
    await s.user.click(listLink('random'))
    await waitKind('conversation')
    expect(await screen.findByRole('listitem', { name: '送れなかったメッセージ' })).toBeInTheDocument()
  })

  it('編集中の文は、「←」で一覧に戻っても残り、会話に戻ると出る', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    const text = await screen.findByText('自分の本文')
    const row = (text.closest('li') ?? text.parentElement) as HTMLElement
    await s.user.hover(row)
    act(() => row.focus())
    await s.user.click(await rowAct(s.user, row, '編集'))
    const box = await screen.findByRole('textbox', { name: 'メッセージを編集' })
    await s.user.type(box, '直した')
    await leaveToList(s)
    await s.user.click(listLink('random'))
    await waitKind('conversation')
    expect((await screen.findByRole('textbox', { name: 'メッセージを編集' })) as HTMLInputElement).toHaveValue('自分の本文直した')
  })

  it('「ここから未読」の線は、「←」で一覧に戻って会話に戻っても、同じ場所に出る', async () => {
    watch.focus = false
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.w.readSeq[8] = 1
      },
    })
    await openFromList(s)
    await waitFor(() => expect(unreadLines()).toHaveLength(1))
    expectAbove(unreadLines()[0] as HTMLElement, screen.getByText('本文2'))
    await leaveToList(s)
    await s.user.click(listLink('random'))
    await waitKind('conversation')
    await waitFor(() => expect(unreadLines()).toHaveLength(1))
    expectAbove(unreadLines()[0] as HTMLElement, screen.getByText('本文2'))
  })

  it('会話を読み込んでいる途中で「←」を押したあと、返事が遅れて届いても、既読にしない・フォーカスを動かさない', async () => {
    let release: () => void = () => {}
    const s = begin('/w/3', {
      prepare: (mw) => {
        release = mw.holdMessages(8).release
      },
    })
    await waitKind('list')
    await s.user.click(listLink('random'))
    await loc('/w/3/c/8')
    await s.user.click(await waitFor(() => mustBackToList()))
    await loc('/w/3')
    await waitKind('list')
    const row = listLink('random')
    act(() => row.focus())
    release()
    await settleFor(150)
    expect(s.mw.w.reads(8)).toEqual([])
    expect(listLink('random')).toHaveFocus()
    await waitKind('list')
  })

  it('スレッドを読み込んでいる途中で「←」を押したあと、返事が遅れて届いても、既読にしない・フォーカスを動かさない', async () => {
    let open: () => void = () => {}
    const wait = new Promise<void>((resolve) => {
      open = resolve
    })
    const s = begin('/w/3/c/8', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/8/messages/2/replies'] = async () => {
          await wait
          const t = mw.w.thread
          return json(200, { parent: t?.parent, messages: t?.replies ?? [], has_older: false, has_newer: false, last_change: 0, last_seq: 99 })
        }
      },
    })
    await waitKind('conversation')
    const opener = await screen.findByRole('button', { name: /^返信 2 件/ })
    await s.user.click(opener)
    await waitKind('thread')
    await s.user.click(mustBackToConv())
    await waitKind('conversation')
    const reads = s.mw.w.reads(8).length
    open()
    await settleFor(150)
    expect(s.mw.w.reads(8)).toHaveLength(reads)
    expect(screen.queryByRole('textbox', { name: '返信' })).toBeNull()
    expect(await screen.findByRole('button', { name: /^返信 2 件/ })).toHaveFocus()
  })

  it('ワークスペースを切り替えた直後に、前のワークスペースの返事が遅れて届いても、前のワークスペースの一覧を出さない', async () => {
    const wait = pending()
    let calls = 0
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = async () => {
          calls += 1
          if (calls === 1) {
            return mw.detail3()
          }
          return wait.handler(undefined)
        }
      },
    })
    await waitKind('list')
    await connect()
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2))
    await openWsList(s)
    await s.user.click(wsItem(/^デザイン/) as HTMLElement)
    await loc('/w/4')
    await waitKind('list')
    wait.resolve(s.mw.detail3())
    await settleFor(120)
    expect(within(channelNav() as HTMLElement).queryByRole('link', { name: /random/ })).toBeNull()
    await loc('/w/4')
  })
})

// =====================================================================
// 入力欄・スレッドの「←」・PC の幅では何も変わらない
// =====================================================================

describe('Q-296 場所が同じまま画面の形が変わり、置き場の違う同じ部品が作り直されるとき', () => {
  // 根拠：要件定義書 Q-296（フォーカスが消えたら、新しい同じ部品へ移す）と、画面設計書 4.1・4.3。
  const DM_PARTNER = { id: 22, login_id: 'saburo', display_name: '三郎', active: true }

  it('読み込み中に「ワークスペースを選ぶ」にフォーカスがあるまま読めた（一覧の画面）：一覧の列の名前のボタンへ', async () => {
    const hold = pending()
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = hold.handler
      },
    })
    const pick = await screen.findByRole('button', { name: 'ワークスペースを選ぶ' })
    act(() => pick.focus())
    hold.resolve(s.mw.detail3())
    await waitKind('list')
    await waitFor(() => expect(switchButton()).toHaveFocus())
  })

  it('読み込み中に「ワークスペースを選ぶ」で一覧を開いたまま読めた：名前のボタンへ（一覧は閉じる）', async () => {
    const hold = pending()
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = hold.handler
      },
    })
    await s.user.click(await screen.findByRole('button', { name: 'ワークスペースを選ぶ' }))
    expect(pickButton()).toHaveAttribute('aria-expanded', 'true')
    hold.resolve(s.mw.detail3())
    await waitKind('list')
    await waitFor(() => expect(switchButton()).toHaveFocus())
    expect(switchButton()).toHaveAttribute('aria-expanded', 'false')
  })

  it('会話の場所で読み込み中に「ワークスペースを選ぶ」にフォーカスがあるまま読めた：名前のボタンは隠れているので、会話の名前へ', async () => {
    const hold = pending()
    const s = begin('/w/3/c/8', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = hold.handler
      },
    })
    const pick = await screen.findByRole('button', { name: 'ワークスペースを選ぶ' })
    act(() => pick.focus())
    hold.resolve(s.mw.detail3())
    await waitKind('conversation')
    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toHaveFocus())
  })

  it('確かめの途中の「←」にフォーカスがあるまま、読める DM と分かった（Q-127）：DM の見出しの「←」へ', async () => {
    const hold = pending()
    const s = begin('/w/3/c/100', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/100/messages'] = hold.handler
      },
    })
    // 確かめの途中の画面（「←」だけの行と「読み込んでいます…」）が出るまで待つ。
    const before = await waitFor(() => mustBackToList())
    act(() => before.focus())
    const page = (await s.mw.w.openPage(100).json()) as Record<string, unknown>
    hold.resolve(json(200, { ...page, dm_partner: DM_PARTNER }))
    await screen.findByRole('heading', { name: /三郎/ })
    await waitFor(() => expect(mustBackToList()).toHaveFocus())
    expect(before.isConnected).toBe(false)
  })

  it('「←」から人が自分で離れた（何もない所を押した）あとに作り直されても、フォーカスを奪わない', async () => {
    const hold = pending()
    const s = begin('/w/3/c/100', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/100/messages'] = hold.handler
      },
    })
    const before = await waitFor(() => mustBackToList())
    act(() => before.focus())
    act(() => before.blur())
    // 覚えを消すのは、今の処理が終わったあと（queueMicrotask）。
    await act(async () => {
      await Promise.resolve()
    })
    const page = (await s.mw.w.openPage(100).json()) as Record<string, unknown>
    hold.resolve(json(200, { ...page, dm_partner: DM_PARTNER }))
    await screen.findByRole('heading', { name: /三郎/ })
    await settleFor(80)
    expect(mustBackToList()).not.toHaveFocus()
  })

  it('形の崩れた検索の URL へ移って置き換えられても、一覧の検索の欄に打ちかけた文字は消えない（PC の幅）', async () => {
    const s = begin('/w/3/c/7', { narrow: false })
    await waitKind('pc')
    const entry = await screen.findByRole('textbox', { name: 'メッセージを探す' })
    await s.user.type(entry, 'うちかけ')
    // メッセージの中のリンクなどから、同じ名前の q が 2 つある URL を開いた（S-06：外して置き換える）。
    await pushTo('/w/3/search?q=a&q=b&user=abc')
    await loc('/w/3/search')
    expect(screen.getByRole('textbox', { name: 'メッセージを探す' })).toBe(entry)
    expect(entry).toHaveValue('うちかけ')
  })
})

describe('入力欄とスレッドの画面（スマホの幅）', () => {
  it('スマホの幅では Enter は改行にし、送信は「送信」ボタンだけ', async () => {
    const s = begin('/w/3/c/8')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await s.user.type(box, 'あ{Enter}い')
    expect(s.mw.sent).toHaveLength(0)
    expect(box).toHaveValue('あ\nい')
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(s.mw.sent).toEqual([{ conv: 8, body: 'あ\nい' }]))
  })

  it('スレッドの画面は、「閉じる」の代わりに「←」（会話へ戻る）を出す', async () => {
    begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    expect(backToConv()).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'スレッドを閉じる' })).toBeNull()
  })
})

describe('PC の幅（768px 以上）では何も変わらない', () => {
  it('PC の幅には、「←」も名前のボタンもなく、ワークスペースの列・一覧の列・会話の列が並ぶ', async () => {
    begin('/w/3/c/8', { narrow: false })
    await screen.findByRole('textbox', { name: 'メッセージ' })
    expect(isPc()).toBe(true)
    expect(rail()).not.toBeNull()
    expect(channelNav()).not.toBeNull()
    expect(backToList()).toBeNull()
    expect(backToConv()).toBeNull()
    expect(switchButton()).toBeNull()
  })

  it('PC の幅のスレッドは、会話の列の右に並び、「スレッドを閉じる」で閉じる（「←」は出ない）', async () => {
    const s = begin('/w/3/c/8?thread=2', { narrow: false })
    await screen.findByRole('heading', { name: 'スレッド' })
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(backToConv()).toBeNull()
    await s.user.click(screen.getByRole('button', { name: 'スレッドを閉じる' }))
    await loc('/w/3/c/8')
  })

  it('PC の幅では、Enter で送信する', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await s.user.type(box, 'あ{Enter}')
    await waitFor(() => expect(s.mw.sent).toEqual([{ conv: 8, body: 'あ' }]))
  })

  it('幅を調べる仕組み（matchMedia）がないブラウザは、PC の形で出す', async () => {
    vi.stubGlobal('matchMedia', undefined)
    makeMobileWorld()
    renderMobile('/w/3')
    await loc('/w/3/c/7')
    await waitFor(() => expect(isPc()).toBe(true))
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
  })
})

// =====================================================================
// 4.9 見た目の決まりとの関わり（機械の検査に入っているか）
// =====================================================================

const codeSources = import.meta.glob<string>(['./**/*.tsx', './**/*.ts', '!./**/*.test.ts', '!./**/*.test.tsx', '!./test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
})
const designDocs = import.meta.glob<string>(['../../docs/features.md', '../../docs/screen-design.md', '../../docs/requirements.md'], {
  query: '?raw',
  import: 'default',
  eager: true,
})
const focusScenesSource = import.meta.glob<string>(['./test/focusScenes.test.tsx'], { query: '?raw', import: 'default', eager: true })

describe('4.9 見た目の決まりとの関わり', () => {
  const sentences = ['一覧へ戻る', '会話へ戻る', 'ワークスペースを切り替える', 'ワークスペースを選ぶ', 'ワークスペースを作る']

  it('足した文（「一覧へ戻る」「会話へ戻る」「〇〇（ワークスペースを切り替える）」「ワークスペースを選ぶ」など）は、画面のコードにあり、設計書にもある（画面に出す文の機械の検査に入る）', () => {
    const code = Object.values(codeSources).join('\n')
    const docs = Object.values(designDocs).join('\n')
    expect(Object.keys(designDocs)).toHaveLength(3)
    for (const text of sentences) {
      expect(code, `画面のコードに「${text}」がない`).toContain(text)
      expect(docs, `設計書に「${text}」がない`).toContain(text)
    }
  })

  it('押すと消えるもの（「←」・一覧の行・ワークスペースの一覧の行）は、フォーカスの行き先の表（focusScenes.test.tsx）に入っている', () => {
    const table = Object.values(focusScenesSource).join('\n')
    expect(table.length).toBeGreaterThan(0)
    expect(table, '「←」の行がない').toContain('「←」')
    expect(table, '一覧の行の行がない').toMatch(/一覧の行/)
    expect(table, 'ワークスペースの一覧の行がない').toContain('ワークスペースの一覧の行')
  })
})




