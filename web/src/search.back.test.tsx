import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentLocation, renderApp, returnToTab, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { back, goToAgain, highlighted, mainRow, waitMainRow } from './test/jumpWorld.tsx'
import {
  DM_JIRO,
  GENERAL,
  LOUNGE,
  S,
  addMeetings,
  cardTop,
  cardWith,
  cards,
  countText,
  expectStatus,
  installLayoutSim,
  makeSearchWorld,
  openSearch,
  optionLabels,
  removeLayoutSim,
  resultsHeading,
  saburoP,
  scrollAncestors,
  searchPath,
  setupSearchSuite,
  settle,
  sidebarBox,
  topLink,
  userSelect,
  waitCards,
  wordsBox,
} from './test/searchWorld.tsx'
import { startNewPageForTest } from './search/searchMemory.ts'

// 移った場所を、画面に出た順に全部覚える（呼んだ時の場所はふくめない）。
function watchPlaces(): () => string[] {
  const places: string[] = []
  const probe = screen.getByTestId('location')
  new MutationObserver(() => places.push(probe.textContent ?? '')).observe(probe, { childList: true, subtree: true, characterData: true })
  return () => places
}

// 「かたまり 16 画面②：検索の画面（S-06）」のテスト（結果から会話へ移る・戻る・ブラウザに覚える）。
// 根拠は、画面設計書の S-06「移る」「戻ったとき（Q-238）」、機能定義書の F-19「そのメッセージへ移る」・F-02「ログアウトで、ブラウザに覚えたものを消す」、
// 場面の一覧（s06-scenes.md）だけ。覚える名前（sessionStorage の鍵）は設計書にないので、中身（結果の本文）で探す。
// 場面の番号：D1〜D8・L2〜L4・G1・K7・K8。

setupSearchSuite()

beforeEach(() => {
  installLayoutSim()
  // リンクを押したときの、ブラウザのページ移動（jsdom は未対応）は起こさない。
  document.addEventListener('click', preventNav)
})
afterEach(() => {
  removeLayoutSim()
  document.removeEventListener('click', preventNav)
})
function preventNav(e: Event) {
  // jsdom はページの外へ移れないので、リンクのクリックだけ止める（ボタンでのフォームの送信は止めない）。
  if (e.target instanceof Element && e.target.closest('a') !== null) {
    e.preventDefault()
  }
}

// 本文にその文字を含む値が入っている sessionStorage の鍵（検索の覚えを、鍵の名前に頼らず見つけるため）。
function storageKeysWith(text: string): string[] {
  const out: string[] = []
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i)
    if (key !== null && (sessionStorage.getItem(key) ?? '').includes(text)) {
      out.push(key)
    }
  }
  return out
}

function totalStored(): number {
  let sum = 0
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i)
    sum += (key ?? '').length + (sessionStorage.getItem(key ?? '') ?? '').length
  }
  return sum
}

// 会話 7 の発言（検索の結果の上に出す）を n 件作る。
function addGeneral(w: ReturnType<typeof makeSearchWorld>, n: number, word = '会議') {
  return Array.from({ length: n }, (_, i) => w.add(GENERAL, { body: `${word}の発言${i + 1}` }))
}

// ======================================================================
// D. 移る
// ======================================================================

