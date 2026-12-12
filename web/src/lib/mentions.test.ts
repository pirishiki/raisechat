import { describe, expect, it } from 'vitest'
import { filterMentionOptions, mentionQueryAt, type MentionPerson } from '../messages/MentionSuggest.tsx'
import { findMentions, mentionLimit, mentionsMe, splitMentions } from './mentions.ts'

// メンションの小さい関数のテスト（かたまり 13）。
// 根拠は設計書（features.md の F-18「メンションとみなす書き方」「メンションにしないところ」「誰宛てかを決める」、
// screen-design.md の S-05「@ の候補」、requirements.md の Q-168）。コードの作りには合わせていない。

describe('findMentions（本文から宛先を見つける。F-18・Q-168）', () => {
  it('場面 19・47：@ユーザーID を、書いた順に見つける。同じ人を 2 回書いても 1 人。英大文字は小文字に直す', () => {
    expect(findMentions('@jiro さん、@Saburo さん、もう一度 @jiro')).toEqual({ ids: ['jiro', 'saburo'], channel: false })
  })

  it('場面 12：@ の前が英字・数字・_ のとき（メールアドレス）はメンションにしない', () => {
    expect(findMentions('連絡は a@raise.com か user_1@jiro まで')).toEqual({ ids: [], channel: false })
  })

  it('場面 12：@ の前が日本語や空白・記号なら、メンションにする', () => {
    expect(findMentions('お願い@jiro と (@saburo) と「@taro」').ids).toEqual(['jiro', 'saburo', 'taro'])
  })

  it('F-18：ID の文字が続く所までを 1 つの ID として読む（@raise_2x は raise_2x）。3〜20 文字だけ', () => {
    expect(findMentions('@raise_2x').ids).toEqual(['raise_2x'])
    // 2 文字は短すぎる・21 文字は長すぎる。
    expect(findMentions('@ab').ids).toEqual([])
    expect(findMentions(`@${'a'.repeat(21)}`).ids).toEqual([])
    expect(findMentions(`@${'a'.repeat(20)}`).ids).toEqual(['a'.repeat(20)])
    expect(findMentions('@abc').ids).toEqual(['abc'])
  })

  it('F-18：@channel は ID の一覧に入れず、channel の印だけ立てる（大文字でも）', () => {
    expect(findMentions('みなさん @channel')).toEqual({ ids: [], channel: true })
    expect(findMentions('@CHANNEL と @jiro')).toEqual({ ids: ['jiro'], channel: true })
  })

  it('場面 48：1 行のコード・コードの囲みの中は、メンションにしない', () => {
    expect(findMentions('コード `@jiro` です')).toEqual({ ids: [], channel: false })
    expect(findMentions('```\n@jiro\n@channel\n```')).toEqual({ ids: [], channel: false })
  })

  it('場面 48：URL の中・リンクの文字と行き先の中は、メンションにしない', () => {
    expect(findMentions('https://x.com/@raise を見て')).toEqual({ ids: [], channel: false })
    expect(findMentions('[@jiro](https://y.example.com/@saburo)')).toEqual({ ids: [], channel: false })
    expect(findMentions('[お知らせ @jiro](https://y.example.com)')).toEqual({ ids: [], channel: false })
  })

  it('場面 48：コードや URL のほかの所にある @ は、ふつうに見つける', () => {
    expect(findMentions('`@x_code` と https://x.com/@raise と @jiro').ids).toEqual(['jiro'])
  })

  it('強調の中の @ も見つける（太字・斜体）', () => {
    // 並びは決まりに書いていない（サーバーは 1 人ずつ確かめる）ので、並べ替えて比べる。
    expect([...findMentions('**@jiro** と *@saburo*').ids].sort()).toEqual(['jiro', 'saburo'])
  })

  it('場面 49：宛先は 50 人まで。それより多い分は使わない', () => {
    const body = Array.from({ length: 60 }, (_, i) => `@user_${String(i).padStart(3, '0')}`).join(' ')
    const found = findMentions(body)
    expect(mentionLimit).toBe(50)
    expect(found.ids).toHaveLength(50)
    expect(found.ids[0]).toBe('user_000')
    expect(found.ids[49]).toBe('user_049')
  })

  it('空・@ だけ・記号だけの本文は、何も見つけない', () => {
    expect(findMentions('')).toEqual({ ids: [], channel: false })
    expect(findMentions('@')).toEqual({ ids: [], channel: false })
    expect(findMentions('@@@ !!!')).toEqual({ ids: [], channel: false })
  })
})

