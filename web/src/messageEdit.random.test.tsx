import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { readMessageDraft } from './lib/messageDrafts.ts'
import { isEditSaving } from './messages/editSaves.ts'
import { changedNotice, connect, startEdit, type User } from './test/editWorld.tsx'
import { json } from './test/helpers.tsx'
import { goTo, mainRow, makeJumpWorld, openAt, queryMainRow, rep, setupJumpSuite, trange, waitMainRow } from './test/jumpWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { EDIT, settle } from './test/threadWorld.tsx'

// 編集の保存の「順番を混ぜる」テスト（docs/matrix-edit-save.md の 4・5）。
// 決めた種（番号）から順番を作り、操作・ほかの人の操作・サーバーの返事を混ぜて起こす。1 つ起こすたびに、守る決まり（N1〜N7）を全部確かめる。
// 同じ番号なら、いつも同じ順番になる。落ちたら、誤りの文に「番号」と「起きた順」が出る。
// たくさん流すとき：EDIT_RANDOM_SEEDS=200 npx vitest run --pool=forks src/messageEdit.random

setupJumpSuite()

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
const SEEDS = Number(env.EDIT_RANDOM_SEEDS ?? '16')
const STEPS = 30
// 編集するメッセージ。10・20 は新しい 50 件の外、20・62・66 は返信つき（消すと「削除されました」の形で残る）、60〜70 は中。
const TARGETS = [10, 20, 60, 62, 64, 66, 68, 70]
const LOST = 'このメッセージは削除されました。書いていた文がありました。要るときは、コピーしてください。'
const SAVING = '保存しています…'

