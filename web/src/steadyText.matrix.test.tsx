import { act, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { failWith, OPS, REASON_A } from './test/awayOps.tsx'
import { connect, settleFor, setupMobileSuite } from './test/mobileWorld.tsx'

// 待つ間に文が替わる物の大きさと、待つ文（L-203 の K8・K9・Q-898。表⑯⑰）。
// 幅そのものは jsdom で測れないので try/l203-size.mjs が見る。ここは、そのもとになる 2 つを、頼む操作の全部で見る：
//   - 大きさを取る文の組（.steady）は、頼む前・待つ間・失敗のあとで同じ（1 つでも抜けると、その文の時だけ大きさが変わる）。
//   - 「返事を待っている間は…」などの待つ文は、見えない文で、押せないボタンに結び付いている。
setupMobileSuite()

// 今の文（見えているほう）を先頭にした、場所を取っている文の全部。
const textsOf = (el: Element) => {
  const parts = Array.from(el.children)
  const isOther = (c: Element) => c.classList.contains('steady-other')
  return [...parts.filter((c) => !isOther(c)), ...parts.filter(isOther)].map((c) => c.getAttribute('data-text') ?? c.textContent ?? '')
}
// .steady の文の組が、途中で変わらないかを見張る。返すのは、替わった文と、組が変わった所。
function watchSteady() {
  const sets = new Map<Element, { all: string; now: string }>()
  const changed: string[] = []
  const broken: string[] = []
  const look = () => {
    for (const el of document.querySelectorAll('.steady')) {
      const texts = textsOf(el)
      const [all, now] = [[...new Set(texts)].sort().join('／'), texts[0] as string]
      const before = sets.get(el)
      if (before !== undefined && before.all !== all) broken.push(`${before.all} → ${all}`)
      if (before !== undefined && before.now !== now) changed.push(`${before.now}→${now}`)
      sets.set(el, { all, now })
    }
  }
  const observer = new MutationObserver(look)
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
  look()
  return { changed, broken, stop: () => { look(); observer.disconnect() } }
}
const WAIT = /返事を待って|読み込んでいる間は|保存している間は/
const waitTexts = () => Array.from(document.querySelectorAll('body *')).filter((e) => e.children.length === 0 && WAIT.test(e.textContent ?? ''))

// 待つ間に替わる文。null は、文の替わる物がない操作（リアクションは押した絵文字が薄くなるだけ。「抜ける」は段 10、編集の欄は段 19 で直す）。
const CHANGES: Record<string, string | null> = {
  チャンネルから抜ける: null,
  メッセージの編集: '保存中…',
  'リアクション（付ける）': null,
  'リアクション（外す）': null,
  メッセージの削除: '削除しています…',
  チャンネルに入る: '参加しています…',
  チャンネルに招待: '招待しています…',
  'DM を始める': '開いています…',
  チャンネルを作る: '作っています…',
  チャンネルの削除: '削除しています…',
  招待リンクを作る: '作っています…',
  招待リンクを無効にする: '無効にしています…',
  退出させる: '退出させています…',
  オーナーを譲る: '譲っています…',
  ワークスペースをやめる: 'やめています…',
  ワークスペースを作る: '作っています…',
  招待から参加: '参加しています…',
  プロフィールの保存: '保存しています…',
  ログアウト: 'ログアウトしています…',
  ログイン: 'ログインしています…',
  登録: '登録しています…',
}
// 待つ間に、見えない文で理由を伝える操作。
const SAYS = ['DM を始める', '退出させる', 'オーナーを譲る', 'ワークスペースをやめる']
describe('待つ間に文が替わる物', () => {
  for (const op of OPS)
    it(op.name, async () => {
      const r = await op.make()
      if (!['ログイン', '登録'].includes(op.name)) await connect()
      const watch = watchSteady()
      await r.start()
      await waitFor(() => expect(r.s.count(r.key)).toBeGreaterThan(0))
      await settleFor(20)
      const waits = waitTexts()
      for (const el of waits) {
        expect(el.closest('.visually-hidden'), `見えている待つ文：${el.textContent}`).not.toBeNull()
        const box = el.closest('[id]')
        if (el.closest('[role="status"]') === null) expect(document.querySelector(`[aria-describedby~="${box?.id}"]`), `結び付いていない：${el.textContent}`).not.toBeNull()
      }
      await act(async () => { r.p.resolve(failWith(REASON_A)) })
      await settleFor(60)
      watch.stop()
      const to = CHANGES[op.name]
      expect(watch.changed.map((c) => c.split('→')[1]).filter((c) => c?.endsWith('…'))).toEqual(to === null ? [] : [to])
      if (SAYS.includes(op.name)) expect(waits.map((e) => e.textContent)).toEqual(['返事を待っている間は、ほかの操作はできません。'])
      expect(watch.broken).toEqual([])
      expect(screen.queryAllByText(WAIT).filter((e) => e.closest('.visually-hidden') === null)).toEqual([])
    }, 20000)
  it('操作は全部この表にある（増えたら、替わる文を書き足す）', () => expect(Object.keys(CHANGES).sort()).toEqual(OPS.map((o) => o.name).sort()))
})
