// L-203 の段 19：編集のぶつかり・置き換えの窓・失敗の文の「順番を混ぜる」テスト（表⑪の続き。final.md の段 5）。
// 1 つ起こすたびに、守る決まりを全部確かめる。落ちたら、種と起きた順が出る。
// たくさん流すとき：EDIT_CONFLICT_SEEDS=200 npx vitest run src/messages/editConflict.order
import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { readMessageDraft } from '../lib/messageDrafts.ts'
import { EDIT, button, click, down, go, later, offline, release, start, type } from '../test/goneWorld.ts'
import { browserPush } from '../test/helpers.tsx'
import { installLeftoverHooks, startEditing, world } from '../test/leftoverWorld.tsx'
import { seeded } from '../test/seeded.ts'

installLeftoverHooks()

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
const SEEDS = Number(env.EDIT_CONFLICT_SEEDS ?? '12')
const STEPS = 28
const PUT = /^POST \/api\/workspaces\/3\/conversations\/7\/messages\/5\/edit$/
const LEAD = /のメッセージを編集できませんでした/g

const visited = new Map<string, number>()
const see = (what: string) => visited.set(what, (visited.get(what) ?? 0) + 1)

const wrap = () => document.querySelector<HTMLElement>('.msg-edit')
const box = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージを編集' })
const dialog = () => document.querySelector<HTMLElement>('[role=alertdialog]')
const now = () => wrap()?.querySelector<HTMLTextAreaElement>('textarea[aria-label="今の本文"]')?.value ?? null
const bar = () => wrap()?.querySelector<HTMLElement>('.msg-edit-buttons') ?? null
const draft = () => readMessageDraft(1, 7).edit ?? null
const frame = () => document.querySelector('.away-notices')?.textContent ?? ''