// 種から、いつも同じ並びの数（0 以上 1 未満）を作る（mulberry32）。
function numbers(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Reply = 'ふつう' | '届かない（サーバーでは決まった）' | '届かない（サーバーは知らない）' | 'サーバーの中の失敗' | '読めない返事'
const REPLIES: Reply[] = ['ふつう', 'ふつう', 'ふつう', '届かない（サーバーでは決まった）', '届かない（サーバーは知らない）', 'サーバーの中の失敗', '読めない返事']
type Held = { id: number; body: string; wiped: boolean; answer: (reply: Reply) => void }

const draft = () => readMessageDraft(1, 7)
const inRoom = () => screen.queryByRole('heading', { name: '# general' }) !== null
const boxOf = (id: number) => {
  const row = queryMainRow(id)
  return row === null ? null : within(row).queryByRole('textbox', { name: 'メッセージを編集' })
}

function makeRun(user: User, random: () => number) {
  const w = makeJumpWorld({ messages: [...trange(1, 80), rep(1001, 20), rep(1002, 62, { seq: 1 }), rep(1003, 66, { seq: 1 })] })
  const pick = <T,>(list: T[]): T => list[Math.floor(random() * list.length)] as T
  const held: Held[] = []
  // 人が書いて、まだ「どこかに残っているはず」の文（自分で捨てた・ログアウトで消した文は外す）。
  const alive = new Map<string, number>()
  // サーバーに一度でも入った文。
  const saved = new Set<string>()
  // 「このメッセージはまだあるか」を聞いた呼び出しのうち、返事を止めてあるもの。
  const lookups: (() => void)[] = []
  let presses = 0
  let count = 0

  for (const id of TARGETS) {
    const url = `POST /api/workspaces/3/conversations/7/messages/${id}/edit`
    w.base.on(url, (raw) => {
      const body = (raw as { body: string }).body
      return new Promise<Response | undefined>((resolve, reject) => {
        // 決まりの答え（偽物のサーバーが、返事をする時の中身で決める）は、undefined を返すと作られる。
        const answer = (reply: Reply) => {
          if (reply === 'ふつう') {
            resolve(undefined)
          } else if (reply === 'サーバーの中の失敗') {
            resolve(json(500, { code: 'internal', message: 'x' }))
          } else if (reply === '読めない返事') {
            resolve(json(200, { nani: 1 }))
          } else {
            if (reply === '届かない（サーバーでは決まった）') {
              const m = w.base.find(id)
              if (m !== undefined && !m.deleted && m.change_seq === (raw as { base: number }).base) {
                w.base.editExt(id, body)
              }
            }
            reject(new TypeError('Failed to fetch'))
          }
        }
        held.push({ id, body, wiped: false, answer })
      })
    })
  }

  // 編集の行が範囲にないときの、探す呼び出し。ときどき止め、あとの「探した返事」で遅れて返す・ときどき失敗させる。
  for (const id of TARGETS) {
    w.base.on(`GET /api/workspaces/3/conversations/7/messages/${id}`, async () => {
      if (random() < 0.4) {
        await new Promise<void>((resolve) => lookups.push(resolve))
      }
      return random() < 0.3 ? json(500, { code: 'internal', message: 'x' }) : undefined
    })
  }

  // ほかの画面の変化を知らせる（線がつながっているときだけ届く）。
  async function notice() {
    if (FakeWebSocket.instances.length > 0) {
      const { act } = await import('@testing-library/react')
      act(() => lastSocket().serverSend(changedNotice(w.base.lastChange)))
    }
  }

  // 起こせる出来事。今の画面でできないものは null を返す（起きなかったので、順番に数えない）。
  const events: Record<string, () => Promise<string | null>> = {
    編集を始める: async () => {
      const id = pick(TARGETS)
      const row = queryMainRow(id)
      if (!inRoom() || row === null || boxOf(id) !== null || within(row).queryByRole('button', { name: '編集' }) === null) {
        return null
      }
      if (draft().edit != null) {
        // もう編集中の文がある：理由が出るだけで、今の文は変わらない。
        const before = JSON.stringify(draft().edit)
        await user.click(within(row).getByRole('button', { name: '編集' }))
        expect(JSON.stringify(draft().edit)).toBe(before)
        return `${id}（ほかを編集中）`
      }
      await startEdit(user, row)
      // 開いただけの編集（書いた文がない）ばかりにならないように、たいてい続けて打つ。
      const typed = random() < 0.8 ? await events['打つ']?.() : null
      return typed ?? String(id)
    },
    打つ: async () => {
      const id = draft().edit?.messageId
      const box = id === undefined ? null : boxOf(id)
      if (id === undefined || box === null || isEditSaving(1, id)) {
        return null
      }
      count += 1
      const old = draft().edit?.body ?? ''
      fireEvent.change(box, { target: { value: `文${count}` } })
      alive.delete(old)
      alive.set(`文${count}`, id)
      return `${id} 文${count}`
    },
    保存: async () => {
      const id = draft().edit?.messageId
      const box = id === undefined ? null : boxOf(id)
      if (id === undefined || box === null) {
        return null
      }
      const already = isEditSaving(1, id)
      box.focus()
      fireEvent.keyDown(box, { key: 'Enter' })
      fireEvent.keyDown(box, { key: 'Enter' })
      presses += already ? 0 : 1
      return `${id}${already ? '（もう保存中）' : ''}`
    },
    やめる: async () => {
      const edit = draft().edit
      const box = edit == null ? null : boxOf(edit.messageId)
      if (edit == null || box === null) {
        return null
      }
      const already = isEditSaving(1, edit.messageId)
      fireEvent.keyDown(box, { key: 'Escape' })
      if (!already) {
        alive.delete(edit.body)
      }
      return `${edit.messageId}${already ? '（保存中）' : ''}`
    },
    入力欄へ移る: async () => {
      if (!inRoom()) {
        return null
      }
      await user.click(screen.getByRole('textbox', { name: 'メッセージ' }))
      return ''
    },
    別の会話へ: async () => {
      if (!inRoom()) {
        return null
      }
      await goTo('/w/3/c/8')
      await screen.findByRole('heading', { name: '# random' })
      return ''
    },
    会話へ: async () => {
      const at = pick([null, 10, 20, 61, 71])
      await goTo(at === null ? '/w/3/c/7' : `/w/3/c/7?at=${at}`)
      await screen.findByRole('heading', { name: '# general' })
      await screen.findByRole('region', { name: '会話のメッセージ' })
      return String(at)
    },
    最新へ: async () => {
      const button = screen.queryByRole('button', { name: '最新のメッセージへ' })
      if (button === null) {
        return null
      }
      await user.click(button)
      return ''
    },
    ほかで消された: async () => {
      // 保存中のメッセージが消される場面を、多めに起こす（たまたまに任せると、めったに起きない）。
      const waiting = held.filter((h) => !h.wiped).map((h) => h.id)
      const id = waiting.length > 0 && random() < 0.7 ? pick(waiting) : pick(TARGETS)
      // 保存中でないものを消しすぎると、編集できるメッセージがなくなって、あとは何も起きない順番になる。
      if (w.base.find(id)?.deleted !== false || (!waiting.includes(id) && random() < 0.8)) {
        return null
      }
      w.base.deleteExt(id)
      if (random() < 0.7) {
        await notice()
        return String(id)
      }
      return `${id}（知らせは届かない）`
    },
    探した返事: async () => {
      const answer = lookups.splice(Math.floor(random() * lookups.length), 1)[0]
      if (answer === undefined) {
        return null
      }
      const before = JSON.stringify(draft().edit ?? null)
      const editing = draft().edit?.messageId
      const box = editing === undefined ? null : boxOf(editing)
      answer()
      await settle(30)
      if (box !== null && editing !== undefined && w.base.find(editing)?.deleted === false) {
        expect(JSON.stringify(draft().edit ?? null), 'N3 探した返事で、ほかの編集が変わった').toBe(before)
        expect(boxOf(editing), 'N3 探した返事で、ほかの編集の欄が閉じた').not.toBeNull()
      }
      return ''
    },
    読み込めなかった枠のボタンへ: async () => {
      const button = screen.queryByRole('button', { name: 'もう一度試す' })
      if (!inRoom() || button === null) {
        return null
      }
      button.focus()
      return ''
    },
    もう一度試す: async () => {
      const button = screen.queryByRole('button', { name: 'もう一度試す' })
      if (!inRoom() || button === null) {
        return null
      }
      await user.click(button)
      return ''
    },
    編集をやめる: async () => {
      const button = screen.queryByRole('button', { name: '編集をやめる' })
      const edit = draft().edit
      if (!inRoom() || button === null || edit == null) {
        return null
      }
      const already = isEditSaving(1, edit.messageId)
      await user.click(button)
      if (!already) {
        alive.delete(edit.body)
      }
      return `${edit.messageId}${already ? '（保存中）' : ''}`
    },
    ほかで直された: async () => {
      const id = pick(TARGETS)
      if (w.base.find(id)?.deleted !== false) {
        return null
      }
      count += 1
      w.base.editExt(id, `ほか${count}`)
      if (random() < 0.7) {
        await notice()
      }
      return String(id)
    },
    返事: async () => {
      if (held.length === 0) {
        return null
      }
      const [h] = held.splice(Math.floor(random() * held.length), 1) as [Held]
      const reply = pick(REPLIES)
      const otherEdit = draft().edit ?? null
      const other = otherEdit?.messageId !== h.id || h.wiped ? JSON.stringify(otherEdit) : null
      const composer = screen.queryByRole('textbox', { name: 'メッセージ' })
      const inComposer = composer !== null && document.activeElement === composer
      const focused = document.activeElement !== null && document.activeElement !== document.body
      const mine = !h.wiped && draft().edit?.messageId === h.id
      const m = w.base.find(h.id)
      h.answer(reply)
      await settle(30)
      if (focused) {
        expect(document.activeElement, 'フォーカスが迷子になった').not.toBe(document.body)
      }
      if (mine && reply !== 'ふつう') {
        // 失敗の理由が、黙って消えない（下書きに覚え、欄が見えていれば欄の下に出る）。
        expect(draft().edit?.error, '失敗の理由がない').toBeTruthy()
        const box = inRoom() ? boxOf(h.id) : null
        if (box !== null) {
          expect(within(mainRow(h.id)).getByText(draft().edit?.error ?? '')).toBeInTheDocument()
        }
      }
      if (m?.body === h.body) {
        saved.add(h.body)
        if (reply === 'ふつう' && !h.wiped) {
          // N2：保存できたと分かった文は、編集中の文として残らない。
          expect(draft().edit?.messageId, 'N2 保存できた文が編集中に残った').not.toBe(h.id)
        }
      }
      if (other !== null) {
        // N3・N7：別のメッセージの編集・入り直したあとの編集は、変わらない。
        const gone = otherEdit !== null && w.base.find(otherEdit.messageId)?.deleted !== false
        if (gone && draft().edit == null) {
          // 例外は 1 つ（R4）：その編集のメッセージが、ほかの画面で消されていて、この返事のあとの読み直しで分かったとき。文は知らせの枠へ移る。
          expect((draft().lostEdits ?? []).map((l) => l.body), 'R4 消されたメッセージの文が、知らせの枠にない').toContain(otherEdit.body)
        } else {
          expect(JSON.stringify(draft().edit ?? null), 'N3・N7 ほかの編集が変わった').toBe(other)
        }
      }
      if (inComposer) {
        expect(composer, 'N5 フォーカスを取り上げた').toHaveFocus()
      }
      return `${h.id} ${h.body} ${reply}`
    },
    枠を閉じる: async () => {
      const button = screen.queryAllByRole('button', { name: '閉じる' })[0]
      const first = draft().lostEdits?.[0]
      if (!inRoom() || button === undefined || first === undefined || screen.queryAllByText(LOST).length === 0) {
        return null
      }
      const bodies = () => (draft().lostEdits ?? []).map((l) => l.body)
      const before = bodies()
      await user.click(button)
      for (const body of before.filter((b) => !bodies().includes(b))) {
        alive.delete(body)
      }
      return ''
    },
    ログアウトして入り直す: async () => {
      if (random() < 0.7) {
        return null
      }
      await user.click(screen.getByRole('button', { name: 'ログアウト' }))
      await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
      await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
      await user.click(screen.getByRole('button', { name: 'ログイン' }))
      await screen.findByRole('navigation', { name: 'チャンネル' })
      alive.clear()
      for (const h of held) {
        h.wiped = true
      }
      return ''
    },
  }

  // いつも守る決まり。
  async function check() {
    await settle(30)
    const d = draft()
    const lost = (d.lostEdits ?? []).map((l) => l.body)
    for (const m of w.base.msgs) {
      saved.add(m.body)
    }
    for (const body of alive.keys()) {
      expect(saved.has(body) || d.edit?.body === body || lost.includes(body), `N1 書いた文「${body}」がどこにもない`).toBe(true)
    }
    expect(new Set(lost).size, '知らせの枠が重なった').toBe(lost.length)
    expect(w.base.count(EDIT), 'N4 1 回の保存で 2 回送った').toBe(presses)
    const waiting = new Set(held.filter((h) => !h.wiped).map((h) => h.id))
    for (const id of TARGETS) {
      expect(isEditSaving(1, id), `N6 ${id} の保存中の覚え`).toBe(waiting.has(id))
    }
    if (!inRoom()) {
      return
    }
    // 画面は、覚えと同じ：欄の文・保存中の見た目・知らせの枠。
    await waitFor(() => expect(screen.queryAllByText(LOST), '枠の数').toHaveLength(lost.length))
    for (const id of TARGETS) {
      const box = boxOf(id)
      if (d.edit?.messageId === id && queryMainRow(id) !== null) {
        // 行が出ているのに欄がないと、書いた文が画面のどこにも見えない（「削除されました」に変わった行など）。
        expect(box, `${id} の行はあるのに、編集の欄がない`).not.toBeNull()
      }
      if (d.edit?.messageId !== id) {
        expect(box, `${id} の欄が残った`).toBeNull()
      } else if (box !== null) {
        expect(box).toHaveValue(d.edit.body)
        expect(box.hasAttribute('readonly'), `${id} の欄の保存中の見た目`).toBe(waiting.has(id))
        expect(within(mainRow(id)).queryByRole('button', { name: SAVING }) !== null).toBe(waiting.has(id))
      }
    }
  }

  // 次に起こす出来事を選ぶ。今の状態で大事な出来事ほど、起きやすくする（どの出来事も、いつでも起こりうる）。
  function next(): string {
    const id = draft().edit?.messageId
    const weights: Record<string, number> = {}
    if (id === undefined) {
      weights['編集を始める'] = 12
    } else if (!isEditSaving(1, id)) {
      weights['保存'] = 10
      weights['打つ'] = 3
    } else {
      // 保存の返事を待っている：移る・消される・入力欄へ移る。
      Object.assign(weights, { 会話へ: 4, 別の会話へ: 2, ほかで消された: 4, 入力欄へ移る: 3 })
    }
    if (held.length > 0) {
      weights['返事'] = 4
    }
    if (lookups.length > 0) {
      weights['探した返事'] = 3
    }
    return pick(Object.keys(events).flatMap((n) => Array.from({ length: weights[n] ?? 1 }, () => n)))
  }

  return { w, events, check, held, next }
}

describe('編集の保存：順番を混ぜても、守る決まりがくずれない', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('番号 %i', { timeout: 60_000 }, async (seed) => {
    const user = userEvent.setup()
    const random = numbers(seed)
    const run = makeRun(user, random)
    await openAt('/w/3/c/7?at=20')
    await waitMainRow(20)
    await connect()
    const log: string[] = []
    try {
      for (let done = 0, tries = 0; done < STEPS && tries < STEPS * 20; tries++) {
        const name = run.next()
        const what = await run.events[name]?.()
        if (what === null || what === undefined) {
          continue
        }
        done += 1
        log.push(`${name} ${what}`.trim())
        await run.check()
      }
      // 最後に、残りの返事を全部届けて、もう一度確かめる。
      while (run.held.length > 0) {
        log.push(`最後の返事 ${String(await run.events['返事']?.())}`)
        await run.check()
      }
    } catch (err) {
      throw new Error(`番号 ${seed}：${log.join(' → ')}\n${err instanceof Error ? err.message.slice(0, 1500) : String(err)}`, { cause: err })
    }
    // 何も起きない順番になっていない（出来事の条件がきつすぎて、確かめが空にならない）。
    expect(log.length).toBeGreaterThanOrEqual(STEPS)
  })
})
