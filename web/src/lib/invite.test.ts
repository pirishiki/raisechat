import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AUTO_JOIN_TTL_MS,
  canRememberCreateKey,
  clearAutoJoin,
  clearPendingCreateKey,
  hasAutoJoin,
  inviteCreateSettledOf,
  inviteTokenFromNext,
  markAutoJoin,
  readPendingCreateKey,
  remainingLabel,
  writePendingCreateKey,
} from './invite.ts'

// 招待リンクの小さな部品（lib/invite.ts）のテスト。

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const OTHER = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210-_ZyXwV'
const KEY_A = 'aaaaaaaaaaaaaaaaaaaaaa'
const KEY_B = 'bbbbbbbbbbbbbbbbbbbbbb'

beforeEach(() => {
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  sessionStorage.clear()
})

describe('inviteTokenFromNext（戻り先が招待リンクか）', () => {
  it('招待リンクの場所なら、リンクの文字を返す', () => {
    expect(inviteTokenFromNext(`/invite/${TOKEN}`)).toBe(TOKEN)
  })

  it('ブラウザが整えると招待リンクの場所になるもの（/./invite/…）も、リンクの文字を返す', () => {
    expect(inviteTokenFromNext(`/./invite/${TOKEN}`)).toBe(TOKEN)
  })

  it.each([
    ['戻り先がない', null],
    ['空', ''],
    ['最初の画面', '/'],
    ['別の画面', '/w/3/c/7'],
    ['外のサイト', `https://warui.example/invite/${TOKEN}`],
    ['// で始まる（別のサイト）', `//warui.example/invite/${TOKEN}`],
    ['/\\ で始まる（別のサイト）', `/\\warui.example/invite/${TOKEN}`],
    ['うしろに続きがある', `/invite/${TOKEN}/x`],
    ['終わりに / がある', `/invite/${TOKEN}/`],
    ['? が付いている', `/invite/${TOKEN}?a=1`],
    ['# が付いている', `/invite/${TOKEN}#a`],
    ['% で書いた文字が入っている', `/invite/%41${TOKEN.slice(1)}`],
    ['42 文字（1 文字足りない）', `/invite/${TOKEN.slice(1)}`],
    ['44 文字（1 文字多い）', `/invite/${TOKEN}A`],
    ['使えない文字（+）が入っている', `/invite/${TOKEN.slice(1)}+`],
    ['大文字の /Invite/', `/Invite/${TOKEN}`],
    ['改行が入っている', `/invite/${TOKEN}\n`],
  ])('%s：null', (_name, next) => {
    expect(inviteTokenFromNext(next)).toBeNull()
  })
})

describe('remainingLabel（残りの長さの文）', () => {
  it.each([
    [604800, '残り 7 日'],
    [604799, '残り 7 日'],
    [86401, '残り 2 日'],
    [86400, '残り 24 時間'],
    [3601, '残り 2 時間'],
    [3600, '残り 1 時間未満'],
    [1, '残り 1 時間未満'],
  ])('%d 秒は「%s」', (seconds, text) => {
    expect(remainingLabel(seconds)).toBe(text)
  })
})

