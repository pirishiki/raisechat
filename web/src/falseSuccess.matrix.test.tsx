import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeAttachment } from './api/attachments.ts'
import * as auth from './api/auth.ts'
import * as channels from './api/channels.ts'
import { request, setExpectedUser, UNAUTHENTICATED_EVENT, type ApiResult } from './api/client.ts'
import * as dms from './api/dms.ts'
import * as invites from './api/invites.ts'
import * as members from './api/members.ts'
import * as messages from './api/messages.ts'
import * as profiles from './api/profiles.ts'
import * as search from './api/search.ts'
import * as unread from './api/unread.ts'
import * as workspaces from './api/workspaces.ts'
import { readMessageDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { beginUpload, endUpload, flushUploadCancels } from './lib/uploadCancels.ts'
import { json, loggedIn, notLoggedIn, renderApp, stubServer } from './test/helpers.tsx'
import { T, makeProfileWorld, profile, replaceName, saveButton, waitLoaded } from './test/profileWorld.tsx'

// できていないのに「できた」と出る穴の、場面の一覧（docs/matrix-false-success.md）のテスト。1 マス 1 本。
// テストの名前の終わりは、一覧のマスの名前（返事/呼び出し・T1〜T7・S1〜S7）と同じ。S8 は falseSuccess.unread.test.tsx。
//
//   返事：V1 204／V2 サーバーの JSON／V3 サーバーのものでない 2xx／V4 途中で切れた JSON の 200／V5 画像の 200／V6 断り・届かない・時間切れ・やめた
//   呼び出し：N1 204 を返す操作／N2 JSON を返し、中身を見ない操作と既読／N3 アップロードの取り消し／N4 形を見る呼び出し／N5 アバターの確かめ
//
// 一覧で「起きない」のマスも、もし来たらどうなるか（今のまま変わらないこと）を確かめる。

// ---- 偽のサーバーの返事 ----

type Make = () => Response | Promise<Response>

const SERVER_JSON = 'application/json; charset=utf-8' // 本物のサーバー（server.go の writeJSON）と同じ

function reply(status: number, body: string | null, contentType: string | null): Response {
  const res = new Response(body, { status })
  // new Response は、文字の本文に text/plain を自分で付ける。「付いていない」形も作れるように、必ず消してから入れる。
  res.headers.delete('Content-Type')
  if (contentType !== null) {
    res.headers.set('Content-Type', contentType)
  }
  return res
}

const noContent = () => reply(204, null, null)
const serverJson = (body: unknown = {}, status = 200) => reply(status, `${JSON.stringify(body)}\n`, SERVER_JSON)
const refused = (status: number, code: string) => () => serverJson({ code, message: 'x' }, status)
const html = () => reply(200, '<!doctype html><title>x</title>', 'text/html; charset=utf-8')
const image = () => reply(200, 'image-bytes', 'image/png')
const badGateway = () => reply(502, '<html>', 'text/html')
const networkDown = () => Promise.reject(new TypeError('Failed to fetch'))

// 見出しは届いたが、本文の途中で通信が切れた 200。
function cut(contentType = SERVER_JSON): Response {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"mem'))
      controller.error(new TypeError('network error'))
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': contentType } })
}

// V3（サーバーのものでない 2xx）の形。
const NOT_SERVER: [string, () => Response][] = [
  ['HTML', html],
  ['ただの文', () => reply(200, 'ok', 'text/plain')],
  ['Content-Type のない空', () => reply(200, null, null)],
  ['201 の HTML', () => reply(201, '<p>', 'text/html')],
  // サーバーが使わない番号の成功。203 は「途中の仕組みが書きかえた」の意味。
  ['202 の HTML', () => reply(202, '<p>', 'text/html')],
  ['203 の HTML', () => reply(203, '<p>', 'text/html')],
  ['205 の空', () => reply(205, null, null)],
  ['206 の HTML', () => reply(206, '<p>', 'text/html')],
  ['途中で切れた HTML', () => cut('text/html')],
]

// どの呼び出しにも、同じ返事をする。
function answer(make: Make) {
  const fetchMock = vi.fn(async (_url: string) => make())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

// 返事をしないサーバー。呼ぶ側がやめたら、本物の fetch と同じく AbortError になる。
function answerNever(): void {
  vi.stubGlobal(
    'fetch',
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      }),
  )
}

