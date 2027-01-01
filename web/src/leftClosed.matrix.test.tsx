import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { addFiles, conversationFileNames } from './lib/attachmentUploads.ts'
import { isWorkspaceGone } from './lib/goneWorkspaces.ts'
import { resetMessageDraftMemory, writeEditDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { writeChannelDraft } from './lib/newChannelDraft.ts'
import { rememberWorkspaceName } from './lib/leftDrafts.ts'
import { writeKnownChannels } from './lib/channelNotices.ts'
import { closeUser, reopenUser } from './lib/tabGuard.ts'
import { forgetUserInTab } from './lib/tabMemory.ts'
import { readTab, resetTabStore } from './lib/tabStore.ts'
import { expectNoFrame, frameOf, noticeTexts, open, type S } from './test/awayOps.tsx'
import { json, pending, returnToTab, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { browserBack, connect, push, pushTo, reloadWith, renderMobile, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'
import { passTime, pressOn, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'

// やめた・キックされたワークスペースの書きかけの「閉じる」（L-192）。消さずに、印を付けて隠す。
// 表は docs/matrix-failure-list.md の段 3。/W21/G1 が表 4（閉じる前後に起きたこと × 閉じた場所）、/X1/G1 が表 5（残っている物 × 出す場所）のマス。
// G1＝会話の画面から出た退出の画面、G2＝設定の画面から出た退出の画面、G3＝ほかのワークスペースの画面に出る知らせ。

// 読めた答えで「外された」の印が外れた直後（まだ書き直していない時）に割りこむ。steps は、外れてから何歩（microtask）あとか（/W25/G1）。
const cutAfterClear = (answer: Response, steps: number, run: () => void): Response => {
  const read = answer.text.bind(answer)
  answer.text = async () => {
    const text = await read()
    let left = 200
    let wait = steps
    const look = () => {
      if (left-- <= 0) return
      if (isWorkspaceGone(1, 3)) queueMicrotask(look)
      else if (wait-- > 0) queueMicrotask(look)
      else run()
    }
    queueMicrotask(look)
    return text
  }
  return answer
}

setupMobileSuite()
beforeEach(() => {
  forgetPage()
  reopenUser(1)
})
// ページの中だけの控えを忘れる（読み込み直した・別のページになった）。
function forgetPage() {
  resetTabStore()
  resetMessageDraftMemory()
}

type Place = 'G1' | 'G2' | 'G3'
const PLACES: Place[] = ['G1', 'G2', 'G3']
const MARK = 'raisechat:closed-leftovers:1:3'
const marked = () => readTab(MARK) !== null
const gone = () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
const OTHERS = () => json(200, { workspaces: [{ id: 4, name: 'デザイン', is_owner: false }] })
const pathOf: Record<Place, string> = { G1: '/w/3/c/7', G2: '/w/3/settings', G3: '/w/4' }

const drafts = () => window.sessionStorage.getItem('raisechat:message-drafts:1') ?? 'なし'
const makeDraft = () => readTab('raisechat:new-channel-draft:1:3')
const bodyText = () => (document.body.textContent ?? '').replace(/\s+/g, ' ')
const visible = (el: Element) => el.closest('[hidden]') === null
// 退出の画面・知らせに出ている、読むだけの欄の中身（名前 → 文）。
const shown = () => Object.fromEntries(screen.queryAllByRole<HTMLTextAreaElement>('textbox').filter((t) => t.readOnly).map((t) => [t.getAttribute('aria-label') ?? '', t.value]))
const shownTexts = () => screen.queryAllByRole<HTMLTextAreaElement>('textbox').filter((t) => t.readOnly).map((t) => t.value).sort()
const GENERAL = '#general の書きかけの文'
const MAKE = 'チャンネルを作るの書きかけ'
// 書きかけの「閉じる」（共通の枠の「閉じる」は数えない）。
const closers = () => screen.queryAllByRole('button', { name: '閉じる' }).filter((b) => b.closest('.away-notices') === null)
const field = () => document.querySelector<HTMLTextAreaElement>('.composer textarea')
const composer = () => waitFor(() => { const el = field(); if (el === null) throw new Error('入力欄なし'); return el })
const heading = () => document.activeElement?.matches('h1, h2') === true && visible(document.activeElement)

type W = { s: S; member: () => Response; list: () => Response; rejoin: () => void; rejoinAsMember: (drop?: number[]) => void; kick: () => Promise<void> }
async function world(typed = '前の文', path = '/w/3/c/7'): Promise<W> {
  const s = open(path, {
    world: { owner: true },
    handlers: { 'GET /api/workspaces/3/members': () => json(200, { members: [] }), 'GET /api/workspaces/3/invites': () => json(200, { invites: [] }) },
  })
  if (typed !== '') await s.user.type(await composer(), typed)
  await settleFor(40)
  const detail = (await (await fetch('/api/workspaces/3')).json()) as { conversations: { id: number; is_private: boolean; is_general: boolean; joined: boolean }[]; is_owner: boolean }
  const all = (await (await fetch('/api/workspaces')).json()) as unknown
  const w: W = {
    s,
    member: () => json(200, detail),
    list: () => json(200, all),
    // オーナーのまま入り直した（ほかのタブ・ウィンドウで）。
    rejoin: () => {
      s.on('GET /api/workspaces/3', w.member)
      s.on('GET /api/workspaces', w.list)
    },
    // ふつうの人として入り直した：入っているのは全員のチャンネルだけ。非公開は一覧から消える。
    rejoinAsMember: (drop = []) => {
      s.on('GET /api/workspaces', w.list)
      s.on('GET /api/workspaces/3', () => json(200, {
        ...detail,
        is_owner: false,
        conversations: detail.conversations.filter((c) => !c.is_private && !drop.includes(c.id)).map((c) => ({ ...c, joined: c.is_general || c.id === 7 })),
      }))
    },
    kick: async () => {
      s.on('GET /api/workspaces', OTHERS)
      s.on('GET /api/workspaces/3', gone)
      await returnToTab()
      await screen.findByRole('heading', { name: /退出になりました/ })
      await settleFor(60)
    },
  }
  return w
}
// 外された画面を、3 つの場所のどれかで見る。
async function leftAt(w: W, place: Place) {
  if (place === 'G2') {
    await pushTo('/w/3/settings')
    await screen.findByRole('textbox', { name: /^名前/ })
  }
  await w.kick()
  if (place === 'G3') {
    await pushTo('/w/4')
    await settleFor(200)
  }
}
// 「閉じる」を押す。覚えは 1 文字も変わらず、サーバーにも聞かず、印が付いて、欄が消える（Z12）。
async function close(w: W) {
  const before = [drafts(), makeDraft(), JSON.stringify(conversationFileNames(1, 7))]
  const asked = w.s.calls.length
  await waitFor(() => expect(closers()).toHaveLength(1))
  await w.s.user.click(closers()[0] as HTMLElement)
  await settleFor(60)
  expect([drafts(), makeDraft(), JSON.stringify(conversationFileNames(1, 7))]).toEqual(before)
  expect(w.s.calls.slice(asked)).toEqual([])
  expect(closers()).toEqual([])
  expect(shown()).toEqual({})
  expect(marked()).toBe(true)
}
// 会話の画面を開いて、入り直したことに気づく。
async function comeBack(place: Place) {
  await returnToTab()
  await settleFor(200)
  if (place !== 'G1') await pushTo('/w/3/c/7')
  await settleFor(200)
}
async function typeAt(w: W, conv: number, text: string) {
  await pushTo(`/w/3/c/${conv}`)
  await settleFor(120)
  await w.s.user.type(await composer(), text)
  await settleFor(40)
}
async function choose(input: HTMLInputElement, names: string[]) {
  Object.defineProperty(input, 'files', { configurable: true, value: names.map((n) => new File(['a'], n, { type: 'image/png' })) })
  act(() => void fireEvent.change(input))
  await settleFor(150)
}
async function openPicker(w: W): Promise<HTMLInputElement> {
  await w.s.user.click(screen.getByRole('button', { name: 'ファイルを添付' }))
  return document.querySelector<HTMLInputElement>('.composer input[type="file"]') ?? (document.querySelector('input[type="file"]') as HTMLInputElement)
}
const fullStorage = () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('いっぱい', 'QuotaExceededError') })
const fromCache = () => act(async () => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
// 1 本のテストの中で、別の場面を最初からやり直す。
function restart() {
  cleanup()
  window.sessionStorage.clear()
  forgetPage()
}

const row = (id: string, name: string, run: (place: Place) => Promise<void>, timeout = 30000) => {
  for (const place of PLACES) it(`${name} /${id}/${place}`, () => run(place), timeout)
}

describe('表 4 「閉じる」の前後に起きたこと × 閉じた場所', () => {
  row('W21', '「閉じる」を押す：欄が消え、覚えは変わらず、サーバーに聞かず、見出しへ', async (place) => {
    const w = await world()
    await leftAt(w, place)
    expect(shown()).toEqual({ [GENERAL]: '前の文' })
    await close(w)
    expect(heading()).toBe(true)
    expect(document.activeElement?.matches('.ws-left-title')).toBe(place !== 'G3')
  })

  row('W22', 'すばやく 2 回押す：2 回目は止まり、閉じるのは 1 つだけ。0.5 秒を過ぎた押しは受ける', async (place) => {
    const at = { clientX: 50, clientY: 400 }
    watchPresses()
    try {
      const w = await world()
      if (place === 'G3') {
        // 知らせが 2 つ並ぶ：2 回目が、上がってきた次の「閉じる」に当たる。
        w.s.on('GET /api/workspaces/5', gone)
        rememberWorkspaceName(1, 5, '営業')
        writeKnownChannels(1, 5, new Map([[50, { name: 'sales', isPrivate: false, joined: true }]]))
        writeMessageDraft(1, 50, { body: '次の文', pending: null })
      }
      await leftAt(w, place)
      const before = drafts()
      await pressOn(closers()[0] as HTMLElement, at, 'touch')
      await settleFor(40)
      expect(marked()).toBe(true)
      passTime(300)
      const next = place === 'G3' ? (closers()[0] as HTMLElement) : screen.getByRole('link', { name: /へ移る/ })
      await pressOn(next, at, 'touch')
      expect(stoppedPresses().map((p) => p.why)).toEqual(['again'])
      expect(drafts()).toBe(before)
      if (place !== 'G3') {
        expect(document.querySelector('.ws-left-title')).not.toBeNull()
        return
      }
      expect(shown()).toEqual({ '#sales の書きかけの文': '次の文' })
      expect(readTab('raisechat:closed-leftovers:1:5')).toBeNull()
      passTime(600)
      await pressOn(closers()[0] as HTMLElement, at, 'touch')
      await settleFor(40)
      expect(shown()).toEqual({})
      expect(drafts()).toBe(before)
    } finally {
      unwatchPresses()
    }
  })

  row('W23', '気づかないうちに入り直していて、押す：文は、次に開いた時に入力欄へ戻る', async (place) => {
    const w = await world()
    await leftAt(w, place)
    if (place === 'G2') w.rejoinAsMember()
    else w.rejoin()
    await close(w)
    if (place === 'G2') {
      // オーナーでない人は、設定の画面では「見つかりません」のまま。印は残る。
      await pushTo('/w/4')
      await pushTo('/w/3/settings')
      await settleFor(150)
      expect(bodyText()).toContain('見つかりません')
      expect(marked()).toBe(true)
    }
    await comeBack(place)
    expect((await composer()).value).toBe('前の文')
    expect(marked()).toBe(false)
  })

  row('W24', '閉じたあとに、入り直して読めた：公開は手がかり、非公開は「抜けました」の知らせ、本流は入力欄に戻る', async (place) => {
    const w = await world()
    await typeAt(w, 8, '公開の文')
    await typeAt(w, 13, '非公開の文')
    await leftAt(w, place)
    expect(shown()).toEqual({ [GENERAL]: '前の文', '#random の書きかけの文': '公開の文', '#secret の書きかけの文': '非公開の文' })
    await close(w)
    w.rejoinAsMember()
    w.s.on('GET /api/workspaces/3/conversations/13/messages', () => json(404, { code: 'not_found', message: 'x' }))
    if (place === 'G3') {
      // 左の一覧に出ただけでは外れない。
      await returnToTab()
      await settleFor(150)
      expect(marked()).toBe(true)
    }
    await pushTo('/w/4')
    await pushTo('/w/3/c/7')
    expect((await composer()).value).toBe('前の文')
    expect(marked()).toBe(false)
    await waitFor(() => expect(shownTexts()).toContain('非公開の文'))
    expect(bodyText()).toContain('#secret から抜けました')
    await pushTo('/w/3/c/8')
    await screen.findByText(/書きかけの文は、参加すると入力欄に戻ります。/)
  })
  it('オーナーとして設定の画面を開けた時も外れ、「作る」の欄に戻る。「オーナーではなくなった」では外れない /W24/G2', async () => {
    const w = await world()
    writeChannelDraft(1, 3, { name: 'planning', description: '', isPrivate: false })
    await leftAt(w, 'G2')
    await close(w)
    w.rejoinAsMember()
    window.sessionStorage.setItem('raisechat:settings-demoted:1:3', '開発チーム')
    reloadWith(['/w/3/settings'])
    await screen.findByText('オーナーではなくなったため、この画面は使えません。')
    expect(marked()).toBe(true)
    w.rejoin()
    reloadWith(['/w/3/settings'])
    expect(await screen.findByRole('textbox', { name: /^名前/ })).toHaveValue('planning')
    expect(marked()).toBe(false)
  }, 30000)
  it('返信はスレッドの返信欄、編集中の文は編集の欄に戻る /W24/G1', async () => {
    const w = await world('')
    await pushTo('/w/3/c/9')
    await settleFor(100)
    act(() => {
      writeEditDraft(1, 8, { messageId: 4, body: '編集の文', base: 0 })
      writeMessageDraft(1, { conversationId: 8, parentId: 2 }, { body: '返信の文', pending: null })
    })
    await w.kick()
    expect(shown()['#random の書きかけの文']).toContain('編集の文')
    expect(shown()['#random の書きかけの文']).toContain('返信の文')
    await close(w)
    w.rejoin()
    await returnToTab()
    await settleFor(150)
    await pushTo('/w/3/c/8?thread=2')
    await settleFor(250)
    expect([...document.querySelectorAll('textarea')].map((t) => t.value)).toEqual(expect.arrayContaining(['編集の文', '返信の文']))
  }, 30000)

  row('W25', '読めた答えと「閉じる」が同じ瞬間：打てる画面には、印も「外された」の印も残らない', async (place) => {
    for (const first of ['押しが先', '答えが先'] as const) {
      const w = await world()
      await leftAt(w, place)
      const answer = pending()
      const key = place === 'G3' ? 'GET /api/workspaces' : 'GET /api/workspaces/3'
      if (place === 'G3') w.s.on('GET /api/workspaces/3', w.member)
      else w.s.on('GET /api/workspaces', w.list)
      w.s.on(key, answer.handler)
      if (place === 'G2') {
        await connect()
        push({ type: 'members', workspace_id: 3 })
      } else {
        await returnToTab()
      }
      await settleFor(40)
      const button = closers()[0] as HTMLElement
      await act(async () => {
        if (first === '押しが先') button.click()
        answer.resolve(place === 'G3' ? w.list() : w.member())
        if (first === '答えが先') {
          for (let i = 0; i < 3; i++) await Promise.resolve()
          button.click()
        }
      })
      await settleFor(200)
      expect(shown()).toEqual({})
      if (place === 'G2') expect(await screen.findByRole('textbox', { name: /^名前/ })).toBeInTheDocument()
      else await pushTo('/w/3/c/7')
      if (place !== 'G2') expect((await composer()).value).toBe('前の文')
      expect(marked()).toBe(false)
      expect(isWorkspaceGone(1, 3)).toBe(false)
      restart()
    }
  }, 60000)
  it('答えが届いて「外された」の印が外れたあと、書き直しの前に「閉じる」：どちらの印も残らない /W25/G1', async () => {
    for (const steps of [0, 1, 2, 3, 4, 6]) {
      const w = await world()
      await leftAt(w, 'G1')
      w.rejoin()
      const button = closers()[0] as HTMLElement
      let pressed = false
      w.s.on('GET /api/workspaces/3', () => cutAfterClear(w.member(), steps, () => { pressed ||= button.isConnected; button.click() }))
      await returnToTab()
      await settleFor(250)
      expect(pressed, `${steps} 歩あと`).toBe(true)
      expect((await composer()).value).toBe('前の文')
      expect(marked()).toBe(false)
      expect(isWorkspaceGone(1, 3)).toBe(false)
      restart()
    }
  }, 60000)

  row('W26', '入り直して打ち足す：ふつうの書きかけとして覚える', async (place) => {
    const w = await world()
    await leftAt(w, place)
    await close(w)
    w.rejoin()
    await comeBack(place)
    await w.s.user.type(await composer(), '＋新しい文')
    await settleFor(40)
    expect(drafts()).toContain('前の文＋新しい文')
    await pushTo('/w/3/c/8')
    await pushTo('/w/3/c/7')
    expect((await composer()).value).toBe('前の文＋新しい文')
    expect(marked()).toBe(false)
  })

  row('W27', 'もう一度外される：前に閉じた文も、打ち足した文も、また出る', async (place) => {
    const w = await world()
    await leftAt(w, place)
    await close(w)
    w.rejoin()
    await comeBack(place)
    await w.s.user.type(await composer(), '＋新しい文')
    await settleFor(40)
    await leftAt(w, place)
    expect(shown()).toEqual({ [GENERAL]: '前の文＋新しい文' })
    await close(w)
  })

  row('W28', '別のタブ（複製したタブ）とは別々：閉じる前の写しには出て、閉じたあとの写しには出ない', async (place) => {
    const w = await world()
    await leftAt(w, place)
    const before = { ...window.sessionStorage } as Record<string, string>
    await close(w)
    const after = { ...window.sessionStorage } as Record<string, string>
    for (const [copy, want] of [[before, { [GENERAL]: '前の文' }], [after, {}]] as const) {
      restart()
      for (const [k, v] of Object.entries(copy)) window.sessionStorage.setItem(k, v)
      renderMobile(pathOf[place])
      await settleFor(300)
      expect(shown()).toEqual(want)
    }
  })

  row('W29', '閉じたあとに読み込み直す：欄は出ない。文は覚えに残る', async (place) => {
    const w = await world()
    await leftAt(w, place)
    await close(w)
    forgetPage()
    reloadWith([pathOf[place]])
    await settleFor(300)
    expect(document.querySelector('.ws-left-title') !== null).toBe(place !== 'G3')
    expect(shown()).toEqual({})
    expect(closers()).toEqual([])
    expect(drafts()).toContain('前の文')
  })

  row('W30', '閉じたあとに、離れて戻る・幅を変える：欄は出ず、見回りはサーバーに聞かない', async (place) => {
    const w = await world()
    await leftAt(w, place)
    await close(w)
    const asked = w.s.count('GET /api/workspaces/3')
    await pushTo(place === 'G3' ? '/w/4/settings' : '/w/4')
    await settleFor(150)
    expect(shown()).toEqual({})
    expect(w.s.count('GET /api/workspaces/3')).toBe(asked)
    await browserBack()
    await settleFor(150)
    for (const narrow of [true, false]) {
      await w.s.vp.setNarrow(narrow)
      await settleFor(60)
      expect(shown()).toEqual({})
    }
    if (place === 'G3') {
      await returnToTab()
      await settleFor(150)
      expect(w.s.count('GET /api/workspaces/3')).toBe(asked)
    } else {
      expect(document.querySelector('.ws-left-title')).not.toBeNull()
    }
  })

  row('W31', 'ログアウト：隠した「送れなかった文」も数えて確かめ、印も書きかけも消える（問 47）', async (place) => {
    const w = await world('送る文')
    w.s.on('POST /api/workspaces/3/conversations/7/messages', () => json(500, { code: 'internal', message: 'x' }))
    await w.s.user.click(screen.getByRole('button', { name: '送信' }))
    await settleFor(120)
    await leftAt(w, place)
    await close(w)
    if (place !== 'G3') await pushTo('/w/4')
    w.s.on('POST /api/logout', () => new Response(null, { status: 204 }))
    await w.s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByText(/送れていないメッセージがあります/)).toBeInTheDocument()
    expect(marked()).toBe(true)
    act(() => forgetUserInTab(1))
    expect(marked()).toBe(false)
    expect(drafts()).toBe('なし')
  })
  it('ほかのタブでログアウトした時は、送れていない文だけが残り、印は消える（Q-70） /W31/G1', async () => {
    const w = await world('送る文')
    w.s.on('POST /api/workspaces/3/conversations/7/messages', () => json(500, { code: 'internal', message: 'x' }))
    await w.s.user.click(screen.getByRole('button', { name: '送信' }))
    await settleFor(120)
    await leftAt(w, 'G1')
    await close(w)
    simulateLogoutInOtherTab(1)
    await settleFor(150)
    expect(marked()).toBe(false)
    expect(drafts()).toContain('送る文')
  }, 30000)

  row('W32', '別の人が入る：前の人の書きかけも印も出ない・効かない', async (place) => {
    const w = await world()
    await leftAt(w, place)
    await close(w)
    w.s.on('GET /api/me', () => json(200, { user: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' } }))
    await returnToTab()
    await settleFor(300)
    await pushTo(place === 'G3' ? '/w/4' : pathOf[place])
    await settleFor(200)
    expect(shown()).toEqual({})
    expect(bodyText()).not.toContain('前の文')
    expect(readTab('raisechat:closed-leftovers:2:3')).toBeNull()
    expect(marked()).toBe(true)
  })

  row('W33', '送っている途中の文の返事が、閉じたあとに届く：欄は出ないまま、覚えだけが変わる', async (place) => {
    for (const answer of ['送れた', '断られた', '届かない'] as const) {
      const w = await world('送る文')
      const p = pending()
      w.s.on('POST /api/workspaces/3/conversations/7/messages', p.handler)
      await w.s.user.click(screen.getByRole('button', { name: '送信' }))
      await settleFor(40)
      await leftAt(w, place)
      expect(shown()).toEqual({ [GENERAL]: '送る文' })
      await close(w)
      await act(async () => p.resolve(
        answer === '送れた'
          ? json(201, { message: { id: 99, seq: 99, body: '送る文', client_key: 'x', user: { id: 1, display_name: '山田 太郎' }, created_at: '2026-12-09T03:00:00Z' } })
          : answer === '断られた' ? json(404, { code: 'not_found', message: 'x' }) : json(500, { code: 'internal', message: 'x' }),
      ))
      await settleFor(120)
      expect(shown()).toEqual({})
      expect(closers()).toEqual([])
      w.rejoin()
      await comeBack(place)
      if (answer === '送れた') expect(drafts()).toBe('なし')
      if (answer === '断られた') {
        // 断られた文は、欄に戻さず、薄いメッセージのまま残る（L-204・Q-882）。
        expect(field()?.value).toBe('')
        expect(screen.getByText('送る文')).toBeInTheDocument()
        for (const name of ['もう一度送る', '入力欄に戻す', '取り消す']) expect(screen.getByRole('button', { name })).toBeInTheDocument()
      }
      if (answer === '届かない') expect(screen.getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
      restart()
    }
  }, 60000)

  row('W34', '「送れなかった」文がある時に閉じる：一緒に隠れ、入り直すと同じ姿で戻り、勝手には送らない', async (place) => {
    const w = await world('送る文')
    const send = 'POST /api/workspaces/3/conversations/7/messages'
    w.s.on(send, () => json(500, { code: 'internal', message: 'x' }))
    await w.s.user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('button', { name: 'もう一度送る' })
    await leftAt(w, place)
    expect(shown()).toEqual({ [GENERAL]: '送る文' })
    await close(w)
    const sent = w.s.count(send)
    w.rejoin()
    await comeBack(place)
    expect(await screen.findByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(w.s.count(send)).toBe(sent)
  })

  const lateText = (names: string[], from = '「開発チーム」') => `選んだファイル（${names.join('、')}）は、${from}から退出になったため、添付していません。入り直しているときは、その会話を開いて、もう一度選んでください。`
  row('W35', '添付：名前は覚えに残り、消してと頼まず、入り直すと戻る。遅れて選んだファイルは入れず、枠で知らせる（T22）', async (place) => {
    const w = await world()
    act(() => addFiles({ userId: 1, workspaceId: 3, conversationId: 7 }, '7', [new File(['a'], 'old.png', { type: 'image/png' })]))
    await settleFor(120)
    const input = await openPicker(w)
    await leftAt(w, place)
    expect(bodyText()).toContain('old.png')
    await close(w)
    expect(w.s.calls.filter((c) => c.startsWith('DELETE'))).toEqual([])
    const focus = document.activeElement
    await choose(input, [])
    await expectNoFrame()
    w.rejoin() // 入り直していても、会話の画面を読む前なら同じ
    await choose(input, ['a.png', 'b.png'])
    expect(conversationFileNames(1, 7)).toEqual(['old.png'])
    await expectTexts2([lateText(['a.png', 'b.png'])])
    expect(document.activeElement).toBe(focus)
    await comeBack(place)
    expect(document.querySelector('[aria-label="old.png を外す"]')).not.toBeNull()
    await choose(await openPicker(w), ['new.png'])
    expect(conversationFileNames(1, 7)).toEqual(['old.png', 'new.png'])
    expect(infoTexts()).toHaveLength(1)
  })
  const infoTexts = () => [...(frameOf()?.querySelectorAll('.away-notice') ?? [])].map((n) => (n.textContent ?? '').replace('閉じる', '').trim())
  const expectTexts2 = (want: string[]) => waitFor(() => expect(infoTexts()).toEqual(want))
  it('退出の画面を 1 度も見ずに、知らせを閉じたあとに届いた答えも入れない（S11） /W35/G3', async () => {
    const w = await world()
    const input = await openPicker(w)
    await pushTo('/w/4')
    await settleFor(120)
    w.s.on('GET /api/workspaces', OTHERS)
    w.s.on('GET /api/workspaces/3', gone)
    await returnToTab()
    await waitFor(() => expect(shown()).toEqual({ [GENERAL]: '前の文' }))
    await close(w)
    await choose(input, ['late.png'])
    expect(conversationFileNames(1, 7)).toEqual([])
    await expectTexts2([lateText(['late.png'])])
    // 同じ入力欄でも、1 回ごとに 1 つの知らせ（問 62。前は、文だけが差しかわって、1 件目が消えていた）。
    await choose(input, ['late2.png'])
    await expectTexts2([lateText(['late.png']), lateText(['late2.png'])])
  }, 30000)
  it('名前を知らない時は「前に入っていたワークスペース」。ログアウトした人の分は、知らせも出さない（Q-69） /W35/G1', async () => {
    const w = await world()
    const input = await openPicker(w)
    await leftAt(w, 'G1')
    window.sessionStorage.removeItem('raisechat:known-workspaces:1')
    await choose(input, ['a.png'])
    await expectTexts2([lateText(['a.png'], '前に入っていたワークスペース')])
    closeUser(1)
    await choose(input, ['b.png'])
    expect(infoTexts()).toEqual([lateText(['a.png'], '前に入っていたワークスペース')])
  }, 30000)

  row('W36', '「チャンネルを作る」の返事を待つ間に閉じる：欄ごと隠れ、断られたら枠に失敗だけが出る（T18）', async (place) => {
    for (const answer of ['できた', '断られた'] as const) {
      const w = await world()
      await pushTo('/w/3/settings')
      await w.s.user.type(await screen.findByRole('textbox', { name: /^名前/ }), 'planning')
      const p = pending()
      w.s.on('POST /api/workspaces/3/conversations', p.handler)
      w.s.on('POST /api/workspaces/3/channels', p.handler)
      await w.s.user.click(screen.getByRole('button', { name: '作る' }))
      await settleFor(40)
      if (place === 'G1') await pushTo('/w/3/c/7')
      await settleFor(60)
      await w.kick()
      if (place === 'G3') {
        await pushTo('/w/4')
        await settleFor(150)
      }
      expect(shown()).toEqual({ [GENERAL]: '前の文', [MAKE]: 'planning' })
      await close(w)
      await act(async () => p.resolve(
        answer === 'できた'
          ? json(201, { conversation: { id: 50, kind: 'channel', name: 'planning', is_private: false, is_general: false, joined: true, member_count: 1 } })
          : json(403, { code: 'kicked', message: '退出になっています。' }),
      ))
      await settleFor(120)
      expect(shown()).toEqual({})
      expect(makeDraft() === null).toBe(answer === 'できた')
      if (answer === '断られた') {
        const head = '『開発チーム』に #planning を作れませんでした。退出になっています。'
        expect(noticeTexts()).toEqual([head])
        // 印が外れたら（オーナーとして開き直した）、枠の文に「残っています」がまた付く。
        w.rejoin()
        await pushTo('/w/4')
        await pushTo('/w/3/settings')
        await screen.findByRole('textbox', { name: /^名前/ })
        await settleFor(80)
        expect(bodyText()).toContain('退出になっています。 入力は、作る画面を開くと残っています。')
      }
      restart()
      const { resetSending } = await import('./lib/sending.ts')
      resetSending()
    }
  }, 60000)

  row('W37', '閉じている間にチャンネルが消される：見えないまま。入り直すと知らせに文つきで出る', async (place) => {
    const w = await world('')
    await typeAt(w, 8, '公開の文')
    await typeAt(w, 13, '非公開の文')
    await leftAt(w, place)
    await close(w)
    w.rejoinAsMember([8])
    w.s.on('GET /api/workspaces/3/conversations/8/messages', () => json(410, { code: 'channel_deleted', message: 'x' }))
    w.s.on('GET /api/workspaces/3/conversations/13/messages', () => json(404, { code: 'not_found', message: 'x' }))
    expect(shown()).toEqual({})
    await returnToTab()
    await settleFor(120)
    await pushTo('/w/3/c/7')
    await waitFor(() => expect(shownTexts()).toEqual(['公開の文', '非公開の文'].sort()))
    expect(bodyText()).toContain('#random は削除されました')
    expect(bodyText()).toContain('#secret から抜けました')
  })

  row('W38', 'リンク・入力欄にいる時に画面が替わる：消えたら見出しへ、残る所なら動かない', async (place) => {
    const w = await world()
    await leftAt(w, place)
    if (place === 'G3') {
      // 左の一覧にまた出て、知らせが消える：入力欄で打っていたら動かない。
      const box = await composer()
      box.focus()
      w.rejoin()
      await returnToTab()
      await waitFor(() => expect(shown()).toEqual({}))
      expect(document.activeElement).toBe(box)
      return
    }
    await close(w)
    screen.getByRole('link', { name: /へ移る/ }).focus()
    w.rejoin()
    if (place === 'G2') {
      await connect()
      push({ type: 'members', workspace_id: 3 })
      await screen.findByRole('textbox', { name: /^名前/ })
    } else {
      await returnToTab()
      await composer()
    }
    await settleFor(150)
    expect(heading()).toBe(true)
  })
  it('知らせの中にいる時に、左の一覧に出て知らせが消える：見出しへ /W38/G3', async () => {
    const w = await world()
    await leftAt(w, 'G3')
    ;(closers()[0] as HTMLElement).focus()
    w.rejoin()
    await returnToTab()
    await waitFor(() => expect(shown()).toEqual({}))
    expect(heading()).toBe(true)
    expect(marked()).toBe(false)
  }, 30000)
  it('残る所（ワークスペースの列）にいたら動かない /W38/G1', async () => {
    const w = await world()
    await leftAt(w, 'G1')
    const rail = within(screen.getByRole('navigation', { name: 'ワークスペース' })).getAllByRole('link').at(-1) as HTMLElement
    rail.focus()
    w.rejoin()
    await returnToTab()
    await composer()
    await settleFor(100)
    expect(document.activeElement).toBe(rail)
  }, 30000)
  it('「見つかりません」のページに替わる時は、ページの頭から /W38/G2', async () => {
    const w = await world()
    await leftAt(w, 'G2')
    await close(w)
    screen.getByRole('link', { name: /へ移る/ }).focus()
    w.rejoinAsMember()
    await connect()
    push({ type: 'members', workspace_id: 3 })
    await settleFor(250)
    expect(bodyText()).toContain('見つかりません')
    expect(document.activeElement).toBe(document.body)
    expect(marked()).toBe(true)
  }, 30000)

  row('W39', '印をタブに書けない：ページの中では隠れ、読み込み直すとまた出て、もう一度閉じられる', async (place) => {
    const w = await world()
    await leftAt(w, place)
    const full = fullStorage()
    await close(w)
    full.mockRestore()
    forgetPage()
    reloadWith([pathOf[place]])
    await waitFor(() => expect(shown()).toEqual({ [GENERAL]: '前の文' }))
    await close(w)
  })

  row('W40', '同じタブの別のページで閉じたあと、一時保存から戻る：描き直して欄が消える。打てる画面なら印を外す（T20・T21）', async (place) => {
    const w = await world()
    await leftAt(w, place)
    window.sessionStorage.setItem(MARK, '1') // 別のページが書いた。この画面には知らせが来ない
    const cutOff = () => Promise.reject(new TypeError('Failed to fetch'))
    for (const id of ['/3', '/4', '']) w.s.on(`GET /api/workspaces${id}`, cutOff) // 通信が切れていても同じ
    expect(shown()).toEqual({ [GENERAL]: '前の文' })
    await fromCache()
    expect(shown()).toEqual({})
    expect(closers()).toEqual([])
    expect(marked()).toBe(true)
    expect(drafts()).toContain('前の文')
    // 打てる画面に戻った時は、その場で外す。
    w.rejoin()
    if (place === 'G2') {
      await pushTo('/w/4')
      await pushTo('/w/3/settings')
      await screen.findByRole('textbox', { name: /^名前/ })
    } else {
      await pushTo('/w/3/c/7')
      await returnToTab()
      await composer()
    }
    expect(marked()).toBe(false)
    window.sessionStorage.setItem(MARK, '1')
    await fromCache()
    expect(marked()).toBe(false)
  })

  row('W41', 'ログインが切れて、同じ人が入り直す：印も書きかけも残り、欄は出ない', async (place) => {
    const w = await world()
    await leftAt(w, place)
    await close(w)
    w.s.on('GET /api/me', () => json(401, { code: 'unauthenticated', message: 'x' }))
    w.s.mw.expireLogin()
    await returnToTab()
    await w.s.user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    w.s.on('GET /api/me', () => json(200, { user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } }))
    await w.s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await w.s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await settleFor(300)
    await pushTo(pathOf[place])
    await settleFor(200)
    expect(marked()).toBe(true)
    expect(drafts()).toContain('前の文')
    expect(shown()).toEqual({})
  })

  row('W42', '入り直したが読めない（500）：印は残り、読めた時に外れる', async (place) => {
    const w = await world()
    await leftAt(w, place)
    await close(w)
    w.s.on('GET /api/workspaces', w.list)
    w.s.on('GET /api/workspaces/3', () => json(500, { code: 'internal', message: 'x' }))
    await returnToTab()
    if (place !== 'G1') await pushTo('/w/3/c/7')
    await settleFor(200)
    expect(marked()).toBe(true)
    expect(field()).toBeNull()
    w.rejoin()
    const again = screen.queryByRole('button', { name: 'もう一度試す' })
    if (again !== null) await w.s.user.click(again)
    else await returnToTab()
    expect((await composer()).value).toBe('前の文')
    expect(marked()).toBe(false)
  })

  row('W43', '前の版の覚え（印がない）は「閉じていない」と読む', async (place) => {
    const w = await world()
    await leftAt(w, place)
    expect(window.sessionStorage.getItem(MARK)).toBeNull()
    expect(shown()).toEqual({ [GENERAL]: '前の文' })
    expect(closers()).toHaveLength(1)
    await close(w)
  })

  row('W44', '印も文もタブに書けない：ページの中では隠れ、入り直せば入力欄にある', async (place) => {
    const w = await world('')
    const full = fullStorage()
    await w.s.user.type(await composer(), '控えだけの文')
    await settleFor(40)
    await leftAt(w, place)
    expect(shown()).toEqual({ [GENERAL]: '控えだけの文' })
    await close(w)
    w.rejoin()
    await comeBack(place)
    expect((await composer()).value).toBe('控えだけの文')
    expect(marked()).toBe(false)
    full.mockRestore()
  })
})

// ---- 表 5 ----

// 外されたあとに、その場所を初めから開く（前のページの覚えだけがある）。
type Left = { talk?: boolean; make?: boolean; known?: boolean; closed?: boolean }
async function openLeft(place: Place, o: Left): Promise<S> {
  if (o.known !== false) {
    writeKnownChannels(1, 3, new Map([[7, { name: 'general', isPrivate: false, joined: true }]]))
    rememberWorkspaceName(1, 3, '開発チーム')
  }
  if (o.talk === true) writeMessageDraft(1, 7, { body: '前の文', pending: null })
  if (o.make === true) writeChannelDraft(1, 3, { name: 'planning', description: '計画', isPrivate: false })
  if (o.closed === true) window.sessionStorage.setItem(MARK, '1')
  const s = open(pathOf[place], { handlers: { 'GET /api/workspaces': OTHERS, 'GET /api/workspaces/3': gone } })
  if (place === 'G3') await composer()
  else await screen.findByRole('heading', { name: /退出になりました/ })
  await settleFor(150)
  return s
}
const closeIt = async (s: S) => {
  await s.user.click(closers()[0] as HTMLElement)
  await settleFor(40)
  expect(shown()).toEqual({})
  expect(closers()).toEqual([])
}
const TALK = { [GENERAL]: '前の文' }
const BOTH = { ...TALK, [MAKE]: 'planning\n計画' }

describe('表 5 残っている物 × 出す場所', () => {
  row('X1', 'なし：欄も「閉じる」もない。空白だけの「作る」も、ないのと同じ（T12）', async (place) => {
    writeChannelDraft(1, 3, { name: ' ', description: '', isPrivate: true })
    const s = await openLeft(place, {})
    expect([shown(), closers()]).toEqual([{}, []])
    if (place === 'G3') expect(s.count('GET /api/workspaces/3')).toBe(0)
  })
  row('X2', '会話の書きかけだけ：会話ごとに出る', async (place) => {
    await openLeft(place, { talk: true })
    expect(shown()).toEqual(TALK)
  })
  row('X3', '「チャンネルを作る」だけ：出る。閉じると隠れ、覚えは残る（問 5）', async (place) => {
    const s = await openLeft(place, { make: true })
    expect(shown()).toEqual({ [MAKE]: 'planning\n計画' })
    if (place === 'G3') expect(bodyText()).toContain('「開発チーム」')
    const kept = makeDraft()
    await closeIt(s)
    expect(makeDraft()).toBe(kept)
  })
  row('X4', '両方：両方出て、1 回の「閉じる」で両方隠れる', async (place) => {
    const s = await openLeft(place, { talk: true, make: true })
    expect(shown()).toEqual(BOTH)
    await closeIt(s)
  })
  row('X5', '「見たことのあるチャンネル」の覚えがない＋「作る」：出る', async (place) => {
    await openLeft(place, { make: true, known: false })
    expect(shown()).toEqual({ [MAKE]: 'planning\n計画' })
    if (place === 'G3') expect(bodyText()).toContain('前に入っていたワークスペースには')
  })
  it('タブに書けないブラウザーでも、ページの控えの「作る」を拾う（T12） /X5/G3', async () => {
    const full = fullStorage()
    await openLeft('G3', { make: true, known: false })
    expect(shown()).toEqual({ [MAKE]: 'planning\n計画' })
    full.mockRestore()
  })
  row('X6', '抜けて知らせを閉じたチャンネルの書きかけ：名前つきで出る（問 7・T19）', async (place) => {
    const w = await world('')
    await typeAt(w, 13, '非公開の文')
    w.s.on('POST /api/workspaces/3/conversations/13/leave', () => json(200, {}))
    w.s.on('GET /api/workspaces/3/conversations/13/messages', () => json(404, { code: 'not_found', message: 'x' }))
    w.s.mw.w.channels = w.s.mw.w.channels.filter((c) => c.id !== 13)
    await returnToTab()
    await screen.findByText(/#secret から抜けました/)
    await w.s.user.click(closers()[0] as HTMLElement)
    await settleFor(60)
    expect(shown()).toEqual({})
    // 閉じた知らせは、読み直しても・読み込み直しても、もう出ない。
    await returnToTab()
    await settleFor(150)
    reloadWith(['/w/3/c/7'])
    await composer()
    await settleFor(200)
    expect(bodyText()).not.toContain('#secret から抜けました')
    await leftAt(w, place)
    expect(shown()).toEqual({ '#secret の書きかけの文': '非公開の文' })
  })
  row('X7', '出ている間に空になる：欄が消え、中にいた時だけ見出しへ', async (place) => {
    for (const inside of [true, false]) {
      await openLeft(place, { talk: true })
      const stay = place === 'G3' ? await composer() : screen.getByRole('link', { name: /へ移る/ })
      const at = inside ? (closers()[0] as HTMLElement) : stay
      act(() => at.focus())
      act(() => writeMessageDraft(1, 7, { body: '', pending: null }))
      await settleFor(60)
      expect([shown(), closers()]).toEqual([{}, []])
      if (inside) expect(heading()).toBe(true)
      else expect(document.activeElement).toBe(stay)
      restart()
    }
  })
  row('X8', '残っているが、閉じた印がある：出ない。見回りはサーバーに聞かない', async (place) => {
    const s = await openLeft(place, { talk: true, make: true, closed: true })
    expect([shown(), closers()]).toEqual([{}, []])
    if (place === 'G3') expect(s.count('GET /api/workspaces/3')).toBe(0)
  })
})

// ---- T19：会話ごとの「閉じた」の印 ----

describe('「抜けました」の知らせの「閉じた」の印（T19）', () => {
  it('止めるのは「抜けました」だけ：入り直すと消え、また抜けたら、また出る', async () => {
    const w = await world('')
    await typeAt(w, 13, '非公開の文')
    const all = w.s.mw.w.channels
    const left = async () => {
      w.s.on('GET /api/workspaces/3/conversations/13/messages', () => json(404, { code: 'not_found', message: 'x' }))
      w.s.mw.w.channels = all.filter((c) => c.id !== 13)
      await returnToTab()
      await screen.findByText(/#secret から抜けました/)
    }
    await left()
    await w.s.user.click(closers()[0] as HTMLElement)
    await settleFor(40)
    // また招待された：入力欄に戻る。
    w.s.on('GET /api/workspaces/3/conversations/13/messages', () => w.s.mw.w.openPage(13))
    w.s.mw.w.channels = all
    await returnToTab()
    await settleFor(150)
    await pushTo('/w/3/c/13')
    await waitFor(() => expect(field()?.value).toBe('非公開の文'))
    await pushTo('/w/3/c/7')
    await settleFor(60)
    await left()
  }, 30000)
  it('閉じたあとに、その場所をもう一度開いても、「抜けました」は出さない（スマホの幅。最後に開いていたのが、抜けた会話）', async () => {
    const w = await world('')
    await typeAt(w, 13, '非公開の文')
    await w.s.vp.setNarrow(true)
    await pushTo('/w/3')
    w.s.on('GET /api/workspaces/3/conversations/13/messages', () => json(404, { code: 'not_found', message: 'x' }))
    w.s.mw.w.channels = w.s.mw.w.channels.filter((c) => c.id !== 13)
    await returnToTab()
    await screen.findByText(/#secret から抜けました/)
    await w.s.user.click(closers()[0] as HTMLElement)
    await settleFor(40)
    await pushTo('/w/3/c/13')
    await settleFor(250)
    expect(bodyText()).not.toContain('#secret から抜けました')
    expect(bodyText()).toContain('見つかりません')
  }, 30000)
  it('閉じたあとに削除されたと分かったら、「削除されました」は出す', async () => {
    const w = await world('')
    await typeAt(w, 13, '非公開の文')
    w.s.on('GET /api/workspaces/3/conversations/13/messages', () => json(404, { code: 'not_found', message: 'x' }))
    w.s.mw.w.channels = w.s.mw.w.channels.filter((c) => c.id !== 13)
    await returnToTab()
    await screen.findByText(/#secret から抜けました/)
    await w.s.user.click(closers()[0] as HTMLElement)
    await settleFor(40)
    w.s.on('GET /api/workspaces/3/conversations/13/messages', () => json(410, { code: 'channel_deleted', message: 'x' }))
    await returnToTab()
    expect(await screen.findByText(/#secret は削除されました/)).toBeInTheDocument()
    expect(shownTexts()).toEqual(['非公開の文'])
  }, 30000)
})

// ---- 問 55：続けて 2 回目で、次の書きかけが消えない ----

describe('「閉じる」を続けて押しても、次の書きかけは消えない（問 55）', () => {
  // 前は、返事が 0.5 秒より遅いと、上の知らせが消えてから届いた 2 回目が見張りを通り、上がってきた次の「閉じる」に当たって、文を捨てた。
  it.each([300, 700])('サーバーの返事が %d ミリ秒かかる時でも、どちらの文も残る', async (wait) => {
    const at = { clientX: 50, clientY: 400 }
    watchPresses()
    try {
      const w = await world('上の文')
      w.s.on('GET /api/workspaces/5', gone)
      rememberWorkspaceName(1, 5, '営業')
      writeKnownChannels(1, 5, new Map([[50, { name: 'sales', isPrivate: false, joined: true }]]))
      writeMessageDraft(1, 50, { body: '下の文', pending: null })
      await leftAt(w, 'G3')
      expect(shownTexts()).toEqual(['上の文', '下の文'].sort())
      const slow = pending()
      w.s.on('GET /api/workspaces/3', slow.handler)
      await pressOn(closers()[0] as HTMLElement, at, 'touch')
      passTime(wait)
      await act(async () => slow.resolve(gone()))
      await settleFor(40)
      passTime(100)
      await pressOn(closers()[0] as HTMLElement, at, 'touch')
      await settleFor(100)
      expect([drafts().includes('上の文'), drafts().includes('下の文')]).toEqual([true, true])
    } finally {
      unwatchPresses()
    }
  }, 30000)
})

// ---- 段 5：順番を混ぜて、守る決まりを毎回確かめる ----

describe('順番を混ぜる', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('%d 番の混ぜ方：打った文はなくならず、隠れるのは閉じた時だけ。打てる画面に印はない（Z7・Z11・Z12・Z14）', async (seed) => {
    let n = seed * 7919
    const pick = (max: number) => { n = (n * 16807) % 2147483647; return n % max }
    const w = await world()
    let text = '前の文'
    const trail: string[] = []
    for (let step = 0; step < 14; step++) {
      const acts: [string, () => Promise<void>][] = [
        ['外される', async () => { w.s.on('GET /api/workspaces', OTHERS); w.s.on('GET /api/workspaces/3', gone) }],
        ['入り直す', async () => w.rejoin()],
        ['タブに戻る', () => returnToTab()],
        ['会話を開く', () => pushTo('/w/3/c/7')],
        ['設定を開く', () => pushTo('/w/3/settings')],
        ['ほかへ移る', () => pushTo('/w/4')],
        ['一時保存から戻る', () => fromCache()],
        ['閉じる', async () => {
          const button = closers()[0]
          if (button === undefined) return
          await w.s.user.click(button)
          await settleFor(30)
          expect(heading(), trail.join('→')).toBe(true)
        }],
        ['打つ', async () => {
          if (field() === null || document.querySelector('a[href="/w/3/c/8"]') === null || document.querySelector('.ws-main h2')?.textContent?.includes('general') !== true) return
          await w.s.user.type(field() as HTMLTextAreaElement, '字')
          if (readTab(MARK) === null && field()?.value.startsWith(text) === true) text = field()?.value as string
        }],
      ]
      const [name, run] = acts[pick(acts.length)] as (typeof acts)[number]
      trail.push(name)
      await run()
      await settleFor(100)
      const at = trail.join('→')
      expect(drafts(), at).toContain(text)
      const leftScreen = document.querySelector('.ws-left-title') !== null
      const canType = !leftScreen && (document.querySelector('a[href="/w/3/c/8"]') !== null || screen.queryByRole('textbox', { name: /^名前/ }) !== null)
      if (canType) {
        expect(marked(), at).toBe(false)
        expect(isWorkspaceGone(1, 3), at).toBe(false)
      }
      if (leftScreen) expect(shown(), at).toEqual(marked() ? {} : { [GENERAL]: text })
      if (marked()) expect(closers(), at).toEqual([])
    }
  }, 60000)
})
