import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { currentLocation, renderApp } from './test/helpers.tsx'
import { back, goTo, openPushed } from './test/jumpWorld.tsx'
import {
  DETAIL_URL,
  GENERAL,
  PEOPLE_URL,
  RANDOM,
  S,
  addMeetings,
  cards,
  convSelect,
  countText,
  down,
  expectStatus,
  goneP,
  locParams,
  locPath,
  makeSearchWorld,
  noStatus,
  openApp,
  openSearch,
  optionLabels,
  queryResultsList,
  railNavLink,
  resultsHeading,
  searchButton,
  searchHere,
  searchPath,
  selectedLabel,
  settle,
  setupSearchSuite,
  sidebarBox,
  userSelect,
  waitCards,
  wordsBox,
} from './test/searchWorld.tsx'

// 「かたまり 16 画面②：検索の画面（S-06）」のテスト（入り口・場所の条件・選ぶ箱）。
// 根拠は、画面設計書の S-06 と、機能定義書の F-19、場面の一覧（s06-scenes.md）だけ。画面の部品のコードは読んでいない。
// 作りに合わせず、設計書どおりに書いている。まだ画面がないので、今は落ちてよい。
//
// 場面の番号（テストの名前に入れている）：A1〜A10・G2・G3・H1〜H3・H6〜H8・K5・K6。
// A11〜A17・G4・H5 は search.errors.test.tsx、見え方は search.results.test.tsx、続きは search.more.test.tsx、
// 結果を出したあとの変化は search.live.test.tsx、移る・戻るは search.back.test.tsx、返事を待つ間の組み合わせは search.matrix.test.tsx。

setupSearchSuite()

// ======================================================================
// A. 開く・探す
// ======================================================================