// ---- 呼び出し ----

type Call = () => Promise<ApiResult<unknown>>
const KEY = 'k'.repeat(20)

const N1: Record<string, Call> = {
  チャンネルの削除: () => channels.deleteChannel(1, 2),
  チャンネルを抜ける: () => channels.leaveChannel(1, 2),
  メッセージの削除: () => messages.deleteMessage(1, 2, 3),
  招待リンクの取り消し: () => invites.revokeInvite(1, 2),
  ログアウト: () => auth.logout(),
}

const N2: Record<string, Call> = {
  チャンネルに参加: () => channels.joinChannel(1, 2),
  チャンネルに招待: () => channels.inviteToChannel(1, 2, 3),
  キック: () => members.kickMember(1, 2, KEY),
  ワークスペースをやめる: () => members.leaveWorkspace(1, KEY),
  オーナーを譲る: () => members.transferOwner(1, 2, KEY),
  既読: () => unread.markRead(1, 2, 3),
}

const PROFILE_CALLS: Record<string, Call> = {
  自分のプロフィール: () => profiles.getMyProfile(),
  名簿: () => profiles.listProfiles([1]),
  プロフィールの保存: () => profiles.saveProfile({ displayName: 'a' }, 1),
  プロフィールの保存の締め: () => profiles.settleProfile({ displayName: 'a' }, 1),
}

const LATEST = { kind: 'latest' } as const
const N4: Record<string, Call> = {
  ログインの確かめ: () => auth.fetchMe(),
  登録: () => auth.signup({ loginId: 'a', displayName: 'a', password: 'a' }),
  ログイン: () => auth.login('a', 'a'),
  ワークスペースの一覧: () => workspaces.fetchWorkspaces(),
  ワークスペース: () => workspaces.fetchWorkspace(1),
  ワークスペースを作る: () => workspaces.createWorkspace('a', KEY),
  チャンネルを作る: () => channels.createChannel(1, { name: 'a', description: '', isPrivate: false }, KEY),
  チャンネルの人: () => channels.fetchChannelMembers(1, 2),
  メンバー: () => members.fetchMembers(1),
  招待リンクの一覧: () => invites.fetchInvites(1),
  招待リンクを作る: () => invites.createInvite(1, KEY),
  招待の確かめ: () => invites.fetchInvitePreview('t'),
  招待で入る: () => invites.joinInvite('t'),
  メッセージを読む: () => messages.fetchMessages(1, 2, LATEST),
  メッセージを送る: () => messages.sendMessage(1, 2, 'a', KEY),
  スレッド: () => messages.fetchThread(1, 2, 3, LATEST),
  変わったもの: () => messages.fetchChanges(1, 2, 3),
  'メッセージ 1 つ': () => messages.fetchMessage(1, 2, 3),
  編集: () => messages.editMessage(1, 2, 3, 'a', 1),
  リアクション: () => messages.reactToMessage(1, 2, 3, '👍', true),
  未読: () => unread.fetchUnread(),
  検索: () => search.searchMessages(1, { q: 'a', conversation: null, user: null }, undefined),
  検索の読み直し: () => search.refreshSearchHits(1, [1]),
  'DM の相手': () => dms.fetchPeople(1),
  'DM を始める': () => dms.startDm(1, 2),
  ...PROFILE_CALLS,
}

// ---- 結果の見方 ----

// 結果を 1 語にする：ok（できた）／network（届かない）／http:番号（断り）
function word(result: ApiResult<unknown>): string {
  if (result.ok) {
    return 'ok'
  }
  return result.error.kind === 'network' ? 'network' : `http:${result.error.status}`
}

// 全部の呼び出しに同じ返事をして、名前ごとの結果を集める。
async function resultsOf(calls: Record<string, Call>, make: Make): Promise<Record<string, string>> {
  answer(make)
  const results: Record<string, string> = {}
  for (const [name, call] of Object.entries(calls)) {
    results[name] = word(await call())
  }
  return results
}

const allAre = (calls: Record<string, Call>, expected: string) => Object.fromEntries(Object.keys(calls).map((name) => [name, expected]))

