import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  DETAIL_URL,
  GENERAL,
  IDS_URL,
  SEARCH_URL,
  searchButton,
  searchHere,
  RANDOM,
  S,
  SECRET,
  LOUNGE,
  DM_JIRO,
  addMeetings,
  cardWith,
  cards,
  convSelect,
  countText,
  down,
  expectStatus,
  jiroP,
  makeSearchWorld,
  marksIn,
  openSearch,
  optionLabels,
  partialText,
  resultsHeading,
  searchPath,
  selectedLabel,
  server500,
  setupSearchSuite,
  settle,
  timeout503,
  topLink,
  userSelect,
  waitCards,
  badRequest400,
  forbidden403,
  notFound404,
  PEOPLE_URL,
  tooMany429,
  unauthenticated401,
  userChanged409,
  type SearchWorld,
} from './test/searchWorld.tsx'
import { advance, connect, push } from './test/unreadWorld.tsx'
import { freezeWhen } from './test/frozenOpen.ts'
import { RETRY_STEPS_MS } from './search/retrySteps.ts'

// 「かたまり 16 画面②：検索の画面（S-06）」のテスト（結果を出したあとの変化・読み直し・知らせ）。
// 根拠は、画面設計書の S-06「結果を出したあとの変化」と、機能定義書の F-19「結果の読み直し」・2.1、
// 読み直しの呼び出しの約束（refresh16-contract.md）、場面の一覧（s06-scenes.md）だけ。
// 場面の番号：E1〜E10・G6・M1〜M4。

setupSearchSuite()

// 結果を出して、線をつなぎ（hello は resync として届く＝出ている札の全部を読み直す）、その読み直しが済むのを待つ。
// 返す数は、そこまでに読み直しを呼んだ回数（以後は、増えた分だけを数える）。
async function live(w: SearchWorld, path = searchPath({ q: '会議' }), n?: number): Promise<number> {
  await openSearch(path)
  if (n !== undefined) {
    await waitCards(n)
  } else {
    await waitFor(() => expect(cards().length).toBeGreaterThan(0))
  }
  await connect()
  await settle(80)
  return w.refreshCount()
}

const ids = (xs: { id: number }[]) => xs.map((x) => x.id)
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b)