describe('A 開く・探す（一覧の列の入力・場所）', () => {
  it('S06-A1 一覧の列の入力に「会議」を入れて Enter：/search?q=会議 に移って探す。入力は空に戻り、結果が出たら見出しにフォーカス', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 3)
    await openApp('/w/3/c/7')
    await user.type(sidebarBox(), '会議{Enter}')
    await waitCards(3)
    expect(locPath()).toBe('/w/3/search')
    expect(locParams().get('q')).toBe('会議')
    expect(locParams().get('conversation')).toBeNull()
    expect(locParams().get('user')).toBeNull()
    expect(w.searches().map((s) => s.q)).toEqual(['会議'])
    expect(sidebarBox()).toHaveValue('')
    await waitFor(() => expect(resultsHeading()).toHaveFocus())
    // 入れた言葉は、上の「探す言葉」にも出る。
    expect(wordsBox()).toHaveValue('会議')
  })

  it.each([
    ['空', ''],
    ['空白だけ', '   '],
    ['全角の空白だけ', '　　'],
  ])('S06-A2 一覧の列の入力が%sで Enter：条件なしの S-06。探さない。「探す言葉」にフォーカス', async (_name, text) => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openApp('/w/3/c/7')
    await user.click(sidebarBox())
    if (text !== '') {
      await user.keyboard(text)
    }
    await user.keyboard('{Enter}')
    await screen.findByLabelText(S.WORDS)
    expect(locPath()).toBe('/w/3/search')
    expect(locParams().toString()).toBe('')
    await waitFor(() => expect(wordsBox()).toHaveFocus())
    await settle()
    expect(w.searchCount()).toBe(0)
    expect(queryResultsList()).toBeNull()
  })

  it('S06-A3 URL を直接開く（条件あり）：同じ条件で探し、入力と選ぶ箱に条件が入っている', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2, RANDOM)
    await openSearch(searchPath({ q: '会議', conversation: RANDOM, user: 2 }))
    await waitCards(2)
    expect(w.searches()).toHaveLength(1)
    expect(w.searches()[0]).toMatchObject({ q: '会議', conversation: String(RANDOM), user: '2' })
    expect(wordsBox()).toHaveValue('会議')
    await waitFor(() => expect(selectedLabel(convSelect())).toBe('#random'))
    await waitFor(() => expect(selectedLabel(userSelect())).toBe('鈴木 次郎（@jiro）'))
  })

  it.each(['/w/3/search', '/w/3/search?q='])(
    'S06-A4 URL に条件がない（%s）：探さない。状態の 1 行も結果も出ない',
    async (path) => {
      const w = makeSearchWorld()
      addMeetings(w, 2)
      await openSearch(path)
      await settle()
      expect(w.searchCount()).toBe(0)
      expect(queryResultsList()).toBeNull()
      noStatus(S.SEARCHING)
      noStatus(S.NONE)
      expect(screen.queryByText(/件見つかりました/)).toBeNull()
      expect(screen.queryByText(/件を表示しています/)).toBeNull()
    },
  )

  const badConditions: [string, string, string][] = [
    ['user が数字でない', 'user=abc', 'user'],
    ['conversation が 0', 'conversation=0', 'conversation'],
    ['conversation が 0 で始まる', 'conversation=01', 'conversation'],
    ['conversation が 17 けた', 'conversation=12345678901234567', 'conversation'],
    ['user が 9007199254740991 をこえる', 'user=9007199254740992', 'user'],
    ['conversation に空白', 'conversation=%207', 'conversation'],
    ['user が全角の数字', 'user=%EF%BC%92', 'user'],
  ]
  it.each(badConditions)('S06-A5 URL の条件の形が合わない（%s）：その条件を外して場所を置き換える。履歴は増えない', async (_name, bad, key) => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openPushed('/w/3/c/7', `/w/3/search?q=${encodeURIComponent('会議')}&${bad}`)
    await waitCards(2)
    expect(locParams().get('q')).toBe('会議')
    expect(locParams().has(key)).toBe(false)
    expect(w.searches().every((s) => s.conversation === null && s.user === null)).toBe(true)
    // 履歴は増えていない：「戻る」で、その前の場所（会話）へ戻る。
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('S06-A5 同じ名前の条件が 2 つある（q も）：ないものとして外して場所を置き換える。履歴は増えない', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openPushed('/w/3/c/7', '/w/3/search?q=a&q=b&conversation=8&conversation=9')
    await screen.findByLabelText(S.WORDS)
    await waitFor(() => expect(locParams().has('q')).toBe(false))
    expect(locParams().has('conversation')).toBe(false)
    // q がなければ、条件なし：探さない。
    await settle()
    expect(w.searchCount()).toBe(0)
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('S06-A5 q は形を見ずにそのまま使う（長すぎる q も、サーバーの断りで出す。場所から外さない）', async () => {
    const w = makeSearchWorld()
    const long = 'あ'.repeat(101)
    await openSearch(searchPath({ q: long }))
    await waitFor(() => expect(w.searchCount()).toBe(1))
    expect(locParams().get('q')).toBe(long)
    expect(w.searches()[0]?.q).toBe(long)
  })

  it('S06-A6 URL の会話が選ぶ箱にない（一覧が届いたあと）：「（一覧にない会話）」を選んだ状態で、その条件のまま探す', async () => {
    const w = makeSearchWorld()
    await openSearch(searchPath({ q: '会議', conversation: 99 }))
    await waitFor(() => expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV))
    // 選ぶ箱の 2 番目に足す。
    expect(optionLabels(convSelect())[0]).toBe(S.ALL_CONVS)
    expect(optionLabels(convSelect())[1]).toBe(S.NO_LIST_CONV)
    await waitFor(() => expect(w.searches().some((s) => s.conversation === '99')).toBe(true))
    // サーバーが 404（A13）。
    expect((await screen.findAllByText(S.CONV_GONE)).length).toBeGreaterThan(0)
  })

  it('S06-A6・A7 「（一覧にない会話）」「（ワークスペースにいない人）」は、ほかを選んだだけでは消えない（選び直せる）。ほかを選んで探したら消す', async () => {
    // レビューで見つけた：選んでいる値から出すかを決めていたので、ほかを選んだ瞬間に消えて、選び直せなかった。
    const user = userEvent.setup()
    makeSearchWorld()
    await openSearch(searchPath({ q: '会議', conversation: 99, user: goneP.id }))
    await waitFor(() => expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV))
    await waitFor(() => expect(selectedLabel(userSelect())).toBe(S.NO_LIST_PERSON))
    await user.selectOptions(convSelect(), '')
    await user.selectOptions(userSelect(), '')
    expect(optionLabels(convSelect())).toContain(S.NO_LIST_CONV)
    expect(optionLabels(userSelect())).toContain(S.NO_LIST_PERSON)
    // 選び直せる。
    await user.selectOptions(convSelect(), '99')
    expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV)
    // 会話の箱だけ「すべて」にして探す：会話の箱からは消え、人の箱（変えていない）には残る。
    await user.selectOptions(convSelect(), '')
    await user.selectOptions(userSelect(), String(goneP.id))
    await user.click(searchButton())
    await waitFor(() => expect(locParams().get('conversation')).toBeNull())
    expect(optionLabels(convSelect())).not.toContain(S.NO_LIST_CONV)
    expect(optionLabels(userSelect())).toContain(S.NO_LIST_PERSON)
  })

  it('S06-A7 URL の人が、やめた人：「（ワークスペースにいない人）」を選んだ状態で探す（昔の発言が出る）', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: 'お世話になりました', user: goneP })
    await openSearch(searchPath({ user: goneP.id }))
    await waitFor(() => expect(selectedLabel(userSelect())).toBe(S.NO_LIST_PERSON))
    expect(optionLabels(userSelect())[1]).toBe(S.NO_LIST_PERSON)
    await waitCards(1)
    expect(w.searches()[0]).toMatchObject({ q: null, user: String(goneP.id) })
    expect(cards()[0]?.textContent).toContain('お世話になりました')
  })

  it('S06-A8 S-06 で条件を変えて「検索」：履歴を 1 つ足して探す。フォーカスは動かない。状態の 1 行で件数', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2, RANDOM, '会議')
    addMeetings(w, 3, RANDOM, '資料')
    await openPushed('/w/3/c/7', searchPath({ q: '会議' }))
    await waitCards(2)
    await searchHere(user, '資料')
    await waitCards(3)
    expect(locParams().get('q')).toBe('資料')
    await expectStatus(countText(3))
    // フォーカスは、押したボタンのまま（結果の見出しへ動かさない）。
    expect(searchButton()).toHaveFocus()
    // 履歴は 1 つ増えた：戻ると、前の条件の場所。
    await back()
    expect(locParams().get('q')).toBe('会議')
    expect(wordsBox()).toHaveValue('会議')
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('S06-A9 同じ条件で「検索」：場所を置き換えて探し直す（履歴は増えない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openPushed('/w/3/c/7', searchPath({ q: '会議' }))
    await waitCards(2)
    await user.click(searchButton())
    await waitFor(() => expect(w.searchCount()).toBe(2))
    expect(locParams().get('q')).toBe('会議')
    await waitCards(2)
    // 履歴は増えていない。
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('S06-A10 選ぶ箱を変えただけ：探さない（場所も変わらない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await waitFor(() => expect(optionLabels(convSelect()).length).toBeGreaterThan(2))
    const before = currentLocation()
    await user.selectOptions(convSelect(), '#general')
    await user.selectOptions(userSelect(), '鈴木 次郎（@jiro）')
    await settle()
    expect(w.searchCount()).toBe(1)
    await waitFor(() => expect(currentLocation()).toBe(before))
    // 「検索」を押すと、選んだ条件で探す。
    await user.click(searchButton())
    await waitFor(() => expect(w.searchCount()).toBe(2))
    expect(w.searches()[1]).toMatchObject({ q: '会議', conversation: String(GENERAL), user: '2' })
  })

  it('S06-A（選ぶ箱の中身）先頭は「すべての会話」「すべての人」。見出しで分けて並べ、プライベート・やめた人の DM に印を付ける', async () => {
    makeSearchWorld()
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(optionLabels(convSelect()).length).toBeGreaterThan(3))
    const labels = optionLabels(convSelect())
    expect(labels[0]).toBe(S.ALL_CONVS)
    expect(labels).toEqual(
      expect.arrayContaining(['#general', '#random', '#secret（プライベート）', '#lounge', '鈴木 次郎', '田中 去った（ワークスペースにいません）']),
    )
    // 入っているチャンネル → ほかのチャンネル → ダイレクトメッセージ の順。
    expect(labels.indexOf('#random')).toBeLessThan(labels.indexOf('#lounge'))
    expect(labels.indexOf('#lounge')).toBeLessThan(labels.indexOf('鈴木 次郎'))
    const groups = Array.from(convSelect().querySelectorAll('optgroup')).map((g) => g.label)
    expect(groups).toEqual(['チャンネル', 'ほかのチャンネル', 'ダイレクトメッセージ'])
    const people = optionLabels(userSelect())
    expect(people[0]).toBe(S.ALL_PEOPLE)
    expect(people[1]).toBe('自分（山田 太郎）')
    expect(people.slice(2)).toEqual(['鈴木 次郎（@jiro）', '佐藤 三郎（@saburo）'])
  })

  it('S06-A（一覧の列）S-06 にいる間、一覧の列のどの会話も「開いている」見た目にしない', async () => {
    makeSearchWorld()
    await openSearch(searchPath({ q: '会議' }))
    const nav = await screen.findByRole('navigation', { name: 'チャンネル' })
    await waitFor(() => expect(nav.querySelectorAll('a').length).toBeGreaterThan(0))
    expect(nav.querySelector('[aria-current="page"]')).toBeNull()
    // スレッドの列は出さない。
    expect(screen.queryByRole('heading', { name: 'スレッド' })).toBeNull()
  })
})

