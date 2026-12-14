import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { currentLocation } from './test/helpers.tsx'
import {
  DM_GONE,
  DM_JIRO,
  GENERAL,
  RANDOM,
  S,
  SECRET,
  addMeetings,
  cardWith,
  cards,
  countText,
  expectStatus,
  goneP,
  jiroP,
  makeSearchWorld,
  marksIn,
  openSearch,
  saburoP,
  searchPath,
  setupSearchSuite,
  topLink,
  waitCards,
  wordsBox,
} from './test/searchWorld.tsx'

// 「かたまり 16 画面②：検索の画面（S-06）」のテスト（結果の見え方・当たった言葉の色・リンク）。
// 根拠は、画面設計書の S-06「下のまとまり：結果」と、機能定義書の F-19「言葉の分け方」、場面の一覧（s06-scenes.md）、
// 言葉の分け方の表（server/internal/message/testdata/search_words.json）だけ。
// 場面の番号：B1〜B6・G5・H4・I1〜I3・I5・I6・J1〜J3。
// 当たった言葉の色の囲みは、mark 要素として探す（作る側に決めてほしいこととして、報告に書いた）。

setupSearchSuite()

const WEEK = ['日', '月', '火', '水', '木', '金', '土']

// 見ている人の時計で、「2026年12月11日（金） 14:05」の形にする（設計書の例の曜日は、実際の日付とずれていたので、曜日は日付から数える）。
function expectedStamp(d: Date): RegExp {
  const hour = String(d.getHours())
  const min = String(d.getMinutes()).padStart(2, '0')
  return new RegExp(`${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${WEEK[d.getDay()]}） 0?${hour}:${min}`)
}

// ======================================================================
// B. 結果の見え方
// ======================================================================

describe('B1 札の上の行', () => {
  it('S06-B1 チャンネル（#名前）・プライベート（鍵の印と名前）・DM（相手の名前）・相手がいない DM・スレッドの返信', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '共通の言葉 チャンネル' })
    w.add(SECRET, { body: '共通の言葉 秘密' })
    w.add(DM_JIRO, { body: '共通の言葉 ダイレクト' })
    w.add(DM_GONE, { body: '共通の言葉 去った人', user: goneP })
    const parent = w.add(GENERAL, { body: '親の発言' })
    w.addReply(parent.id, { body: '共通の言葉 返信' })
    await openSearch(searchPath({ q: '共通の言葉' }))
    await waitCards(5)

    const channel = topLink(cardWith('チャンネル'))
    expect(channel.textContent).toContain('#random')
    expect(within(channel).queryByRole('img', { name: 'プライベート' })).toBeNull()

    const secret = topLink(cardWith('秘密'))
    expect(secret.textContent).toContain('secret')
    expect(within(secret).getByRole('img', { name: 'プライベート' })).toBeInTheDocument()

    // DM は、相手の表示名（「#」は付けない）。
    const dm = topLink(cardWith('ダイレクト'))
    expect(dm.textContent).toContain('鈴木 次郎')
    expect(dm.textContent).not.toContain('#')

    // 相手がいない DM も、相手の名前。
    const gone = topLink(cardWith('去った人'))
    expect(gone.textContent).toContain('田中 去った')

    // スレッドの返信は、会話の名前のあとに「スレッドの返信」。
    const reply = topLink(cardWith('返信'))
    expect(reply.textContent).toContain('#general')
    expect(reply.textContent).toContain(S.THREAD_REPLY)
    // 本流の発言には付かない。
    expect(channel.textContent).not.toContain(S.THREAD_REPLY)
  })
})

describe('B2 当たった言葉の色', () => {
  it('S06-B2 大文字小文字を区別しない。当たる所は全部（コード・リンクの文字の中も）', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: 'ABC abc Abc' })
    w.add(RANDOM, { body: '`コードの abc` と [リンクの Abc](https://example.com/x) と abc' })
    await openSearch(searchPath({ q: 'abc' }))
    await waitCards(2)
    expect(marksIn(cardWith('ABC abc Abc')).map((t) => t.toLowerCase())).toEqual(['abc', 'abc', 'abc'])
    expect(marksIn(cardWith('ABC abc Abc'))).toEqual(['ABC', 'abc', 'Abc'])
    const second = cardWith('と')
    // コードの中・リンクの文字の中・ふつうの文字、の 3 か所。
    expect(marksIn(second)).toHaveLength(3)
    const code = second.querySelector('code')
    expect(code === null ? 0 : marksIn(code).length).toBe(1)
    const link = within(second).getByRole('link', { name: /リンクの/ })
    expect(marksIn(link)).toHaveLength(1)
  })

  it('S06-B2 言葉なし（人だけで絞り込んだ）では、色をつけない', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の話', user: saburoP })
    await openSearch(searchPath({ user: saburoP.id }))
    await waitCards(1)
    expect(marksIn(cards()[0] as HTMLElement)).toEqual([])
    expect(cards()[0]?.querySelectorAll('mark')).toHaveLength(0)
  })

  it('S06-H4 色は、出ている結果を探したときの言葉。入力を打ち直しただけでは変わらない', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2, RANDOM, '会議')
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await user.clear(wordsBox())
    await user.type(wordsBox(), 'の話', { skipClick: true })
    for (const card of cards()) {
      expect(marksIn(card)).toEqual(['会議'])
    }
    // 「検索」を押すと、新しい言葉で探し直し、新しい言葉に色がつく。
    await user.click(screen.getByRole('button', { name: S.SEARCH }))
    await waitFor(() => expect(marksIn(cards()[0] as HTMLElement)).toEqual(['の話']))
  })
})

