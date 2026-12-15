import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { currentLocation } from './test/helpers.tsx'
import { begin, channelNav, connect, push, setupMobileSuite, settleFor, waitKind, type MobileWorld, type Scene } from './test/mobileWorld.tsx'

// 「一覧の列の行（チャンネル・DM）にフォーカスがあるまま、ほかの人の操作でその行が消えたとき」のテスト。
// 根拠は設計書だけ（作りのコードは読んでいない）：
//   ・機能定義書 F-11「押したものが消えるとき（キーボード・読み上げ）」の、「一覧の列の行（チャンネル・DM）にフォーカスがあるまま…」の文（Q-301）
//   ・画面設計書 S-05「一覧の列の細かいところ」の最後の行
//   ・要件定義書 Q-301
// 決まり：場所（URL）が変わらなければ → 同じまとまりの次の行（なければ前の行。行が 1 つもなければ、まとまりの見出し）。
//         開いている会話の行が消えたとき（全員のチャンネルへ移る）は、S-05「知らせの枠と、フォーカス」の決まりで知らせの文へ。
// フォーカスの迷子の見張り（focusWatch）は setupMobileSuite が自動で動かす。外していない。

setupMobileSuite()

// ---- 場面を用意する手伝い ----

type Ch = MobileWorld['w']['channels'][number]

const chan = (id: number, name: string, over: Partial<Ch> = {}): Ch => ({
  id,
  kind: 'channel',
  name,
  is_private: false,
  is_general: false,
  joined: true,
  member_count: 3,
  ...over,
})

// 標準の世界：入っている general(7)・random(8)・dev(9)、入っていない lounge(10)。
// 並びの確かめは、画面に出ている順（DOM の順）をその場で読んで決める（並び方の決まりそのものは、このテストの対象ではない）。

// 「ほかのチャンネル」を 3 つにする（真ん中・最後・最初の場面のため）。
const withOthers = (mw: MobileWorld) => {
  mw.w.channels.push(chan(11, 'lobby', { joined: false }), chan(12, 'zoo', { joined: false }))
}

// 入っているプライベートを足す。
const withPrivate = (mw: MobileWorld) => {
  mw.w.channels.push(chan(13, 'secret', { is_private: true }))
}

type Width = 'pc' | 'sp'

// PC の幅：general(7) を開いている。スマホの幅：一覧の画面（履歴の 1 件目は別の場所）。
async function start(width: Width, prepare?: (mw: MobileWorld) => void): Promise<Scene> {
  if (width === 'pc') {
    const s = begin('/w/3/c/7', { narrow: false, prepare })
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await screen.findByText('ダイレクトメッセージ')
    return s
  }
  const s = begin(['/w/3/c/7', '/w/3'], { index: 1, prepare })
  await waitKind('list')
  return s
}

const WIDTHS: Width[] = ['pc', 'sp']

type Group = 'main' | 'other' | 'dm'

// そのまとまりの行（リンク）を、画面の上から順に。
function rows(group: Group): HTMLAnchorElement[] {
  if (group === 'dm') {
    return within(screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })).queryAllByRole('link') as HTMLAnchorElement[]
  }
  const nav = channelNav()
  if (nav === null) {
    throw new Error('一覧（チャンネルの nav）が出ていない')
  }
  const otherList = within(nav).queryByRole('list', { name: 'ほかのチャンネル' })
  const all = within(nav).queryAllByRole('link') as HTMLAnchorElement[]
  const others = otherList === null ? [] : (within(otherList).queryAllByRole('link') as HTMLAnchorElement[])
  return group === 'other' ? others : all.filter((a) => !others.includes(a))
}

const hrefs = (group: Group) => rows(group).map((a) => a.getAttribute('href') ?? '')
const hrefOf = (id: number) => `/w/3/c/${id}`