// ======================================================================
// G・H. 入力まわり
// ======================================================================

describe('G2 変換中の Enter では探さない', () => {
  it('S06-G2 一覧の列の入力：変換を確定するための Enter（isComposing）では、場所も移らず探さない。ふつうの Enter では探す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openApp('/w/3/c/7')
    await user.type(sidebarBox(), 'かいぎ')
    fireEvent.keyDown(sidebarBox(), { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true })
    await settle()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(w.searchCount()).toBe(0)
    // 文字は消えない。
    expect(sidebarBox()).toHaveValue('かいぎ')
    await user.keyboard('{Enter}')
    await screen.findByLabelText(S.WORDS)
    expect(locPath()).toBe('/w/3/search')
  })

  it('S06-G2 「探す言葉」：変換中の Enter では探さない。ふつうの Enter では探す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await user.clear(wordsBox())
    await user.type(wordsBox(), 'しりょう', { skipClick: true })
    fireEvent.keyDown(wordsBox(), { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true })
    await settle()
    expect(w.searchCount()).toBe(1)
    expect(locParams().get('q')).toBe('会議')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(w.searchCount()).toBe(2))
    expect(locParams().get('q')).toBe('しりょう')
  })
})

describe('G3 一覧が届く前に URL を開く', () => {
  it('S06-G3 メンバーの一覧が届く前：選ぶ箱は「読み込んでいます…」を選んだ状態。探すのは待たない。届いたら名前に替わる', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    const gate = w.hold(PEOPLE_URL)
    await openSearch(searchPath({ q: '会議', user: 2 }))
    expect(selectedLabel(userSelect())).toBe(S.LOADING)
    // 探すのは、一覧を待たずに始まる。
    await waitFor(() => expect(w.searchCount()).toBe(1))
    expect(w.searches()[0]).toMatchObject({ q: '会議', user: '2' })
    gate.open()
    await waitFor(() => expect(selectedLabel(userSelect())).toBe('鈴木 次郎（@jiro）'))
  })

  it('S06-G3 チャンネルの一覧が届く前：探すのは待たない。届いたら名前に替わる', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    const gate = w.hold(DETAIL_URL, 1)
    renderApp(searchPath({ q: '会議', conversation: RANDOM }))
    await waitFor(() => expect(w.searchCount()).toBe(1))
    expect(w.searches()[0]).toMatchObject({ q: '会議', conversation: String(RANDOM) })
    gate.open()
    await screen.findByLabelText(S.WORDS)
    await waitFor(() => expect(selectedLabel(convSelect())).toBe('#random'))
  })

  it('S06-G3 一覧を読めなかったら、選ぶ箱は「読み込んでいます…」のまま（探すのは場所の番号のまま続けられる）', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    w.when(PEOPLE_URL, down)
    await openSearch(searchPath({ q: '会議', user: 2 }))
    await waitCards(2)
    await settle(200)
    expect(selectedLabel(userSelect())).toBe(S.LOADING)
    expect(w.searches()[0]).toMatchObject({ user: '2' })
  })
})

