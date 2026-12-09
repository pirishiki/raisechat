import { describe, expect, it } from 'vitest'
import { formatDateLine, formatTime, toRows, type MessageLike } from './messageRows.ts'

// メッセージの一覧に「名前を出すか」「日付の線を入れるか」を付ける部品のテスト（F-11 の「表示」）。
// 時刻は、時計の場所によらないよう、手元の時刻から作る（見る人の時計で日付を決める決まりのため）。

type Msg = MessageLike & { body: string }

// 手元の時計で 2026年12月9日（水）の時・分・秒から、ISO の文字を作る。
function iso(hour: number, minute: number, second = 0, day = 9): string {
  return new Date(2026, 11, day, hour, minute, second).toISOString()
}

function m(id: number, userId: number, createdAt: string): Msg {
  return { id, seq: id, userId, createdAt, body: `本文${id}` }
}

describe('toRows（名前を出すか・日付の線）', () => {
  it('0 件なら、0 件のまま', () => {
    expect(toRows<Msg>([])).toEqual([])
  })

  it('先頭は、必ず名前を出し、日付の線を付ける', () => {
    const rows = toRows([m(1, 1, iso(10, 0))])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.showHeader).toBe(true)
    expect(rows[0]?.dateLine).toBe('2026年12月9日（水）')
  })

  it('元のメッセージを、そのまま（同じ物として）持つ', () => {
    const first = m(1, 1, iso(10, 0))
    const second = m(2, 1, iso(10, 1))
    const rows = toRows([first, second])
    expect(rows[0]?.message).toBe(first)
    expect(rows[1]?.message).toBe(second)
  })

  it('同じ人が 5 分以内に続けたら、名前を出さず、日付の線もなし', () => {
    const rows = toRows([m(1, 1, iso(10, 0)), m(2, 1, iso(10, 4, 59))])
    expect(rows[1]?.showHeader).toBe(false)
    expect(rows[1]?.dateLine).toBeNull()
  })

  it('ちょうど 5 分は、まとめる', () => {
    const rows = toRows([m(1, 1, iso(10, 0)), m(2, 1, iso(10, 5))])
    expect(rows[1]?.showHeader).toBe(false)
  })

  it('5 分を 1 秒でもこえたら、名前を出す（日付の線はなし）', () => {
    const rows = toRows([m(1, 1, iso(10, 0)), m(2, 1, iso(10, 5, 1))])
    expect(rows[1]?.showHeader).toBe(true)
    expect(rows[1]?.dateLine).toBeNull()
  })

  it('5 分は「前のメッセージとの間」で数える。先頭からの合計ではない', () => {
    const rows = toRows([m(1, 1, iso(10, 0)), m(2, 1, iso(10, 4)), m(3, 1, iso(10, 8)), m(4, 1, iso(10, 12))])
    expect(rows.map((r) => r.showHeader)).toEqual([true, false, false, false])
  })

  it('前のメッセージと人がちがうときは、間が短くても名前を出す。戻ってきたときも出す', () => {
    const rows = toRows([m(1, 1, iso(10, 0)), m(2, 2, iso(10, 1)), m(3, 1, iso(10, 2))])
    expect(rows.map((r) => r.showHeader)).toEqual([true, true, true])
    expect(rows[1]?.dateLine).toBeNull()
    expect(rows[2]?.dateLine).toBeNull()
  })

  it('日付が変わったら、同じ人・3 分の間でも、名前を出し、新しい日付の線を付ける', () => {
    const rows = toRows([m(1, 1, iso(23, 58)), m(2, 1, iso(0, 1, 0, 10))])
    expect(rows[1]?.showHeader).toBe(true)
    expect(rows[1]?.dateLine).toBe('2026年12月10日（木）')
  })

  it('日付が変わるところにだけ、線を付ける', () => {
    const rows = toRows([
      m(1, 1, iso(9, 0)),
      m(2, 2, iso(12, 0)),
      m(3, 1, iso(23, 59)),
      m(4, 1, iso(0, 0, 0, 10)),
      m(5, 2, iso(8, 0, 0, 10)),
    ])
    expect(rows.map((r) => r.dateLine)).toEqual(['2026年12月9日（水）', null, null, '2026年12月10日（木）', null])
  })

  it('日付が変わるとき、前の人とちがう人でも、線を付ける', () => {
    const rows = toRows([m(1, 1, iso(23, 59)), m(2, 2, iso(0, 0, 0, 10))])
    expect(rows[1]?.showHeader).toBe(true)
    expect(rows[1]?.dateLine).toBe('2026年12月10日（木）')
  })

  it('年がかわるときも、日付の線を付ける', () => {
    const rows = toRows([
      m(1, 1, new Date(2026, 11, 31, 23, 59).toISOString()),
      m(2, 1, new Date(2027, 0, 1, 0, 0).toISOString()),
    ])
    expect(rows[1]?.showHeader).toBe(true)
    expect(rows[1]?.dateLine).toBe('2027年1月1日（金）')
  })
})

describe('formatTime（24 時間の「14:05」）', () => {
  it.each([
    [14, 5, '14:05'],
    [9, 3, '09:03'],
    [0, 0, '00:00'],
    [23, 59, '23:59'],
  ])('%i 時 %i 分は「%s」', (hour, minute, expected) => {
    expect(formatTime(iso(hour, minute))).toBe(expected)
  })
})

describe('formatDateLine（「2026年12月9日（水）」の形）', () => {
  it.each([
    [new Date(2026, 11, 9, 12, 0), '2026年12月9日（水）'],
    [new Date(2026, 11, 12, 12, 0), '2026年12月12日（土）'],
    [new Date(2026, 11, 13, 12, 0), '2026年12月13日（日）'],
    [new Date(2026, 0, 5, 12, 0), '2026年1月5日（月）'],
  ])('%s は「%s」。月も日も、0 でうめない', (date, expected) => {
    expect(formatDateLine(date.toISOString())).toBe(expected)
  })
})