describe('D1〜D5 移る', () => {
  it('S06-D1 本流の結果のリンク：/w/3/c/7?at=（通し番号）。移った先のメッセージが目立つ。履歴を 1 つ足す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const list = addGeneral(w, 40)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    const target = list[34] as (typeof list)[number]
    const link = topLink(cardWith('会議の発言35'))
    expect(link).toHaveAttribute('href', `/w/3/c/${GENERAL}?at=${target.seq}`)
    // 最新まで届く会話なので、at は、出たあとすぐに外れる。通った場所を全部覚えて、最初に at の場所へ移ったことを見る。
    const places = watchPlaces()
    await user.click(link)
    await waitFor(() => expect(places()[0]).toBe(`/w/3/c/${GENERAL}?at=${target.seq}`))
    const row = await waitMainRow(target.seq)
    await waitFor(() => expect(highlighted(row)).toBe(true))
    // 履歴を足している：戻ると、検索の画面。
    await back()
    await waitFor(() => expect(currentLocation()).toContain('/w/3/search'))
  })

  it('S06-D2 スレッドの返信の結果：?thread=（親）&thread_at=（返信の通し番号）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const parent = w.add(GENERAL, { body: '親の発言' })
    const reply = w.addReply(parent.id, { body: '会議の返信' })
    await openSearch(searchPath({ q: '会議の返信' }))
    await waitCards(1)
    const link = topLink(cards()[0] as HTMLElement)
    expect(link).toHaveAttribute('href', `/w/3/c/${GENERAL}?thread=${parent.id}&thread_at=${reply.seq}`)
    const places = watchPlaces()
    await user.click(link)
    await waitFor(() => expect(places()[0]).toBe(`/w/3/c/${GENERAL}?thread=${parent.id}&thread_at=${reply.seq}`))
    expect(await screen.findByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
  })

  it('S06-D3 戻ってから同じ結果をもう一度押す：読み直して（?around=）目立たせ直す（押すたびに openedAt が違う）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const list = addGeneral(w, 30)
    const seq = (list[24] as (typeof list)[number]).seq
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    await user.click(topLink(cardWith('会議の発言25')))
    await waitMainRow(seq)
    expect(w.jump.aroundCount()).toBe(1)
    await back()
    await waitFor(() => expect(currentLocation()).toContain('/w/3/search'))
    await waitCards(20)
    await user.click(topLink(cardWith('会議の発言25')))
    await waitFor(() => expect(w.jump.aroundCount()).toBe(2))
    await waitFor(() => expect(highlighted(mainRow(seq))).toBe(true))
  })

  it('S06-D3 今出ている場所と同じ結果をもう一度押した（場所が変わらない）：置き換えで移り、読み直す', async () => {
    const w = makeSearchWorld()
    const list = addGeneral(w, 30)
    const seq = (list[24] as (typeof list)[number]).seq
    const user = userEvent.setup()
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    await user.click(topLink(cardWith('会議の発言25')))
    await waitMainRow(seq)
    await goToAgain(`/w/3/c/${GENERAL}?at=${seq}`)
    await waitFor(() => expect(w.jump.aroundCount()).toBe(2))
  })

  it('S06-D4 探したあとに消された結果：移った先で「探したメッセージは見つかりません。…」を出す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const list = addGeneral(w, 30)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    const gone = list[24] as (typeof list)[number]
    // 画面は知らないうちに（知らせなしに）消された。
    w.remove(gone.id)
    await user.click(topLink(cardWith('会議の発言25')))
    await waitFor(() => expect(currentLocation()).toMatch(new RegExp(`^/w/3/c/${GENERAL}(\\?at=${gone.seq})?$`)))
    expect(await screen.findByText(S.NOT_FOUND_AT)).toBeInTheDocument()
  })

  it('S06-D4 入っていないパブリックチャンネルの結果：「のぞく」で移る（入力欄の場所に「参加する」）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const m = w.add(LOUNGE, { body: '会議のラウンジ' })
    await openSearch(searchPath({ q: '会議のラウンジ' }))
    await waitCards(1)
    expect(topLink(cards()[0] as HTMLElement)).toHaveAttribute('href', `/w/3/c/${LOUNGE}?at=${m.seq}`)
    await user.click(topLink(cards()[0] as HTMLElement))
    await waitFor(() => expect(currentLocation()).toMatch(new RegExp(`^/w/3/c/${LOUNGE}(\\?at=${m.seq})?$`)))
    expect(await screen.findByRole('button', { name: '参加する' })).toBeInTheDocument()
  })

  it('S06-D5 札の地・本文を押す：移る。本文の文字を選んでいるときは移らない', async () => {
    const w = makeSearchWorld()
    const list = addGeneral(w, 3)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    const card = cardWith('会議の発言2')
    const seq = (list[1] as (typeof list)[number]).seq
    const before = currentLocation()
    // 文字を選んでいる：移らない。
    const bodyText = Array.from(card.querySelectorAll('p, span, div')).find((el) => (el.textContent ?? '') === '会議の発言2') ?? card
    const range = document.createRange()
    range.selectNodeContents(bodyText)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.click(bodyText)
    await settle(60)
    await waitFor(() => expect(currentLocation()).toBe(before))
    // 選んでいなければ、本文を押しても移る。
    selection?.removeAllRanges()
    fireEvent.click(bodyText)
    await waitFor(() => expect(currentLocation()).toBe(`/w/3/c/${GENERAL}?at=${seq}`))
  })

  it('S06-D5 札の地（押せるものがない所）を押しても、同じリンクを押したのと同じ', async () => {
    const w = makeSearchWorld()
    const list = addGeneral(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    const card = cardWith('会議の発言1')
    fireEvent.click(card)
    await waitFor(() => expect(currentLocation()).toBe(`/w/3/c/${GENERAL}?at=${(list[0] as (typeof list)[number]).seq}`))
  })
})

