import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity, useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isCovered } from './lib/cover.ts'
import { ch, connect, push, settle } from './test/editWorld.tsx'
import { lastSocket } from './test/fakeWebSocket.ts'
import { useMentionSuggest } from './messages/MentionSuggest.tsx'
import { noteFieldFocused, noteFieldLeft } from './lib/insertRange.ts'
import { setArmMsForTest } from './lib/useArmed.ts'
import { browserPush, json, renderApp, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { jiroUser, mainItems, mainRowWith, makeThreadWorld, rep, replyRowWith, threadColumn, tmk } from './test/threadWorld.tsx'

// メンバーを読み終えるまでの @ の候補（docs/matrix-mention-loading.md）。テストの名前の終わりは、一覧の「行/列」か「行」。

type Mode = 'hold' | 'ok' | 'down' | 'refuse' | 'broken'
type P = { id: number; login_id: string; display_name: string }
const TARO: P = { id: 1, login_id: 'taro', display_name: '山田 太郎' }
const JIRO: P = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const SABURO: P = { id: 9, login_id: 'saburo', display_name: '高橋 三郎' }
let people: P[], mode: Mode, reads: number, sent: string[], held: ((r: Response) => void)[]
let loggedOut = false
let world: ReturnType<typeof makeThreadWorld>
let patchHeld: ((r: Response) => void)[] | null = null
let user: ReturnType<typeof userEvent.setup>

beforeEach(() => {
  loggedOut = false; patchHeld = null
  localStorage.clear(); sessionStorage.clear()
  people = [TARO, JIRO, SABURO]; mode = 'hold'; reads = 0; sent = []; held = []
  user = userEvent.setup()
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear() })

async function open(path = '/w/3/c/7', o: { narrow?: boolean; partner?: boolean; big?: boolean } = {}) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(hover: hover)' || (o.narrow === true && /max-width: (767|1099)px/.test(query)), media: query, addEventListener: () => {}, removeEventListener: () => {} }))
  world = makeThreadWorld({
    messages: [tmk(1), rep(1101, 1), tmk(2), tmk(3, { user: jiroUser })],
    channels: [{ ...ch(7, 'general', { general: true }), ...(o.big === true ? { member_count: 8 } : {}) }, ch(8, 'random')],
    dms: [{ id: 20, kind: 'dm', partner: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active: o.partner !== false } }] as never,
  })
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (loggedOut) return json(401, { code: 'unauthenticated', message: '' })
    if (/\/conversations\/\d+\/members$/.test(url)) {
      reads++
      if (mode === 'down') throw new TypeError('Failed to fetch')
      if (mode === 'refuse') return json(403, { code: 'not_allowed', message: 'できません' })
      if (mode === 'broken') return { text: async () => '{}', get ok(): boolean { throw new Error('思わぬ失敗') } } as unknown as Response
      if (mode === 'hold') {
        return new Promise<Response>((ok, ng) => {
          held.push(ok)
          init?.signal?.addEventListener('abort', () => ng(new DOMException('やめました', 'AbortError')))
        })
      }
      return json(200, { members: people, candidates: [] })
    }
    const waiting = patchHeld
    if (/edit$/.test(url) && waiting !== null) return new Promise<Response>((ok) => waiting.push(ok))
    if (init?.method === 'POST' && /\/messages$/.test(url)) sent.push((JSON.parse(String(init.body)) as { body: string }).body)
    return inner(input, init)
  })
  renderApp(path)
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  await connect()
  await settle()
}
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージ' })
const reply = () => within(threadColumn()).getByRole<HTMLTextAreaElement>('textbox', { name: '返信' })
const list = () => document.querySelector<HTMLElement>('.mention-suggest')
const rows = () => [...document.querySelectorAll<HTMLElement>('.mention-option')]
// 候補を短い字で：読＝「メンバーを読んでいます…」、* は選んでいる行。
const shown = () => rows().map((r) => (r.textContent?.includes('読んでいます') === true ? '読' : r.querySelector('.mention-option-name')?.textContent === '@channel' ? 'channel' : (r.querySelector('.mention-option-id')?.textContent ?? '?').slice(1)) + (r.getAttribute('aria-selected') === 'true' ? '*' : '')).join(' ')
async function answer() { mode = 'ok'; for (const h of held.splice(0)) h(json(200, { members: people, candidates: [] })); await settle(80) }
async function fail() { for (const h of held.splice(0)) h(json(500, { code: 'internal', message: '' })); await settle(80) }
// 本物の Safari の Tab のまね（実物で測った）：合図の時も、そのあとも、カーソルが先頭になる。
async function safariTab(el: HTMLTextAreaElement) {
  await act(async () => {
    const zero = () => el.setSelectionRange(0, 0)
    el.addEventListener('focus', zero, { once: true, capture: true })
    el.focus()
    zero()
  })
  await settle(30)
}
const type = async (s: string) => { await user.keyboard(s); await settle(30) }

