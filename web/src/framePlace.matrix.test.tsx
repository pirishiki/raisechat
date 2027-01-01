import { act, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { closeButtons, failWith, fillLogin, noticeTexts, open, OPS, OUT, REASON_A, REASON_B, rowWith, run, type Run } from './test/awayOps.tsx'
import { currentLocation, json, pending, returnToTab } from './test/helpers.tsx'
import { connect, jiro, pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'
import { UNREACHABLE_MESSAGE } from './lib/messages.ts'

// 画面の中に失敗の文を足さず、上の枠だけに出す（L-203 の K24・Q-1036。表⑭の行ごとに 6 マス）。
// 名前は [⑭操作 列]。ほかの表⑭の行：窓の中は awayNotice/failureTray.test.tsx、リアクション・入っていない断りは reactionFrame.matrix.test.tsx、
// 抜けるは pages/leave.order.test.tsx、検索・古い分・新しい分・最新・コピー・通知は framePlace.read.test.tsx。
setupMobileSuite()

const confirmAct = () => document.querySelector<HTMLElement>('.invite-confirm button') as HTMLElement
const named = (name: string) => () => screen.getByRole('button', { name })

// 表⑭の行：頼み方と、失敗のあとにもう一度押すボタン（確かめが開いたままの操作は、確かめの中のボタン）。
// reopen：枠を押すと閉じる部品の中で頼む行。「閉じる」のあとは、部品を開く所が残る。
type Row = { name: string; make: () => Promise<Run>; again: () => HTMLElement; reopen?: () => HTMLElement }
const op = (name: string, again: () => HTMLElement): Row => ({ name, make: (OPS.find((o) => o.name === name) as (typeof OPS)[number]).make, again })

// 名前の札の「メッセージを送る」。
const card: Row = {
  name: '名前の札の DM',
  make: async () => {
    const s = open('/w/3/c/8')
    return run(
      s,
      'POST /api/workspaces/3/dms',
      pending(),
      async () => {
        await s.user.click((await screen.findAllByRole('button', { name: '鈴木 次郎さんの札を開く' }))[0] as HTMLElement)
        await s.user.click(await screen.findByRole('button', { name: 'メッセージを送る' }))
      },
      () => json(200, { conversation_id: 20 }),
      (r) => `鈴木 次郎（@jiro）さんとの DM を始められませんでした。${r}`,
    )
  },
  again: named('メッセージを送る'),
  // 札は、外（枠もふくむ）を押すと閉じる（画面設計書 4.10）。
  reopen: () => screen.getAllByRole('button', { name: '鈴木 次郎さんの札を開く' })[0] as HTMLElement,
}

const ROWS: Row[] = [
  op('招待リンクを無効にする', confirmAct),
  op('招待リンクを作る', named('新しいリンクを作る')),
  op('退出させる', confirmAct),
  op('オーナーを譲る', confirmAct),
  op('チャンネルの削除', confirmAct),
  op('ワークスペースをやめる', confirmAct),
  op('ログアウト', named('ログアウト')),
  op('ワークスペースを作る', named('作る')),
  op('チャンネルを作る', named('作る')),
  op('ログイン', named('ログイン')),
  op('登録', named('登録する')),
  op('招待から参加', named('参加する')),
  op('チャンネルに入る', named('参加する')),
  card,
]

const frames = (expected: string[]) => waitFor(() => expect(noticeTexts()).toEqual(expected))
// 画面の中（枠の外）にある、見える失敗の文。読み込めなかった画面の理由（プロフィールなど。K24 の対象外）は数えない。
const inScreen = () =>
  [...document.querySelectorAll('.failure-list, [role="alert"]')].filter((el) => {
    const text = (el.textContent ?? '').trim()
    return el.closest('.away-notices') === null && text !== '' && text !== UNREACHABLE_MESSAGE
  })
async function reply(r: Run, p: Run['p'], res: Response) {
  await act(async () => { p.resolve(res) })
  await settleFor(30)
  expect(r.s.count(r.key)).toBeGreaterThan(0)
}
async function failed(row: Row) {
  const r = await row.make()
  // ログインしていない画面（ログイン・登録）には、つなぎっぱなしの線がない。
  if (!OUT.includes(row.name)) {
    await connect()
  }
  await r.start()
  await waitFor(() => expect(r.s.count(r.key)).toBe(1))
  await reply(r, r.p, failWith(REASON_A))
  await frames([r.text(REASON_A)])
  return r
}
async function again(row: Row, r: Run) {
  const p = pending()
  r.s.on(r.key, p.handler)
  // ログインは、失敗のあとにパスワードを打ち直さなくても押せる（入力は残る）。
  await r.s.user.click(row.again())
  await waitFor(() => expect(r.s.count(r.key)).toBe(2))
  return p
}

describe.each(ROWS)('表⑭：$name', (row) => {
  it('[出る所] 上の枠だけに「どこの」付きで出て、画面の中に文を足さない', async () => {
    await failed(row)
    expect(inScreen()).toEqual([])
  })

  it('[閉じる] 枠から消え、フォーカスはどこにもない所へ落ちない。押す所は残る', async () => {
    const r = await failed(row)
    await r.s.user.click(closeButtons()[0] as HTMLElement)
    await frames([])
    expect(document.activeElement).not.toBe(document.body)
    expect((row.reopen ?? row.again)()).toBeInTheDocument()
  })

  it('[頼み直し] 押した時に前の文が消え、次の失敗が 1 つだけ出る', async () => {
    const r = await failed(row)
    const p = await again(row, r)
    await frames([])
    await reply(r, p, failWith(REASON_B))
    await frames([r.text(REASON_B)])
    expect(inScreen()).toEqual([])
  })

  it('[成功] 頼み直しができたら、失敗の文は残らない', async () => {
    const r = await failed(row)
    const p = await again(row, r)
    await reply(r, p, r.ok())
    // リンクだけは、できたことも枠で知らせる（Q-1050）。
    await frames(row.name === '招待リンクを作る' ? ['新しいリンクは一覧の下に足しました。'] : [])
    expect(inScreen()).toEqual([])
  })

  it('[離れる] ほかの画面へ移っても、枠に残る', async () => {
    const r = await failed(row)
    await r.leave()
    await settleFor(40)
    await frames([r.text(REASON_A)])
  })

  it('[人が替わる] 別の人の画面には出さない', async () => {
    const r = await failed(row)
    r.s.on('GET /api/me', () => json(200, { user: jiro }))
    await returnToTab()
    await frames([])
  })
})

describe('表⑭：ログアウトの確かめを出している間', () => {
  it('失敗は枠に出て、確かめの中に文を足さない。確かめは開いたまま', async () => {
    const s = open('/w/3/c/8')
    await connect()
    const p = pending()
    s.on('POST /api/workspaces/3/conversations/8/messages', () => failWith(REASON_A, 500, 'internal'))
    s.on('POST /api/logout', p.handler)
    await rowWith('自分の本文')
    await s.user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '送れない文')
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByText('送れない文')
    await pushTo('/me')
    await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await screen.findByText('送れていないメッセージがあります。ログアウトすると消えます。')
    await settleFor(600)
    await s.user.click(screen.getByRole('button', { name: 'ログアウトする' }))
    await waitFor(() => expect(s.count('POST /api/logout')).toBe(1))
    await act(async () => { p.resolve(failWith(REASON_B)) })
    await frames([`ログアウトできませんでした。${REASON_B}`])
    expect(document.querySelector('.invite-confirm')?.textContent).not.toContain(REASON_B)
  })
})

describe('表⑭：ログイン前の画面', () => {
  it.each(OUT.slice(1))('%s ができたら、前の失敗は次の画面に残らない', async (name) => {
    const row = ROWS.find((x) => x.name === name) as Row
    const r = await failed(row)
    const p = await again(row, r)
    r.s.mw.loggedIn = true
    await reply(r, p, r.ok())
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/(login|signup)/))
    await frames([])
  })

  it('ログインの失敗は、登録の画面へ移っても残り、登録を頼んでも残る（ちがう操作）', async () => {
    const r = await failed(ROWS.find((x) => x.name === 'ログイン') as Row)
    await pushTo('/signup')
    await screen.findByLabelText('表示名')
    await frames([r.text(REASON_A)])
    await pushTo('/login')
    await fillLogin(r.s)
    await frames([r.text(REASON_A)])
  })
})
