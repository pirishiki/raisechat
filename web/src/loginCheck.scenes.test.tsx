import { act, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { AWAY_AUTH_UNKNOWN } from './awayNotice/useAwayFailure.ts'
import { loadFailureMessage, LOGGED_OUT_MESSAGE, USER_CHANGED_MESSAGE } from './lib/messages.ts'
import { E0, expectNoFrame, expectTexts, fillLogin, frameOf, inPlaceText, leaveText, LEAVE_8, noticeTexts, open, OPS, OUT, OWN_TEXT, startAndLeave } from './test/awayOps.tsx'
import { currentLocation, json, pending, returnToTab } from './test/helpers.tsx'
import { jiro, pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'

// 「ログインが切れている」と断られた時（401）に、頼む操作の全部が、すぐに同じ文を出し、確かめた結果で直す（L-191 の問 61・Q-966）。
// 組み合わせの表は loginCheck.matrix.test.tsx。
setupMobileSuite()

const expired = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
const networkDown = () => Promise.reject(new TypeError('Failed to fetch'))
const hangUntilAbort = (_body?: unknown, signal?: AbortSignal | null) =>
  new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError'))))
const settle = (p: { resolve: (r: Response) => void }, r: Response) => act(async () => p.resolve(r))
// 画面の中の赤い文（枠・読み込みの失敗は数えない）。
const reds = () => [...document.querySelectorAll('[role="alert"]')].filter((a) => a.closest('.away-notices') === null).map((a) => a.textContent ?? '').filter((t) => t !== loadFailureMessage('network'))
// 一度でも画面に出た文を見る。
function watchFor(text: string): () => boolean {
  let hit = false
  const look = () => { hit ||= document.body.textContent?.includes(text) === true }
  const watch = new MutationObserver(look)
  watch.observe(document.body, { childList: true, subtree: true, characterData: true })
  return () => { look(); return hit }
}

// ログアウトの 401 は「もうログアウトしている」＝成功。ログイン・登録は、ログインしていない人の操作。プロフィールの「離れた」は、もうログインが切れたこと。
const AWAY = OPS.filter((o) => !OUT.includes(o.name) && o.name !== 'プロフィールの保存')
describe('全部の操作が、同じ 1 か所を通る', () => {
  for (const op of AWAY) it(`離れたあとの 401：${op.name}：枠にすぐ出て、確かめられなければ差しかわる`, async () => {
    const r = await op.make()
    await startAndLeave(r)
    const me = pending()
    r.s.on('GET /api/me', me.handler)
    await settle(r.p, expired())
    await expectTexts([r.text(LOGGED_OUT_MESSAGE)])
    await settle(me, json(500, { code: 'internal', message: 'x' }))
    await expectTexts([r.text(AWAY_AUTH_UNKNOWN)])
  }, 30000)
  for (const op of AWAY.filter((o) => !OWN_TEXT.includes(o.name) && !o.name.startsWith('リアクション'))) it(`その場所にいる時の 401：${op.name}：画面の中にすぐ出て、確かめられなければ差しかわる`, async () => {
    const r = await op.make()
    const me = pending()
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(1))
    r.s.on('GET /api/me', me.handler)
    await settle(r.p, expired())
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(LOGGED_OUT_MESSAGE))]))
    expect(noticeTexts()).toEqual([])
    await settle(me, json(500, { code: 'internal', message: 'x' }))
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(AWAY_AUTH_UNKNOWN))]))
  }, 30000)
  // リアクションの失敗は、その場所にいても枠に出す（L-203 の Q-938）。
  for (const op of AWAY.filter((o) => o.name.startsWith('リアクション'))) it(`その場所にいる時の 401：${op.name}：枠にすぐ出て、確かめられなければ差しかわる`, async () => {
    const r = await op.make()
    const me = pending()
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(1))
    r.s.on('GET /api/me', me.handler)
    await settle(r.p, expired())
    await expectTexts([r.text(LOGGED_OUT_MESSAGE)])
    expect(reds()).toEqual([])
    await settle(me, json(500, { code: 'internal', message: 'x' }))
    await expectTexts([r.text(AWAY_AUTH_UNKNOWN)])
  }, 30000)
})

