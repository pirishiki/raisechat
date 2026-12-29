import { act, fireEvent, render, screen } from '@testing-library/react'
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteFieldFocused, noteFieldLeft } from './lib/insertRange.ts'
import { setArmMsForTest } from './lib/useArmed.ts'
import { useMentionSuggest, type MentionPerson } from './messages/MentionSuggest.tsx'

// 出来事を混ぜた順番（docs/matrix-mention-loading.md 段 5）。1 つ起こすたびに、不変条件を確かめる。
type World = { people: MentionPerson[]; loading: boolean; locked?: boolean }
const P = (id: number, loginId: string): MentionPerson => ({ id, loginId, displayName: loginId })
const POOL = [P(1, 'taro'), P(2, 'jiro'), P(3, 'saburo'), P(4, 'jaa'), P(5, 'aji')]
let sent = 0, escaped = 0
let set: (w: World) => void = () => undefined

function Box({ channel }: { channel: boolean }) {
  const [w, setW] = useState<World>({ people: [], loading: true })
  const [body, setBody] = useState('')
  const inputRef = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => { set = setW }, [])
  const suggest = useMentionSuggest({ inputRef, body, onInsert: setBody, people: w.people, loading: w.loading, allowChannel: channel, disabled: w.locked })
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => { if (suggest.onKeyDown(e)) return; if (e.key === 'Enter') { e.preventDefault(); if (!e.repeat) sent++ } if (e.key === 'Escape') escaped++ }
  return <div>{suggest.list}<textarea ref={inputRef} aria-label="欄" value={body} onChange={(e) => { suggest.onType(); setBody(e.target.value) }} onKeyDown={onKeyDown} onFocus={(e) => noteFieldFocused(e.currentTarget, suggest.onEnter)} onBlur={(e) => { noteFieldLeft(e.currentTarget); suggest.close() }} {...suggest.inputProps} /></div>
}
function rng(seed: number) { let x = seed * 2654435761 % 4294967296; return (n: number) => { x = (x * 1664525 + 1013904223) % 4294967296; return Math.floor(x / 4294967296 * n) } }

beforeEach(() => { vi.useFakeTimers(); setArmMsForTest(500) })
afterEach(() => { vi.useRealTimers() })