function rowOf(group: Group, id: number): HTMLAnchorElement {
  const hit = rows(group).find((a) => a.getAttribute('href') === hrefOf(id))
  if (hit === undefined) {
    throw new Error(`${group} の行に ${id} がない（今の行：${hrefs(group).join(' ')}）`)
  }
  return hit
}

// 人が Tab などで行にフォーカスを置いたところ。
function focusRow(group: Group, id: number): HTMLAnchorElement {
  const row = rowOf(group, id)
  act(() => row.focus())
  expect(row).toHaveFocus()
  return row
}

// 今、フォーカスがその行にあるのを待つ。
const expectFocusOnRow = (group: Group, id: number) =>
  waitFor(() => {
    const active = document.activeElement
    expect(active, `フォーカスが行 ${id}（${group}）にない（今は ${active?.tagName} ${active?.getAttribute('href') ?? active?.textContent?.slice(0, 20)}）`).toBe(
      rows(group).find((a) => a.getAttribute('href') === hrefOf(id)) ?? null,
    )
  })

// 行が画面から消えるのを待つ。
const expectGone = (group: Group, id: number) => waitFor(() => expect(hrefs(group)).not.toContain(hrefOf(id)))

// ほかの人の操作の知らせ（チャンネルの一覧が変わった）。
async function notifyChannels(): Promise<void> {
  await connect()
  push({ type: 'channels', workspace_id: 3 })
}

async function deleteOther(s: Scene, id: number): Promise<void> {
  await connect()
  s.mw.deleteChannelAndNotify(id)
}

// ほかのタブで、そのチャンネルから抜けた。入っていたパブリックは「ほかのチャンネル」へ移り、プライベートは一覧から消える。
async function leaveOther(s: Scene, id: number): Promise<void> {
  const ch = s.mw.w.channels.find((c) => c.id === id)
  if (ch === undefined) {
    throw new Error('そのチャンネルがない')
  }
  if (ch.is_private) {
    s.mw.w.channels = s.mw.w.channels.filter((c) => c.id !== id)
  } else {
    ch.joined = false
  }
  await notifyChannels()
}

// 入って「ほかのチャンネル」から入っているほうへ移った。
async function joinOther(s: Scene, id: number): Promise<void> {
  const ch = s.mw.w.channels.find((c) => c.id === id)
  if (ch === undefined) {
    throw new Error('そのチャンネルがない')
  }
  ch.joined = true
  await notifyChannels()
}

// 入っているチャンネルの行の ID を、今の画面の順で。
const mainIds = () => hrefs('main').map((h) => Number(h.split('/').pop()))
const otherIds = () => hrefs('other').map((h) => Number(h.split('/').pop()))

// 真ん中あたり（先頭でも最後でもない）の、開いていない行の ID。
function middleMain(): number {
  const ids = mainIds().filter((id) => id !== 7)
  // general(7) が先頭にいる前提。残り 2 件以上のとき、最後でないもの。
  const all = mainIds()
  const mid = ids.find((id) => all.indexOf(id) < all.length - 1)
  if (mid === undefined) {
    throw new Error('真ん中の行がない')
  }
  return mid
}

// ======================================================================
// 場面 1：開いていないチャンネルの行（真ん中）にフォーカス → ほかの人が消す → 同じまとまりの次の行
// ======================================================================