async function checking() {
  const s = open('/w/3/c/8')
  const p = pending()
  const me = pending()
  s.on(LEAVE_8, p.handler)
  await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
  await waitFor(() => expect(s.count(LEAVE_8)).toBe(1))
  await pushTo(E0)
  s.on('GET /api/me', me.handler)
  await settle(p, expired())
  await expectTexts([leaveText(8, LOGGED_OUT_MESSAGE)])
  return { s, me }
}
describe('本物の確かめ直し', () => {
  it('切れていた：ログインの画面へ移り、「確かめられませんでした」は一瞬も出ない。ログインし直しても、前の文は出ない', async () => {
    const { s, me } = await checking()
    const lost = watchFor(AWAY_AUTH_UNKNOWN)
    s.mw.expireLogin()
    await settle(me, expired())
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    expect(frameOf()).toBeNull()
    expect(lost()).toBe(false)
    s.on('GET /api/me', () => json(200, { user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } }))
    await fillLogin(s)
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
    await expectNoFrame()
  })
  it('別の人だった：新しい人の画面に、前の人の文は出ない。「確かめられませんでした」は一瞬も出ない', async () => {
    const { me } = await checking()
    const lost = watchFor(AWAY_AUTH_UNKNOWN)
    await settle(me, json(200, { user: jiro }))
    await screen.findByRole('link', { name: '自分の設定（鈴木 次郎）' })
    await expectNoFrame()
    expect(lost()).toBe(false)
  })
  it('切れていなかった（古い返事だった）：「確かめられませんでした」に差しかわる', async () => {
    const { me } = await checking()
    await settle(me, json(200, { user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } }))
    await expectTexts([leaveText(8, AWAY_AUTH_UNKNOWN)])
  })
  it('届かなかった：「確かめられませんでした」に差しかわる', async () => {
    const s = open('/w/3/c/8')
    s.on(LEAVE_8, () => { s.on('GET /api/me', networkDown); return expired() })
    await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await waitFor(() => expect(reds()).toEqual([leaveText(8, AWAY_AUTH_UNKNOWN)]))
  })
  it('20 秒返事がない：その間は「切れています」、20 秒たったら差しかわる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = open('/w/3/c/8')
    s.on(LEAVE_8, () => { s.on('GET /api/me', hangUntilAbort); return expired() })
    await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await waitFor(() => expect(reds()).toEqual([leaveText(8, LOGGED_OUT_MESSAGE)]))
    await act(async () => { await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 5000) })
    expect(reds()).toEqual([leaveText(8, LOGGED_OUT_MESSAGE)])
    await act(async () => { await vi.advanceTimersByTimeAsync(5001) })
    await waitFor(() => expect(reds()).toEqual([leaveText(8, AWAY_AUTH_UNKNOWN)]))
  })
  it('確かめの途中に「閉じる」：結果が出ても戻らない', async () => {
    const { s, me } = await checking()
    await s.user.click(screen.getByRole('button', { name: '閉じる' }))
    await settle(me, json(500, { code: 'internal', message: 'x' }))
    await settleFor(60)
    await expectNoFrame()
  })
  it('確かめの途中に、タブに戻って確かめが打ち切られる：文は 1 つのまま', async () => {
    const { me } = await checking()
    await returnToTab()
    await settle(me, json(500, { code: 'internal', message: 'x' }))
    await expectTexts([leaveText(8, AWAY_AUTH_UNKNOWN)])
  })
  it('編集：確かめの途中に編集をやめたら、文も消え、結果が出ても戻らない', async () => {
    const r = await (OPS.find((o) => o.name === 'メッセージの編集') as (typeof OPS)[number]).make()
    await startAndLeave(r)
    const me = pending()
    r.s.on('GET /api/me', me.handler)
    await settle(r.p, expired())
    await expectTexts([r.text(LOGGED_OUT_MESSAGE)])
    await pushTo('/w/3/c/8')
    await r.s.user.click(await screen.findByRole('button', { name: 'キャンセル' }))
    // やめた瞬間に消える（書きかけがなくなった知らせ〔EDIT_GONE_EVENT〕。結果は待たない）。
    await expectNoFrame()
    await settle(me, json(500, { code: 'internal', message: 'x' }))
    await settleFor(60)
    await expectNoFrame()
  }, 30000)
})