describe('順番を混ぜる', () => {
  for (const channel of [false, true]) it(`300 通り × 25 回${channel ? '（@channel あり）' : ''} /Z${channel ? 2 : 1}`, () => {
    const seen = new Set<string>()
    for (let seed = 1; seed <= 300; seed++) {
      const pick = rng(seed), log: string[] = []
      sent = 0; escaped = 0
      let now: World = { people: [], loading: true }, changedAt = -1e9, clock = 0, justEntered = false
      const view = render(<Box channel={channel} />)
      const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '欄' })
      const enterField = () => { justEntered = true; act(() => box.focus()); act(() => { vi.advanceTimersByTime(0) }) }
      enterField()
      const rows = () => [...document.querySelectorAll<HTMLElement>('.mention-option')]
      const text = (r: HTMLElement | undefined) => r === undefined ? null : r.textContent === 'メンバーを読んでいます…' ? '読' : r.querySelector('.mention-option-name')?.textContent === '@channel' ? 'channel' : (r.querySelector('.mention-option-id')?.textContent ?? '').slice(1)
      const names = () => rows().map((r) => text(r)).join(' ')
      const active = () => text(rows().find((r) => r.getAttribute('aria-selected') === 'true')) ?? null
      const bad = (why: string) => { throw new Error(`${seed}：${log.join(' → ')}：${why}`) }
      const write = (v: string) => { justEntered = false; act(() => { fireEvent.change(box, { target: { value: v } }) }) }
      write('@')
      for (let k = 0; k < 25; k++) {
        const ev = (['打つ', '消す', '下', '上', 'Enter', 'Enter', 'Tab', 'Esc', '押す', '読めた', '読めない', '人が替わる', '待つ', '少し待つ', '離れて戻る', '新しい @', '押したままの Enter', '書き換えられない間に戻る', 'また読む'] as const)[pick(19)]
        if (ev === undefined) throw new Error()
        log.push(ev)
        const before = { value: box.value, names: names(), active: active(), sent, escaped, waiting: clock - changedAt < 500 }
        const own = (w: World) => { now = w; act(() => set(w)); if (names() !== before.names) changedAt = clock }
        const user = () => { if (names() !== before.names || box.value !== before.value) changedAt = -1e9 }
        if (ev === '打つ') { write(box.value + 'jiatr'[pick(5)]); user(); if (rows().length > 0 && active() !== text(rows()[0])) bad('続きを打ったのに、一番上でない') }
        else if (ev === '消す') { if (box.value.length > 1) { write(box.value.slice(0, -1)); user() } }
        else if (ev === '新しい @') { write(`${box.value} @`); user() }
        else if (ev === '下' || ev === '上') { if (rows().length > 0) justEntered = false; act(() => { fireEvent.keyDown(box, { key: ev === '下' ? 'ArrowDown' : 'ArrowUp' }) }) }
        else if (ev === '待つ') { clock += 600; act(() => { vi.advanceTimersByTime(600) }) }
        else if (ev === '少し待つ') { clock += 200; act(() => { vi.advanceTimersByTime(200) }) }
        else if (ev === '離れて戻る') { act(() => box.blur()); if (rows().length > 0) bad('離れたのに出ている'); enterField(); if (before.active !== null && names().split(' ').includes(before.active) && active() !== before.active) bad(`離れて戻ったら、選んでいた ${before.active} が ${active()} に替わった`); if (names() === before.names && before.names !== '') { const stay = box.value; if (!fireEvent.keyDown(box, { key: 'Tab' }) || box.value !== stay) bad('戻っただけの Tab で、止まった・書き換わった') } if (rows().length > 0) changedAt = clock }
        else if (ev === '書き換えられない間に戻る') { const free = now; justEntered = true; act(() => { box.blur(); box.focus(); set({ ...free, locked: true }) }); act(() => { vi.advanceTimersByTime(0) }); if (rows().length > 0) bad('書き換えられないのに、候補が出た'); act(() => set(free)); if (rows().length > 0) changedAt = clock }
        else if (ev === '押したままの Enter') { act(() => { fireEvent.keyDown(box, { key: 'Enter', repeat: true }) }); if (box.value !== before.value || sent !== before.sent) bad('押したままの Enter で、入った・送った') }
        else if (ev === '読めた') own({ loading: false, people: POOL.slice(0, 3) })
        else if (ev === 'また読む') own({ ...now, loading: true })
        else if (ev === '読めない') own({ ...now, loading: false })
        else if (ev === '人が替わる') { if (!now.loading) own({ loading: false, people: POOL.filter(() => pick(2) === 1) }) }
        else {
          act(() => { if (ev === '押す') { const r = rows()[pick(Math.max(1, rows().length))]; before.active = text(r); if (r !== undefined) fireEvent.click(r) } else fireEvent.keyDown(box, { key: ev === 'Esc' ? 'Escape' : ev }) })
          const inserted = box.value !== before.value
          if (ev === 'Tab' && justEntered) { if (inserted) bad('戻っただけの Tab で、書き換わった'); continue }
          if (inserted) justEntered = false
          if (inserted && !box.value.endsWith(`@${before.active} `)) bad(`見ていた ${before.active} でないものが入った：${box.value}`)
          if (inserted && (before.waiting || before.active === '読')) bad(`受けないはずなのに入った：${box.value}`)
          if ((before.names !== '' || before.waiting) && (sent !== before.sent || escaped !== before.escaped)) bad('候補が出ている・消えたすぐあとなのに、送った・欄の Esc に届いた')
          if (!inserted && !before.waiting && before.names !== '' && before.active !== '読' && before.active !== null && ev !== 'Esc') bad('決められるはずなのに、入らない')
          if (ev === 'Enter' && before.names === '' && !before.waiting && sent === before.sent) bad('送れるはずなのに、送れない')
          if (inserted) seen.add('入った'); if (before.waiting) seen.add('待つ間'); if (sent > before.sent) seen.add('送った')
          user()
        }
        if ((ev === '読めた' || ev === '読めない' || ev === '人が替わる') && before.active !== null && before.active !== '読' && names().split(' ').includes(before.active) && active() !== before.active) bad(`選んでいた ${before.active} が ${active()} に替わった`)
        if (!now.loading && names().includes('読')) bad('読み終わったのに「読んでいます…」が残った')
        if (rows().filter((r) => r.getAttribute('aria-selected') === 'true').length !== (rows().length > 0 ? 1 : 0)) bad('選んでいる行が 1 つでない')
      }
      view.unmount()
    }
    expect([...seen].sort()).toEqual(['入った', '待つ間', '送った'].sort())
  }, 60000)
})