describe('場面 1：真ん中の行が消されたら、同じまとまりの次の行へ', () => {
  it.each(WIDTHS)('%s：入っているチャンネルの真ん中の行 → 次の行', async (width) => {
    const s = await start(width)
    const before = mainIds()
    const target = middleMain()
    const next = before[before.indexOf(target) + 1]!
    focusRow('main', target)
    await deleteOther(s, target)
    await expectGone('main', target)
    await expectFocusOnRow('main', next)
    // 場所は変わらない。
    if (width === 'sp') {
      await waitFor(() => expect(currentLocation()).toBe('/w/3'))
    } else {
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    }
  })

  it.each(WIDTHS)('%s：ほかのタブでチャンネルが消されて、一覧が変わっても、消えない行にはフォーカスを置いたまま（消えない行は動かさない）', async (width) => {
    const s = await start(width)
    const target = middleMain()
    // 消えるのは target ではなく、ほかの行。target にフォーカスを置いたまま、別の行が消える。
    const before = mainIds()
    const other = before.filter((id) => id !== 7 && id !== target)[0]!
    const row = focusRow('main', target)
    await deleteOther(s, other)
    await expectGone('main', other)
    await settleFor(100)
    expect(rowOf('main', target)).toHaveFocus()
    // 同じ行（同じ要素）のまま。
    expect(rowOf('main', target)).toBe(row)
  })

  it.each(WIDTHS)('%s：ほかの人が行を消した直後に、さらに次の行も消された → その次の行へ（続けて 2 回消えても迷子にならない）', async (width) => {
    const s = await start(width, withPrivate)
    const before = mainIds()
    // general(7) のあと 3 行（random・dev・secret）。先頭の消せる行にフォーカス。
    const first = before.filter((id) => id !== 7)[0]!
    const second = before[before.indexOf(first) + 1]!
    const third = before[before.indexOf(first) + 2]!
    focusRow('main', first)
    await deleteOther(s, first)
    await expectGone('main', first)
    await expectFocusOnRow('main', second)
    // 今フォーカスのある行も消される。
    await deleteOther(s, second)
    await expectGone('main', second)
    await expectFocusOnRow('main', third)
  })

  it.each(WIDTHS)('%s：フォーカスのある行と、その次の行が同時に消された → 残っている次の行へ', async (width) => {
    const s = await start(width, withPrivate)
    const before = mainIds()
    const first = before.filter((id) => id !== 7)[0]!
    const second = before[before.indexOf(first) + 1]!
    const third = before[before.indexOf(first) + 2]!
    focusRow('main', first)
    // 2 つ同時に消す（知らせは 1 回）。
    await connect()
    s.mw.deleteChannel(first)
    s.mw.deleteChannel(second)
    push({ type: 'channels', workspace_id: 3 })
    await expectGone('main', first)
    await expectGone('main', second)
    await expectFocusOnRow('main', third)
  })
})

// ======================================================================
// 場面 2：まとまりの最後の行にフォーカス → 消える → 前の行へ
// ======================================================================

describe('場面 2：最後の行が消されたら、前の行へ', () => {
  it.each(WIDTHS)('%s：入っているチャンネルの最後の行 → 前の行', async (width) => {
    const s = await start(width)
    const before = mainIds()
    const last = before[before.length - 1]!
    const prev = before[before.length - 2]!
    expect(last).not.toBe(7)
    focusRow('main', last)
    await deleteOther(s, last)
    await expectGone('main', last)
    await expectFocusOnRow('main', prev)
  })

  it.each(WIDTHS)('%s：最後の行が消えた前の行が、全員のチャンネル（先頭）でも、その行へ', async (width) => {
    // 入っているのが general と random だけ（dev・lounge はない）。random（最後）が消える → 前の行 = general。
    const s = await start(width, (mw) => {
      mw.w.channels = mw.w.channels.filter((c) => c.id === 7 || c.id === 8)
    })
    expect(mainIds()).toEqual([7, 8])
    focusRow('main', 8)
    await deleteOther(s, 8)
    await expectGone('main', 8)
    await expectFocusOnRow('main', 7)
  })

  it.each(WIDTHS)('%s：DM のまとまりの最後の行 → 起きない（下のコメントを見る）', () => {
    // 起きない：DM の行が、ほかの人の操作で消える決まりは設計書にない。
    //   F-12「一覧の並びと、いない相手」：相手がやめた・キックされた DM も出したままにする（薄い色にするだけ）。
    //   F-12「相手の一覧に出るとき」：DM は出る一方で、消える場面がない。
    //   なので、「DM の行が消えて、フォーカスが次の行・前の行へ」の場面は、設計書から作れない（テストにしない）。
    expect(true).toBe(true)
  })
})