// 言葉の分け方の表（サーバーのテスト SplitSearchWords と、同じファイルを読む）。
type SplitCase = { name: string; input: string; words: string[] }
const splitFiles = import.meta.glob<string>('../../server/internal/message/testdata/search_words.json', {
  query: '?raw',
  import: 'default',
  eager: true,
})
const splitCases: SplitCase[] = JSON.parse(Object.values(splitFiles)[0] ?? '[]') as SplitCase[]

describe('B3 言葉の分け方（サーバーと同じ表）', () => {
  it('S06-B3 表を読めている（作る側が、server/internal/message/testdata/search_words.json に置く）', () => {
    expect(Object.keys(splitFiles)).toHaveLength(1)
    expect(splitCases.length).toBeGreaterThanOrEqual(15)
    for (const c of splitCases) {
      expect(typeof c.name).toBe('string')
      expect(typeof c.input).toBe('string')
      expect(Array.isArray(c.words)).toBe(true)
    }
  })

  it.each(splitCases.map((c) => [c.name, c] as const))('S06-B3 %s：表の words のとおりに色をつける', async (_name, c) => {
    const w = makeSearchWorld()
    // 本文には、表の言葉を 〈…〉 で囲んで並べる（言葉どうしが重ならない）。
    w.add(RANDOM, { body: c.words.map((x) => `〈${x}〉`).join(' ') + ' 〈関係ない〉' })
    w.matchAll = true
    await openSearch(searchPath({ q: c.input, conversation: RANDOM }))
    await waitCards(1)
    expect(w.searches()[0]?.q ?? '').toBe(c.input)
    const marks = marksIn(cards()[0] as HTMLElement)
    expect(marks).toEqual(c.words)
  })
})

describe('B4 見るだけ', () => {
  it('S06-B4 本文・添付・リアクション・「返信 n 件」は会話と同じ見た目。押せるのは添付の画像・動画・本文のリンク・コードの枠だけ。メッセージの操作のボタンは出ない', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const m = w.add(RANDOM, {
      body: '会議の資料 [リンク](https://example.com/a)\n\n```\nconst a = 1\n```',
      attachments: [{ id: 11, kind: 'image', content_type: 'image/png', size_bytes: 100, file_name: 'zu.png', width: 100, height: 80 }],
      reactions: [{ emoji: '👍', count: 3, mine: false, users: [{ id: 2, display_name: '鈴木 次郎' }] }],
    })
    w.addReply(m.id, { body: '返信その 1' })
    w.addReply(m.id, { body: '返信その 2' })
    await openSearch(searchPath({ q: '会議の資料' }))
    await waitCards(1)
    const card = cards()[0] as HTMLElement
    // 本文・添付・リアクション・「返信 2 件」が出ている。
    expect(card.textContent).toContain('会議の資料')
    expect(within(card).getByRole('button', { name: /zu\.png/ })).toBeInTheDocument()
    expect(card.textContent).toContain('👍')
    expect(card.textContent).toMatch(/👍\s*3/)
    expect(card.textContent).toMatch(/返信 2 件/)
    // 押せない形：リアクションも「返信 2 件」も、ボタンではない。
    expect(within(card).queryByRole('button', { name: /👍/ })).toBeNull()
    expect(within(card).queryByRole('button', { name: /返信 2 件/ })).toBeNull()
    // メッセージの操作は、マウスを乗せても、キーボードで入っても出ない。
    await user.hover(card)
    for (const name of ['リアクションを付ける', 'スレッドで返信', '編集', '削除']) {
      expect(within(card).queryByRole('button', { name })).toBeNull()
    }
    expect(within(card).queryByRole('button', { name: '+' })).toBeNull()
    // 本文の中のリンクは、会話と同じく開ける。
    expect(within(card).getByRole('link', { name: /^リンク/ })).toHaveAttribute('href', 'https://example.com/a')
  })

  it('S06-B4 自分の発言にも、編集・削除の操作は出ない', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '自分の会議', user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(1)
    const card = cards()[0] as HTMLElement
    await user.hover(card)
    await user.tab()
    expect(within(card).queryByRole('button', { name: '編集' })).toBeNull()
    expect(within(card).queryByRole('button', { name: '削除' })).toBeNull()
  })
})