const S = ['S1', 'S2', 'S3', 'S4'] as const
type St = (typeof S)[number]
const BASE: Record<St, string> = { S1: '読*', S2: 'channel* 読', S3: '', S4: 'channel* saburo taro jiro' }
async function enter(s: St) {
  await open()
  await user.click(box())
  await type(s === 'S1' || s === 'S3' ? '@j' : '@')
  if (s === 'S3') await fail()
  if (s === 'S4') await answer()
  expect(shown()).toBe(BASE[s])
}
// 結果：[候補, 欄の文, 送った文]。null は「起きない」（理由は一覧）。
type R = [string, string, string[]] | null
const word = (s: St) => (s === 'S1' || s === 'S3' ? '@j' : '@')
const same = (s: St): R => [BASE[s], word(s), []]
const all = (f: (s: St) => R) => S.map(f)
const V: [string, string, (s: St) => Promise<unknown>, R[]][] = [
  ['V1', 'Enter', () => type('{Enter}'), [['読*', '@j', []], ['', '@channel ', []], ['', '', ['@j']], ['', '@channel ', []]]],
  ['V2', 'Tab', () => type('{Tab}'), [['読*', '@j', []], ['', '@channel ', []], ['', '@j', []], ['', '@channel ', []]]],
  ['V3', 'Shift+Enter', () => type('{Shift>}{Enter}{/Shift}'), all((s) => ['', word(s) + '\n', []])],
  ['V4', '下キー', () => type('{ArrowDown}'), [['読*', '@j', []], ['channel 読*', '@', []], ['', '@j', []], ['channel saburo* taro jiro', '@', []]]],
  ['V5', '上キー', () => type('{ArrowUp}'), [['読*', '@j', []], ['channel 読*', '@', []], ['', '@j', []], ['channel saburo taro jiro*', '@', []]]],
  ['V6', 'Esc のあと Enter', () => type('{Escape}{Enter}'), all((s) => ['', '', [word(s)]])],
  ['V7', '続きを打つ', () => type('i'), [['読*', '@ji', []], ['読*', '@i', []], ['', '@ji', []], ['jiro*', '@i', []]]],
  ['V8', '読めた', async (s) => { if (s === 'S3') { mode = 'ok'; await settle(2300) } else await answer() }, [['jiro*', '@j', []], ['channel* saburo taro jiro', '@', []], ['jiro*', '@j', []], null]],
  ['V9', '読めたが、合う人がいない・減った', async (s) => { people = [TARO]; if (s === 'S4') push({ type: 'members', workspace_id: 3 }); await answer(); await settle(s === 'S3' ? 2300 : 250) }, [['', '@j', []], ['channel* taro', '@', []], ['', '@j', []], ['channel* taro', '@', []]]],
  ['V10', '読めなかった', async () => { if (held.length === 0) { const n = reads; mode = 'down'; push({ type: 'members', workspace_id: 3 }); await settle(250); expect(reads).toBeGreaterThan(n) } else await fail() }, [['', '@j', []], ['channel*', '@', []], ['', '@j', []], same('S4')]],
  ['V11', '読めたあとの読み直しが失敗し、聞き直して読めた', async () => { const n = reads; mode = 'down'; push({ type: 'members', workspace_id: 3 }); await settle(250); expect(reads).toBeGreaterThan(n); people = [TARO, JIRO]; mode = 'ok'; await settle(2500) }, [null, null, null, ['channel* taro jiro', '@', []]]],
  ['V12', '「読んでいます…」を押す', () => user.click(rows().at(-1) as HTMLElement), [same('S1'), same('S2'), null, null]],
  ['V13', 'Enter を 2 回', () => type('{Enter}{Enter}'), [same('S1'), ['', '', ['@channel ']], ['', '', ['@j']], ['', '', ['@channel ']]]],
  ['V14', '欄を離れる', async () => { await act(async () => box().blur()); await settle(30) }, all((s) => ['', word(s), []])],
  ['V15', '「送信」を押す', async () => { await user.click(within(box().closest('form') as HTMLElement).getByRole('button', { name: '送信' })); await settle(80) }, all((s) => ['', '', [word(s)]])],
  ['V16', '変換中の Enter', async () => { fireEvent.keyDown(box(), { key: 'Enter', isComposing: true, keyCode: 229 }); await settle(30) }, all(same)],
  ['V17', '人が変わった知らせ', async (s) => { mode = 'ok'; people = [...people, { id: 8, login_id: 'jaa', display_name: 'あ' }]; const n = reads; push({ type: 'members', workspace_id: 3 }); await settle(300); if (s === 'S1' || s === 'S2') { expect([shown(), reads]).toEqual([BASE[s], n]); await answer(); await settle(100) } expect(reads).toBeGreaterThan(n) }, [['jaa* jiro', '@j', []], ['channel* jaa saburo taro jiro', '@', []], ['jaa* jiro', '@j', []], ['channel* jaa saburo taro jiro', '@', []]]],
  ['V18', '切れて、つなぎ直した', async () => { const n = reads; mode = 'ok'; await act(async () => { lastSocket().serverClose() }); await settle(1500); await connect(); await settle(400); expect(reads).toBeGreaterThan(n) }, [['jiro*', '@j', []], ['channel* saburo taro jiro', '@', []], ['jiro*', '@j', []], same('S4')]],
  ['V19', 'ほかの会話へ移って戻る', async () => { await browserPush('/w/3/c/8'); await settle(100); await browserPush('/w/3/c/7'); await settle(150) }, all((s) => ['', word(s), []])],
  ['V20', '@ まで消す', () => type('{Backspace}{Backspace}'), all(() => ['', '', []])],
  ['V21', '新しい @ を打つ', async () => { mode = 'hold'; await type(' @') }, [['channel* 読', '@j @', []], ['channel* 読', '@ @', []], ['channel* 読', '@j @', []], ['channel* saburo taro jiro', '@ @', []]]],
]
describe('表 1：メッセージの入力欄', () => {
  for (const [id, name, act_, want] of V) S.forEach((s, i) => {
    const w = want[i]
    if (w !== null && w !== undefined) it(`${name} /${id}/${s}`, async () => { await enter(s); await act_(s); await waitFor(() => expect([shown(), box().value, sent]).toEqual(w)) }, 12000)
  })
})