describe('E 結果のある会話の知らせ（message_changed）', () => {
  it('S06-E1 結果の発言が直された：その会話の札だけを読み直し、今の本文にする（当たらなくなっても外さない。色はつかない。「（編集済み）」）', async () => {
    const w = makeSearchWorld()
    const a = w.add(RANDOM, { body: '会議のお知らせ' })
    const b = w.add(RANDOM, { body: '会議の資料' })
    const other = w.add(GENERAL, { body: '会議の議事録' })
    const base = await live(w, undefined, 3)
    w.edit(a.id, 'お知らせは取り消しです')
    push(w.changedNotice(RANDOM))
    await waitFor(() => expect(w.refreshCount()).toBe(base + 1))
    // その会話（random）の札だけ。general の札は読み直さない。
    expect(sorted(w.refreshes().at(-1) ?? [])).toEqual(sorted(ids([a, b])))
    expect(w.refreshes().at(-1)).not.toContain(other.id)
    const card = await waitFor(() => cardWith('お知らせは取り消しです'))
    expect(cards()).toHaveLength(3)
    expect(marksIn(card)).toEqual([])
    expect(card.textContent).toContain('（編集済み）')
  })

  it('S06-E2 結果の発言が消された：「このメッセージは削除されました」。本文・名前・アバターは出さない。上の行のリンクは残る。件数は消された札も数える', async () => {
    const w = makeSearchWorld()
    const a = w.add(GENERAL, { body: '会議の消える発言' })
    w.add(GENERAL, { body: '会議の残る発言' })
    const base = await live(w, undefined, 2)
    await expectStatus(countText(2))
    w.remove(a.id)
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    await waitFor(() => expect(screen.getAllByText(S.DELETED)).toHaveLength(1))
    expect(screen.queryByText('会議の消える発言')).toBeNull()
    const gone = cards().find((c) => (c.textContent ?? '').includes(S.DELETED)) as HTMLElement
    expect(within(gone).queryByText(jiroP.display_name)).toBeNull()
    expect(gone.querySelector('img, [data-avatar-color]')).toBeNull()
    expect(topLink(gone)).toHaveAttribute('href', expect.stringContaining(`at=${a.seq}`))
    expect(cards()).toHaveLength(2)
    await expectStatus(countText(2))
  })

  it('S06-E3 リアクションと返信の数が変わった：直る', async () => {
    const w = makeSearchWorld()
    const a = w.add(GENERAL, { body: '会議の反応' })
    const base = await live(w, undefined, 1)
    expect((cards()[0] as HTMLElement).textContent).not.toContain('👍')
    w.find(a.id).reactions = [{ emoji: '👍', count: 2, mine: false, users: [] }]
    w.addReply(a.id, { body: '返信のみ' })
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    await waitFor(() => expect((cards()[0] as HTMLElement).textContent).toMatch(/👍\s*2/))
    expect((cards()[0] as HTMLElement).textContent).toMatch(/返信 1 件/)
  })

  it('S06-E4 結果のない会話の知らせ：読み直しを呼ばない', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の話' })
    const base = await live(w, undefined, 1)
    push(w.changedNotice(GENERAL))
    push(w.changedNotice(LOUNGE))
    await settle(100)
    expect(w.refreshCount()).toBe(base)
  })

  it('S06-E5 新しい発言（message）：結果に足さない。読み直しも探し直しも呼ばない', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の話' })
    const base = await live(w, undefined, 1)
    const searches = w.searchCount()
    const fresh = w.add(RANDOM, { body: '会議の新しい発言' })
    push({ type: 'message', workspace_id: 3, conversation_id: RANDOM, seq: fresh.seq })
    await settle(100)
    expect(cards()).toHaveLength(1)
    expect(screen.queryByText(/新しい発言/)).toBeNull()
    expect(w.refreshCount()).toBe(base)
    expect(w.searchCount()).toBe(searches)
  })
})