describe('「そのまま参加する」の印', () => {
  it('置いたリンク・人のときだけ、ある', () => {
    markAutoJoin(TOKEN, 1)

    expect(hasAutoJoin(TOKEN, 1)).toBe(true)
    expect(hasAutoJoin(TOKEN, 2)).toBe(false)
    expect(hasAutoJoin(OTHER, 1)).toBe(false)
  })

  it('読んでも消えない（2 回読める）。消したら、ない', () => {
    markAutoJoin(TOKEN, 1)

    expect(hasAutoJoin(TOKEN, 1)).toBe(true)
    expect(hasAutoJoin(TOKEN, 1)).toBe(true)
    clearAutoJoin(TOKEN, 1)
    expect(hasAutoJoin(TOKEN, 1)).toBe(false)
  })

  it('別のリンク・別の人の印は、消さない', () => {
    markAutoJoin(TOKEN, 1)

    clearAutoJoin(OTHER, 1)
    clearAutoJoin(TOKEN, 2)

    expect(hasAutoJoin(TOKEN, 1)).toBe(true)
  })

  it('置いてから 5 分までは効き、5 分を過ぎたら効かない', () => {
    vi.useFakeTimers()
    markAutoJoin(TOKEN, 1)

    vi.advanceTimersByTime(AUTO_JOIN_TTL_MS)
    expect(hasAutoJoin(TOKEN, 1)).toBe(true)
    vi.advanceTimersByTime(1)
    expect(hasAutoJoin(TOKEN, 1)).toBe(false)
  })

  it('置けないブラウザでは、「ない」になる（例外にしない）', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱいです', 'QuotaExceededError')
    })

    expect(() => markAutoJoin(TOKEN, 1)).not.toThrow()
    expect(hasAutoJoin(TOKEN, 1)).toBe(false)
  })

  it.each([
    ['JSON でない', 'こわれた'],
    ['null', 'null'],
    ['時刻がない', JSON.stringify({ token: TOKEN, userId: 1 })],
    ['人の番号が文字', JSON.stringify({ token: TOKEN, userId: '1', at: Date.now() })],
  ])('形の違う印（%s）は、「ない」と読む', (_name, raw) => {
    sessionStorage.setItem('raisechat:invite-auto-join', raw)

    expect(hasAutoJoin(TOKEN, 1)).toBe(false)
  })
})

describe('「新しいリンクを作る」の合言葉の覚え書き', () => {
  it('人ごと・ワークスペースごとに覚える', () => {
    expect(writePendingCreateKey(1, 3, KEY_A)).toBe(true)

    expect(readPendingCreateKey(1, 3)).toBe(KEY_A)
    expect(readPendingCreateKey(2, 3)).toBeNull()
    expect(readPendingCreateKey(1, 4)).toBeNull()
  })

  it('消すのは、覚えてある合言葉が、渡したものと同じときだけ', () => {
    writePendingCreateKey(1, 3, KEY_B)

    // 前の送信（A）の返事が、あとから覚えた B を消さない。
    clearPendingCreateKey(1, 3, KEY_A)
    expect(readPendingCreateKey(1, 3)).toBe(KEY_B)

    clearPendingCreateKey(1, 3, KEY_B)
    expect(readPendingCreateKey(1, 3)).toBeNull()
  })

  it('形の違う覚え書きは、「ない」と読む', () => {
    sessionStorage.setItem('raisechat:invite-create-key:1:3', 'みじかい')

    expect(readPendingCreateKey(1, 3)).toBeNull()
  })

  it('書けないブラウザでは、false を返す（例外にしない）。覚えられるかの確かめも false', () => {
    expect(canRememberCreateKey()).toBe(true)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱいです', 'QuotaExceededError')
    })

    expect(writePendingCreateKey(1, 3, KEY_A)).toBe(false)
    expect(canRememberCreateKey()).toBe(false)
  })

  it('覚えられるかの確かめは、あとに何も残さない', () => {
    canRememberCreateKey()

    expect(sessionStorage.length).toBe(0)
  })
})

describe('inviteCreateSettledOf（「作る」の結果の知らせを読む）', () => {
  it('形が合っていれば、中身を返す', () => {
    const detail = { workspaceId: 3, clientKey: KEY_A, created: true }

    expect(inviteCreateSettledOf(new CustomEvent('x', { detail }))).toEqual(detail)
  })

  it.each([
    ['中身がない', undefined],
    ['文字', 'abc'],
    ['番号が文字', { workspaceId: '3', clientKey: KEY_A, created: true }],
    ['合言葉がない', { workspaceId: 3, created: true }],
    ['結果がない', { workspaceId: 3, clientKey: KEY_A }],
  ])('形が違う（%s）ときは null', (_name, detail) => {
    expect(inviteCreateSettledOf(new CustomEvent('x', { detail }))).toBeNull()
  })
})