// ======================================================================
// D6〜D8・L2〜L4 戻る
// ======================================================================

// 45 件の結果を出し、「さらに 20 件」を 1 回押して 40 件にし、30 番目の札を押して会話へ移る。
async function leaveFrom40(w: ReturnType<typeof makeSearchWorld>, user: ReturnType<typeof userEvent.setup>) {
  addGeneral(w, 45)
  await openSearch(searchPath({ q: '会議' }))
  await waitCards(20)
  await user.click(screen.getByRole('button', { name: S.MORE }))
  await waitCards(40)
  const pressed = cards()[29] as HTMLElement
  // 人が結果の列を下へ送った形（どの入れ物が scroll するかは作りによるので、祖先の全部を同じだけ送る）。
  scrollAncestors(pressed, 300)
  const topBefore = cardTop(pressed)
  const pressedText = pressed.textContent ?? ''
  await user.click(topLink(pressed))
  await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
  return { topBefore, pressedText }
}

describe('StrictMode（開発中の画面と同じ包み方。レビューで足した）', () => {
  // StrictMode は、部品をいったん外したことにして付け直し、効果を 2 回動かす。覚えの読み込み・人の一覧・読み直しが、
  // 2 回動いても壊れない（覚えを 2 回使って消す・同じ番号を 2 回頼む・フォーカスを取り上げる、をしない）ことを確かめる。
  it('S06-D6 StrictMode：戻ると覚えを使い（探し直さない）、押した札のリンクにフォーカス。人の一覧も読める。読み直しは決まりどおり', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addGeneral(w, 5)
    renderApp(searchPath({ q: '会議' }), { strict: true })
    await screen.findByLabelText(S.WORDS)
    await waitCards(5)
    await waitFor(() => expect(optionLabels(userSelect())).toContain('鈴木 次郎（@jiro）'))
    const pressed = cards()[2] as HTMLElement
    const pressedText = pressed.textContent ?? ''
    await user.click(topLink(pressed))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
    const searches = w.searchCount()
    const refreshBefore = w.refreshCount()
    await back()
    await waitCards(5)
    await settle(100)
    expect(w.searchCount()).toBe(searches)
    const again = cards().find((c) => c.textContent === pressedText) as HTMLElement
    await waitFor(() => expect(topLink(again)).toHaveFocus())
    // そのあと、出ている 5 件を読み直す（同じ番号を 2 回頼まない。決まりの確かめは setupSearchSuite）。
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(refreshBefore))
    expect(w.refreshes().at(-1)).toHaveLength(5)
    expect(optionLabels(userSelect())).toContain('鈴木 次郎（@jiro）')
  })
})