describe('E6・E7・E10 チャンネル・メンバーの知らせ', () => {
  it('S06-E6 チャンネルが削除された（channels）：出ている札の全部を読み直し、返事にない札を外す。件数を数え直す。フォーカスが外れた札にあれば、見出しへ', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の random' })
    w.add(GENERAL, { body: '会議の general' })
    const base = await live(w, undefined, 2)
    topLink(cardWith('会議の random')).focus()
    w.deleteChannel(RANDOM)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    // 出ている札の全部（2 件）を送る。
    expect(w.refreshes().at(-1)).toHaveLength(2)
    await waitFor(() => expect(cards()).toHaveLength(1))
    expect(cards()[0]?.textContent).toContain('会議の general')
    await expectStatus(countText(1))
    expect(resultsHeading()).toHaveFocus()
  })

  it('S06-E6 キックされた・プライベートを抜けた（members）：読めなくなった会話の札を外す', async () => {
    const w = makeSearchWorld()
    w.add(SECRET, { body: '会議の秘密' })
    w.add(GENERAL, { body: '会議の general' })
    const base = await live(w, undefined, 2)
    w.makeUnreadable(SECRET)
    push({ type: 'members', workspace_id: 3 })
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    await waitFor(() => expect(cards()).toHaveLength(1))
    expect(screen.queryByText('会議の秘密')).toBeNull()
    await expectStatus(countText(1))
  })

  it('S06-E6 続きがある結果から外れたときの件数は、「〇〇 件を表示しています。続きがあります。」で数え直す', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 25, RANDOM)
    w.add(GENERAL, { body: '会議の general' })
    const base = await live(w, undefined, 20)
    const general = cards().filter((c) => (c.textContent ?? '').includes('会議の general')).length
    expect(general).toBeLessThanOrEqual(1)
    w.deleteChannel(RANDOM)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    await waitFor(() => expect(cards()).toHaveLength(general))
    if (general > 0) {
      await expectStatus(partialText(general))
    }
  })

  it('S06-E7 絞り込みの会話の札が全部外れた：結果を全部外し、「この会話では探せません。…」を出す。選ぶ箱は「（一覧にない会話）」', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2, RANDOM)
    const base = await live(w, searchPath({ q: '会議', conversation: RANDOM }), 2)
    w.deleteChannel(RANDOM)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    // 選ぶ箱の下と状態の 1 行の両方に出てよい。
    expect((await screen.findAllByText(S.CONV_GONE)).length).toBeGreaterThan(0)
    expect(cards()).toHaveLength(0)
    await waitFor(() => expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV))
  })

  it('S06-E10 選ぶ箱の人がワークスペースをやめた：「（ワークスペースにいない人）」に替わる（「すべて」にしない）', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の話', user: jiroP })
    await live(w, searchPath({ q: '会議', user: jiroP.id }), 1)
    await waitFor(() => expect(selectedLabel(userSelect())).toBe('鈴木 次郎（@jiro）'))
    w.removePerson(jiroP.id)
    push({ type: 'members', workspace_id: 3 })
    await waitFor(() => expect(selectedLabel(userSelect())).toBe(S.NO_LIST_PERSON))
    expect(optionLabels(userSelect())).toContain(S.NO_LIST_PERSON)
  })

  it('S06-E10 選ぶ箱の会話が一覧から消えた：「（一覧にない会話）」に替わる（「すべての会話」にしない）。DM は相手の名前のまま選ばれていれば残る', async () => {
    const w = makeSearchWorld()
    w.add(DM_JIRO, { body: '会議の DM' })
    w.add(LOUNGE, { body: '会議の lounge' })
    await live(w, searchPath({ q: '会議', conversation: LOUNGE }), 1)
    await waitFor(() => expect(selectedLabel(convSelect())).toBe('#lounge'))
    w.deleteChannel(LOUNGE)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV))
  })
})

describe('E8 つなぎ直し（hello・resync）', () => {
  it('S06-E8 resync：出ている札の全部を読み直す', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 5, RANDOM)
    addMeetings(w, 3, GENERAL)
    const base = await live(w, undefined, 8)
    push({ type: 'resync' })
    await waitFor(() => expect(w.refreshCount()).toBe(base + 1))
    expect(w.refreshes().at(-1)).toHaveLength(8)
  })

  it('S06-E8 100 件をこえたら 100 件ずつ、同時に 1 つ（前の返事が来てから次を呼ぶ）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 120, RANDOM)
    // 120 件を出す（20 件 × 6 ページ）。
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    for (let i = 1; i < 6; i++) {
      await user.click(screen.getByRole('button', { name: S.MORE }))
      await waitCards(20 * (i + 1))
    }
    await connect()
    await settle(150)
    const base = w.refreshCount()
    const gate = w.hold(IDS_URL, 1)
    push({ type: 'resync' })
    await waitFor(() => expect(gate.held.count).toBe(1))
    await settle(100)
    // 最初の返事が来るまで、次を呼ばない。
    expect(w.refreshCount()).toBe(base + 1)
    expect(w.refreshes().at(-1)).toHaveLength(100)
    gate.open()
    await waitFor(() => expect(w.refreshCount()).toBe(base + 2))
    expect(w.refreshes().at(-1)).toHaveLength(20)
    // 全部を 1 回ずつ、重ならずに読む。
    const lastTwo = [...(w.refreshes().at(-2) ?? []), ...(w.refreshes().at(-1) ?? [])]
    expect(new Set(lastTwo).size).toBe(120)
  }, 60_000)
})