// ======================================================================
// 場面 3：ほかのタブでそのチャンネルから抜けた → 行が「ほかのチャンネル」へ移る・消える → 次の行へ（場所は変わらない）
// ======================================================================

describe('場面 3：ほかのタブで抜けたら、入っているチャンネルの行が消え、次の行へ', () => {
  it.each(WIDTHS)('%s：パブリック（「ほかのチャンネル」へ移る）の真ん中の行 → 次の行', async (width) => {
    const s = await start(width)
    const before = mainIds()
    const target = middleMain()
    const next = before[before.indexOf(target) + 1]!
    focusRow('main', target)
    await leaveOther(s, target)
    await expectGone('main', target)
    // 抜けたチャンネルは「ほかのチャンネル」のほうに出る。
    await waitFor(() => expect(otherIds()).toContain(target))
    await expectFocusOnRow('main', next)
    if (width === 'sp') {
      await waitFor(() => expect(currentLocation()).toBe('/w/3'))
    } else {
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    }
  })

  it.each(WIDTHS)('%s：パブリックの最後の行 → 前の行', async (width) => {
    const s = await start(width)
    const before = mainIds()
    const last = before[before.length - 1]!
    const prev = before[before.length - 2]!
    focusRow('main', last)
    await leaveOther(s, last)
    await expectGone('main', last)
    await expectFocusOnRow('main', prev)
  })

  it.each(WIDTHS)('%s：プライベート（一覧から消える）の行 → 次の行（最後なら前の行）', async (width) => {
    // プライベートの secret(13) を足す。並びは画面の順を読んで決める。
    const s = await start(width, withPrivate)
    const before = mainIds()
    const idx = before.indexOf(13)
    expect(idx).toBeGreaterThan(0)
    const expected = idx === before.length - 1 ? before[idx - 1]! : before[idx + 1]!
    focusRow('main', 13)
    await leaveOther(s, 13)
    await expectGone('main', 13)
    await expectFocusOnRow('main', expected)
  })

  it.each(WIDTHS)('%s：「ほかのチャンネル」から入って、入っているほうへ移った（フォーカスのある「ほかのチャンネル」の行が消える）→ 次の行', async (width) => {
    const s = await start(width, withOthers)
    // ほかのチャンネル：lounge(10)・lobby(11)・zoo(12)。真ん中の行にフォーカス。
    const before = otherIds()
    expect(before.length).toBe(3)
    const mid = before[1]!
    const next = before[2]!
    focusRow('other', mid)
    await joinOther(s, mid)
    await waitFor(() => expect(otherIds()).not.toContain(mid))
    await waitFor(() => expect(mainIds()).toContain(mid))
    await expectFocusOnRow('other', next)
  })
})

// ======================================================================
// 場面 4：「ほかのチャンネル」の行にフォーカス → そのチャンネルが消される → 次の行（なければ前の行）
// ======================================================================

