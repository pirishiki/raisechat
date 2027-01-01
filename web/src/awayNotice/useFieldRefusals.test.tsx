import { act, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeButtons, noticeTexts, open, type S } from '../test/awayOps.tsx'
import { json, type Handler } from '../test/helpers.tsx'
import { connect, pushTo, setupMobileSuite, settleFor } from '../test/mobileWorld.tsx'
import { REFUSAL_KEEP_MS, useFieldRefusals } from './useFieldRefusals.ts'

// 返事で出る欄の断り（画面設計書 4.8「返事で出る欄の断り」。Q-1051・Q-1062・Q-1073・？3）。
// 上半分は時刻の境目（時計を止めて 1 ミリ秒ずつ）、下半分は本物の画面。

describe('消えるまでの時刻と、欄ごとの分', () => {
  afterEach(() => void vi.restoreAllMocks())
  type F = 'name' | 'note'
  function make() {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const op = { fail: vi.fn(), revise: vi.fn() }
    const { result } = renderHook(() => useFieldRefusals<F>())
    const refuse = (...list: { fields: F[]; text: string }[]) => act(() => result.current.refuse(op, '頭。', list))
    return { op, result, refuse, wait: (ms: number) => void (now += ms), type: (f: F) => act(() => result.current.typed(f)) }
  }
  it('499 ミリ秒までに打った分では消さず、ちょうど 500 ミリ秒から消す', () => {
    const t = make()
    t.refuse({ fields: ['name'], text: '名前の理由' })
    t.wait(REFUSAL_KEEP_MS - 1)
    t.type('name')
    expect(t.op.revise).not.toHaveBeenCalled()
    expect(t.result.current.invalid('name')).toBe(true)
    t.wait(1)
    t.type('name')
    expect(t.op.revise.mock.calls).toEqual([[null]])
    expect(t.result.current.invalid('name')).toBe(false)
  })
  it('2 つの欄：直した欄の分だけが消え、残りは理由を差しかえる。両方直したら文ごと消す', () => {
    const t = make()
    t.refuse({ fields: ['name'], text: '名前の理由' }, { fields: ['note'], text: '説明の理由' })
    expect(t.op.fail.mock.calls[0]?.[1]).toMatchObject({ message: '名前の理由。説明の理由。' })
    t.wait(500)
    t.type('name')
    expect(t.op.revise.mock.calls).toEqual([['説明の理由']])
    expect([t.result.current.invalid('name'), t.result.current.invalid('note')]).toEqual([false, true])
    t.type('name')
    expect(t.op.revise).toHaveBeenCalledTimes(1)
    t.type('note')
    expect(t.op.revise.mock.calls.at(-1)).toEqual([null])
  })
  it('どちらの欄を直しても消える断り（ログイン）は、1 つ直せば文ごと消える', () => {
    const t = make()
    t.refuse({ fields: ['name', 'note'], text: 'どちらかが違います。' })
    t.wait(500)
    t.type('note')
    expect(t.op.revise.mock.calls).toEqual([[null]])
    expect(t.result.current.invalid('name')).toBe(false)
  })
  it('頼み直したら印を外し、そのあと打っても、前の文には触らない', () => {
    const t = make()
    t.refuse({ fields: ['name'], text: '名前の理由' })
    act(() => t.result.current.forget())
    expect(t.result.current.invalid('name')).toBe(false)
    t.wait(500)
    t.type('name')
    expect(t.op.revise).not.toHaveBeenCalled()
  })
  // jsdom には scrollIntoView がないので、代わりを置いて、呼ばれた順だけを見る（実際に隠れないかは try/l203-auth.mjs）。
  it('直す欄：枠に文を出したあとで、フォーカスを移し、その欄が見える所まで送る。欄を渡さなければ送らない', async () => {
    const t = make()
    const field = document.body.appendChild(document.createElement('input'))
    const shown = vi.fn(() => expect(t.op.fail).toHaveBeenCalledTimes(1))
    field.scrollIntoView = shown
    await act(async () => t.result.current.refuse(t.op, '頭。', [{ fields: ['name'], text: '名前の理由' }], field))
    expect(document.activeElement).toBe(field)
    expect(shown).toHaveBeenCalledTimes(1)
    field.blur()
    await act(async () => t.result.current.refuse(t.op, '頭。', [{ fields: ['name'], text: '名前の理由' }]))
    expect(document.activeElement).not.toBe(field)
    expect(shown).toHaveBeenCalledTimes(1)
    field.remove()
  })
})