describe('E9 読み直しの失敗', () => {
  it.each([
    ['届かない', down],
    ['サーバーの中の失敗', server500],
    ['打ち切り', timeout503],
  ])('S06-E9 %s：出ている分はそのまま。2・4・8 秒と間を空けて聞き直し、成功したら直す', async (_name, handler) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeSearchWorld()
    const a = w.add(GENERAL, { body: '会議の元の本文' })
    const base = await live(w, undefined, 1)
    w.edit(a.id, '会議の新しい本文')
    // 最初の読み直しが失敗し、製品が 2 秒の待ちを置いた瞬間に印をつけ、そこからは進めた分だけで、間のちょうど前後を見る（画面設計書 5・L-73・Q-563）。
    w.when(IDS_URL, handler, 3)
    const clock = await freezeWhen(async () => {
      push(w.changedNotice(GENERAL))
      await waitFor(() => expect(w.refreshCount()).toBe(base + 1))
    }, { timer: RETRY_STEPS_MS[0], site: 'spreadReader.ts' })
    // 出ている分はそのまま。エラーの画面にしない。
    expect(cards()).toHaveLength(1)
    expect(screen.queryByText(S.FAILED)).toBeNull()
    let expected = base + 1
    let first = true
    for (const wait of RETRY_STEPS_MS.slice(0, 3)) {
      // 1 回目だけ、印から止めるまでに進んだ分を引く（2 回目からは、前の聞き直しの時刻から数える）。
      await advance((first ? clock.left(wait) : wait) - 1)
      first = false
      expect(w.refreshCount()).toBe(expected)
      await advance(1)
      expected += 1
      expect(w.refreshCount()).toBe(expected)
    }
    clock.resume()
    await waitFor(() => expect(cards()[0]?.textContent).toContain('会議の新しい本文'))
    // 成功したら、もう聞き直さない。
    await advance(120_000)
    expect(w.refreshCount()).toBe(base + 4)
  })

  it('S06-E9 間は 2・4・8・16・30 秒（30 秒が上限）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, undefined, 1)
    // 最初の読み直しが失敗し、製品が 2 秒の待ちを置いた瞬間に印をつける（画面設計書 5・L-73・Q-563）。2 回目からの間は、前の失敗の時刻から測る。
    w.when(IDS_URL, down, 7)
    const clock = await freezeWhen(async () => {
      push(w.changedNotice(GENERAL))
      await waitFor(() => expect(w.refreshCount()).toBe(base + 1))
    }, { timer: RETRY_STEPS_MS[0], site: 'spreadReader.ts' })
    let expected = base + 1
    // 30 秒が上限なので、最後の間（30 秒）がもう 1 回続く。
    let first = true
    for (const wait of [...RETRY_STEPS_MS, RETRY_STEPS_MS.at(-1)!]) {
      // 1 回目だけ、印から止めるまでに進んだ分を引く（2 回目からは、前の聞き直しの時刻から数える）。
      await advance((first ? clock.left(wait) : wait) - 1)
      first = false
      expect(w.refreshCount()).toBe(expected)
      await advance(1)
      expected += 1
      expect(w.refreshCount()).toBe(expected)
    }
    clock.resume()
  })

  it.each([
    ['ログインが切れた（401）', unauthenticated401],
    ['人が変わった（409）', userChanged409],
    ['形が違う（400）', badRequest400],
    ['断られた（403）', forbidden403],
    ['多すぎる（429）', tooMany429],
  ])('S06-E9 %s：聞き直しても変わらないので、繰り返さない', async (_name, handler) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, undefined, 1)
    w.when(IDS_URL, handler, 1)
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(w.refreshCount()).toBe(base + 1))
    await advance(120_000)
    expect(w.refreshCount()).toBe(base + 1)
  })
})