describe('場面 4：「ほかのチャンネル」の行が消されたら、次の行（なければ前の行）', () => {
  it.each(WIDTHS)('%s：真ん中の行 → 次の行', async (width) => {
    const s = await start(width, withOthers)
    const before = otherIds()
    expect(before.length).toBe(3)
    const mid = before[1]!
    const next = before[2]!
    focusRow('other', mid)
    await deleteOther(s, mid)
    await expectGone('other', mid)
    await expectFocusOnRow('other', next)
  })

  it.each(WIDTHS)('%s：最後の行 → 前の行', async (width) => {
    const s = await start(width, withOthers)
    const before = otherIds()
    const last = before[before.length - 1]!
    const prev = before[before.length - 2]!
    focusRow('other', last)
    await deleteOther(s, last)
    await expectGone('other', last)
    await expectFocusOnRow('other', prev)
  })

  it.each(WIDTHS)('%s：先頭の行 → 次の行', async (width) => {
    const s = await start(width, withOthers)
    const before = otherIds()
    const first = before[0]!
    const next = before[1]!
    focusRow('other', first)
    await deleteOther(s, first)
    await expectGone('other', first)
    await expectFocusOnRow('other', next)
  })

  it.each(WIDTHS)('%s：「ほかのチャンネル」の行が 1 つだけで、それが消された → 見出しも消えるので、フォーカスは迷子にならず一覧の列の中に残る', async (width) => {
    // 設計書は、行が 1 つもなくなったときの行き先を「まとまりの見出し「チャンネル」「ダイレクトメッセージ」」としか書いていない。
    // 「ほかのチャンネル」は、入っていないパブリックが 1 つもないときは見出しごと出さない（S-05）。
    // 見出しがなくなるので、ここでは「フォーカスが body に落ちない・一覧の列（チャンネルの nav）の中にある」ことだけを確かめる。
    const s = await start(width)
    expect(otherIds()).toEqual([10])
    focusRow('other', 10)
    await deleteOther(s, 10)
    await expectGone('other', 10)
    await waitFor(() => expect(screen.queryByText('ほかのチャンネル')).not.toBeInTheDocument())
    await waitFor(() => {
      const active = document.activeElement
      expect(active, '一覧の列の中にフォーカスがない').not.toBe(document.body)
      expect(channelNav()?.contains(active), `一覧の列の外にある（今は ${active?.tagName} ${active?.textContent?.slice(0, 20)}）`).toBe(true)
    })
  })
})

// ======================================================================
// 場面 5：開いている会話そのものの行にフォーカス（PC の幅）→ その会話が消される → 場所が変わる → 知らせの文（S-05「知らせの枠と、フォーカス」）
// ======================================================================

describe('場面 5：開いている会話の行（PC の幅）が消されたら、行の決まりではなく知らせの文へ', () => {
  it('pc：開いている # random の行にフォーカス → random が消される → 場所が変わり、フォーカスは知らせの文（S-05「知らせの枠と、フォーカス」）', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await screen.findByRole('heading', { name: '# random' })
    focusRow('main', 8)
    await deleteOther(s, 8)
    // 場所が変わる（全員のチャンネルへ）。
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await expectGone('main', 8)
    // 行の決まり（次の行 = dev など）ではなく、開いていたチャンネルが消えたときの決まり：知らせの文へ
    // （Q-301 の文。もとは「会話の名前」と書いていたが、参照先の誤りだったので 12-16 に直した）。
    await waitFor(() => expect(screen.getByText('#random は削除されました')).toHaveFocus())
  })

  it('pc：開いている会話ではない行（dev）が消されたら、場所は変わらず、行の決まり（次の行）が使われる', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await screen.findByRole('heading', { name: '# random' })
    const before = mainIds()
    const target = before.filter((id) => id !== 7 && id !== 8)[0]!
    const idx = before.indexOf(target)
    // 次の行（なければ前の行）。
    const expected = idx < before.length - 1 ? before[idx + 1]! : before[idx - 1]!
    focusRow('main', target)
    await deleteOther(s, target)
    await expectGone('main', target)
    await expectFocusOnRow('main', expected)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  // 起きない：スマホの幅で、開いている会話そのものの行にフォーカスがある場面。会話を開いている間は一覧の画面が出ない（1 画面ずつ進む）ため、行がない。
  // 起きない：開いている会話の行を押して移っただけ（リンクで移った）の場面は、F-11 の「押したリンクにフォーカスが残るので動かさない」が決めていて、この決まりの対象ではない。
})

// ======================================================================
// 場面 6：フォーカスを行から別の所へ動かしたあとに行が消えても、フォーカスを奪わない
// ======================================================================

