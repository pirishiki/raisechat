import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import raw from './emojiData.json'
import { normalizeForSearch, searchEmojis, toEmojiData } from './emojiData.ts'

// 絵文字のデータ（要件定義書の Q-139・Q-140）。

type Raw = Parameters<typeof toEmojiData>[0]
const data = toEmojiData(raw as unknown as Raw)

describe('絵文字のデータ', () => {
  it('画面のデータと、サーバーの一覧（server/internal/message/emojis.txt）が、同じ絵文字を同じ順で持つ（Q-140）', () => {
    // テストは web のフォルダーで動く（画面の test の場所の決まりと同じ）。
    const path = join(process.cwd(), '..', 'server', 'internal', 'message', 'emojis.txt')
    const server = readFileSync(path, 'utf8').split('\n').filter((line) => line !== '')
    expect(server).toEqual(data.emojis.map((e) => e.emoji))
  })

  it('版は emojibase-data 18.0.0 で、種類は「コンポーネント」を除いた 9 つ（画面設計書の見出しと同じ）', () => {
    expect((raw as unknown as Raw).version).toBe('18.0.0')
    expect(data.groups).toEqual([
      'スマイリーと感情',
      '人と体',
      '動物と自然',
      '飲み物・食べ物',
      '旅行・場所',
      'アクティビティ',
      '物',
      '記号',
      '旗',
    ])
  })

  it('絵文字の版は 15.1 まで（新しい版は、多くの PC・スマホの文字で四角に見える。Q-139・F-17「使える絵文字」）', async () => {
    // 版は、元のデータ（emojibase-data の data.json）の version で確かめる（作った台本の数え方を信じない）。
    const full = (await import('emojibase-data/ja/data.json')).default as unknown as { emoji: string; version: number }[]
    const versionOf = new Map(full.map((e) => [e.emoji, e.version]))
    const tooNew = data.emojis.filter((e) => !((versionOf.get(e.emoji) ?? Infinity) <= 15.1))
    expect(tooNew.map((e) => e.emoji)).toEqual([])
    // 2026-12 に Windows 11 で四角になった「ひび割れた顔」（版 17）は入っていない。
    expect(data.emojis.some((e) => e.name === 'ひび割れた顔')).toBe(false)
    // 15.1 までのものは入っている（絞りすぎていない）。例：🐦‍🔥 不死鳥（15.1）・🫨 震える顔（15.0）。
    expect(data.emojis.map((e) => e.emoji)).toEqual(expect.arrayContaining(['🐦‍🔥', '🫨']))
  })

  it('肌の色を変えた絵文字は入っていない（L-27）', () => {
    const skin = /[\u{1F3FB}-\u{1F3FF}]/u
    expect(data.emojis.filter((e) => skin.test(e.emoji))).toEqual([])
  })

  it('同じ絵文字は 2 回ない・一番長いものも DB の上限（64 バイト）に入る', () => {
    const all = data.emojis.map((e) => e.emoji)
    expect(new Set(all).size).toBe(all.length)
    const longest = Math.max(...all.map((e) => new TextEncoder().encode(e).length))
    expect(longest).toBeLessThanOrEqual(64)
  })
})

describe('絵文字を探す', () => {
  it('カタカナとひらがなを同じと見る', () => {
    expect(normalizeForSearch('ハート')).toBe('はーと')
    const a = searchEmojis(data, 'ハート')?.map((e) => e.emoji)
    const b = searchEmojis(data, 'はーと')?.map((e) => e.emoji)
    expect(a).toEqual(b)
    expect(a).toContain('❤️')
  })

  it('タグでも見つかる（「いいね」で 👍）', () => {
    expect(searchEmojis(data, 'いいね')?.map((e) => e.emoji)).toContain('👍')
  })

  it('空白で区切ると、全部の言葉を含むものだけ', () => {
    const both = searchEmojis(data, '猫 顔') ?? []
    expect(both.length).toBeGreaterThan(0)
    expect(both.every((e) => e.search.includes('猫') && e.search.includes('顔'))).toBe(true)
  })

  it('空・空白だけなら null（種類ごとに全部を出す）。当てはまらなければ空', () => {
    expect(searchEmojis(data, '')).toBeNull()
    expect(searchEmojis(data, '   ')).toBeNull()
    expect(searchEmojis(data, 'zzzzqqqq')).toEqual([])
  })
})