describe('E9 聞き直しの決まり（レビューで足した）', () => {
  it.each([
    ['形が違う（400）', badRequest400],
    ['断られた（403）', forbidden403],
    ['多すぎる（429）', tooMany429],
  ])('S06-E9 人の一覧が %s：聞き直さない（繰り返すのは、届かない・サーバーの中の失敗だけ）', async (_name, handler) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    // ずっと同じ失敗を返す（1 回だけだと、聞き直しが数える前に済んで、確かめにならない）。
    w.when(PEOPLE_URL, handler, 1000)
    await live(w, undefined, 1)
    const before = w.count(PEOPLE_URL)
    await advance(120_000)
    expect(w.count(PEOPLE_URL)).toBe(before)
  })

  it('S06-E9 聞き直しを待つ間につなぎ直した（resync）：待ちを打ち切って、すぐ読み直す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, undefined, 1)
    // 読み直しが失敗し、製品が 2 秒の待ちを置いた瞬間に印をつける（画面設計書 5・L-73・Q-563）。
    w.when(IDS_URL, down, 1)
    const clock = await freezeWhen(async () => {
      push(w.changedNotice(GENERAL))
      await waitFor(() => expect(w.refreshCount()).toBe(base + 1))
    }, { timer: RETRY_STEPS_MS[0], site: 'spreadReader.ts' })
    // 次に聞くのは 2 秒後。待ち始めてすぐ（100ms 後）につなぎ直した。
    await advance(100)
    expect(w.refreshCount()).toBe(base + 1)
    push({ type: 'resync' })
    // 時計は止めたまま：2 秒を待たずに読んでいる（待ちを打ち切らなければ、ここは base + 1 のまま）。
    await advance(0)
    expect(w.refreshCount()).toBe(base + 2)
    clock.resume()
    // 打ち切ったので、2 秒後に、もう 1 回聞くことはない。
    await advance(5_000)
    expect(w.refreshCount()).toBe(base + 2)
  })
})

describe('E9 読み直しが「見つかりません」でも、まだメンバーだった（レビューで足した）', () => {
  it('S06-E9 ワークスペースを読み直してまだメンバーなら、待っていた読み直しをもう一度して、札を今の中身にする', async () => {
    const w = makeSearchWorld()
    const m = w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, undefined, 1)
    w.when(IDS_URL, notFound404, 1)
    w.edit(m.id, '会議の話を直した')
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThanOrEqual(base + 2))
    await waitFor(() => expect(cards()[0]?.textContent).toContain('会議の話を直した'))
  })

  it('S06-E9 読み直しが続けて「見つかりません」：やり直しは 1 回だけ（それより繰り返さない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, undefined, 1)
    w.when(IDS_URL, notFound404, 2)
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(w.refreshCount()).toBe(base + 2))
    await advance(120_000)
    expect(w.refreshCount()).toBe(base + 2)
  })
})

describe('札の中のフォーカス（Q-253・レビューで足した）', () => {
  it('S06-E3 札の本文のリンクにフォーカスがあるまま、編集で本文が作り直された：フォーカスはその札の会話名のリンクへ（見出しへ飛ばさない）', async () => {
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の前の話' })
    const m = w.add(GENERAL, { body: '会議 https://example.com/a' })
    await live(w, undefined, 2)
    const card = cards().find((c) => c.textContent?.includes('example.com'))!
    const inner = within(card).getByRole('link', { name: /example\.com/ })
    inner.focus()
    expect(document.activeElement).toBe(inner)
    w.edit(m.id, '会議を直した')
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(card.textContent).toContain('会議を直した'))
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('.search-card-link')))
  })
})