describe('D6 戻る（覚えあり）', () => {
  it('S06-D6 一覧の列の入力から探した結果へ戻った：押した札のリンクにフォーカス（「一覧から開いた」の印で、見出しへ移し直さない）', async () => {
    // 12-14 に本物のブラウザーで見つけた：一覧の列から開いた場所には、結果が出たら見出しへ移す印が付いていて、
    // 戻ったときもその印が残るため、押した札のリンクへ移したあとで見出しへ移し直していた。
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addGeneral(w, 5)
    await openSearch(searchPath())
    await user.type(sidebarBox(), '会議{Enter}')
    await waitCards(5)
    const pressed = cards()[2] as HTMLElement
    const pressedText = pressed.textContent ?? ''
    await user.click(topLink(pressed))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
    await back()
    await waitCards(5)
    await settle(100)
    const again = cards().find((c) => c.textContent === pressedText) as HTMLElement
    expect(topLink(again)).toHaveFocus()
  })

  it('S06-D6 読み足した分も戻る。押した札が同じ高さ。押した札のリンクにフォーカス。探し直さない。そのあと全部を読み直す（ids の呼び出し）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const { topBefore } = await leaveFrom40(w, user)
    const searchesBefore = w.searchCount()
    expect(searchesBefore).toBe(2)
    const refreshBefore = w.refreshCount()
    await back()
    await waitCards(40)
    // 探し直さない。
    await settle(100)
    expect(w.searchCount()).toBe(searchesBefore)
    await waitFor(() => expect(currentLocation()).toContain('/w/3/search'))
    // 押した札（30 番目）が、前と同じ高さ。リンクにフォーカス。
    const pressed = cards()[29] as HTMLElement
    expect(cardTop(pressed)).toBe(topBefore)
    await waitFor(() => expect(topLink(pressed)).toHaveFocus())
    // そのあと、出ている 40 件の全部を読み直す。
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(refreshBefore))
    expect(w.refreshes().at(-1)).toHaveLength(40)
    await expectStatus('40 件を表示しています。続きがあります。')
  })

  it('S06-L4 戻した結果から「さらに 20 件を表示」：覚えた続きの印（cursor）で読む', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    await leaveFrom40(w, user)
    await back()
    await waitCards(40)
    await user.click(screen.getByRole('button', { name: S.MORE }))
    await waitCards(45)
    expect(w.searches().at(-1)).toMatchObject({ q: '会議', cursor: 'c40' })
    await expectStatus(countText(45))
  })

  it('S06-L3 戻したあと画像などで高さが変わっても、人がスクロールするまでは、押した札を同じ高さに保つ（作りによる：ResizeObserver か画像の load で見る）', async () => {
    const observers: (() => void)[] = []
    class FakeResizeObserver {
      constructor(cb: () => void) {
        observers.push(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const user = userEvent.setup()
    const w = makeSearchWorld()
    w.add(GENERAL, {
      body: '会議の画像つき',
      attachments: [{ id: 41, kind: 'image', content_type: 'image/png', size_bytes: 1, file_name: 'p.png', width: 100, height: 100 }],
    })
    const { topBefore } = await leaveFrom40(w, user)
    await back()
    await waitCards(40)
    const pressed = cards()[29] as HTMLElement
    await waitFor(() => expect(cardTop(pressed)).toBe(topBefore))
    // 上の札の画像が読めて、押した札より上の高さが 120px 増えた形（札の位置の見立てを変える）。
    const img = cards()[0]?.querySelector('img')
    for (const cb of observers) {
      cb()
    }
    if (img !== null && img !== undefined) {
      fireEvent.load(img)
    }
    await settle(60)
    expect(cardTop(pressed)).toBe(topBefore)
  })
})

describe('D7 戻る（覚えなし）', () => {
  it('S06-D7 読み込み直した（ページを作り直した）：覚えを使わず、場所の条件で探し直す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    await leaveFrom40(w, user)
    const place = '/w/3/search?q=' + encodeURIComponent('会議')
    cleanup()
    // 読み込み直した：ページの印が変わる（本物では、モジュールが読み込み直されて変わる）。
    startNewPageForTest()
    renderApp(place)
    await screen.findByLabelText(S.WORDS)
    await waitCards(20)
    // 覚えてあっても、新しいページの履歴の場所とは結びつかない：探し直した。
    expect(w.searchCount()).toBe(3)
  })

  it('S06-D7 11 か所前：覚えは直近の 10 か所まで。古いものから消えているので、11 か所前の場所は、条件で探し直す（10 か所前までは、覚えを使う）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    for (let i = 1; i <= 11; i++) {
      w.add(GENERAL, { body: `ワード${i}番の発言` })
    }
    await openSearch(searchPath())
    for (let i = 1; i <= 11; i++) {
      await user.type(sidebarBox(), `ワード${i}番{Enter}`)
      await waitCards(1)
      await user.click(topLink(cards()[0] as HTMLElement))
      await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
    }
    expect(w.searchCount()).toBe(11)
    // 履歴：条件なしの検索・(検索・会話) × 11。いまは 11 番目の会話。1 つずつ戻る。
    for (let step = 0; step < 21; step++) {
      await back()
      await settle(30)
    }
    // いちばん古い（1 番目）の検索の場所に着いた。覚えがないので、条件で探し直す。
    await waitFor(() => expect(wordsBox()).toHaveValue('ワード1番'))
    await waitCards(1)
    expect(w.searchCount()).toBe(12)
    expect(w.searches().at(-1)?.q).toBe('ワード1番')
    // 途中の 2〜11 番目の場所では、覚えを使い、探し直さなかった（11 + 1 = 12 回だけ）。
  }, 120_000)

  it('S06-K7 別の人に替わった（C-11）：前の人の覚えを使わない。戻ったら、新しい人として条件で探し直す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    await leaveFrom40(w, user)
    const searches = w.searchCount()
    // ほかのタブで、別の人（佐藤）がログインした。このタブに戻ってきて、気づく。
    w.base.me = { id: saburoP.id, login_id: saburoP.login_id, display_name: saburoP.display_name }
    await returnToTab()
    await waitFor(() => expect(w.count(/^GET \/api\/me$/)).toBeGreaterThan(1))
    await settle(100)
    await back()
    await waitFor(() => expect(currentLocation()).toContain('/w/3/search'))
    await waitFor(() => expect(w.searchCount()).toBeGreaterThan(searches))
    // 前の人の 40 件は出さない（探し直した最初の 20 件）。
    await waitCards(20)
  })
})