const refused = (fields: Record<string, string>): Handler => () => json(422, { code: 'validation', message: '入力を確かめてください', fields })
const box = (name: string | RegExp) => screen.getByLabelText<HTMLInputElement>(name)
type Screen = { name: string; go: () => Promise<S>; press: string; text: string; first: () => HTMLInputElement; others: (() => HTMLInputElement)[]; left: string[]; away: string; back: string; signedIn: boolean }
const SCREENS: Screen[] = [
  {
    name: 'ログイン', signedIn: false, press: 'ログイン', away: '/signup', back: '/login',
    go: async () => open('/login', { world: { loggedIn: false }, handlers: { 'POST /api/login': () => json(401, { code: 'invalid_credentials', message: 'x' }) } }),
    text: 'ログインできませんでした。ユーザー ID かパスワードが違います。',
    first: () => box('パスワード'), others: [], left: [],
  },
  {
    name: '登録', signedIn: false, press: '登録する', away: '/login', back: '/signup',
    go: async () => open('/signup', { world: { loggedIn: false }, handlers: { 'POST /api/signup': refused({ login_id: 'ID の理由', display_name: '表示名の理由' }) } }),
    text: '登録できませんでした。ID の理由。表示名の理由。',
    first: () => box(/^ユーザー ID/), others: [() => box(/^表示名/)], left: ['登録できませんでした。表示名の理由'],
  },
  {
    name: 'ワークスペースを作る', signedIn: true, press: '作る', away: '/me', back: '/workspaces/new',
    go: async () => open('/workspaces/new', { handlers: { 'POST /api/workspaces': refused({ name: '名前の理由' }) } }),
    text: '『x』を作れませんでした。名前の理由', first: () => box('ワークスペースの名前'), others: [], left: [],
  },
  {
    name: 'チャンネルを作る', signedIn: true, press: '作る', away: '/me', back: '/w/3/settings',
    go: async () => open('/w/3/settings', { world: { owner: true }, handlers: { 'GET /api/workspaces/3/members': () => json(200, { members: [] }), 'GET /api/workspaces/3/invites': () => json(200, { invites: [] }), 'POST /api/workspaces/3/channels': refused({ name: '名前の理由', description: '説明の理由' }), 'POST /api/workspaces/3/conversations': refused({ name: '名前の理由', description: '説明の理由' }) } }),
    text: '『開発チーム』に #x を作れませんでした。名前の理由。説明の理由。 入力は、作る画面を開くと残っています。',
    first: () => box(/^名前/), others: [() => box(/^説明/)], left: ['『開発チーム』に #x を作れませんでした。説明の理由 入力は、作る画面を開くと残っています。'],
  },
]

describe.each(SCREENS)('$name', (row) => {
  setupMobileSuite()
  async function shown() {
    const s = await row.go()
    const button = await screen.findByRole('button', { name: row.press })
    if (row.signedIn) await connect()
    for (const el of document.querySelectorAll<HTMLInputElement>('form input:not([type=radio]), form textarea')) await s.user.type(el, 'x')
    await s.user.click(button)
    await waitFor(() => expect(noticeTexts()).toEqual([row.text]))
    return s
  }
  it('欄を見える所まで送る時には、もう枠に文が出ている（枠の高さが決まる前に送ると、欄が枠の下に入る）', async () => {
    const seen: string[][] = []
    // jsdom には scrollIntoView がないので、代わりを置いて、呼ばれた時に枠に出ている文を覚える。
    const proto = Element.prototype as { scrollIntoView?: unknown }
    const before = proto.scrollIntoView
    proto.scrollIntoView = () => void seen.push(noticeTexts())
    try {
      await shown()
      await waitFor(() => expect(row.first()).toHaveFocus())
      expect(seen.at(-1)).toEqual([row.text])
    } finally {
      proto.scrollIntoView = before
    }
  })
  it('枠に 1 つの文で出て、欄の下には出さない。最初に直す欄へフォーカスし、間違いの印が付く', async () => {
    await shown()
    expect(row.first()).toHaveFocus()
    for (const el of [row.first(), ...row.others.map((o) => o())]) expect(el).toHaveAttribute('aria-invalid', 'true')
    expect([...document.querySelectorAll('form [role="alert"]')].filter((el) => el.textContent !== '')).toEqual([])
  })
  it('すぐ打った分では消えず、0.5 秒のあとに打つと、その欄の分が消える', async () => {
    const s = await shown()
    await s.user.keyboard('a')
    expect(noticeTexts()).toEqual([row.text])
    await settleFor(520)
    await s.user.keyboard('b')
    expect(noticeTexts()).toEqual(row.left)
    for (const other of row.others) await s.user.type(other(), 'c')
    expect(noticeTexts()).toEqual([])
  })
  it('「閉じる」で文が消え（フォーカスは枠の決まりどおり。どこにもない所へ落ちない）、印は打ち直すまで残る', async () => {
    const s = await shown()
    await settleFor(520)
    await s.user.click(closeButtons()[0] as HTMLElement)
    expect(noticeTexts()).toEqual([])
    expect(document.body).not.toHaveFocus()
    expect(row.first()).toHaveAttribute('aria-invalid', 'true')
    await s.user.type(row.first(), 'a')
    expect(row.first()).not.toHaveAttribute('aria-invalid', 'true')
    expect(noticeTexts()).toEqual([])
  })
  it('離れて戻ったあとは、打っても消えず、「閉じる」で消える', async () => {
    const s = await shown()
    await pushTo(row.away)
    await settleFor(60)
    await pushTo(row.back)
    await screen.findByRole('button', { name: row.press })
    await settleFor(520)
    await s.user.type(row.first(), 'a')
    expect(noticeTexts()).toHaveLength(1)
    await s.user.click(closeButtons()[0] as HTMLElement)
    expect(noticeTexts()).toEqual([])
  })
})