describe('B5・B6・I6 日時・まとめない・時計', () => {
  it('S06-B5 日時は「2026年12月11日（曜日） 14:05」の形で、見ている人の時計の日付と時刻', async () => {
    const w = makeSearchWorld()
    const d = new Date(2026, 11, 11, 14, 5)
    w.add(RANDOM, { body: '会議の時刻', created_at: d.toISOString() })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(1)
    expect((cards()[0] as HTMLElement).textContent).toMatch(expectedStamp(d))
    expect(within(cards()[0] as HTMLElement).getByText(expectedStamp(d))).toBeInTheDocument()
  })

  it('S06-B6 同じ人が 1 分おきに続けて発言しても、まとめない（札ごとにアバター（頭文字の丸）と名前を出す）', async () => {
    const w = makeSearchWorld()
    const t = new Date(2026, 11, 10, 10, 0)
    for (let i = 0; i < 3; i++) {
      w.add(RANDOM, { body: `会議の続き${i}`, created_at: new Date(t.getTime() + i * 60_000).toISOString() })
    }
    await openSearch(searchPath({ q: '会議の続き' }))
    await waitCards(3)
    for (const card of cards()) {
      expect(within(card).getByText(jiroP.display_name)).toBeInTheDocument()
      expect(card.querySelector('[data-avatar-color], img')).not.toBeNull()
    }
  })

  it('S06-I6 0 時をまたぐ発言の日付は、見ている人の時計（23:59 は前の日、0:01 は次の日）', async () => {
    const w = makeSearchWorld()
    const before = new Date(2026, 11, 10, 23, 59)
    const after = new Date(2026, 11, 11, 0, 1)
    w.add(RANDOM, { body: '会議の前', created_at: before.toISOString() })
    w.add(RANDOM, { body: '会議の後', created_at: after.toISOString() })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    expect(cardWith('会議の前').textContent).toMatch(expectedStamp(before))
    expect(cardWith('会議の後').textContent).toMatch(expectedStamp(after))
    expect(cardWith('会議の前').textContent).toContain('2026年12月10日')
    expect(cardWith('会議の後').textContent).toContain('2026年12月11日')
  })

  it('S06-B（編集済み）編集したメッセージには「（編集済み）」を出す', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: '会議の直し', edited_at: new Date(2026, 11, 10, 12, 0).toISOString() })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(1)
    expect((cards()[0] as HTMLElement).textContent).toContain('（編集済み）')
  })
})

// ======================================================================
// G5・I1〜I3 色のつけ方の細かいところ
// ======================================================================

