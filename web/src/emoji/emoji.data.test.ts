import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import raw from './emojiData.json'
import { findCells, normalizeForSearch, searchEmojis, toEmojiData, withTone } from './emojiData.ts'

// 絵文字のデータ（要件定義書の Q-139・Q-140）。

type Raw = Parameters<typeof toEmojiData>[0]
const data = toEmojiData(raw as unknown as Raw)

describe('絵文字のデータ', () => {
  it('画面のデータと、サーバーの一覧（server/internal/message/emojis.txt）が、同じ絵文字を同じ順で持つ（Q-140。肌の色を変えた 5 つは、元のすぐ後ろ。Q-530）', () => {
    // テストは web のフォルダーで動く（画面の test の場所の決まりと同じ）。
    const path = join(process.cwd(), '..', 'server', 'internal', 'message', 'emojis.txt')
    const server = readFileSync(path, 'utf8').split('\n').filter((line) => line !== '')
    expect(server).toEqual(data.emojis.flatMap((e) => [e.emoji, ...e.skins]))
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

  it('肌の色を変えた文字は、元の絵文字としては並ばず、変えられる 323 個が薄い → 濃いの 5 つを持つ（Q-530・Q-531 の⑭）', async () => {
    const skin = /[\u{1F3FB}-\u{1F3FF}]/u
    expect(data.emojis.filter((e) => skin.test(e.emoji))).toEqual([])
    const toned = data.emojis.filter((e) => e.skins.length > 0)
    expect(toned.length).toBe(323)
    // 元のデータと、1 つずつ突き合わせる：同じ絵文字の、その番号の一色の変種で、版が 15.1 まで。
    type Skin = { emoji: string; tone: number | number[]; version: number }
    const full = (await import('emojibase-data/ja/data.json')).default as unknown as { emoji: string; skins?: Skin[] }[]
    const skinsOf = new Map(full.map((e) => [e.emoji, e.skins ?? []]))
    const wrong = data.emojis.flatMap((e) => {
      const single = (skinsOf.get(e.emoji) ?? []).filter((s) => typeof s.tone === 'number' && s.version <= 15.1)
      const want = single.sort((a, b) => Number(a.tone) - Number(b.tone)).map((s) => s.emoji)
      return JSON.stringify(want) === JSON.stringify(e.skins) ? [] : [e.emoji]
    })
    expect(wrong).toEqual([])
  })

  it('肌の色を当てる：変えられるものは表の文字と「名前: 色」、変えられないもの・元の色はそのまま', () => {
    const up = data.emojis.find((e) => e.emoji === '☝️')!
    expect(withTone(up, 3)).toEqual({ emoji: '☝🏽', name: `${up.name}: 中間の肌色` })
    expect(withTone(up, 0).emoji).toBe('☝️')
    const grin = data.emojis.find((e) => e.emoji === '😀')!
    expect(withTone(grin, 5).emoji).toBe('😀')
  })

  it('「最近」の文字から引く：順番と肌の色はそのまま、データにない文字は出さない', () => {
    expect(findCells(data, ['☝🏽', '🫪nai', '😀']).map((c) => c.emoji)).toEqual(['☝🏽', '😀'])
  })

  it('同じ絵文字は 2 回ない・一番長いものも DB の上限（64 バイト）に入る（肌の色を変えたものもふくむ）', () => {
    const all = data.emojis.flatMap((e) => [e.emoji, ...e.skins])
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