// 消すよう頼むだけの 2 つ（結果を見ない）。1 回ずつ送り、例外を出さない。
async function expectAskOnly(make: Make) {
  const fetchMock = answer(make)
  await removeAttachment(5, 1)
  profiles.deleteAvatarUpload(5)
  await Promise.resolve()
  expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/attachments/5/delete', '/api/me/avatar-uploads/5/delete'])
}

// 取り消しの覚え（あとで送り直す分）。
const keptCancels = () => Object.keys(localStorage).filter((k) => k.startsWith('raisechat:upload-cancels:1:'))

// アップロードを始めて取り消し、取り消しの覚えがどうなったかを見る。
async function cancelWith(make: Make): Promise<'済み' | '残る'> {
  localStorage.clear()
  answer(make)
  await beginUpload(1, KEY)
  expect(keptCancels()).toHaveLength(1)
  await endUpload(1, KEY, 'cancel')
  return keptCancels().length === 0 ? '済み' : '残る'
}

function recheckAvatar(make: Make) {
  answer(make)
  return profiles.checkAvatarUpload(5)
}

beforeEach(() => {
  setExpectedUser(1)
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  setExpectedUser(null)
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
})

// ======================================================================
// 返事 × 呼び出し
// ======================================================================

describe('V1 204', () => {
  it('204 を返す操作は「できた」 /V1/N1', async () => {
    expect(await resultsOf(N1, noContent)).toEqual(allAre(N1, 'ok'))
    await expectAskOnly(noContent)
  })

  it('JSON を返す操作と既読も「できた」 /V1/N2', async () => {
    expect(await resultsOf(N2, noContent)).toEqual(allAre(N2, 'ok'))
  })

  it('取り消しは済み。覚えを消す /V1/N3', async () => {
    expect(await cancelWith(noContent)).toBe('済み')
  })

  it('形を見る呼び出しは、来ても失敗のまま /V1/N4', async () => {
    expect(Object.values(await resultsOf(N4, noContent))).not.toContain('ok')
  })

  it('アバターの確かめは、来ても「ある」のまま /V1/N5', async () => {
    expect(await recheckAvatar(noContent)).toBe('present')
  })
})

describe('V2 サーバーの JSON', () => {
  it('204 を返す操作に来ても「できた」 /V2/N1', async () => {
    expect(await resultsOf(N1, serverJson)).toEqual(allAre(N1, 'ok'))
    await expectAskOnly(serverJson)
  })

  it('JSON を返す操作は、200 でも 201 でも「できた」 /V2/N2', async () => {
    expect(await resultsOf(N2, serverJson)).toEqual(allAre(N2, 'ok'))
    expect(await resultsOf(N2, () => serverJson({ already_member: true }, 201))).toEqual(allAre(N2, 'ok'))
  })

  it('取り消しに来ても済み /V2/N3', async () => {
    expect(await cancelWith(serverJson)).toBe('済み')
  })

  it('形を見る呼び出しは、形が合えば使い、合わなければ使わない /V2/N4', async () => {
    const user = { id: 1, login_id: 'taro', display_name: '太郎' }
    const myProfile = { ...user, avatar_url: null, status_emoji: '', status_text: '', version: 1 }
    const workspace = { id: 3, name: 'x' }
    const entered = { workspace, general_conversation_id: 7 }
    const good: [string, unknown, number][] = [
      ['ログインの確かめ', { user }, 200],
      ['登録', { user }, 201],
      ['ログイン', { user }, 200],
      ['ワークスペースの一覧', { workspaces: [workspace] }, 200],
      ['ワークスペース', { workspace, conversations: [] }, 200],
      ['ワークスペースを作る', entered, 201],
      ['メンバー', { members: [] }, 200],
      ['招待リンクの一覧', { invites: [] }, 200],
      ['招待で入る', entered, 200],
      ['未読', { workspaces: [] }, 200],
      ['検索', { results: [], has_more: false, cursor: '' }, 200],
      ['自分のプロフィール', myProfile, 200],
      ['名簿', { profiles: [myProfile] }, 200],
      ['プロフィールの保存', myProfile, 200],
    ]
    for (const [name, body, status] of good) {
      answer(() => serverJson(body, status))
      expect([name, word(await N4[name]())]).toEqual([name, 'ok'])
    }
    // 新しく作った（201）か、前に作ったもの（200）かの見分けも変わらない（C-04・Q-601）。
    for (const [status, replayed] of [[201, false], [200, true]] as const) {
      answer(() => serverJson(entered, status))
      const result = await workspaces.createWorkspace('a', KEY)
      expect(result.ok && result.data.replayed).toBe(replayed)
    }
    // 形のちがう JSON（{}）は、どれも使わない。
    expect(Object.values(await resultsOf(N4, serverJson))).not.toContain('ok')
  })

  it('アバターの確かめは、来ても「ある」のまま /V2/N5', async () => {
    expect(await recheckAvatar(serverJson)).toBe('present')
  })
})