describe('splitMentions（文字の中のメンションの位置）', () => {
  it('@ から ID の終わりまでの位置と、小文字にそろえた ID を返す', () => {
    expect(splitMentions('ab @Jiro_1 cd')).toEqual([{ start: 3, end: 10, id: 'jiro_1' }])
  })
})

describe('mentionQueryAt（入力欄のカーソルの前の「@言葉」。S-05「@ の候補」）', () => {
  it('場面 1：カーソルの前の @ に続く言葉を返す', () => {
    expect(mentionQueryAt('@ji', 3)).toEqual({ start: 0, query: 'ji' })
    expect(mentionQueryAt('こんにちは @sa', 9)).toEqual({ start: 6, query: 'sa' })
    expect(mentionQueryAt('@', 1)).toEqual({ start: 0, query: '' })
  })

  it('場面 12：@ の前が英字・数字・_ なら（メールアドレス）、候補は出さない', () => {
    expect(mentionQueryAt('a@ji', 4)).toBeNull()
  })

  // 言葉の上限は表示名の長さ（30 文字。S-05「@ の候補」）。
  it('@ がない・途中に空白がある・言葉が 30 文字をこえるときは、出さない', () => {
    expect(mentionQueryAt('jiro', 4)).toBeNull()
    expect(mentionQueryAt('@ji ro', 6)).toBeNull()
    expect(mentionQueryAt(`@${'a'.repeat(31)}`, 32)).toBeNull()
    expect(mentionQueryAt(`@${'鈴'.repeat(31)}`, 32)).toBeNull()
  })

  it('日本語の表示名の言葉も読む（30 文字まで）', () => {
    expect(mentionQueryAt('こんにちは @鈴木', 9)).toEqual({ start: 6, query: '鈴木' })
    expect(mentionQueryAt(`@${'鈴'.repeat(30)}`, 31)).toEqual({ start: 0, query: '鈴'.repeat(30) })
    // @ の前が ID の文字なら（メールアドレス）読まない。
    expect(mentionQueryAt('a@鈴', 3)).toBeNull()
  })

  it('UTF-16 で 2 単位の文字（絵文字など）でも、30 文字までは読み、31 文字は出さない', () => {
    const thirty = '𠮷'.repeat(30)
    expect(mentionQueryAt(`@${thirty}`, 61)).toEqual({ start: 0, query: thirty })
    expect(mentionQueryAt(`@${'𠮷'.repeat(31)}`, 63)).toBeNull()
  })

  it('空白のない長い文の途中では出さない。長い文のあとに書いた @ は読む', () => {
    const long = 'あ'.repeat(5000)
    expect(mentionQueryAt(long, 5000)).toBeNull()
    expect(mentionQueryAt(`@${long}`, 5001)).toBeNull()
    expect(mentionQueryAt(`${long} @すず`, 5004)).toEqual({ start: 5001, query: 'すず' })
  })

  it('カーソルが言葉の途中（後ろに ID の文字が続く）ときは、出さない（決めると後ろが残って壊れるため）', () => {
    expect(mentionQueryAt('@jiro', 3)).toBeNull()
  })
})