async function run(seed: number) {
  const r = seeded(seed)
  const x = world()
  await start()
  await startEditing()
  const log: string[] = []
  const held: ReturnType<typeof x.hold>[] = [x.hold(PUT)]
  // 人が最後に打った文。null は、閉じた・保存できたあと。
  let typed: string | null = EDIT
  let count = 0
  // 案内が出ている間に送ってよいのは、「置き換える」を押した時だけ。
  let sent = 0
  let allowed = false
  const waiting = () => (held.at(-1)?.hit === true ? held.at(-1) : undefined)

  const check = () => {
    const where = `種 ${seed}：${log.join(' → ')}`
    const puts = x.count(PUT)
    expect(puts - sent, `${where}（1 回の操作で送るのは 1 つまで）`).toBeLessThanOrEqual(1)
    if (puts > sent) {
      expect(allowed, `${where}（ぶつかりの案内が出ている時は、「置き換える」を通さずに送らない）`).toBe(true)
    }
    sent = puts
    if (dialog() !== null) {
      see('窓')
      expect(dialog()?.querySelector('.replace-text')?.textContent, `${where}（窓の文は、案内の「今の本文」と同じ）`).toBe(now())
      expect(waiting(), `${where}（窓と返事待ちは、一緒に出ない）`).toBeUndefined()
      expect(dialog()?.contains(document.activeElement), `${where}（窓の間、フォーカスは窓の中）`).toBe(true)
    }
    if (wrap() !== null) {
      expect(box()?.value, `${where}（打った文が残る）`).toBe(typed)
      expect(bar()?.querySelector('.primary .steady')?.childElementCount, `${where}（「保存」の幅を決める文は、いつも 2 つ）`).toBe(2)
      // ボタンの列の下に出てよいのは、押した瞬間の断りと「編集中の文があります」だけ（ここでは「編集中の…」だけが起きる）。
      const under = [...(wrap()?.querySelectorAll('.msg-edit-buttons ~ *') ?? [])].map((e) => e.textContent ?? '')
      expect(under.filter((t) => !t.includes('編集中の文があります')), `${where}（返事で、ボタンの列の下に足さない）`).toEqual([])
      // 欄の理由と、覚えた理由と、枠の文は、いつも一緒に出て、一緒に消える（枠を「閉じる」操作は、ここではしない）。
      const reason = wrap()?.querySelector('.field-error')?.textContent ?? null
      expect(reason, `${where}（欄の理由は、覚えた理由）`).toBe(draft()?.error ?? null)
      // 離れている間にぶつかった時の枠の文は、戻って案内が出ても、片づくまで残る（画面設計書 4.8 の操作の表）。
      const told = frame().match(LEAD)?.length ?? 0
      expect(told, `${where}（枠の文は、理由がある時に 1 つ。案内の間は 1 つまで。ほかは 0）`).toBe(reason !== null ? 1 : now() !== null ? Math.min(told, 1) : 0)
      if (reason !== null) {
        see('理由')
      }
      if (now() !== null) {
        see('案内')
      }
    } else if (typed !== null) {
      // 別の会話にいる：文は覚えに残る。
      see('ほかの会話')
      expect(draft()?.body, `${where}（離れても、打った文が残る）`).toBe(typed)
    }
  }

  const actions: Record<string, () => Promise<void> | void | false> = {
    打つ: () => {
      const b = box()
      if (b === null || b.readOnly || dialog() !== null) {
        return false
      }
      typed = `直した ${++count}`
      return type(b, typed)
    },
    保存: () => {
      if (bar() === null || dialog() !== null) {
        return false
      }
      allowed = now() === null
      return click(bar()?.querySelector('.primary') as HTMLElement)
    },
    Enter: async () => {
      const b = box()
      if (b === null || dialog() !== null) {
        return
      }
      allowed = now() === null
      fireEvent.keyDown(b, { key: 'Enter' })
      await later(20)
    },
    置き換える: async () => {
      const d = dialog()
      if (d === null) {
        return
      }
      allowed = true
      const b = within(d).getByRole('button', { name: '置き換える' })
      // 2 回押し：2 回目は、消えた窓のボタンに当たる。
      fireEvent.click(b)
      await click(b)
      see('置き換えた')
    },
    やめる: () => (dialog() === null ? false : click(within(dialog() as HTMLElement).getByRole('button', { name: 'やめる' }))),
    Esc: async () => {
      if (dialog() === null) {
        return
      }
      fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
      await later(20)
    },
    ほかで直す: () => void x.w.editExt(5, `ほかの文 ${++count}`),
    返事: async () => {
      const h = waiting()
      if (h === undefined) {
        return
      }
      const how = r.pick(['ふつう', 'ふつう', 'サーバーの失敗', '届かない'])
      log[log.length - 1] += `（${how}）`
      const before = x.w.find(5)?.body
      held.push(x.hold(PUT))
      await release(() => h.go(how === 'ふつう' ? undefined : how === '届かない' ? offline : down))
      if (x.w.find(5)?.body === typed && before !== typed) {
        typed = null
        see('保存できた')
      }
    },
    移る: async () => {
      if (wrap() === null) {
        return
      }
      await (dialog() === null ? go(8) : browserPush('/w/3/c/8'))
      await later(50)
    },
    戻る: async () => {
      if (wrap() !== null || typed === null) {
        return
      }
      await go(7)
      await later(300)
    },
  }
  const names = Object.keys(actions)
  check()
  for (let i = 0; i < STEPS && typed !== null; i++) {
    const what = dialog() !== null && r.int(2) === 0 ? r.pick(['置き換える', 'やめる', 'Esc']) : r.pick(names)
    log.push(what)
    allowed = false
    if ((await actions[what]?.()) === false) {
      log.pop()
      continue
    }
    check()
    // 保存できたら、もう 1 つ直し始めて続ける。
    if (typed === null && i < STEPS - 5) {
      if (wrap() === null && screen.queryByRole('heading', { name: /secret/ }) === null) {
        await go(7)
        await later(300)
      }
      const row = [...document.querySelectorAll<HTMLElement>('li[data-msg-id="5"]')][0] as HTMLElement
      await click(button(row, '編集'))
      typed = `直した ${++count}`
      await type(box() as HTMLElement, typed)
      log.push('また編集')
      check()
    }
  }
}

describe('編集のぶつかり：順番を混ぜる', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('種 %i', (seed) => run(seed), 60_000)
  it('大事な状態に、どれも入った（入っていなければ、上のテストは何も見ていない）', () => {
    console.log('混ぜるテストが入った状態の回数', JSON.stringify(Object.fromEntries(visited)))
    for (const what of ['窓', '理由', '案内', 'ほかの会話', '置き換えた', '保存できた']) {
      expect(visited.get(what) ?? 0, what).toBeGreaterThan(0)
    }
  })
})