describe('G5 英字の大文字小文字のそろえ方（1 文字ずつ小文字に直し、1 文字のままのものだけ使う）', () => {
  async function marked(body: string, q: string): Promise<{ marks: string[]; card: HTMLElement }> {
    // 1 つのテストの中で何度も出すので、前に出した画面は片づける。
    cleanup()
    const w = makeSearchWorld()
    w.add(RANDOM, { body })
    w.matchAll = true
    await openSearch(searchPath({ q, conversation: RANDOM }))
    await waitCards(1)
    const card = cards()[0] as HTMLElement
    return { marks: marksIn(card), card }
  }

  it('S06-G5 「İ」：直すと 2 文字になるので、そのままの形で比べる（I には色がつかず、İ には色がつく）', async () => {
    const a = await marked('Istanbul İstanbul', 'İ')
    expect(a.marks).toEqual(['İ'])
  })

  it('S06-G5 「i」で探したとき、「İ」には色をつけない（I には色がつく）', async () => {
    const a = await marked('Istanbul İstanbul', 'i')
    expect(a.marks).toEqual(['I'])
  })

  it('S06-G5 位置は元の文字で数える：「İ」の前にあっても、色の位置がずれず、別の所に色がつかない', async () => {
    const { marks, card } = await marked('İİİ 会議 İ会議', '会議')
    expect(marks).toEqual(['会議', '会議'])
    const first = card.querySelector('mark')
    expect(first?.previousSibling?.textContent ?? '').toMatch(/İİİ $/)
  })

  it('S06-G5 語末の「Σ」：前後で形の変わる文字なので、そのままの形で比べる（σ で探しても Σ には色をつけない）', async () => {
    const a = await marked('ΟΔΟΣ Σ σ ς', 'σ')
    expect(a.marks).toEqual(['σ'])
  })

  it('S06-G5 「Σ」で探すと、Σ にだけ色がつく', async () => {
    const a = await marked('ΟΔΟΣ Σ σ', 'Σ')
    expect(a.marks).toEqual(['Σ', 'Σ'])
  })

  it('S06-G5 「ẞ」：直すと 1 文字の「ß」なので、ẞ と ß の両方に色がつく', async () => {
    const a = await marked('ẞ ß s', 'ß')
    expect(a.marks).toEqual(['ẞ', 'ß'])
    const b = await marked('ẞ ß s', 'ẞ')
    expect(b.marks).toEqual(['ẞ', 'ß'])
  })

  it('S06-G5 全角の「Ａ」：直すと全角の「ａ」。全角と半角は別の文字（a では Ａ に色がつかない）', async () => {
    const full = await marked('Ａ ａ A a', 'ａ')
    expect(full.marks).toEqual(['Ａ', 'ａ'])
    const half = await marked('Ａ ａ A a', 'a')
    expect(half.marks).toEqual(['A', 'a'])
  })
})

describe('I1〜I3 色の囲みのまとめ方', () => {
  async function marked(body: string, q: string): Promise<{ marks: string[]; card: HTMLElement }> {
    // 1 つのテストの中で何度も出すので、前に出した画面は片づける。
    cleanup()
    const w = makeSearchWorld()
    w.add(RANDOM, { body })
    w.matchAll = true
    await openSearch(searchPath({ q, conversation: RANDOM }))
    await waitCards(1)
    const card = cards()[0] as HTMLElement
    return { marks: marksIn(card), card }
  }

  it('S06-I1 言葉が重なる（「会」と「会議」）：1 つの囲み', async () => {
    const a = await marked('今日の会議です', '会 会議')
    expect(a.marks).toEqual(['会議'])
  })

  it('S06-I1 言葉が続く（「会」と「議」）：1 つの囲み', async () => {
    const a = await marked('今日の会議です', '会 議')
    expect(a.marks).toEqual(['会議'])
  })

  it('S06-I2 リンクの行き先にだけ当たる：色なしで出す（結果は出す）', async () => {
    const a = await marked('[資料はこちら](https://example.com/kaigi)', 'kaigi')
    expect(a.marks).toEqual([])
    expect(a.card.textContent).toContain('資料はこちら')
  })

  it('S06-I3 マークダウンの記号をまたぐ（`**会**議` の「会議」）：見えている文字が続いていれば囲む', async () => {
    const a = await marked('**会**議の予定', '会議')
    expect(a.marks.join('')).toBe('会議')
    // 太字はそのまま残る。
    expect(a.card.querySelector('.msg-body strong')?.textContent).toBe('会')
  })

  it('S06-I3 絵文字（サロゲートペア）・ZWJ の並び・合わせ文字を壊さない', async () => {
    const a = await marked('😀会議😀 👨‍👩‍👧会議 café会議', '会議')
    expect(a.marks).toEqual(['会議', '会議', '会議'])
    expect(a.card.textContent).toContain('😀会議😀')
    expect(a.card.textContent).toContain('👨‍👩‍👧')
    expect(a.card.textContent).toContain('café')
    const b = await marked('😀 と 😀', '😀')
    expect(b.marks).toEqual(['😀', '😀'])
  })

  it.each([
    ['ZWJ の家族の絵文字の中の 1 人', '前👨\u200d👩\u200d👧後', '👩', ['👨\u200d👩\u200d👧']],
    ['e と合わせるアクセント（2 つの符号で 1 文字）の e まで', 'cafe\u0301です', 'cafe', ['cafe\u0301']],
    ['旗（2 つの符号で 1 文字）の片方', '日本🇯🇵です', '🇯', ['🇯🇵']],
    ['2 つの旗にまたがる', '🇯🇵🇺🇸', '🇵🇺', ['🇯🇵🇺🇸']],
    ['肌の色を変えた絵文字の、元の絵文字', 'いいね👍🏽', '👍', ['👍🏽']],
  ])('S06-I3 見た目の 1 文字の途中に当たる（%s）：その 1 文字全部を囲む（Q-254。文字を割った囲みにしない）', async (_name, body, q, want) => {
    const a = await marked(body, q)
    expect(a.marks).toEqual(want)
    expect(a.card.textContent).toContain(body)
  })

  it('S06-I3 メンションは表示名で出るので、@ユーザー ID で探しても色はつかない', async () => {
    const w = makeSearchWorld()
    w.add(RANDOM, { body: 'こんにちは @jiro さん', mentions: [{ id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active: true }] })
    await openSearch(searchPath({ q: '@jiro' }))
    await waitCards(1)
    expect(marksIn(cards()[0] as HTMLElement)).toEqual([])
    expect((cards()[0] as HTMLElement).textContent).toContain('@鈴木 次郎')
  })

  it.todo('S06-I5 長い本文・長いコード・長い URL が札の外にはみ出さない（jsdom には配置がない。目で見るのは Playwright で、長い URL・長い 1 行のコード・長い英単語の 3 つを 375px と広い幅で）')
})

