import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { push } from './test/editWorld.tsx'
import { flush } from './test/heldClock.ts'
import { conversationFileNames } from './lib/attachmentUploads.ts'
import { previewNames } from './test/attachWorld.tsx'
import { json } from './test/helpers.tsx'
import { mainItems, noticeOf, queryThreadColumn, rep, taroUser, threadColumn } from './test/threadWorld.tsx'
import {
  CONV_GONE,
  MAIN,
  NAME,
  POST,
  WS,
  attach,
  click,
  comeBack,
  draft,
  go,
  installGoneHooks,
  later,
  lineBack,
  lineDown,
  lost,
  mainDraft,
  offline,
  release,
  replies,
  replyInput,
  setup,
  start,
  type,
  type X,
} from './test/goneWorld.ts'

// L-194 の場面の一覧（docs/matrix-message-gone.md）の段 5。抜ける・入り直す・親が消える・スレッドの開け閉め・線が切れる／戻る・
// 送る・返事の遅れと入れ替わりを、種から作った順番で混ぜ、1 つ起こすたびに不変条件を見る。
//   Y1 親が消えていないなら、文は枠へ移らず、元の場所（入力欄の書きかけか、送っている文）にある
//   Y3 親が消えたなら、文はなくならない（元の場所か、枠）。落ち着いたあとは、枠に出ている
//   Y4 落ち着いたあとは、同じことを聞き続けない
//   K9 スレッドの列が出ていて、読み込みの途中でないなら、文・編集中の文・添付の名前が、画面のどこかで読める
// 文だけでなく、添付（A）・スレッドの中の編集（E）も、同じように見る。

installGoneHooks()