describe('G3 一覧の「もう一度試す」とフォーカス（レビューで足した）', () => {
  it('S06-G3 一覧の「もう一度試す」を押したあと、読めるまでの間に検索の入力へ移った：読めてもフォーカスを見出しへ動かさない', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    w.when(DETAIL_URL, down, 1)
    renderApp(searchPath({ q: '会議' }))
    const retryButton = await screen.findByRole('button', { name: 'もう一度試す' })
    const gate = w.hold(DETAIL_URL, 1)
    await user.click(retryButton)
    await user.click(wordsBox())
    expect(document.activeElement).toBe(wordsBox())
    gate.open()
    await waitFor(() => expect(optionLabels(convSelect())).toContain('#random'))
    await settle(100)
    expect(document.activeElement).toBe(wordsBox())
  })

  it('S06-G3 一覧の「もう一度試す」を押して、そのまま読めた：ボタンが消えるので、フォーカスはワークスペースの名前へ', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    w.when(DETAIL_URL, down, 1)
    renderApp(searchPath({ q: '会議' }))
    await user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    await waitFor(() => expect(optionLabels(convSelect())).toContain('#random'))
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H1'))
  })
})

describe('H 記号・空白・戻る・続けて探す', () => {
  it.each(['a&b', '100%', '#general', '+', '"', 'a b/c?d=e', '会議　資料'])(
    'S06-H1・H2 記号・全角の空白（%s）が URL で崩れない：入力→場所→入力で同じ文字、送った q も同じ',
    async (word) => {
      const user = userEvent.setup()
      const w = makeSearchWorld()
      w.add(RANDOM, { body: `ここに ${word} がある` })
      await openApp('/w/3/c/7')
      fireEvent.change(sidebarBox(), { target: { value: word } })
      await user.type(sidebarBox(), '{Enter}')
      await screen.findByLabelText(S.WORDS)
      // 場所の q を読み戻すと、打った文字と同じ。
      expect(locParams().get('q')).toBe(word)
      expect(wordsBox()).toHaveValue(word)
      await waitFor(() => expect(w.searchCount()).toBeGreaterThan(0))
      expect(w.searches()[0]?.q).toBe(word)
    },
  )

  it('S06-H2 タブの入った q：入力→場所→入力で同じ文字、送った q も同じ', async () => {
    const w = makeSearchWorld()
    await openSearch(searchPath({ q: 'a\tb' }))
    expect(wordsBox()).toHaveValue('a\tb')
    await waitFor(() => expect(w.searchCount()).toBe(1))
    expect(w.searches()[0]?.q).toBe('a\tb')
    expect(locParams().get('q')).toBe('a\tb')
  })

  it('S06-H3 書き換えて「検索」を押さずに「戻る」：打ちかけを捨て、戻った先の場所の条件に戻る（選ぶ箱も）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await waitFor(() => expect(optionLabels(convSelect()).length).toBeGreaterThan(2))
    await goTo(searchPath({ q: '資料', conversation: RANDOM }))
    await waitFor(() => expect(wordsBox()).toHaveValue('資料'))
    await user.clear(wordsBox())
    await user.type(wordsBox(), '打ちかけ', { skipClick: true })
    await user.selectOptions(userSelect(), '佐藤 三郎（@saburo）')
    await back()
    expect(locParams().get('q')).toBe('会議')
    await waitFor(() => expect(wordsBox()).toHaveValue('会議'))
    expect(selectedLabel(convSelect())).toBe(S.ALL_CONVS)
    expect(selectedLabel(userSelect())).toBe(S.ALL_PEOPLE)
  })

  it('S06-H6 S-06 にいる間に一覧の列の入力から探す：履歴を足し、上の「探す言葉」も替わる', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2, RANDOM, '会議')
    addMeetings(w, 3, RANDOM, '資料')
    await openPushed('/w/3/c/7', searchPath({ q: '会議' }))
    await waitCards(2)
    await user.type(sidebarBox(), '資料{Enter}')
    await waitCards(3)
    expect(locParams().get('q')).toBe('資料')
    expect(wordsBox()).toHaveValue('資料')
    expect(sidebarBox()).toHaveValue('')
    await back()
    expect(locParams().get('q')).toBe('会議')
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('S06-H7 一覧の列で続けて 2 回探す：あとの言葉の結果だけ出す（前の返事があとから届いても使わない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2, RANDOM, '会議')
    addMeetings(w, 3, RANDOM, '資料')
    await openApp('/w/3/c/7')
    // 最初の 1 回（会議）の返事を止めておく。
    const gate = w.hold(/^GET \/api\/workspaces\/3\/search/, 1)
    await user.type(sidebarBox(), '会議{Enter}')
    await waitFor(() => expect(gate.held.count).toBe(1))
    await user.type(sidebarBox(), '資料{Enter}')
    await waitCards(3)
    gate.open()
    await settle(100)
    // 前の返事（会議の 2 件）に置き換わらない。
    expect(cards()).toHaveLength(3)
    expect(cards().every((c) => (c.textContent ?? '').includes('資料'))).toBe(true)
    expect(wordsBox()).toHaveValue('資料')
    await expectStatus(countText(3))
  })

  it('S06-H8 「（一覧にない会話）」を選んだまま、人だけ変えて探す：その選択肢は残る。会話の箱でほかを選んで探したら消える', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の話' })
    await openSearch(searchPath({ q: '会議', conversation: 99 }))
    await waitFor(() => expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV))
    await waitFor(() => expect(optionLabels(userSelect()).length).toBeGreaterThan(2))
    await user.selectOptions(userSelect(), '鈴木 次郎（@jiro）')
    await user.click(searchButton())
    await waitFor(() => expect(locParams().get('user')).toBe('2'))
    expect(locParams().get('conversation')).toBe('99')
    expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV)
    expect(optionLabels(convSelect())).toContain(S.NO_LIST_CONV)
    // 会話の箱でほかを選んで探したら、その選択肢は消える。
    await user.selectOptions(convSelect(), '#random')
    await user.click(searchButton())
    await waitFor(() => expect(locParams().get('conversation')).toBe(String(RANDOM)))
    await waitFor(() => expect(optionLabels(convSelect())).not.toContain(S.NO_LIST_CONV))
  })

  it('S06-H8 「（ワークスペースにいない人）」も同じ：会話だけ変えて探すと残り、人の箱でほかを選んで探すと消える', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    w.add(RANDOM, { body: 'さよなら', user: goneP })
    await openSearch(searchPath({ q: 'さよなら', user: goneP.id }))
    await waitFor(() => expect(selectedLabel(userSelect())).toBe(S.NO_LIST_PERSON))
    await waitFor(() => expect(optionLabels(convSelect()).length).toBeGreaterThan(2))
    await user.selectOptions(convSelect(), '#random')
    await user.click(searchButton())
    await waitFor(() => expect(locParams().get('conversation')).toBe(String(RANDOM)))
    expect(optionLabels(userSelect())).toContain(S.NO_LIST_PERSON)
    await user.selectOptions(userSelect(), '佐藤 三郎（@saburo）')
    await user.click(searchButton())
    await waitFor(() => expect(locParams().get('user')).toBe('5'))
    await waitFor(() => expect(optionLabels(userSelect())).not.toContain(S.NO_LIST_PERSON))
  })
})