const openThread = async (o = {}) => { await open('/w/3/c/7?thread=1', o); await waitFor(() => expect(replyRowWith('返信1101')).toBeTruthy()); await user.click(reply()) }
const editBox = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージを編集' })
async function openEdit(o = {}) {
  await open('/w/3/c/7', o)
  await user.click(within(mainRowWith('本文2') as HTMLElement).getByRole('button', { name: /編集|操作|メニュー/ })); await settle(100)
  const m = screen.queryByRole('menuitem', { name: '編集' })
  if (m !== null) await user.click(m)
  await settle(100); await user.click(editBox())
}
describe('表 2：欄・きっかけごと', () => {
  it('返信の欄で @：読めたら一番上の人 /B1', async () => { await openThread(); await type('@'); expect(shown()).toBe('読*'); await answer(); expect(shown()).toBe('saburo* taro jiro') })
  it('返信の欄で @ji と Enter：送らない。読めてから Enter で入る /B2', async () => { await openThread(); await type('@ji{Enter}'); expect(sent).toEqual([]); expect(reply().value).toBe('@ji'); await answer(); await type('{Enter}'); expect(reply().value).toBe('@jiro ') })
  it('編集の欄で @a：読めたら一番上の人。その間の Enter で保存しない /B3', async () => { await openEdit(); await type(' @a{Enter}'); expect(shown()).toBe('読*'); expect(editBox().value).toBe('本文2 @a'); await answer(); expect(shown()).toBe('saburo* taro') })
  it('編集の欄の Esc：候補だけ閉じ、編集は続く /B4', async () => { await openEdit(); await type(' @a{Escape}'); expect(list()).toBeNull(); expect(editBox().value).toBe('本文2 @a') })
  it('返信の欄の Esc：候補だけ閉じ、スレッドは閉じない /B5', async () => { await openThread(); await type('@{Escape}'); expect(list()).toBeNull(); expect(reply().value).toBe('@') })
  it('DM：読まずに、すぐ 2 人が出る /B6', async () => { await open('/w/3/c/7'); await browserPush('/w/3/c/20'); await settle(200); await user.click(box()); await type('@'); expect(shown()).toBe('taro* jiro'); expect(reads).toBe(0) })
  it('相手がいなくなった DM：入力欄がないので、候補も出ない /B7', async () => { await open('/w/3/c/7', { partner: false }); await browserPush('/w/3/c/20'); await screen.findByText(/この人はワークスペースにいません/); expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull() })
  it('本流の @ で読めず、聞き直して読めた：@channel のまま、人が足される /B8', async () => { await enter('S2'); await fail(); expect(shown()).toBe('channel*'); mode = 'ok'; await settle(2300); expect(shown()).toBe('channel* saburo taro jiro') }, 12000)
  it('上下キーで選んだあと続きを打つ：一番上から /B9', async () => { people = [TARO, JIRO, SABURO, { id: 8, login_id: 'tabata', display_name: 'た' }]; await openThread(); await type('@'); await answer(); await type('{ArrowUp}'); expect(shown()).toBe('tabata saburo taro jiro*'); await type('t'); expect(shown()).toBe('tabata* taro') })
  it('上下キーで選んだあと 1 文字消す：一番上から /B10', async () => { await openThread(); await type('@a'); await answer(); await type('{ArrowDown}'); expect(shown()).toBe('saburo taro*'); await type('{Backspace}'); expect(shown()).toBe('saburo* taro jiro') })
  it('読めたあと人が増えた：選んでいる人のまま（L-93） /B11', async () => { await openThread(); await type('@'); await answer(); await type('{ArrowDown}'); people = [{ id: 8, login_id: 'aaa', display_name: 'あ' }, ...people]; push({ type: 'members', workspace_id: 3 }); await settle(300); expect(shown()).toBe('aaa saburo taro* jiro') })
  it('選んでいる人が抜けた：続きを打つまで候補を替えない（L-93） /B12', async () => { await openThread(); await type('@'); await answer(); people = [TARO, JIRO]; push({ type: 'members', workspace_id: 3 }); await settle(300); expect(shown()).toBe('saburo* taro jiro'); await type('a'); expect(shown()).toBe('taro*') })
  it('20 秒返事がない：行が消え、Enter で打ったまま送れる /B13', async () => { vi.useFakeTimers({ shouldAdvanceTime: true }); user = userEvent.setup({ advanceTimers: (ms) => { vi.advanceTimersByTime(ms) } }); await openThread(); await type('@ji'); await act(async () => { await vi.advanceTimersByTimeAsync(19000) }); expect(shown()).toBe('読*'); await act(async () => { await vi.advanceTimersByTimeAsync(1500) }); expect(shown()).toBe(''); await type('{Enter}'); expect(sent).toEqual(['@ji']) }, 20000)
  it('断られた（聞き直さない）：行が消える /B14', async () => { await openThread(); await type('@ji'); expect(shown()).toBe('読*'); for (const h of held.splice(0)) h(json(403, { code: 'not_allowed', message: 'できません' })); await settle(80); expect([shown(), reads]).toEqual(['', 1]); await type('{Enter}'); expect(sent).toEqual(['@ji']) })
  it('届かない：行が消える /B15', async () => { await openThread(); mode = 'down'; await type('@ji'); await settle(80); expect([shown(), reads]).toEqual(['', 1]); await type('{Enter}'); expect(sent).toEqual(['@ji']) })
  it('読めなかったあと、新しい @：もう一度「読んでいます…」から /B16', async () => { await openThread(); await type('@'); await fail(); expect(shown()).toBe(''); await type(' @'); expect(shown()).toBe('読*'); await answer(); expect(shown()).toBe('saburo* taro jiro') })
  it('本流で読めていても、スレッドの列は自分で読む /B17', async () => { await openThread(); await user.click(box()); await type('@'); await answer(); mode = 'hold'; await user.click(reply()); await type('@'); expect(shown()).toBe('読*') })
  it('同じ欄の 2 回目の @：すぐ人が出る /B18', async () => { await openThread(); await type('@'); await answer(); mode = 'hold'; await type(' @'); expect(shown()).toBe('saburo* taro jiro') })
  it('Esc で閉じたあとに読めた：開き直さない /B19', async () => { await openThread(); await type('@{Escape}'); await answer(); expect(shown()).toBe('') })
  it('チャンネルに自分だけ：読めたら自分が選ばれる /B20', async () => { people = [TARO]; await openThread(); await type('@'); await answer(); expect(shown()).toBe('taro*') })
  it('スマホの幅の Enter：改行しない /B21', async () => { await open('/w/3/c/7', { narrow: true }); await user.click(box()); await type('@j{Enter}'); expect(box().value).toBe('@j'); expect(shown()).toBe('読*') })
  it('出ている間は、下の新着を既読にしない（F-41） /B22', async () => { await enter('S1'); expect(isCovered()).toBe(true); await fail(); expect(isCovered()).toBe(false) })
  it('読み上げ：選んでいる行として読まれ、選べない印がつく /B23', async () => { await enter('S1'); const row = rows()[0] as HTMLElement; expect(box().getAttribute('aria-activedescendant')).toBe(row.id); expect(row.getAttribute('aria-disabled')).toBe('true'); expect(row.textContent).toBe('メンバーを読んでいます…') })
  it('Enter を押したまま読めた：人を入れない・送らない /B24', async () => { await enter('S1'); fireEvent.keyDown(box(), { key: 'Enter' }); await answer(); fireEvent.keyDown(box(), { key: 'Enter', repeat: true }); await settle(30); expect(box().value).toBe('@j'); expect(shown()).toBe('jiro*'); expect(sent).toEqual([]) })
  it('ほかのタブでログアウト：閉じてログインの画面 /B25', async () => { await enter('S1'); await act(async () => { loggedOut = true; simulateLogoutInOtherTab(1) }); await screen.findByRole('heading', { name: /ログイン/ }); expect(list()).toBeNull() })
  it('本流で「読んでいます…」を選んだまま読めた：一番上の人 /B26', async () => { await enter('S2'); await type('{ArrowDown}'); await answer(); expect(shown()).toBe('channel saburo* taro jiro') })
})