describe('V3 サーバーのものでない 2xx', () => {
  it('204 を返す操作は「届かない」 /V3/N1', async () => {
    for (const [name, make] of NOT_SERVER) {
      expect([name, await resultsOf(N1, make)]).toEqual([name, allAre(N1, 'network')])
    }
    await expectAskOnly(html)
  })

  it('JSON を返す操作と既読は「届かない」 /V3/N2', async () => {
    for (const [name, make] of NOT_SERVER) {
      expect([name, await resultsOf(N2, make)]).toEqual([name, allAre(N2, 'network')])
    }
  })

  it('取り消しは覚えを残して、あとで送り直す /V3/N3', async () => {
    for (const [name, make] of NOT_SERVER) {
      expect([name, await cancelWith(make)]).toEqual([name, '残る'])
    }
  })

  it('形を見る呼び出しは失敗のまま /V3/N4', async () => {
    for (const [name, make] of NOT_SERVER) {
      expect([name, Object.values(await resultsOf(N4, make)).includes('ok')]).toEqual([name, false])
    }
  })

  // 一覧の同じマスのうち、プロフィールの 3 つだけは、今の「サーバーの中の失敗」（500）から「届かない」に変わる。
  it('プロフィールの 3 つは「届かない」になり、保存の文は「通信を確かめて…」 /V3/N4 プロフィール', async () => {
    expect(await resultsOf(PROFILE_CALLS, html)).toEqual(allAre(PROFILE_CALLS, 'network'))

    const user = userEvent.setup()
    const s = makeProfileWorld()
    s.w.on('POST /api/me/profile', html)
    renderApp('/me')
    await waitLoaded()
    await replaceName(user, '新しい名前')
    await user.click(saveButton())
    expect(await screen.findByText(T.SAVE_NETWORK)).toBeInTheDocument()
  })

  it('アバターの確かめは「分からない」 /V3/N5', async () => {
    for (const [name, make] of NOT_SERVER) {
      expect([name, await recheckAvatar(make)]).toEqual([name, 'unknown'])
    }
  })
})

// 見出しが届いていれば、サーバーでは済んでいる（保存したあとで見出しを書く。決まり K2）。
describe('V4 途中で切れた JSON の 200', () => {
  it('204 を返す操作に来ても「できた」 /V4/N1', async () => {
    expect(await resultsOf(N1, () => cut())).toEqual(allAre(N1, 'ok'))
  })

  it('JSON を返す操作は「できた」 /V4/N2', async () => {
    expect(await resultsOf(N2, () => cut())).toEqual(allAre(N2, 'ok'))
  })

  it('取り消しに来ても済み /V4/N3', async () => {
    expect(await cancelWith(() => cut())).toBe('済み')
  })

  it('形を見る呼び出しは失敗のまま /V4/N4', async () => {
    expect(Object.values(await resultsOf(N4, () => cut()))).not.toContain('ok')
  })

  it('アバターの確かめは、画像が途中で切れても「ある」のまま /V4/N5', async () => {
    expect(await recheckAvatar(() => cut())).toBe('present')
    expect(await recheckAvatar(() => cut('image/png'))).toBe('present')
  })
})

describe('V5 画像の 200', () => {
  it('204 を返す操作に来ても「できた」 /V5/N1', async () => {
    expect(await resultsOf(N1, image)).toEqual(allAre(N1, 'ok'))
  })

  it('JSON を返す操作に来ても「できた」 /V5/N2', async () => {
    expect(await resultsOf(N2, image)).toEqual(allAre(N2, 'ok'))
  })

  it('取り消しに来ても済み /V5/N3', async () => {
    expect(await cancelWith(image)).toBe('済み')
  })

  it('形を見る呼び出しは、来ても失敗のまま /V5/N4', async () => {
    expect(Object.values(await resultsOf(N4, image))).not.toContain('ok')
  })

  it('アバターの確かめは「ある」 /V5/N5', async () => {
    for (const type of ['image/jpeg', 'image/png', 'image/webp']) {
      expect([type, await recheckAvatar(() => reply(200, 'x', type))]).toEqual([type, 'present'])
    }
  })
})