describe('場面 6：フォーカスが別の所にあるときに行が消えても、フォーカスを奪わない', () => {
  it.each(WIDTHS)('%s：行にフォーカス → 別の行へ動かす → 前の行が消えても、今のフォーカスはそのまま', async (width) => {
    const s = await start(width)
    const before = mainIds()
    const target = middleMain()
    const other = before.filter((id) => id !== 7 && id !== target)[0]!
    focusRow('main', target)
    // 人が別の行へ移った。
    focusRow('main', other)
    await deleteOther(s, target)
    await expectGone('main', target)
    await settleFor(100)
    expect(rowOf('main', other)).toHaveFocus()
  })

  it.each(WIDTHS)('%s：行にフォーカス → DM の行へ動かす → 前の行が消えても、DM の行のまま', async (width) => {
    const s = await start(width)
    const target = middleMain()
    focusRow('main', target)
    const dmRow = rows('dm')[0]!
    act(() => dmRow.focus())
    expect(dmRow).toHaveFocus()
    await deleteOther(s, target)
    await expectGone('main', target)
    await settleFor(100)
    expect(dmRow).toHaveFocus()
  })

  it.each(WIDTHS)('%s：行にフォーカス → 「ほかのチャンネル」の見出しの下の行へ動かす → 前の行が消えても、そのまま', async (width) => {
    const s = await start(width)
    const target = middleMain()
    focusRow('main', target)
    const loungeRow = focusRow('other', 10)
    await deleteOther(s, target)
    await expectGone('main', target)
    await settleFor(100)
    expect(loungeRow).toHaveFocus()
  })

  it('pc：行にフォーカス → メッセージの入力欄へ動かす → 行が消えても、入力欄のまま', async () => {
    const s = await start('pc')
    const target = middleMain()
    focusRow('main', target)
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    act(() => box.focus())
    expect(box).toHaveFocus()
    await deleteOther(s, target)
    await expectGone('main', target)
    await settleFor(100)
    expect(box).toHaveFocus()
  })

  it.each(WIDTHS)('%s：フォーカスが行にない（別の行にある）まま、ほかのタブで抜けて行が移っても、フォーカスは動かない', async (width) => {
    const s = await start(width)
    const before = mainIds()
    const target = middleMain()
    const other = before.filter((id) => id !== 7 && id !== target)[0]!
    focusRow('main', other)
    await leaveOther(s, target)
    await expectGone('main', target)
    await settleFor(100)
    expect(rowOf('main', other)).toHaveFocus()
  })
})

// ======================================================================
// 場面 7：そのほか、設計書の文から考えられる場面
// ======================================================================