const focusOut = async () => { await act(async () => { (document.activeElement as HTMLElement).blur() }); await settle(30) }
describe('表 3：ひとりでに替わった・消えたすぐあとの 0.5 秒', () => {
  beforeEach(() => { setArmMsForTest(500) })
  const later = () => settle(560)
  it('読めたすぐあとの Enter：入れない・送らない。0.5 秒たてば入る /C1', async () => { await enter('S1'); await answer(); await type('{Enter}'); expect([box().value, sent]).toEqual(['@j', []]); await later(); await type('{Enter}'); expect(box().value).toBe('@jiro ') })
  it('読めたすぐあとの Tab：入れない。フォーカスも動かない /C2', async () => { await enter('S1'); await answer(); await type('{Tab}'); expect(box().value).toBe('@j'); expect(document.activeElement).toBe(box()) })
  it('読めたすぐあとの Esc：候補を閉じない /C3', async () => { await enter('S1'); await answer(); await type('{Escape}'); expect(shown()).toBe('jiro*'); await later(); await type('{Escape}'); expect(shown()).toBe('') })
  it('読めたすぐあとに人を押す：入れない。0.5 秒たてば入る /C4', async () => { await enter('S1'); await answer(); await user.click(rows()[0] as HTMLElement); expect(box().value).toBe('@j'); await later(); await user.click(rows()[0] as HTMLElement); await settle(30); expect(box().value).toBe('@jiro ') })
  it('読めなかったすぐあとの Enter：送らない。0.5 秒たてば送れる /C5', async () => { await enter('S1'); await fail(); await type('{Enter}'); expect([shown(), sent]).toEqual(['', []]); await later(); await type('{Enter}'); expect(sent).toEqual(['@j']) })
  it('読めなかったすぐあとの Tab：フォーカスが動かない /C6', async () => { await enter('S1'); await fail(); await type('{Tab}'); expect(document.activeElement).toBe(box()) })
  it('編集の欄で、読めなかったすぐあとの Esc：編集をやめない（直した文が消えない） /C7', async () => { await openEdit(); await type(' @j'); await fail(); await type('{Escape}'); expect(editBox().value).toBe('本文2 @j'); await later(); await type('{Escape}'); expect(screen.queryByRole('textbox', { name: 'メッセージを編集' })).toBeNull() })
  it('編集の欄で、読めなかったすぐあとの Enter：保存しない /C8', async () => { await openEdit(); await type(' @j'); await fail(); await type('{Enter}'); expect(editBox().value).toBe('本文2 @j'); await later(); await type('{Enter}'); await waitFor(() => expect(screen.queryByRole('textbox', { name: 'メッセージを編集' })).toBeNull()) })
  it('返信の欄で、読めなかったすぐあとの Esc：スレッドを閉じない /C9', async () => { await openThread(); await type('@j'); await fail(); await type('{Escape}'); expect(reply().value).toBe('@j'); await later(); await type('{Escape}'); await waitFor(() => expect(screen.queryByRole('textbox', { name: '返信' })).toBeNull()) })
  it('すぐあとに続きを打つ：打った言葉の候補は、すぐ決められる /C10', async () => { await enter('S1'); await answer(); await type('i{Enter}'); expect(box().value).toBe('@jiro ') })
  it('すぐあとの上下キー：選べる。決めるのは 0.5 秒たってから /C11', async () => { await openThread(); await type('@'); await answer(); await type('{ArrowDown}{Enter}'); expect(shown()).toBe('saburo taro* jiro'); await later(); await type('{Enter}'); expect(reply().value).toBe('@taro ') })
  it('すぐあとの Shift+Enter：改行する /C12', async () => { await enter('S1'); await answer(); await type('{Shift>}{Enter}{/Shift}'); expect(box().value).toBe('@j\n') })
  it('人が増えて並びが替わったすぐあと：選んでいる人のまま、押しも Enter も受けない /C13', async () => { await openThread(); await type('@'); await answer(); await later(); people = [{ id: 8, login_id: 'aaa', display_name: 'あ' }, ...people]; push({ type: 'members', workspace_id: 3 }); await waitFor(() => expect(shown()).toBe('aaa saburo* taro jiro')); await user.click(rows()[0] as HTMLElement); await type('{Enter}'); expect(reply().value).toBe('@'); await later(); await type('{Enter}'); expect(reply().value).toBe('@saburo ') })
  it('0.5 秒の間は、薄くして、押せない印を付ける /C14', async () => { await enter('S1'); expect(list()?.className).not.toContain('mention-suggest-wait'); await answer(); expect(list()?.className).toContain('mention-suggest-wait'); expect(rows()[0]?.getAttribute('aria-disabled')).toBe('true'); await later(); expect(list()?.className).not.toContain('mention-suggest-wait'); expect(rows()[0]?.getAttribute('aria-disabled')).toBeNull() })
  it('待つ間にまた替わった：そこから 0.5 秒を数え直す /C15', async () => { await enter('S2'); await answer(); await settle(300); people = [...people, { id: 8, login_id: 'jaa', display_name: 'あ' }]; push({ type: 'members', workspace_id: 3 }); await waitFor(() => expect(shown()).toContain('jaa')); await settle(300); await type('{Enter}'); expect(box().value).toBe('@'); await later(); await type('{Enter}'); expect(box().value).toBe('@channel ') })
  it('自分で打って出した候補は、待たずに決められる /C16', async () => { await openThread(); await type('@'); await answer(); await later(); await type(' @j{Enter}'); expect(reply().value).toBe('@ @jiro ') })
  it('読み直しても顔ぶれが同じ：待たない /C17', async () => { await openThread(); await type('@'); await answer(); await later(); const n = reads; push({ type: 'members', workspace_id: 3 }); await waitFor(() => expect(reads).toBeGreaterThan(n)); await settle(100); await type('{Enter}'); expect(reply().value).toBe('@saburo ') })
  it('すぐあとに欄を離れて戻る：戻ってから 0.5 秒は Enter を受けず、送らない。そのあとは入る /C18', async () => { await enter('S1'); await answer(); await focusOut(); await user.click(box()); expect(shown()).toBe('jiro*'); await type('{Enter}'); expect([box().value, sent]).toEqual(['@j', []]); await settle(600); await type('{Enter}'); expect([box().value, sent]).toEqual(['@jiro ', []]) })
})
describe('表 4：戻る・選んでいる行・そのほか', () => {
  it('欄を離れて戻る：候補がまた出て、Enter で入る /D1', async () => { await openThread(); await type('@ji'); await answer(); await focusOut(); expect(shown()).toBe(''); await act(async () => reply().focus()); await settle(30); expect(shown()).toBe('jiro*'); await type('{Enter}'); expect([reply().value, sent]).toEqual(['@jiro ', []]) })
  it('Esc で閉じてから、離れて戻る：閉じたまま /D2', async () => { await enter('S4'); await type('{Escape}'); await focusOut(); await act(async () => box().focus()); await settle(30); expect(shown()).toBe('') })
  it('書きかけ「@ji」のある会話に戻って、欄にフォーカスする：候補が出る /D3', async () => { await enter('S1'); await type('i'); await browserPush('/w/3/c/8'); await settle(100); await browserPush('/w/3/c/7'); await settle(150); box().setSelectionRange(0, 0); await act(async () => box().focus()); await settle(30); expect(shown()).toBe('読*'); await answer(); expect(shown()).toBe('jiro*') })
  it('編集の欄を離れて戻る：候補がまた出る /D4', async () => { await openEdit(); await type(' @ji'); await answer(); await focusOut(); await act(async () => editBox().focus()); await settle(30); expect(shown()).toBe('jiro*') })
  it('「読んでいます…」を選んだまま、合う人が 1 人だけ：その人 /D5', async () => { await enter('S2'); await type('{ArrowDown}'); people = [TARO]; await answer(); expect(shown()).toBe('channel taro*') })
  it('「読んでいます…」を選んだまま読めず、聞き直して読めた：@channel のまま /D6', async () => { await enter('S2'); await type('{ArrowDown}'); await fail(); expect(shown()).toBe('channel*'); mode = 'ok'; await settle(2300); expect(shown()).toBe('channel* saburo taro jiro') }, 12000)
  it('「読んでいます…」を選んだまま、人が変わった知らせで読めた：一番上の人 /D7', async () => { await enter('S2'); await type('{ArrowDown}'); push({ type: 'members', workspace_id: 3 }); await settle(300); expect(shown()).toBe('channel 読*'); await answer(); expect(shown()).toBe('channel saburo* taro jiro') })
  it('カーソルが動いた合図より先に Enter：ちがう言葉の候補を入れない /D8', async () => { await openThread(); await type('@ji'); await answer(); reply().setSelectionRange(2, 2); fireEvent.keyDown(reply(), { key: 'Enter' }); await settle(30); expect([reply().value, sent]).toEqual(['@ji', []]) })
  it('返事の形がおかしい（思わぬ失敗）：行が消える /D9', async () => { const spy = vi.spyOn(console, 'error').mockImplementation(() => {}); await openThread(); mode = 'broken'; await type('@ji'); await settle(100); expect([shown(), reads]).toEqual(['', 1]); await type('{Enter}'); expect(sent).toEqual(['@ji']); spy.mockRestore() })
  it('貼り付けた @j：読んでいますから /D10', async () => { await open(); await user.click(box()); await user.paste('@j'); await settle(30); expect(shown()).toBe('読*') })
  it('Shift+Tab：決めずに、欄を離れる /D11', async () => { await enter('S1'); await type('{Shift>}{Tab}{/Shift}'); expect([box().value, shown()]).toEqual(['@j', '']); expect(document.activeElement).not.toBe(box()) })
  it('左キーで言葉の途中へ：閉じる。戻せば、また出る /D12', async () => { await enter('S1'); await type('{ArrowLeft}'); expect(shown()).toBe(''); await type('{ArrowRight}'); expect(shown()).toBe('読*') })
  it('「読んでいます…」を押したすぐあとの、「送信」の押しは効く /D13', async () => { await enter('S1'); await user.click(rows()[0] as HTMLElement); await user.click(within(box().closest('form') as HTMLElement).getByRole('button', { name: '送信' })); await settle(80); expect(sent).toEqual(['@j']) })
  it('「読んでいます…」の字：候補の ID と同じ決まりの字にする（色は、作ったあとに実物で測る） /D14', async () => { await enter('S1'); expect(rows()[0]?.querySelector('.mention-option-id')?.textContent).toBe('メンバーを読んでいます…') })
  it('Enter を押したまま読めなかった：送らない /D16', async () => { await enter('S1'); fireEvent.keyDown(box(), { key: 'Enter' }); await fail(); fireEvent.keyDown(box(), { key: 'Enter', repeat: true }); await settle(30); expect(sent).toEqual([]) })
  it('@channel の確かめが出ている間に欄へ戻る：候補を重ねて出さない /D18', async () => { await open('/w/3/c/7', { big: true }); await user.click(box()); await type('@channel'); mode = 'ok'; await answer(); await type('{Escape} '); await user.keyboard('{Backspace}'); await focusOut(); fireEvent.submit(box().closest('form') as HTMLElement); await settle(80); expect(screen.getByRole('button', { name: 'やめる' })).toBeTruthy(); await act(async () => box().focus()); await settle(30); expect(shown()).toBe('') })
  it('選んでいる行の読み上げの名前は、読めて人に替わると変わる /D17', async () => { await enter('S1'); const a = box().getAttribute('aria-activedescendant'); await answer(); expect(box().getAttribute('aria-activedescendant')).not.toBe(a) })
  it('読めなかったあと、欄を離れて戻る：「読んでいます…」に戻らず、Enter で送れる /D19', async () => { await openThread(); await type('@ji'); await fail(); await focusOut(); await act(async () => reply().focus()); await settle(30); expect(shown()).toBe(''); await type('{Enter}'); expect(sent).toEqual(['@ji']) })
  it('@channel の確かめを「やめる」：候補を開かない。続きを打てば、また出る /D20', async () => { mode = 'ok'; await open('/w/3/c/7', { big: true }); await user.click(box()); await type('@channel'); await user.click(within(box().closest('form') as HTMLElement).getByRole('button', { name: '送信' })); await user.click(await screen.findByRole('button', { name: 'やめる' })); await settle(50); expect(document.activeElement).toBe(box()); expect(shown()).toBe(''); await type(' @ji'); expect(shown()).toBe('jiro*') })
  it('編集の欄の @channel の確かめを「やめる」：候補を開かない /D21', async () => { mode = 'ok'; await openEdit({ big: true }); await type(' @channel'); await user.click(screen.getByRole('button', { name: '保存' })); await user.click(await screen.findByRole('button', { name: 'やめる' })); await settle(50); expect(document.activeElement).toBe(editBox()); expect(shown()).toBe('') })
  it('開発中の付け直し（自動の差しかえなど）：「@」を読み直し、「読んでいます…」が残らない /D22', async () => {
    // Activity は、部品の覚えを残したまま、付け外しの処理だけをやり直す（自動の差しかえと同じ形）。
    let opened = 0
    function Field() {
      const [body, setBody] = useState('')
      const inputRef = useRef<HTMLTextAreaElement>(null)
      const suggest = useMentionSuggest({ inputRef, body, onInsert: setBody, people: [], loading: true, allowChannel: false, onOpen: () => { opened++ } })
      return <div>{suggest.list}<textarea ref={inputRef} aria-label="欄" value={body} onChange={(e) => { suggest.onType(); setBody(e.target.value) }} onFocus={suggest.onEnter} /></div>
    }
    const view = render(<Activity mode="visible"><Field /></Activity>)
    await user.type(screen.getByRole('textbox', { name: '欄' }), '@ji')
    expect(opened).toBe(1)
    view.rerender(<Activity mode="hidden"><Field /></Activity>); await settle(30)
    view.rerender(<Activity mode="visible"><Field /></Activity>); await settle(30)
    // 付け直すと、フォーカスが外れる。欄に戻ったら、読み直す。
    await act(async () => screen.getByRole('textbox', { name: '欄' }).focus())
    expect(opened).toBe(2)
  })
  it('読んでいる間に欄を離れ、読めてから戻る：人が出る /D23', async () => { await enter('S1'); await focusOut(); await answer(); expect(shown()).toBe(''); await act(async () => box().focus()); await settle(30); expect(shown()).toBe('jiro*'); expect(reads).toBe(1) })
  it('@ のあとに空白なしで文が続く：読む間は Enter が効かず、読めたら送れる /D24', async () => { await openThread(); await type('@jiroさん、お願いします{Enter}'); expect([shown(), sent]).toEqual(['読*', []]); await answer(); expect(shown()).toBe(''); await type('{Enter}'); expect(sent).toEqual(['@jiroさん、お願いします']) })
  it('言葉が 31 文字を越えた：行が消え、Enter で送れる /D25', async () => { await openThread(); await type('@' + 'a'.repeat(30)); expect(shown()).toBe('読*'); await type('a'); expect(shown()).toBe(''); await type('{Enter}'); expect(sent).toEqual(['@' + 'a'.repeat(31)]) })
  it('DM で @j：読まずに、合う人だけがすぐ出る /D26', async () => { await open(); await browserPush('/w/3/c/20'); await settle(200); await user.click(box()); await type('@j'); expect([shown(), reads]).toEqual(['jiro*', 0]) })
  it('編集の欄の Esc を押したまま：候補だけ閉じ、編集はやめない /D27', async () => { await openEdit(); await type(' @j'); fireEvent.keyDown(editBox(), { key: 'Escape' }); fireEvent.keyDown(editBox(), { key: 'Escape', repeat: true }); await settle(30); expect(shown()).toBe(''); expect(screen.queryByRole('textbox', { name: 'メッセージを編集' })).not.toBeNull() })
  it('外を押して閉じ、欄を押して戻る：候補がまた出る /D28', async () => { await openThread(); await type('@ji'); await answer(); fireEvent.pointerDown(document.body); await settle(30); expect(shown()).toBe(''); await user.click(reply()); await settle(30); expect(shown()).toBe('jiro*') })
  it('Shift+Tab で離れて戻る：候補がまた出る（Tab で戻る形は、本物の 3 つで確かめた。表 5） /D29', async () => { await openThread(); await type('@ji'); await answer(); await settle(600); await user.keyboard('{Shift>}{Tab}{/Shift}'); await settle(30); expect(document.activeElement).not.toBe(reply()); expect(shown()).toBe(''); await act(async () => reply().focus()); await settle(30); expect(document.activeElement).toBe(reply()); expect(shown()).toBe('jiro*') })
  it('編集の保存を待つ間：候補を出さない。失敗しても、Esc で閉じた言葉は閉じたまま、Enter でもう一度保存できる /D30', async () => { mode = 'ok'; await openEdit(); await type(' @ji'); await type('{Escape}'); patchHeld = []; await type('{Enter}'); expect(patchHeld.length).toBe(1); expect(shown()).toBe(''); await act(async () => editBox().focus()); expect(shown()).toBe(''); patchHeld[0](json(500, { code: 'internal', message: '' })); await settle(80); expect(editBox().value).toBe('本文2 @ji'); expect(shown()).toBe(''); await act(async () => editBox().focus()); await type('{Enter}'); expect(patchHeld.length).toBe(2) })
  it('絵文字の部品を開いて、選ばずに閉じる：開いている間は重ねず、欄に戻ったらまた出る /D31', async () => { await openThread(); await type('@ji'); await answer(); await user.click(within(reply().closest('form') as HTMLElement).getByRole('button', { name: '絵文字を入れる' })); await settle(100); expect(shown()).toBe(''); await user.keyboard('{Escape}'); await settle(100); expect(document.activeElement).toBe(reply()); expect(shown()).toBe('jiro*') })
  it('打っている途中にチャンネルから外された：欄も候補も消える /D32', async () => { await enter('S1'); world.channels = [ch(8, 'random', { general: true })]; push({ type: 'channels', workspace_id: 3 }); await waitFor(() => expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()); await settle(300); expect(shown()).toBe('') })
  it('「@jiro」で終わるメッセージの編集を始める：候補が出て、Esc のあと Enter で保存できる /D33', async () => { mode = 'ok'; await openEdit(); await type(' @jiro'); await type('{Escape}{Enter}'); await waitFor(() => expect(screen.queryByRole('textbox', { name: 'メッセージを編集' })).toBeNull()); await user.click(within(mainRowWith('本文2') as HTMLElement).getByRole('button', { name: /編集|操作|メニュー/ })); await settle(100); const m = screen.queryByRole('menuitem', { name: '編集' }); if (m !== null) await user.click(m); await settle(200); expect(shown()).toBe('jiro*'); await type('{Escape}{Enter}'); await waitFor(() => expect(screen.queryByRole('textbox', { name: 'メッセージを編集' })).toBeNull()) })
  it('Safari の Tab で、返信の欄の途中の @ji に戻る：前の場所に戻り、候補が出る /D34', async () => { await openThread(); await type('@ji xy{ArrowLeft}{ArrowLeft}{ArrowLeft}'); await answer(); await focusOut(); expect(shown()).toBe(''); await safariTab(reply()); expect([reply().selectionStart, shown()]).toEqual([3, 'jiro*']) })
  it('Safari の Tab で、編集の欄の途中の @ji に戻る：前の場所に戻り、候補が出る /D35', async () => { mode = 'ok'; await openEdit(); await type(' @ji xy{ArrowLeft}{ArrowLeft}{ArrowLeft}'); await focusOut(); expect(shown()).toBe(''); await safariTab(editBox()); expect([editBox().selectionStart, shown()]).toEqual([7, 'jiro*']) })
  it('Safari の Tab で、Esc で閉じた言葉に戻る：閉じたまま /D36', async () => { await openThread(); await type('@ji'); await answer(); await settle(600); await type('{Escape}'); await focusOut(); await safariTab(reply()); expect([reply().selectionStart, shown()]).toEqual([3, '']) })
  const back = async (el: () => HTMLTextAreaElement) => { await focusOut(); await act(async () => el().focus()); await settle(30) }
  it('打ちかけの @ji の欄を、Tab で通り過ぎる：文を書き換えず、次へ移る /D37', async () => { await openThread(); await type('@ji'); await answer(); await settle(600); await back(reply); expect(shown()).toBe('jiro*'); await user.keyboard('{Tab}'); await settle(30); expect(reply().value).toBe('@ji'); expect(document.activeElement).not.toBe(reply()) })
  it('Tab を押したまま通り過ぎる：欄で止まらない /D38', async () => { await openThread(); await type('@ji'); await answer(); await settle(600); await back(reply); expect(fireEvent.keyDown(reply(), { key: 'Tab', repeat: true })).toBe(true); expect(reply().value).toBe('@ji') })
  it('「読んでいます…」の間・読めたすぐあとに、Tab で通り過ぎる：止まらない /D39', async () => { setArmMsForTest(500); await openThread(); await type('@ji'); await back(reply); expect(shown()).toBe('読*'); expect(fireEvent.keyDown(reply(), { key: 'Tab' })).toBe(true); await answer(); expect(shown()).toBe('jiro*'); expect(list()?.className).toContain('wait'); expect(fireEvent.keyDown(reply(), { key: 'Tab' })).toBe(true); expect(reply().value).toBe('@ji') })
  it('戻ったあと、続きを打つか上下キーで選んでからの Tab：決める /D40', async () => { mode = 'ok'; await openThread(); await type('@j'); await settle(600); await back(reply); await type('i'); await user.keyboard('{Tab}'); await settle(30); expect(reply().value).toBe('@jiro '); await type('@'); await back(reply); await type('{ArrowDown}'); await user.keyboard('{Tab}'); await settle(30); expect(reply().value).toBe('@jiro @taro ') })
  it('上下キーで人を選んで、離れて戻る（窓の切り替え）：選んだ人のまま /D41', async () => { await open(); await user.click(box()); await type('@'); await answer(); await settle(600); await type('{ArrowDown}{ArrowDown}'); const before = shown(); expect(before).toContain('taro*'); await back(box); expect(shown()).toBe(before) })
  it('選んでいた人が、離れている間に抜けた：戻ると、今の人で一番上から /D42', async () => { mode = 'ok'; await openThread(); await type('@'); await settle(600); await type('{ArrowDown}'); expect(shown()).toBe('saburo taro* jiro'); await focusOut(); people = [JIRO, SABURO]; const n = reads; push({ type: 'members', workspace_id: 3 }); await waitFor(() => expect(reads).toBeGreaterThan(n)); await settle(100); await act(async () => reply().focus()); await settle(30); expect(shown()).toBe('saburo* jiro') })
  it('人を選んだあと全部消し、同じ言葉を貼り付ける：一番上から /D43', async () => { mode = 'ok'; await openThread(); await type('@'); await settle(600); await type('{ArrowDown}{Backspace}'); expect(shown()).toBe(''); await user.paste('@'); await settle(30); expect(shown()).toBe('saburo* taro jiro') })
  // 欄に戻って出た候補を、まだ見ていない（0.5 秒たっていない）。
  it('欄に戻ったすぐあとに、候補を押す：入らない。0.5 秒たてば入る /D44', async () => { setArmMsForTest(500); mode = 'ok'; await open(); await user.click(box()); await type('@ji'); await settle(100); await back(box); expect(shown()).toBe('jiro*'); expect(list()?.className).toContain('wait'); fireEvent.click(box()); await settle(10); expect(list()?.className).toContain('wait'); fireEvent.click(rows()[0] as HTMLElement); await settle(30); expect(box().value).toBe('@ji'); await settle(550); expect(list()?.className).not.toContain('wait'); fireEvent.click(rows()[0] as HTMLElement); await settle(30); expect(box().value).toBe('@jiro ') })
  it('編集の欄に戻ったすぐあとの Esc・Enter：編集をやめず、保存もしない /D45', async () => { setArmMsForTest(500); mode = 'ok'; await openEdit(); await type(' @ji'); await settle(100); await back(editBox); expect(shown()).toBe('jiro*'); patchHeld = []; await type('{Escape}'); await type('{Enter}'); expect([editBox().value.endsWith(' @ji'), patchHeld.length, shown()]).toEqual([true, 0, 'jiro*']) })
  it('欄に戻ったすぐあとに続きを打つ：待たずに Enter で入る /D46', async () => { setArmMsForTest(500); mode = 'ok'; await open(); await user.click(box()); await type('@j'); await settle(100); await back(box); await type('i'); await type('{Enter}'); expect([box().value, sent]).toEqual(['@jiro ', []]) })
  it('確かめの「送る」で欄に戻り、保存が始まる：書き換えられない間は候補を出さない /D47', async () => { mode = 'ok'; await openEdit({ big: true }); await type(' @channel @ji'); await user.click(screen.getByRole('button', { name: '保存' })); await screen.findByRole('button', { name: 'やめる' }); await user.click(editBox()); await type('{ArrowLeft}{ArrowRight}'); patchHeld = []; await user.click(screen.getByRole('button', { name: '送る' })); await settle(80); expect([patchHeld.length, editBox().readOnly, shown()]).toEqual([1, true, '']) })
  function Field() {
    const [body, setBody] = useState('@ji'), [off, setOff] = useState(true), ref = useRef<HTMLTextAreaElement>(null)
    const s = useMentionSuggest({ inputRef: ref, body, onInsert: setBody, people: [{ id: 2, loginId: 'jiro', displayName: 'じ' }], allowChannel: false, disabled: off })
    return <div>{s.list}<textarea ref={ref} aria-label="欄" value={body} readOnly={off} onChange={(e) => { s.onType(); setBody(e.target.value) }} onKeyDown={s.onKeyDown} onFocus={(e) => noteFieldFocused(e.currentTarget, s.onEnter)} onBlur={(e) => { noteFieldLeft(e.currentTarget); s.close() }} /><button onClick={() => { ref.current?.focus(); setOff(false) }}>戻って使える</button><button onMouseDown={(e) => e.preventDefault()} onClick={() => setOff((v) => !v)}>切り替える</button><button onMouseDown={(e) => e.preventDefault()} onClick={() => setBody('abc @ji')}>文を戻す</button></div>
  }
  it('欄に戻るのと同時に、書き換えられるようになる：候補が出る /D48', async () => { render(<Field />); expect(shown()).toBe(''); await user.click(screen.getByText('戻って使える')); await settle(50); expect(shown()).toBe('jiro*') })
  it('書き換えられるようになって、候補がまた出る：0.5 秒は押しを受けない。欄にいなければ、出さない /D49', async () => { setArmMsForTest(500); render(<Field />); const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '欄' }); await act(async () => field().focus()); await settle(30); expect(shown()).toBe(''); await user.click(screen.getByText('切り替える')); await settle(30); expect(shown()).toBe('jiro*'); fireEvent.click(rows()[0] as HTMLElement); await settle(30); expect(field().value).toBe('@ji'); await user.click(screen.getByText('切り替える')); await settle(30); expect(shown()).toBe(''); await act(async () => field().blur()); field().setSelectionRange(3, 3); await user.click(screen.getByText('切り替える')); await settle(30); expect(document.activeElement).not.toBe(field()); expect(shown()).toBe('') })
  it('@channel の確かめの間に、文の途中の @channel のすぐ後ろを押す：候補を重ねない /D50', async () => { mode = 'ok'; await open('/w/3/c/7', { big: true }); await user.click(box()); await type('@channel hello'); await type('{Enter}'); await screen.findByRole('button', { name: 'やめる' }); await user.pointer({ target: box(), offset: 8, keys: '[MouseLeft]' }); await settle(50); expect([screen.queryByRole('button', { name: 'やめる' }) !== null, box().selectionStart, shown()]).toEqual([true, 8, '']) })
  it('編集の欄で、確かめの間に @channel のすぐ後ろへ動かす：候補を重ねない /D51', async () => { mode = 'ok'; await openEdit({ big: true }); await type(' @channel hello'); await user.click(screen.getByRole('button', { name: '保存' })); await screen.findByRole('button', { name: 'やめる' }); const at = editBox().value.indexOf('@channel') + 8; await user.pointer({ target: editBox(), offset: at, keys: '[MouseLeft]' }); await settle(50); expect([screen.queryByRole('button', { name: 'やめる' }) !== null, editBox().selectionStart, shown()]).toEqual([true, at, '']) })
  // jsdom は上下のキーでカーソルを動かさないので、動いた場所を置いてから離す。
  const moveKey = async (el: HTMLTextAreaElement, key: string, at: number) => { fireEvent.keyDown(el, { key }); el.setSelectionRange(at, at); fireEvent.keyUp(el, { key }); await settle(30) }
  for (const key of ['ArrowUp', 'PageUp', 'Meta']) it(`${key} で行を移って @ji の後ろに来る：候補が出て、Enter で送られない /D52`, async () => { mode = 'ok'; await open(); await user.click(box()); await type('@ji'); await settle(50); await type('{Shift>}{Enter}{/Shift}abc'); expect(shown()).toBe(''); await moveKey(box(), key, 3); expect(shown()).toBe('jiro*'); await type('{Enter}'); expect([box().value, sent]).toEqual(['@jiro \nabc', []]) })
  for (const key of ['ArrowDown', 'PageDown']) it(`編集の欄で、${key} で行を移って @ji の後ろに来る：候補が出る /D53`, async () => { mode = 'ok'; await openEdit(); await type('{Shift>}{Enter}{/Shift}@ji'); const end = editBox().value.length; await moveKey(editBox(), 'ArrowUp', 1); expect(shown()).toBe(''); await moveKey(editBox(), key, end); expect(shown()).toBe('jiro*') })
  it('Esc で閉じたあとに、Shift などのキーを離す：閉じたまま /D54', async () => { mode = 'ok'; await open(); await user.click(box()); await type('@ji'); await settle(50); await type('{Escape}'); await type('{Shift}'); await type('{Control}'); expect(shown()).toBe('') })
  it('「読んでいます…」の行で Enter を押し、まだ離していない：行は出たまま、送らない /D55', async () => { await enter('S1'); expect(shown()).toBe('読*'); fireEvent.keyDown(box(), { key: 'Enter' }); await settle(30); expect([shown(), sent]).toEqual(['読*', []]) })
  it('読めずに候補が消えたすぐあとに、欄を離れて戻る：Enter で送らない。0.5 秒たてば送れる /C18', async () => { await openThread(); await type('@ji'); setArmMsForTest(500); await fail(); expect(shown()).toBe(''); await back(reply); await type('{Enter}'); expect(sent).toEqual([]); await settle(600); await type('{Enter}'); expect(sent).toEqual(['@ji']) })
  it('読めずに候補が消えたすぐあとに、編集の欄を離れて戻る：Esc で編集をやめない /C18', async () => { await openEdit(); await type(' @ji'); setArmMsForTest(500); await fail(); expect(shown()).toBe(''); await back(editBox); await type('{Escape}'); expect(editBox().value.endsWith(' @ji')).toBe(true); await settle(600); await type('{Escape}'); expect(screen.queryByRole('textbox', { name: 'メッセージを編集' })).toBeNull() })
  it('読めずに候補が消えたすぐあとに、続きを打って言葉を終える：待たずに Enter で送れる /C18', async () => { await openThread(); await type('@ji'); setArmMsForTest(500); await fail(); await type(' a'); await type('{Enter}'); expect(sent).toEqual(['@ji a']) })
  it('確かめの間に全部を打ち替えて @channel がなくなる：自分で打った候補なので、待たない /D46', async () => { mode = 'ok'; await open('/w/3/c/7', { big: true }); await user.click(box()); await type('@channel hello'); await type('{Enter}'); await screen.findByRole('button', { name: 'やめる' }); await user.click(box()); box().setSelectionRange(0, box().value.length); setArmMsForTest(500); await user.paste('@ji'); await settle(30); expect(screen.queryByRole('button', { name: 'やめる' })).toBeNull(); expect(shown()).toBe('jiro*'); expect(list()?.className).not.toContain('wait') })
  it('読めなかったあと、左右のキーで出て、同じ @ に戻る：「読んでいます…」に戻らない。新しい @ なら、また読む /D19', async () => { mode = 'refuse'; await openThread(); await type('@ji'); await settle(50); expect(shown()).toBe(''); mode = 'hold'; await type('{Home}'); await type('{End}'); expect([shown(), reads]).toEqual(['', 1]); await type('{Enter}'); expect(sent).toEqual(['@ji']); await settle(100); await type('@ji'); expect([shown(), reads]).toEqual(['読*', 2]) })
  it('Esc で閉じた言葉に Safari の Tab で戻り、場所が決まる前にキーを離す：閉じたまま /D36', async () => { mode = 'ok'; await open(); await user.click(box()); await type('@ji'); await settle(50); await type('{Escape}'); await focusOut(); await act(async () => { const el = box(), zero = () => el.setSelectionRange(0, 0); el.addEventListener('focus', zero, { once: true, capture: true }); el.focus(); zero(); fireEvent.keyUp(el, { key: 'Shift' }) }); await settle(30); expect([box().selectionStart, shown()]).toEqual([3, '']) })
  it('送れなかった文が欄に戻る：欄にいなければ、候補を出さない。欄にいれば出し、0.5 秒は受けない /D49', async () => { setArmMsForTest(500); render(<Field />); const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '欄' }); await user.click(screen.getByText('切り替える')); await user.click(screen.getByText('文を戻す')); await settle(30); expect(field().value).toBe('abc @ji'); field().setSelectionRange(7, 7); expect(shown()).toBe(''); await user.click(field()); await user.clear(field()); expect(shown()).toBe(''); await user.click(screen.getByText('文を戻す')); await settle(30); expect(document.activeElement).toBe(field()); expect(shown()).toBe('jiro*'); expect(list()?.className).toContain('wait') })
  it('読めなかったあと、続きの文や前の文を打って、同じ @ に戻る：「読んでいます…」に戻らず、送れる /D19', async () => { mode = 'refuse'; await openThread(); await type('@ji'); await settle(50); mode = 'hold'; await type(' '); await type('{Backspace}'); expect([shown(), reads]).toEqual(['', 1]); await type(' abc'); await type('{Home}'); await type('x '); await type('{End}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}'); expect([reply().selectionStart, shown(), reads]).toEqual([5, '', 1]); await type('{Enter}'); expect(sent).toEqual(['x @ji abc']) })
  it('読めなかったあと、消して打ち直した @：また読む /D19', async () => { mode = 'refuse'; await openThread(); await type('@'); await settle(50); mode = 'hold'; await type('{Backspace}'); await type('@'); expect([shown(), reads]).toEqual(['読*', 2]) })
})