// ======================================================================
// K. ほかの画面とのつながり（場所）
// ======================================================================

describe('K5・K6 場所・ワークスペース', () => {
  it.each(['/w/abc/search', '/w/0/search?q=a', '/w/9/search?q=a'])('S06-K5 %s：「見つかりません。」を出す（S-05 と同じ出し方）', async (path) => {
    makeSearchWorld()
    renderApp(path)
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: S.HEADING })).toBeNull()
  })

  it('S06-K6 探している間にワークスペースの列で別のワークスペースへ移る：前の返事は使わない（別のワークスペースに混ぜない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld({ second: true })
    addMeetings(w, 3)
    const gate = w.hold(/^GET \/api\/workspaces\/3\/search/, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(gate.held.count).toBe(1))
    await user.click(await railNavLink('デザイン'))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/4/))
    gate.open()
    await settle(100)
    // 前のワークスペースの結果は、どこにも出ない。
    expect(screen.queryByText(/会議の話/)).toBeNull()
    expect(cards()).toHaveLength(0)
  })

  it('S06-K6 ワークスペースの列で別へ移ったあと、元へ戻ると、探し直す（前の返事を残さない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld({ second: true })
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await user.click(await railNavLink('デザイン'))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/4/))
    await goTo(searchPath({ q: '会議' }))
    await waitCards(2)
    expect(w.searchCount()).toBeGreaterThanOrEqual(2)
  })
})