describe('V6 断り・届かない・時間切れ・やめた', () => {
  async function expectRefusals(calls: Record<string, Call>) {
    expect(await resultsOf(calls, refused(403, 'forbidden'))).toEqual(allAre(calls, 'http:403'))
    expect(await resultsOf(calls, refused(500, 'internal'))).toEqual(allAre(calls, 'http:500'))
    expect(await resultsOf(calls, badGateway)).toEqual(allAre(calls, 'network'))
    expect(await resultsOf(calls, networkDown)).toEqual(allAre(calls, 'network'))
    // 時間切れ（20 秒）。偽の時計で進める。
    vi.useFakeTimers()
    answerNever()
    for (const [name, call] of Object.entries(calls)) {
      const result = call()
      await vi.advanceTimersByTimeAsync(20_000)
      expect([name, word(await result)]).toEqual([name, 'network'])
    }
    vi.useRealTimers()
  }

  // ログイン切れ・人が変わった時だけ、画面全体に知らせる。サーバーのものでない 2xx では知らせない（不変条件 I4）。
  async function expectSignals(call: Call) {
    let signals = 0
    const onSignal = () => {
      signals += 1
    }
    window.addEventListener(UNAUTHENTICATED_EVENT, onSignal)
    try {
      answer(refused(401, 'unauthenticated'))
      expect(word(await call())).toBe('http:401')
      answer(refused(409, 'user_changed'))
      expect(word(await call())).toBe('http:409')
      answer(html)
      await call()
      expect(signals).toBe(2)
    } finally {
      window.removeEventListener(UNAUTHENTICATED_EVENT, onSignal)
    }
  }

  it('204 を返す操作：断りの番号か「届かない」。合図の出方も変わらない /V6/N1', async () => {
    await expectRefusals(N1)
    await expectSignals(N1.ログアウト)
    await expectAskOnly(networkDown)
  })

  it('JSON を返す操作：断りの番号か「届かない」。合図の出方も変わらない /V6/N2', async () => {
    await expectRefusals(N2)
    await expectSignals(N2.キック)
  })

  it('取り消し：400 だけ覚えを消し、ほかは残す /V6/N3', async () => {
    expect(await cancelWith(refused(400, 'bad_request'))).toBe('済み')
    for (const make of [refused(403, 'forbidden'), refused(401, 'unauthenticated'), refused(500, 'internal'), badGateway, networkDown]) {
      expect(await cancelWith(make)).toBe('残る')
    }
  })

  it('形を見る呼び出し：断りの番号か「届かない」。自分でやめた時は AbortError /V6/N4', async () => {
    await expectRefusals(N4)
    answerNever()
    const controller = new AbortController()
    const result = auth.fetchMe(controller.signal)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('アバターの確かめ：not_found の 404 だけ「ない」、ほかは「分からない」 /V6/N5', async () => {
    expect(await recheckAvatar(refused(404, 'not_found'))).toBe('gone')
    const unknowns: Make[] = [
      refused(403, 'forbidden'),
      refused(401, 'unauthenticated'),
      refused(500, 'internal'),
      badGateway,
      networkDown,
      () => reply(404, '<html>', 'text/html'),
    ]
    for (const make of unknowns) {
      expect(await recheckAvatar(make)).toBe('unknown')
    }
  })
})

// ======================================================================
// 境目：200 の Content-Type の形
// ======================================================================

describe('境目：200 の Content-Type', () => {
  // 中身を見ない N1・N2 で見る（N4 は中身の形でも決まるので、Content-Type だけのちがいが見えない）。
  async function expectBoth(contentType: string | null, expected: string, body: string | null = '{}') {
    const make = () => reply(200, body, contentType)
    expect([contentType, await resultsOf(N1, make)]).toEqual([contentType, allAre(N1, expected)])
    expect([contentType, await resultsOf(N2, make)]).toEqual([contentType, allAre(N2, expected)])
  }

  it('サーバーの形（application/json; charset=utf-8）は「できた」 /T1', async () => {
    await expectBoth(SERVER_JSON, 'ok')
  })

  it('大文字でも「できた」 /T2', async () => {
    await expectBoth('Application/JSON', 'ok')
    await expectBoth('APPLICATION/JSON; Charset=UTF-8', 'ok')
  })

  it('Content-Type がない・空なら「届かない」 /T3', async () => {
    await expectBoth(null, 'network')
    await expectBoth(null, 'network', null)
    await expectBoth('', 'network')
  })

  it('HTML は、中身が JSON の形でも「届かない」 /T4', async () => {
    await expectBoth('text/html; charset=utf-8', 'network')
  })

  it('ただの文は、中身が JSON の形でも「届かない」 /T5', async () => {
    await expectBoth('text/plain', 'network')
  })

  it('似た名前は「届かない」 /T6', async () => {
    for (const type of ['application/jsonp', 'application/json-seq', 'application/problem+json', 'text/html; x=application/json', 'text/html; x=image/png', 'imagex/png']) {
      await expectBoth(type, 'network')
    }
  })

  it('image/webp は「できた」（アバターの確かめで「ある」） /T7', async () => {
    expect(await recheckAvatar(() => reply(200, 'x', 'image/webp'))).toBe('present')
    expect(await recheckAvatar(() => reply(200, 'x', 'IMAGE/WEBP'))).toBe('present')
  })

  // 一覧の「新しく見つけた場面」の 2。間の仕組みが空白を足しても、サーバーの本物の返事を「届かない」にしない。
  it('「;」の前に空白があっても「できた」 /新しく見つけた場面 2', async () => {
    await expectBoth('application/json ; charset=utf-8', 'ok')
  })
})

// ======================================================================
// 続けて起きる順番（段 5）
// ======================================================================

describe('続けて起きる順番', () => {
  const LEAVE = 'POST /api/workspaces/4/leave'
  const LEAVE_CONFIRM = 'デザイン をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。'
  const LEFT = 'デザイン をやめました。'
  const myProfile = () => json(200, profile(1, 'taro', '山田 太郎'))

  // 一覧の S1・S2 はキック。ここでは、同じ合言葉の作りの「ワークスペースをやめる」を画面から押す。
  // 1 回目は first の返事で「送れませんでした」、2 回目は本物の返事で「やめました」になり、やめたのは 1 回だけ。
  async function expectLeftOnce(first: (left: Set<string>, key: string) => Response | Promise<Response>) {
    const user = userEvent.setup()
    const left = new Set<string>() // サーバーが本当に「やめた」にした合言葉
    const keys: string[] = []
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/me/profile': myProfile,
      'GET /api/workspaces': () => json(200, { workspaces: left.size > 0 ? [] : [{ id: 4, name: 'デザイン', is_owner: false }] }),
      [LEAVE]: (body) => {
        const key = (body as { client_key: string }).client_key
        keys.push(key)
        if (keys.length === 1) {
          return first(left, key)
        }
        left.add(key)
        return serverJson()
      },
    })
    renderApp('/me')
    await user.click(await screen.findByRole('button', { name: 'やめる' }))
    const pressYes = async () => {
      const box = screen.getByText(LEAVE_CONFIRM).closest<HTMLElement>('[role="group"]')
      await user.click(within(box!).getByRole('button', { name: 'やめる' }))
    }
    await pressYes()
    await screen.findByText('『デザイン』をやめられませんでした。通信を確かめて、もう一度試してください。')
    expect(screen.queryByText(LEFT)).toBeNull()
    await pressYes()
    await screen.findByText(LEFT)
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
    expect(left.size).toBe(1)
  }

  it('HTML の 200 →「届かない」→ もう一度押す → 1 回だけ、同じ合言葉で済む /S1', async () => {
    await expectLeftOnce(() => html())
  })

  it('サーバーでは済み、返事が見出しの前に切れた → もう一度押す → 同じ合言葉で「済み」 /S2', async () => {
    await expectLeftOnce((left, key) => {
      left.add(key)
      return networkDown()
    })
  })

  it('ログアウト → HTML の 200 → 打ちかけは残る → もう一度 → 204 で消える /S3', async () => {
    const user = userEvent.setup()
    let loggedOut = false
    let presses = 0
    stubServer({
      'GET /api/me': (body) => (loggedOut ? notLoggedIn(body) : loggedIn(body)),
      'GET /api/me/profile': myProfile,
      'POST /api/logout': () => {
        presses += 1
        if (presses === 1) {
          return html()
        }
        loggedOut = true
        return noContent()
      },
    })
    writeMessageDraft(1, 7, { body: '打ちかけの文', pending: null })
    renderApp('/me')
    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await screen.findByText('ログアウトできませんでした。通信を確かめて、もう一度試してください。')
    expect(readMessageDraft(1, 7).body).toBe('打ちかけの文')
    expect(screen.queryByRole('heading', { name: 'ログイン' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'ログアウト' }))
    await screen.findByRole('heading', { name: 'ログイン' })
    expect(readMessageDraft(1, 7).body).toBe('')
  })

  it('取り消し → HTML の 200 → 覚えが残る → 次のアップロードの前に送り直す → 204 で消える /S4', async () => {
    const fetchMock = answer(html)
    await beginUpload(1, KEY)
    await endUpload(1, KEY, 'cancel')
    expect(keptCancels()).toHaveLength(1)

    fetchMock.mockImplementation(async () => noContent())
    await flushUploadCancels(1) // 次のアップロードの前に呼ばれる（lib/attachmentUploads.ts）
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(keptCancels()).toHaveLength(0)
  })

  it('A の削除 → HTML の 200 → B が本当に削除 → A がもう一度 → もう消えているので「できた」 /S5', async () => {
    answer(html)
    expect(word(await channels.deleteChannel(1, 2))).toBe('network')
    // B が削除した。もう削除されていても、サーバーは 204 を返す（channel.go）。
    answer(noContent)
    expect(word(await channels.deleteChannel(1, 2))).toBe('ok')
  })

  it('参加 → 200 の見出しのあとで切れる →「できた」 /S6', async () => {
    answer(() => cut())
    expect(word(await channels.joinChannel(1, 2))).toBe('ok')
  })

  it('HTML の 200 の本文を読んでいる間に離れたら、「届かない」ではなく AbortError /S7', async () => {
    let reading: () => void = () => {}
    const bodyStarted = new Promise<void>((resolve) => {
      reading = resolve
    })
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const body = new ReadableStream(
        {
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
          },
          // 本文が読まれ始めた時に呼ばれる。
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('<html>'))
            reading()
            return new Promise<void>(() => {}) // 続きは届かない
          },
        },
        { highWaterMark: 0 }, // 読まれるまで pull を呼ばせない
      )
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } })
    })
    const controller = new AbortController()
    const result = request('GET', '/api/x', undefined, controller.signal)
    await bodyStarted
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  })

  // 決まった乱数で返事をまぜる。「できた」と出た回は、必ずサーバーが本当にしている（不変条件 I1）。
  it('V1〜V6 をまぜて 2,000 回：「できた」の数が、サーバーが本当にした数をこえない /まぜる', async () => {
    let seed = 20261230
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647
      return Math.floor((seed / 2147483647) * n)
    }
    // did：サーバーが本当にしたか。
    const kinds: { did: boolean; make: Make }[] = [
      { did: true, make: noContent },
      { did: true, make: () => serverJson() },
      { did: true, make: () => cut() },
      { did: true, make: networkDown }, // したあと、見出しの前に切れた
      { did: false, make: networkDown },
      { did: false, make: () => NOT_SERVER[random(NOT_SERVER.length)][1]() },
      { did: false, make: refused(500, 'internal') },
      { did: false, make: badGateway },
    ]
    const calls = [...Object.values(N1), ...Object.values(N2)]
    const seen = new Set<number>()
    let done = 0
    let said = 0
    for (let i = 0; i < 2000; i += 1) {
      const k = random(kinds.length)
      const kind = kinds[k]
      seen.add(k)
      done += kind.did ? 1 : 0
      answer(kind.make)
      if ((await calls[random(calls.length)]()).ok) {
        said += 1
        expect({ i, kind: k, did: kind.did }).toEqual({ i, kind: k, did: true })
      }
      expect(said).toBeLessThanOrEqual(done)
    }
    // どの返事も出て、「できた」も十分に出た（空回りのテストになっていない）。
    expect(seen.size).toBe(kinds.length)
    expect(said).toBeGreaterThan(100)
  })
})