describe('filterMentionOptions（候補を絞る。S-05「@ の候補」）', () => {
  const p = (id: number, loginId: string, displayName: string): MentionPerson => ({ id, loginId, displayName })
  const twelve = Array.from({ length: 12 }, (_, i) => p(i + 1, `user_${String(i).padStart(2, '0')}`, `ユーザー${i}`))
  const persons = (opts: ReturnType<typeof filterMentionOptions>) => opts.flatMap((o) => (o.kind === 'person' ? [o.person.loginId] : []))

  it('場面 1：8 件まで', () => {
    expect(persons(filterMentionOptions(twelve, '', false))).toHaveLength(8)
    expect(filterMentionOptions(twelve, '', true).length).toBeLessThanOrEqual(9)
    expect(persons(filterMentionOptions(twelve, '', true)).length).toBeLessThanOrEqual(8)
  })

  it('場面 1：ユーザー ID でも表示名でも探せる。大文字と小文字は区別しない', () => {
    const people = [p(1, 'taro', '山田 太郎'), p(2, 'kk_01', 'Suzuki Ken'), p(3, 'saburo', '佐藤 三郎')]
    expect(persons(filterMentionOptions(people, 'SAB', false))).toEqual(['saburo'])
    expect(persons(filterMentionOptions(people, 'suzuki', false))).toEqual(['kk_01'])
    expect(persons(filterMentionOptions(people, '太郎', false))).toEqual(['taro'])
    expect(persons(filterMentionOptions(people, 'zzz', false))).toEqual([])
  })

  it('場面 1：ID の始まりが合う人を先に出す', () => {
    const people = [p(1, 'xtaro', 'Ta Chan'), p(2, 'taro', 'あ')]
    expect(persons(filterMentionOptions(people, 'ta', false))).toEqual(['taro', 'xtaro'])
  })

  it('場面 2：@channel は、使えるときだけ先頭に出る。言葉が合わなければ出ない', () => {
    const people = [p(1, 'taro', '山田 太郎')]
    expect(filterMentionOptions(people, '', true)[0]).toEqual({ kind: 'channel' })
    expect(filterMentionOptions(people, 'cha', true)[0]).toEqual({ kind: 'channel' })
    expect(filterMentionOptions(people, 'zzz', true)).toEqual([])
    expect(filterMentionOptions(people, '', false).some((o) => o.kind === 'channel')).toBe(false)
    expect(filterMentionOptions(people, 'cha', false)).toEqual([])
  })
})

describe('mentionsMe（薄いオレンジにするか。F-18「見え方」・Q-167）', () => {
  const base = { userId: 2, mentions: [] as { id: number; active: boolean }[], mentionsChannel: false, replyMentionsMe: false }

  it('場面 9：自分が名前で呼ばれている（今いる宛先）なら true。いなくなった人（active が false）なら false', () => {
    expect(mentionsMe({ ...base, mentions: [{ id: 1, active: true }] }, 1, true)).toBe(true)
    expect(mentionsMe({ ...base, mentions: [{ id: 1, active: false }] }, 1, true)).toBe(false)
    expect(mentionsMe({ ...base, mentions: [{ id: 5, active: true }] }, 1, true)).toBe(false)
  })

  it('場面 9・52：@channel は、会話に入っているときだけ（のぞいているだけの人は false）', () => {
    expect(mentionsMe({ ...base, mentionsChannel: true }, 1, true)).toBe(true)
    expect(mentionsMe({ ...base, mentionsChannel: true }, 1, false)).toBe(false)
  })

  it('場面 17：自分が書いたメッセージは、自分を @ していても false', () => {
    expect(mentionsMe({ ...base, userId: 1, mentions: [{ id: 1, active: true }], mentionsChannel: true }, 1, true)).toBe(false)
  })

  it('場面 59：返信に自分宛てのメンションがあるスレッドの親（replyMentionsMe）は true', () => {
    expect(mentionsMe({ ...base, replyMentionsMe: true }, 1, true)).toBe(true)
  })
})
