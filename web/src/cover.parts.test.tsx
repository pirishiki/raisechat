import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode, useRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addCover, isCovered, useCover, useCovered } from './lib/cover.ts'
import { useInertOutside } from './lib/useInertOutside.ts'
import { json } from './test/helpers.tsx'
import { arriveOther, humanBottom, installKit, openMain, settleFor, type Kit } from './test/hideWorld.tsx'

// 会話の上に重なるものの数え方（lib/cover.ts）と、閉じた時に枠が動く場面。場面の表は docs/matrix-cover.md の表 2。
describe('表 2：数え方（lib/cover.ts）', () => {
  it('窓が 2 枚重なって、上の 1 枚だけ閉じた：まだ重なっている。同じものを 2 回閉じても 1 回だけ数える：/B10', () => {
    const a = addCover(), b = addCover()
    b(); b(); expect(isCovered()).toBe(true)
    a(); expect(isCovered()).toBe(false)
    const c = addCover(); expect(isCovered()).toBe(true); c(); expect(isCovered()).toBe(false)
  })
  it('開発用の画面（StrictMode のお試しの付け外し）でも、閉じたら残らない。変わったら描き直される：/B11', () => {
    const Picker = () => { useCover(); return <p>部品</p> }
    const Window = () => { const ref = useRef<HTMLDivElement>(null); useInertOutside(ref); return <div ref={ref} role="dialog" aria-modal="true" aria-label="窓">窓</div> }
    const State = () => <output>{useCovered() ? '重なっている' : 'ない'}</output>
    const ui = (kind: string) => <StrictMode><MemoryRouter>{kind !== '窓' && <State />}{kind === '部品' && <Picker />}{kind === '窓' && <Window />}</MemoryRouter></StrictMode>
    const { rerender } = render(ui('なし')); expect(screen.getByText('ない')).toBeInTheDocument()
    rerender(ui('部品')); expect(screen.getByText('重なっている')).toBeInTheDocument()
    rerender(ui('窓')); expect(isCovered()).toBe(true)
    rerender(ui('なし')); expect(isCovered()).toBe(false); expect(screen.getByText('ない')).toBeInTheDocument()
  })
  it('画面に貼り付く部品（CSS の position: fixed）を描くファイルは、全部「重なっている」を届けている（足した時の届け忘れを見つける）：/B14', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'index.css'), 'utf8').replaceAll('\r\n', '\n')
    const files = import.meta.glob(['./**/*.tsx', '!./**/*.test.tsx', '!./test/**'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>
    const fixed = [...css.matchAll(/^\.([\w-]+)[^{}]*\{[^}]*position:\s*fixed/gm)].map((m) => m[1])
    // 書き方がちがう（@media の中・div.a など）ものを見落とさないよう、総数も合わせる。
    expect(css.match(/position:\s*(fixed|sticky)/g)?.filter((x) => x.includes('fixed'))).toHaveLength(fixed.length)
    expect(fixed.sort()).toEqual(['away-notices-pinned', 'copy-note', 'dialog-backdrop', 'emoji-picker', 'lightbox', 'press-note', 'row-menu-back'])
    // 'away-notices-pinned'（ログイン前の画面に固定する知らせの枠）は、会話の上には出ない。会話の上の枠は、一番新しいメッセージに
    // 重なっている間だけ「見ていない」にする（messages/useNewestBehindFrame.ts。Q-1031）ので、「重なっている」には数えない。
    expect(files['./App.tsx'].match(/<AwayNoticeFrame pinned \/>/g)).toHaveLength(1)
    expect(files['./App.tsx']).toMatch(/function SignedOutShell[\s\S]*?<AwayNoticeFrame pinned \/>/)
    // 'press-note'（続けて押した時の知らせ。lib/pressNotice.ts）は、押しを下へ通し、フォーカスも取らないので、「重なっている」には数えない。
    expect(css).toMatch(/^\.press-note \{[^}]*pointer-events: none;/m)
    // 'copy-note'（コピーできた時の小さい札。lib/copyNote.ts）も同じ。
    expect(css).toMatch(/^\.copy-note \{[^}]*pointer-events: none;/m)
    const users = Object.entries(files).filter(([, t]) => fixed.filter((c) => c !== 'away-notices-pinned').some((c) => new RegExp(`className=.*['"\\s]${c}['"\\s]`).test(t)))
    expect(users.map(([f]) => f).sort()).toEqual(['./channels/MembersDialog.tsx', './components/ConfirmBox.tsx', './dms/StartDmDialog.tsx', './emoji/EmojiPicker.tsx', './messages/MessageAttachments.tsx', './messages/ReactorsDialog.tsx', './messages/RowMenu.tsx', './pages/ChannelMenu.tsx'])
    expect(users.filter(([, t]) => !/^\s*(useInertOutside|useCover)\(/m.test(t)).map(([f]) => f)).toEqual([])
    // CSS に出ない重なり方：body の直下に出す（createPortal）・後ろを止める窓（aria-modal）・動画の全画面（<video）。
    const uses = (re: RegExp) => Object.entries(files).filter(([, t]) => re.test(t)).map(([f]) => f)
    const told = (f: string) => /^\s*(useInertOutside|useCover)\(|ref=\{coverWhileFullscreen\}/m.test(files[f])
    expect(uses(/^\s*aria-modal=|\saria-modal="true"/m).filter((f) => !told(f))).toEqual([])
    expect(uses(/<video\b/).filter((f) => !files[f].includes('ref={coverWhileFullscreen}'))).toEqual([])
    expect(uses(/requestFullscreen|<dialog\b|showModal\(|popover=/)).toEqual([])
    expect(uses(/createPortal\(/).sort()).toEqual(['./components/ModalLayer.tsx', './emoji/EmojiPicker.tsx'])
  })
  it('数える所（lib/cover.ts）は、通信も時計も使わない：「通信のやり直し」「定期的な処理」「失敗」が起きない根拠：/B24', () => {
    const code = readFileSync(resolve(import.meta.dirname, 'lib/cover.ts'), 'utf8').replace(/\/\/.*$/gm, '')
    expect(code).not.toMatch(/fetch|WebSocket|setTimeout|setInterval|requestAnimationFrame|Promise|async|await|throw|Storage|BroadcastChannel/)
    expect([...code.matchAll(/from '([^']+)'/g)].map((m) => m[1])).toEqual(['react'])
  })
})

describe('表 2：閉じた時に、枠が開いたボタンの所へ動く', () => {
  let kit: Kit
  beforeEach(() => { kit = installKit() })
  afterEach(() => { kit.off() })
  it('削除の窓を開いている間に新着が 15 件届き、「やめる」で上のほうの行へ戻った：見えていない新着を既読にしない。一番下へ戻ると既読になる：/B12', async () => {
    const { w, f } = await openMain(80)
    // 既読に送られた番号（送られた順）。
    const reads = () => vi.mocked(globalThis.fetch).mock.calls.filter(([u]) => String(u).endsWith('/conversations/7/read')).map(([, i]) => (JSON.parse(String(i?.body)) as { seq: number }).seq)
    await waitFor(() => expect(Math.max(...reads())).toBe(80))
    const row = f.frame.querySelector('[data-msg-id="78"]') as HTMLElement
    act(() => row.focus()); fireEvent.mouseEnter(row); fireEvent.mouseOver(row)
    fireEvent.click(await within(row).findByRole('button', { name: '削除' })); await screen.findByRole('heading', { name: 'メッセージを削除しますか？' })
    for (let i = 81; i <= 95; i += 1) await arriveOther(w, i)
    expect(Math.max(...reads())).toBe(80)
    fireEvent.click(screen.getByRole('button', { name: 'やめる' })); await settleFor(80); f.flushScroll(); await settleFor(1200)
    expect(f.frame.scrollTop).toBeLessThan(-40)
    expect(Math.max(...reads())).toBe(80)
    humanBottom(f); await waitFor(() => expect(Math.max(...reads())).toBe(95))
  }, 20000)
  for (const how of ['リアクションの部品を Esc で閉じた', '「削除する」で消した']) it(`15 件届いたあと、${how}：枠が動いたら、見えていない新着を既読にしない：/B29`, async () => {
    const { w, f } = await openMain(80)
    const reads = () => vi.mocked(globalThis.fetch).mock.calls.filter(([u]) => String(u).endsWith('/conversations/7/read')).map(([, i]) => (JSON.parse(String(i?.body)) as { seq: number }).seq)
    await waitFor(() => expect(Math.max(...reads())).toBe(80))
    const row = f.frame.querySelector('[data-msg-id="78"]') as HTMLElement, del = how.includes('削除')
    act(() => row.focus()); fireEvent.mouseEnter(row); fireEvent.mouseOver(row)
    fireEvent.click(await within(row).findByRole('button', { name: del ? '削除' : 'リアクションを付ける' }))
    await waitFor(() => expect(isCovered()).toBe(true))
    for (let i = 81; i <= 95; i += 1) await arriveOther(w, i)
    expect(Math.max(...reads())).toBe(80)
    if (del) {
      const gone = { id: 78, seq: 78, user_id: 1, body: '', deleted: true, change_seq: 1, created_at: new Date().toISOString(), edited_at: null, parent_id: null, reply_count: 0, last_reply_at: null, reactions: [], attachments: [], mentions: [], mentions_channel: false, reply_mentions_me: false, client_key: null }
      w.base.overrides['POST /api/workspaces/3/conversations/7/messages/78/delete'] = () => json(200, { message: gone })
      fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    } else fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(isCovered()).toBe(false)); await settleFor(80); f.flushScroll(); await settleFor(1200)
    expect(f.frame.scrollTop).toBeLessThan(-40); expect(Math.max(...reads())).toBe(80)
    humanBottom(f); await waitFor(() => expect(Math.max(...reads())).toBe(95))
  }, 20000)
})