describe('ワークスペースの読み直しを待つ間（差分の再レビューで足した）', () => {
  it('S06-E9 読み直しが 404 → ワークスペースを読み直す間に新しく探した：新しい回では数え直し、次の 404 でもやり直す（札を古いまま残さない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const m = w.add(GENERAL, { body: '会議の話' })
    await live(w, undefined, 1)
    const gate = w.hold(DETAIL_URL, 1)
    w.when(IDS_URL, notFound404, 1)
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(gate).toBeDefined())
    await settle(80)
    // 読み直しを待つ間に、新しく探す（前の回のやり直しは捨てられる）。
    const searches = w.searchCount()
    await searchHere(user, '会議')
    await waitFor(() => expect(w.searchCount()).toBe(searches + 1))
    await waitCards(1)
    gate.open()
    await settle(80)
    // 新しい回で、また 1 回だけ 404。やり直して、今の中身にする。
    const base = w.refreshCount()
    w.when(IDS_URL, notFound404, 1)
    w.edit(m.id, '会議の話を直した')
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThanOrEqual(base + 2))
    await waitFor(() => expect(cards()[0]?.textContent).toContain('会議の話を直した'))
  })

  it('S06-A13 探し直しを待つ間に、ワークスペースの読み直しがもう一度始まった：新しい読み直しが終わるまで探し直さない', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    addMeetings(w, 3, undefined, '資料')
    await live(w, undefined, 2)
    const gate = w.hold(DETAIL_URL, 2)
    w.when(SEARCH_URL, notFound404, 1)
    const searches = w.searchCount()
    await searchHere(user, '資料')
    await waitFor(() => expect(w.searchCount()).toBe(searches + 1))
    // 1 つ目の読み直しの途中で、メンバーが変わった知らせ（もう 1 回読み直す。1 つ目はやめられる）。
    push({ type: 'members', workspace_id: 3 })
    await settle(150)
    expect(w.searchCount()).toBe(searches + 1)
    gate.open()
    await waitFor(() => expect(w.searchCount()).toBe(searches + 2))
    await waitCards(3)
    await settle(150)
    // 探し直しは 1 回だけ（2 つの読み直しのそれぞれで探し直さない）。
    expect(w.searchCount()).toBe(searches + 2)
  })
})

describe('札から外れたフォーカス（差分の再レビューで足した）', () => {
  it('S06-B 札のリンクから何もない所へ外れた（行き先なし）あとで探した：結果が出ても、検索の画面は結果の見出しへフォーカスを取らない', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await live(w, undefined, 2)
    const link = topLink(cards()[0] as HTMLElement)
    link.focus()
    // 何もない所を押した形（行き先なしで外れる。relatedTarget は null）。
    link.blur()
    expect(document.activeElement).toBe(document.body)
    const searches = w.searchCount()
    // フォーカスを動かさずに「検索」を押す（Safari のボタンはフォーカスを取らない）。
    fireEvent.click(searchButton())
    await waitFor(() => expect(w.searchCount()).toBe(searches + 1))
    await waitCards(2)
    await settle(100)
    // 場所が替わったときの決まり（F-11「押したものが消えるとき」）で、ページが会話の列の枠へ移すことはある。
    // 検索の画面が、古い覚えで「札が消えた」と見て、結果の見出しへ移し直さない。
    expect(document.activeElement).not.toBe(resultsHeading())
  })
})

describe('E6 選んでいる会話が一覧から消えた（レビューで足した）', () => {
  it('S06-E6 探す前に選んだチャンネルが削除された：「（一覧にない会話）」に替わる（見た目を「すべての会話」にして、消えた番号を黙って送らない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の random' })
    await live(w, undefined, 1)
    await user.selectOptions(convSelect(), String(RANDOM))
    expect(selectedLabel(convSelect())).toBe('#random')
    w.deleteChannel(RANDOM)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV))
  })
})

describe('G6 profile の知らせ', () => {
  it('S06-G6 名前が変わった人：札の名前と、DM の会話の名前が、今の名前になる', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の発言', user: jiroP })
    w.add(DM_JIRO, { body: '会議の DM', user: jiroP })
    await live(w, undefined, 2)
    expect(cardWith('会議の発言').textContent).toContain('鈴木 次郎')
    w.rename(jiroP.id, '鈴木 新次郎')
    push({ type: 'profile', user_id: jiroP.id })
    await waitFor(() => expect(cardWith('会議の発言').textContent).toContain('鈴木 新次郎'))
    expect(cardWith('会議の発言').textContent).not.toContain('鈴木 次郎')
    // DM の札の上の行（会話の名前）も、相手の今の名前。
    expect(topLink(cardWith('会議の DM')).textContent).toContain('鈴木 新次郎')
    expect(topLink(cardWith('会議の DM')).textContent).not.toContain('鈴木 次郎')
  })
})