describe('D8・L2 ブラウザに書けない', () => {
  it('S06-D8 sessionStorage に書けない：覚えずに移る（エラーにしない）。戻ったら探し直す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addGeneral(w, 25)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    // 大きい書き込み（結果の覚え）だけが、書けない（いっぱい・使えない）。
    const set = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (value.length > 800) {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
      set.call(this, key, value)
    })
    await user.click(topLink(cards()[3] as HTMLElement))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
    expect(screen.queryByText('画面の表示に失敗しました。最初の画面から開き直してください。')).toBeNull()
    const searches = w.searchCount()
    await back()
    await waitFor(() => expect(w.searchCount()).toBe(searches + 1))
    await waitCards(20)
  })

  it('S06-L2 sessionStorage がいっぱい：古い覚えから消して 1 回だけ書き直し、書けた。だめなら覚えずに移る（エラーにしない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    for (let i = 1; i <= 5; i++) {
      w.add(GENERAL, { body: `ワード${i}番の発言` })
    }
    await openSearch(searchPath())
    // 1 つ目の覚えの大きさを測って、入れ物の大きさを「覚え 2 つと少し」にする。
    await user.type(sidebarBox(), 'ワード1番{Enter}')
    await waitCards(1)
    const before = totalStored()
    await user.click(topLink(cards()[0] as HTMLElement))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
    const one = totalStored() - before
    expect(one).toBeGreaterThan(0)
    const limit = before + one * 2.5
    const set = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      const used = totalStored() - (this.getItem(key) ?? '').length
      if (used + value.length + key.length > limit) {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
      set.call(this, key, value)
    })
    for (let i = 2; i <= 5; i++) {
      await user.type(sidebarBox(), `ワード${i}番{Enter}`)
      await waitCards(1)
      await user.click(topLink(cards()[0] as HTMLElement))
      await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
    }
    // どれもエラーにならず移れた。いちばん新しい場所は、古い覚えを消して書けたので、戻ると覚えを使う（探し直さない）。
    expect(screen.queryByText('画面の表示に失敗しました。最初の画面から開き直してください。')).toBeNull()
    const searches = w.searchCount()
    await back()
    await waitFor(() => expect(wordsBox()).toHaveValue('ワード5番'))
    await waitCards(1)
    await settle(100)
    expect(w.searchCount()).toBe(searches)
  }, 60_000)
})

// ======================================================================
// G1・K8 ログアウト・ページの取っておき
// ======================================================================

describe('G1 ログアウトで検索の覚えを消す', () => {
  it('S06-G1 自分で押したログアウト（このタブ）：検索の覚え（sessionStorage）が消える', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addGeneral(w, 3)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    await user.click(topLink(cardWith('会議の発言2')))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
    // 覚えてある（本文を含む値がある）。
    expect(storageKeysWith('会議の発言2')).not.toEqual([])
    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(storageKeysWith('会議の発言')).toEqual([])
  })

  it('S06-G1 ほかのタブで自分でログアウトした知らせ（Q-69・Q-73）を受けたとき：検索の覚えが消える', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addGeneral(w, 3)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    await user.click(topLink(cardWith('会議の発言2')))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7(\?at=\d+)?$/))
    expect(storageKeysWith('会議の発言2')).not.toEqual([])
    w.base.me = null
    simulateLogoutInOtherTab(1)
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(storageKeysWith('会議の発言')).toEqual([])
  })
})

describe('K8 ページを作り直さずに戻した（pageshow の persisted）', () => {
  it('S06-K8 persisted の pageshow：出ている札の全部を読み直す（persisted でないときは読み直さない）', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 3, GENERAL)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    const base = w.refreshCount()
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }))
    })
    await settle(100)
    expect(w.refreshCount()).toBe(base)
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
    await waitFor(() => expect(w.refreshCount()).toBe(base + 1))
    expect(w.refreshes().at(-1)).toHaveLength(3)
  })

  it('S06-K8 結果から移った先から、ブラウザが取っておいたページとして戻ったとき：覚えた結果を出し、そのあと全部を読み直す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    await leaveFrom40(w, user)
    await back()
    await waitCards(40)
    const base = w.refreshCount()
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    expect(cards()).toHaveLength(40)
  })
})

void resultsHeading
void DM_JIRO