// ======================================================================
// J. 札のリンク
// ======================================================================

describe('J1〜J3 リンクの押し方', () => {
  async function onePage() {
    const w = makeSearchWorld()
    const m = w.add(GENERAL, { body: '会議の発言' })
    // 結果をクリックしても、ブラウザのページ移動（jsdom の未対応の移動）は起こさない。
    document.addEventListener('click', preventNav)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(1)
    return { w, m }
  }
  function preventNav(e: Event) {
    // jsdom はページの外へ移れないので、リンクのクリックだけ止める（ボタンでのフォームの送信は止めない）。
    if (e.target instanceof Element && e.target.closest('a') !== null) {
      e.preventDefault()
    }
  }

  it('S06-J1 Ctrl・Shift・Meta・真ん中のボタンで押したとき：この画面は移らない。リンクの href は本当の場所', async () => {
    const { m } = await onePage()
    const link = topLink(cards()[0] as HTMLElement)
    expect(link).toHaveAttribute('href', `/w/3/c/${GENERAL}?at=${m.seq}`)
    const before = currentLocation()
    for (const init of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { button: 1 }]) {
      fireEvent.click(link, init)
    }
    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    await waitFor(() => expect(currentLocation()).toBe(before))
    document.removeEventListener('click', preventNav)
  })

  it('S06-J2 画像・動画を押す：移らない（画像は大きく見る窓が開く）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    w.add(GENERAL, {
      body: '会議の写真',
      attachments: [
        { id: 21, kind: 'image', content_type: 'image/png', size_bytes: 10, file_name: 'a.png', width: 100, height: 100 },
        { id: 22, kind: 'video', content_type: 'video/mp4', size_bytes: 10, file_name: 'b.mp4', width: 100, height: 100 },
      ],
    })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(1)
    const before = currentLocation()
    const card = cards()[0] as HTMLElement
    await user.click(within(card).getByRole('button', { name: /a\.png/ }))
    await waitFor(() => expect(currentLocation()).toBe(before))
    expect(await screen.findByRole('dialog', { name: /a\.png/ })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    const video = card.querySelector('video')
    expect(video).not.toBeNull()
    fireEvent.click(video as HTMLVideoElement)
    await waitFor(() => expect(currentLocation()).toBe(before))
  })

  it('S06-J3 リアクション・「返信 n 件」の文を押す：札と同じく、そのメッセージへ移る', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    const m = w.add(GENERAL, {
      body: '会議の反応',
      reactions: [{ emoji: '👍', count: 2, mine: false, users: [] }],
    })
    w.addReply(m.id, { body: '返信ひとつ' })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(1)
    const card = cards()[0] as HTMLElement
    await user.click(within(card).getByText(/👍/))
    await waitFor(() => expect(currentLocation()).toMatch(new RegExp(`^/w/3/c/${GENERAL}(\\?at=${m.seq})?$`)))
  })

  it('S06-J（キーボード）札ごとにリンク 1 つに止まり、札の中の添付・本文のリンク・コードの枠は、その次に止まる', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    // 結果は新しい順。リンクと画像のある発言を、あとから足して 1 枚目にする。
    w.add(RANDOM, { body: '会議の 2 つ目' })
    w.add(RANDOM, { body: '会議 [リンク](https://example.com/x)', attachments: [{ id: 31, kind: 'image', content_type: 'image/png', size_bytes: 1, file_name: 'k.png', width: 10, height: 10 }] })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    const [first, second] = cards() as [HTMLElement, HTMLElement]
    topLink(first).focus()
    await user.tab()
    expect(first.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(topLink(first))
    await user.tab()
    await user.tab()
    // 次の札のリンクへ。
    expect(document.activeElement).toBe(topLink(second))
  })
})

void expectStatus
void countText