// 種から同じ順番を作る乱数（mulberry32）。
function random(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TARGETS = [replies(2), WS, MAIN, POST]

// 見方が空回りしていないかの数（60 種の合計）。0 のままなら、その見方は何も確かめていない。
const looked = { 待つ間に書いた文: 0, 読めない列の文: 0, 読めない列の編集: 0, 読めない列の添付: 0, 本流の文: 0, 親が消えた: 0 }

async function run(seed: number) {
  const next = random(seed)
  const pick = <V,>(list: readonly V[]): V => list[Math.floor(next() * list.length)] as V
  const x: X = setup()
  const log: string[] = []
  const holds: ReturnType<X['hold']>[] = []
  // text は入力欄の文、sentText は送った（まだ届いていない）文。送ったあとも入力欄に書けるので、別々に見る（L-204）。
  let text = ''
  let sentText = ''
  let delivered = false
  let n = 0
  let parentGone = false
  let edit = ''
  let mainText = ''
  let file = false
  let slowList: null | (() => void) = null
  x.w.msgs.push(rep(2100, 2, { user: taroUser, body: '直す前の返信' }))
  await start()

  const link = (cid: number) => screen.queryAllByRole('link').some((a) => a.getAttribute('href') === `/w/3/c/${cid}`)
  // 列が閉じている時は、入力欄もない（replyInput は、列がないと投げる）。
  const box = () => (queryThreadColumn() === null ? null : replyInput())
  const reply = () => (screen.queryByRole('list', { name: 'メッセージの一覧' }) === null ? [] : mainItems()).find((li) => li.textContent?.includes('本文2'))
  const button = (name: string) => {
    const column = queryThreadColumn()
    return column === null ? null : within(column).queryByRole('button', { name })
  }
  const editButton = () => {
    const column = queryThreadColumn()
    const row = column === null ? null : (within(column).queryByText('直す前の返信')?.closest('li') ?? null)
    return row === null ? null : within(row as HTMLElement).queryByRole('button', { name: '編集' })
  }
  const steps: [string, () => boolean, () => Promise<void> | void][] = [
    ['抜けた', () => x.s.access === 'in', () => x.leave()],
    ['入り直した', () => x.s.access === 'left', () => x.rejoin()],
    ['抜けて、すぐ入り直した', () => x.s.access === 'in', async () => { x.leave(); await flush(3); x.rejoin() }],
    ['親が消えた', () => !parentGone && x.s.access === 'in' && n > 0, () => {
      parentGone = true
      if (x.w.liveReplies(2).length > 0) {
        x.w.liveReplies(2).forEach((r) => x.w.deleteExt(r.id))
      }
      x.w.deleteExt(2)
    }],
    ['変化の知らせ', () => true, () => { x.w.lastChange += 1; push(noticeOf(x.w)) }],
    ['スレッドを開く', () => queryThreadColumn() === null && reply() !== undefined, async () => {
      const b = within(reply() as HTMLElement).queryByRole('button', { name: /スレッドで返信/ })
      if (b !== null) await click(b)
    }],
    ['スレッドを閉じる', () => queryThreadColumn() !== null, () => click(within(threadColumn()).getByRole('button', { name: 'スレッドを閉じる' }))],
    ['返信を書く', () => box() !== null, async () => {
      n += 1
      text = `書きかけ${seed}の${n}`
      await type(box() as HTMLTextAreaElement, text)
    }],
    ['本流に書く', () => queryThreadColumn() !== null && screen.queryByRole('textbox', { name: 'メッセージ' }) !== null, async () => {
      mainText = `本流の書きかけ${seed}`
      await type(screen.getByRole('textbox', { name: 'メッセージ' }), mainText)
    }],
    ['添付を選ぶ', () => !file && box() !== null, async () => {
      file = true
      await attach()
    }],
    ['返信を直しかける', () => edit === '' && !parentGone && editButton() !== null, async () => {
      await click(editButton() as HTMLElement)
      const area = queryThreadColumn()?.querySelector<HTMLTextAreaElement>('.msg-edit textarea') ?? null
      if (area !== null) {
        edit = `直しかけ${seed}`
        await type(area, edit)
      }
    }],
    ['もう一度送る（届く）', () => button('もう一度送る') !== null && x.s.access === 'in' && !parentGone, async () => {
      const key = draft(2).pending?.clientKey
      const body = sentText
      x.failOnce(POST, () => {
        delivered = true
        return json(201, { message: { ...rep(2200, 2, { user: taroUser, body }), client_key: key } })
      })
      await click(button('もう一度送る') as HTMLElement)
      await flush(6)
    }],
    // 添付つきの送信は、添付が文と一緒に動くので、ここでは起こさない（表 6 の 1 マス 1 本で見る）。
    ['送って、届かない', () => !file && sentText === '' && box() !== null && box()?.value === text && text !== '', async () => {
      x.failOnce(POST, offline)
      fireEvent.keyDown(box() as HTMLTextAreaElement, { key: 'Enter' })
      await flush(6)
      // 送れない時は、文は入力欄に残る（どちらにもなければ、下の確かめが落ちる）。
      if (draft(2).pending !== null) {
        sentText = text
        text = ''
      }
    }],
    ['もう一度送る（届かない）', () => button('もう一度送る') !== null, async () => {
      x.failOnce(POST, offline)
      await click(button('もう一度送る') as HTMLElement)
    }],
    ['ほかの会話へ', () => link(8), () => go(8)],
    ['この会話へ', () => link(7), () => go(7)],
    ['線が切れた', () => true, () => { lineDown() }],
    ['つなぎ直した', () => true, () => lineBack()],
    ['時間がたつ', () => true, () => later(pick([100, 300, 2_100, 5_000]))],
    ['次の返事を待たせる', () => holds.length < 3, () => void holds.push(x.hold(pick(TARGETS)))],
    // 「読めない列」は一覧の答えが来るまでの間だけなので、一覧を遅らせる手順を別に持つ。
    ['一覧の返事が遅い', () => slowList === null, () => void (slowList = x.slow(WS))],
    ['遅い一覧が届く', () => slowList !== null, async () => {
      const open = slowList as () => void
      slowList = null
      await release(open)
    }],
    ['待たせた返事が来る', () => holds.some((h) => h.hit), async () => {
      const ready = holds.filter((h) => h.hit)
      const h = pick(ready)
      holds.splice(holds.indexOf(h), 1)
      await release(() => h.go())
    }],
  ]
  const stored = () => {
    const d = draft(2)
    return { home: [d.body, d.pending?.body ?? ''], lost: (d.lostEdits ?? []).map((l) => l.body) }
  }
  const readable = () => {
    const column = queryThreadColumn()
    // 読み込みの途中は、まだ行が出ていないので見ない。
    if (column === null || column.querySelector('[data-skeleton]') !== null) {
      return null
    }
    return [document.body.textContent ?? '', ...[...document.querySelectorAll('textarea')].map((t) => t.value), ...(file ? previewNames(column) : [])].join('\n')
  }
  const check = () => {
    const s = stored()
    if (delivered && draft(2).pending === null) {
      // 届いた文は、もう書きかけではない。
      sentText = ''
      delivered = false
    }
    looked.待つ間に書いた文 += Number(sentText !== '' && text !== '')
    const where = `種 ${seed}：${log.join(' → ')}`
    if (mainText !== '') {
      expect(mainDraft().body, where).toBe(mainText)
    }
    if (edit !== '') {
      expect([draft(2).edit?.body ?? '', ...s.lost], where).toContain(edit)
    }
    if (file) {
      // 落ちた枠へ移った添付は、枠の名前で見る。
      expect([...conversationFileNames(1, 7), ...(draft(2).lostEdits ?? []).flatMap((l) => l.fileNames ?? [])], where).toContain(NAME)
    }
    const seen = readable()
    if (seen !== null) {
      if (threadColumn().querySelector('.unsent-box') !== null) {
        looked.読めない列の文 += Number(text !== '' || sentText !== '')
        looked.読めない列の編集 += Number(edit !== '')
        looked.読めない列の添付 += Number(file)
      }
      for (const want of [text, sentText, edit, file ? NAME : '']) {
        expect(want === '' || seen.includes(want), `${where}：「${want}」が画面で読めない`).toBe(true)
      }
    }
    if (mainText !== '' && queryThreadColumn() !== null && document.querySelector('[data-skeleton]') === null) {
      looked.本流の文 += 1
      expect([...document.querySelectorAll('textarea')].map((t) => t.value), `${where}：本流の文が画面で読めない`).toContain(mainText)
    }
    for (const want of [text, sentText].filter((v) => v !== '')) {
      if (!parentGone) {
        expect(s.lost, where).toEqual([])
        expect(s.home, where).toContain(want)
        expect(lost(), where).toEqual([])
      } else {
        expect([...s.home, ...s.lost], where).toContain(want)
      }
    }
  }
  // 大事な手順（書く・送る・開け閉め・返事が来る）は、できる時が限られるので、選ばれやすくする。
  const HEAVY: Record<string, number> = { スレッドを開く: 5, スレッドを閉じる: 2, 返信を書く: 4, 添付を選ぶ: 2, 返信を直しかける: 2, 一覧の返事が遅い: 2, 抜けた: 2, '送って、届かない': 2, 'もう一度送る（届かない）': 2, 待たせた返事が来る: 3, 入り直した: 2, この会話へ: 3 }
  for (let i = 0; i < 26; i += 1) {
    // はじめの 2 つは、スレッドを開いて書く（書いた文がないと、不変条件は何も見ない）。
    const first = i < 2 ? steps.filter(([name]) => name === (i === 0 ? 'スレッドを開く' : '返信を書く')) : []
    const able = (first.length > 0 ? first : steps).filter(([, can]) => can()).flatMap((step) => Array.from({ length: HEAVY[step[0]] ?? 1 }, () => step))
    expect(able.length, `種 ${seed}：できる手順がない`).toBeGreaterThan(0)
    const [name, , act_] = pick(able)
    log.push(name)
    await act_()
    await flush(4)
    check()
  }

  // 落ち着かせる：待たせた返事を全部返し、入り直して、つなぎ直す。
  const where = `種 ${seed}：${log.join(' → ')}`
  for (const h of holds.filter((y) => y.hit)) {
    await release(() => h.go())
  }
  x.s.holds.forEach((h) => (h.hit = true))
  ;(slowList as null | (() => void))?.()
  x.s.fails.length = 0
  if (queryThreadColumn() !== null) {
    await click(within(threadColumn()).getByRole('button', { name: 'スレッドを閉じる' }))
  }
  await comeBack(x)
  await later(31_000)
  check()
  expect(screen.queryByText(CONV_GONE), where).toBeNull()
  if (parentGone) {
    looked.親が消えた += 1
    for (const want of [text, sentText, edit].filter((v) => v !== '')) {
      expect(lost().map((l) => l.text), where).toContain(want)
    }
    if (file) {
      expect(lost().flatMap((l) => l.files), where).toContain(NAME)
    }
  }
  // 回り続けない。
  x.mark()
  await later(60_000)
  expect(x.count(replies(2)), where).toBe(0)
  expect(x.count(WS), where).toBe(0)
  expect(x.count(MAIN), where).toBe(0)
}

describe('段 5 続けて起きる順番', () => {
  it.each(Array.from({ length: 60 }, (_, i) => i + 1))('種 %i', async (seed) => {
    await run(seed)
  }, 20_000)
  it('60 種のどこかで、見たい状態に必ず入っている（空回りしていない）', () => {
    expect(Object.entries(looked).filter(([, count]) => count === 0)).toEqual([])
  })
})