describe('M 待つ間・例外', () => {
  it('S06-M1 同じ会話の知らせが続けて来る：読み直しを重ねない。待つ間の分は、返事が来たあとに 1 回だけ', async () => {
    const w = makeSearchWorld()
    const a = w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, undefined, 1)
    const gate = w.hold(IDS_URL, 1)
    w.edit(a.id, '会議の 1 回目')
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(gate.held.count).toBe(1))
    w.edit(a.id, '会議の 2 回目')
    push(w.changedNotice(GENERAL))
    push(w.changedNotice(GENERAL))
    push(w.changedNotice(GENERAL))
    await settle(100)
    expect(w.refreshCount()).toBe(base + 1)
    gate.open()
    // 待つ間の 3 つは、まとめてもう 1 回だけ。
    await waitFor(() => expect(w.refreshCount()).toBe(base + 2))
    await settle(100)
    expect(w.refreshCount()).toBe(base + 2)
    await waitFor(() => expect(cards()[0]?.textContent).toContain('会議の 2 回目'))
  })

  it('S06-M2 読み直しの返事にない札：外す（読めなくなった・なくなった）', async () => {
    const w = makeSearchWorld()
    w.add(SECRET, { body: '会議の秘密' })
    w.add(GENERAL, { body: '会議の general' })
    const base = await live(w, undefined, 2)
    w.makeUnreadable(SECRET)
    push(w.changedNotice(SECRET))
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    await waitFor(() => expect(cards()).toHaveLength(1))
    expect(screen.queryByText('会議の秘密')).toBeNull()
  })

  it('S06-M3 返信の残る消された親：読み直しの返事の deleted の印で「このメッセージは削除されました」', async () => {
    const w = makeSearchWorld()
    const parent = w.add(GENERAL, { body: '会議の親' })
    w.addReply(parent.id, { body: '残る返信' })
    const base = await live(w, undefined, 1)
    w.remove(parent.id)
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    await waitFor(() => expect(screen.getAllByText(S.DELETED)).toHaveLength(1))
    expect(screen.queryByText('会議の親')).toBeNull()
    expect(cards()).toHaveLength(1)
    expect(topLink(cards()[0] as HTMLElement)).toBeInTheDocument()
  })

  it('S06-M4 0 件のときの知らせ：何もしない（読み直しも探し直しもしない）', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: 'ほかの話' })
    await openSearch(searchPath({ q: '会議' }))
    await expectStatus(S.NONE)
    await connect()
    await settle(100)
    const searches = w.searchCount()
    push(w.changedNotice(RANDOM))
    push({ type: 'channels', workspace_id: 3 })
    push({ type: 'members', workspace_id: 3 })
    push({ type: 'resync' })
    await settle(150)
    expect(w.refreshCount()).toBe(0)
    expect(w.searchCount()).toBe(searches)
    await expectStatus(S.NONE)
  })

  it('S06-M（読み直しの呼び出しの形）ids は、出ている札の番号を「,」でつないだもの（重ならない・1〜100 個）', async () => {
    const w = makeSearchWorld()
    const xs = addMeetings(w, 4, RANDOM)
    await live(w, undefined, 4)
    const call = w.calls.find((c) => IDS_URL.test(`${c.method} ${c.url}`))
    expect(call).toBeDefined()
    expect(call?.url).toMatch(/^\/api\/workspaces\/3\/messages\?ids=\d+(,\d+){3}$/)
    expect(sorted(w.refreshes()[0] ?? [])).toEqual(sorted(ids(xs)))
  })
})