// 表の K8：自分のログアウトを送っている途中に、別の頼みが断られた。ログアウトの返事が出るまで、赤い文は一瞬も出さない。
// ログアウトができなければ、ログインしたまま残るので、その時に出す（黙って消さない）。
describe('自分のログアウトを送っている途中に断られた（K8）', () => {
  const RESULTS: [string, string, () => Response][] = [
    ['R1', '切れていた', expired],
    ['R2', '切れていなかった', () => json(200, { user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } })],
    ['R3', '別の人だった', () => json(200, { user: jiro })],
    ['R4', '確かめられなかった', () => json(500, { code: 'internal', message: 'x' })],
  ]
  const REFUSALS: [string, () => Response, string][] = [
    ['401', expired, AWAY_AUTH_UNKNOWN],
    ['409', () => json(409, { code: 'user_changed', message: 'x' }), USER_CHANGED_MESSAGE],
  ]
  for (const [code, refusal, reason] of REFUSALS)
  for (const [col, name, me] of RESULTS)
  for (const done of [true, false])
  for (const checkFirst of [true, false])
    it(`${code}・${name}・ログアウトは${done ? 'できた' : 'できなかった'}（${checkFirst ? '確かめの結果' : 'ログアウトの返事'}が先） /K8/${col}`, async () => {
      const s = open('/w/3/c/8')
      const p = pending()
      s.on(LEAVE_8, p.handler)
      await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
      await waitFor(() => expect(s.count(LEAVE_8)).toBe(1))
      await pushTo('/me')
      const out = pending()
      s.on('POST /api/logout', out.handler)
      await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
      await waitFor(() => expect(s.count('POST /api/logout')).toBe(1))
      const check = pending()
      s.on('GET /api/me', check.handler)
      const seen = watchFor('#random から抜けられませんでした')
      await settle(p, refusal())
      await settleFor(30)
      const answer = async () => { await settle(check, me()); await settleFor(30) }
      const logoutEnds = async () => {
        await settle(out, done ? new Response(null, { status: 204 }) : json(500, { code: 'internal', message: 'x' }))
        await settleFor(30)
      }
      if (checkFirst) {
        await answer()
        expect(seen(), 'ログアウトの返事を待つ間').toBe(false)
        await logoutEnds()
      } else {
        await logoutEnds()
        expect(seen(), '確かめの結果を待つ間').toBe(false)
        await answer()
      }
      if (!done && (col === 'R2' || col === 'R4')) {
        await expectTexts([leaveText(8, reason)])
      } else {
        await expectNoFrame()
        expect(seen()).toBe(false)
      }
    }, 20000)
  // act は書き直しをまとめるので、画面が替わる直前の一瞬が見えない。ここだけ act を外して、本物と同じ順で描かせる。
  it('ログアウトができて画面が替わる、その一瞬にも出ない（act なし） /K8/4', async () => {
    const s = open('/w/3/c/8')
    const p = pending()
    s.on(LEAVE_8, p.handler)
    await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await pushTo('/me')
    const out = pending()
    s.on('POST /api/logout', out.handler)
    await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await waitFor(() => expect(s.count('POST /api/logout')).toBe(1))
    s.on('GET /api/me', () => json(500, { code: 'internal', message: 'x' }))
    await settle(p, expired())
    await settleFor(30)
    const seen = watchFor('から抜けられませんでした')
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    env.IS_REACT_ACT_ENVIRONMENT = false
    try {
      out.resolve(new Response(null, { status: 204 }))
      await vi.waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true
    }
    expect(seen()).toBe(false)
  })
  it('ログアウトそのものが 409 で断られた：確かめの結果を待たずに、すぐ出る /K8/3', async () => {
    const s = open('/me')
    s.on('POST /api/logout', () => json(409, { code: 'user_changed', message: 'x' }))
    const press = await screen.findByRole('button', { name: 'ログアウト' })
    const me = pending()
    s.on('GET /api/me', me.handler)
    await s.user.click(press)
    const text = `ログアウトできませんでした。${USER_CHANGED_MESSAGE}`
    await waitFor(() => expect(reds()).toEqual([text]))
    await settle(me, json(500, { code: 'internal', message: 'x' }))
    expect(reds()).toEqual([text])
  })
  it('2 つの頼みが続けて断られ、先の確かめが打ち切られても、一瞬も出ない /K8/2', async () => {
    const s = open('/w/3/c/8')
    const a = pending()
    const b = pending()
    s.on(LEAVE_8, a.handler)
    s.on(LEAVE_8.replace('/8/', '/11/'), b.handler)
    await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await pushTo('/w/3/c/11')
    await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await pushTo('/me')
    const out = pending()
    s.on('POST /api/logout', out.handler)
    await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await waitFor(() => expect(s.count('POST /api/logout')).toBe(1))
    s.on('GET /api/me', hangUntilAbort)
    const seen = watchFor('から抜けられませんでした')
    await settle(a, expired())
    await settle(b, expired())
    await settleFor(30)
    await settle(out, new Response(null, { status: 204 }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    expect(seen()).toBe(false)
  }, 20000)
})