describe('場面 7：境目と、組み合わせ', () => {
  it('sp：入っているチャンネルの行が 1 つもなくなる（行が 1 つだけで、それが消された）→ まとまりの見出し「チャンネル」', async () => {
    // 設計書の「行が 1 つもなければ、まとまりの見出し」の場面。全員のチャンネル（general）は消せないのが普通だが、
    // 設計書の文から、「そのまとまりの行が 0 になる」場面は、行 1 つの世界で作れる。
    const s = begin(['/w/3/c/7', '/w/3'], {
      index: 1,
      prepare: (mw) => {
        mw.w.channels = [chan(8, 'random'), chan(10, 'lounge', { joined: false })]
      },
    })
    await waitKind('list')
    expect(mainIds()).toEqual([8])
    focusRow('main', 8)
    await deleteOther(s, 8)
    await expectGone('main', 8)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'チャンネル' })).toHaveFocus())
  })

  it('sp：入っているチャンネルが 1 つだけの一覧で、そのチャンネルが ほかのタブで抜けられても、見出し「チャンネル」へ（ほかのチャンネルの行へは飛ばない）', async () => {
    const s = begin(['/w/3/c/7', '/w/3'], {
      index: 1,
      prepare: (mw) => {
        mw.w.channels = [chan(8, 'random'), chan(10, 'lounge', { joined: false })]
      },
    })
    await waitKind('list')
    focusRow('main', 8)
    await leaveOther(s, 8)
    await expectGone('main', 8)
    // 「同じまとまり」の行も、前の行もないので、まとまりの見出し。
    await waitFor(() => expect(screen.getByRole('heading', { name: 'チャンネル' })).toHaveFocus())
  })

  it.each(WIDTHS)('%s：入っているチャンネルの最後の行が消えても、「ほかのチャンネル」の行へは移らない（同じまとまりの前の行へ）', async (width) => {
    const s = await start(width)
    const before = mainIds()
    const last = before[before.length - 1]!
    const prev = before[before.length - 2]!
    focusRow('main', last)
    await deleteOther(s, last)
    await expectGone('main', last)
    await expectFocusOnRow('main', prev)
    expect(rows('other').some((a) => a === document.activeElement)).toBe(false)
  })

  it.each(WIDTHS)('%s：「ほかのチャンネル」の先頭の行が消えても、入っているチャンネルの行へは移らない（同じまとまりの次の行へ）', async (width) => {
    const s = await start(width, withOthers)
    const first = otherIds()[0]!
    const next = otherIds()[1]!
    focusRow('other', first)
    await deleteOther(s, first)
    await expectGone('other', first)
    await expectFocusOnRow('other', next)
    expect(rows('main').some((a) => a === document.activeElement)).toBe(false)
  })

  it.each(WIDTHS)('%s：一覧を読み直す知らせが続けて 2 回来ても（2 回押しのような重なり）、フォーカスは次の行に 1 回だけ移り、その先で止まる', async (width) => {
    const s = await start(width)
    const before = mainIds()
    const target = middleMain()
    const next = before[before.indexOf(target) + 1]!
    focusRow('main', target)
    await connect()
    s.mw.deleteChannel(target)
    push({ type: 'channels', workspace_id: 3 })
    push({ type: 'channels', workspace_id: 3 })
    await expectGone('main', target)
    await expectFocusOnRow('main', next)
    await settleFor(100)
    expect(rowOf('main', next)).toHaveFocus()
  })

  it.each(WIDTHS)('%s：行が消えて、次の行へ移ったあとに、消えた行と同じチャンネルがもう一度出ても、フォーカスは動かない', async (width) => {
    // ほかのタブで抜けて、すぐ入り直した（行がほかのチャンネルへ移り、戻る）。
    const s = await start(width)
    const before = mainIds()
    const target = middleMain()
    const next = before[before.indexOf(target) + 1]!
    focusRow('main', target)
    await leaveOther(s, target)
    await expectGone('main', target)
    await expectFocusOnRow('main', next)
    await joinOther(s, target)
    await waitFor(() => expect(mainIds()).toContain(target))
    await settleFor(100)
    expect(rowOf('main', next)).toHaveFocus()
  })

  it.each(WIDTHS)('%s：一覧に全員のチャンネル（先頭の行）にフォーカスがあって、ほかの行が消えても、フォーカスは動かない', async (width) => {
    const s = await start(width)
    const target = middleMain()
    focusRow('main', 7)
    await deleteOther(s, target)
    await expectGone('main', target)
    await settleFor(100)
    expect(rowOf('main', 7)).toHaveFocus()
  })

  // 起きない：DM の行が消える場面（真ん中・最後・1 つだけ → 見出し「ダイレクトメッセージ」）。
  //   F-12「一覧の並びと、いない相手」：相手がやめた・キックされた DM も出したまま（薄い色）。「相手の一覧に出るとき」：DM は出るだけで、消える決まりがない。
  //   なので、DM のまとまりが 0 行になって見出し「ダイレクトメッセージ」へ移る場面は、設計書から作れない（見出しが行き先の決まりだけが先にある）。
  // 起きない：スマホの幅で、開いている会話の行（一覧の画面が出ていない）にフォーカスがある場面。
  // 起きない：ほかの人の操作ではなく、自分が押して消した（自分の「チャンネルを消す」）場面。決まりは「ほかの人の操作で」と限っていて、自分の操作は S-07 の別の決まり。
})
