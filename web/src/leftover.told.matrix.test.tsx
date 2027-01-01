// L-11 の段 8「窓の答え」のうち、「添付していません」の置き場（決まり R22・部品 P18）の 12 マス。1 マス 1 本。名前の終わりの「/P18/…」が表のマス。
// 「×」は起きないマス（「該当なし」）。そのあとは、段 5 の時系列（T29・T30・T32・T33。マスの数には入れない）。
// 決まり：知らせは人ごとにタブで覚え、その人の画面の共通の枠に「閉じる」まで出す。1 件に覚えの鍵 1 つ。
import { act } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FakeXHR } from './test/attachWorld.tsx'
import { until } from './test/heldClock.ts'
import { returnToTab } from './test/helpers.tsx'
import { down, later, lineBack, type X } from './test/goneWorld.ts'
import { backToTab, kickHere, reloadHere } from './test/leftoverRead.tsx'
import {
  countLogout,
  editBox,
  expire,
  goTo,
  installLeftoverHooks,
  loginAgain,
  loginOther,
  loginScreen,
  recheck,
} from './test/leftoverWorld.tsx'
import {
  answerSave,
  cancelEdit,
  closeTold,
  editAgain,
  editWindow,
  edited,
  expectTold,
  frameEl,
  holdSave,
  logoutHere,
  moveAway,
  moveBack,
  pick,
  pressSave,
  reopenWindow,
  submitLogin,
  toldKeys,
  toldRows,
  toldStored,
} from './test/leftoverTold.tsx'

installLeftoverHooks()

const LATE = 'late.png'
const NEXT = 'next.png'

// 編集を始めて窓を開き、キャンセルしてから選ぶ（入れずに知らせる）。
async function told(name = LATE) {
  const w = await editWindow()
  await cancelEdit()
  await pick(w.input, name)
  return w
}
// もう 1 件。
async function toldMore(name = NEXT) {
  await editAgain()
  const input = await reopenWindow()
  await cancelEdit()
  await pick(input, name)
}

// 出ている編集の欄から、もう 1 件。
async function toldNext() {
  const input = await reopenWindow()
  await cancelEdit()
  await pick(input, NEXT)
}

describe('P18 「添付していません」の置き場（R22）', () => {
  it('「閉じる」を 2 回押しても、その 1 件だけが消え、次の知らせに当たらない /P18/二重押し', async () => {
    await told()
    await toldMore()
    expectTold([LATE], [NEXT])
    const close = toldRows()[0]?.querySelector('button') as HTMLElement
    act(() => close.click())
    act(() => close.click())
    await later(600)
    expectTold([NEXT])
    expect(toldKeys()).toHaveLength(1)
  })

  it('知らせはタブの覚えにだけ置き、ブラウザ全体には置かない（別タブには出ない） /P18/ほかのタブ', async () => {
    await told()
    expect(toldKeys()).toHaveLength(1)
    expect(toldStored()).toContain(LATE)
    expect(Object.keys(localStorage).filter((k) => k.includes('attach-told'))).toEqual([])
  })

  it('ほかの人がそのメッセージを消しても、知らせは変わらない /P18/同時 ×', async () => {
    const { x } = await told()
    x.w.deleteExt(5)
    lineBack()
    await later(600)
    expectTold([LATE])
    expect(toldKeys()).toHaveLength(1)
  })

  it('サーバーには何も送らず、つなぎ直しても送り直す物がない /P18/通信のやり直し ×', async () => {
    const w = await editWindow()
    await cancelEdit()
    w.x.mark()
    await pick(w.input, LATE)
    lineBack()
    await backToTab()
    expect(w.x.count(/^(POST|PUT|PATCH) .*attachment/)).toBe(0)
    expect(FakeXHR.instances).toHaveLength(0)
    expectTold([LATE])
  })

  it('時間がたっても、そのまま出ている /P18/定期的な処理 ×', async () => {
    await told()
    await later(60_000)
    expectTold([LATE])
  })

  it('片づけ・作り直しが終わったあとに窓の答えが着いても、今の画面に出る /P18/遅れ', async () => {
    const { input } = await editWindow()
    countLogout()
    await returnToTab()
    await later(900)
    await pick(input, LATE)
    expectTold([LATE])
  })

  it('覚えに書けなくても、ページの中の控えで出る /P18/失敗', async () => {
    const { input } = await editWindow()
    await cancelEdit()
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('raisechat:attach-told:')) {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
      real.call(this, k, v)
    })
    try {
      await pick(input, LATE)
      expect(toldKeys()).toEqual([])
      expectTold([LATE])
      await moveAway()
      expectTold([LATE])
    } finally {
      spy.mockRestore()
    }
  })

  it('知らせたあと、保存できても残る /P18/途中で状態が変わる', async () => {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    await pressSave()
    await pick(input, LATE)
    expectTold([LATE])
    await answerSave(h)
    await until(() => expect(editBox()).toBeNull())
    expectTold([LATE])
  })

  it('移っても自分の画面ならどこでも出て、ログインの画面・別の人の画面には出ない /P18/途中で離れる', async () => {
    const { x } = await told()
    await moveAway()
    expectTold([LATE])
    await goTo('/me')
    await later(600)
    expectTold([LATE])
    await expire(x)
    expect(document.body.textContent).not.toContain(LATE)
    await submitLogin('jiro')
    await until(() => expect(loginScreen()).toBeNull())
    await later(600)
    expect(toldRows()).toEqual([])
    expect(document.body.textContent).not.toContain(LATE)
  })

  it('選んだ物が 0 個なら出さず、何個でも 1 件、2 回起きたら 2 件 /P18/境目', async () => {
    const { input } = await editWindow()
    await cancelEdit()
    await pick(input)
    expect(toldRows()).toEqual([])
    await editAgain()
    const second = await reopenWindow()
    await cancelEdit()
    await pick(second, 'a.png', 'b.png', 'c.png')
    expectTold(['a.png', 'b.png', 'c.png'])
    expect(toldKeys()).toHaveLength(1)
    await toldMore('d.png')
    expectTold(['a.png', 'b.png', 'c.png'], ['d.png'])
    expect(toldKeys()).toHaveLength(2)
  })

  it('読み込み直しても閉じるまで出て、閉じた物は戻らない /P18/読み込み直し', async () => {
    await told()
    await toldMore()
    await closeTold(0)
    await reloadHere()
    expectTold([NEXT])
  })

  it('別タブのログアウトではその前の知らせだけが消え、自分のログアウトでは全部消える /P18/ログイン切れ', async () => {
    await told()
    countLogout()
    await returnToTab()
    await later(900)
    expect(toldKeys()).toEqual([])
    expect(toldRows()).toEqual([])
    await toldMore()
    expectTold([NEXT])
    await logoutHere()
    expect(toldKeys()).toEqual([])
    await loginAgain()
    expect(toldRows()).toEqual([])
    expect(document.body.textContent).not.toContain(NEXT)
  })
})

describe('段 5 の時系列（マスの数に入れない）', () => {
  it('作り直しの読み込み中に選んだ物は、画面が出た時に出る /T29', async () => {
    const { x, input } = await editWindow()
    countLogout()
    const done = await recheck(x)
    await pick(input, LATE)
    await done()
    await later(900)
    expectTold([LATE])
    expect(edited()).toEqual([])
    expect(FakeXHR.instances).toHaveLength(0)
  })

  // 保存の返事が 401（ログインが切れた）。
  async function toldThenCut() {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    await pressSave()
    await pick(input, LATE)
    expectTold([LATE])
    x.w.me = null
    await answerSave(h, () => new Response(JSON.stringify({ code: 'unauthenticated', message: 'ログインしてください' }), { status: 401, headers: { 'Content-Type': 'application/json' } }))
    await until(() => expect(loginScreen()).not.toBeNull())
    expect(document.body.textContent).not.toContain(LATE)
    return x
  }

  it('知らせたあとログインが切れ、同じ人が入り直すとまた出て、編集の文も残る /T30', async () => {
    await toldThenCut()
    await loginAgain()
    await later(600)
    expectTold([LATE])
    await until(() => expect(editBox()).not.toBeNull())
  })

  it('知らせたあとログインが切れ、別の人が入ると出ない /T30（別の人）', async () => {
    await toldThenCut()
    await loginOther()
    await later(600)
    expect(toldRows()).toEqual([])
    expect(document.body.textContent).not.toContain(LATE)
  })

  async function kicked(x: X) {
    await kickHere(x)
    await later(600)
  }

  it('外されたあとに選ぶ：退出の知らせだけで、「添付していません」の覚えは書かない /T32（①）', async () => {
    const { x, input } = await editWindow()
    await kicked(x)
    await pick(input, LATE)
    expect(toldKeys()).toEqual([])
    expectTold([LATE])
    expect(frameEl()?.textContent).toContain('退出になったため')
  })

  it('知らせたあと保存が失敗：保存の失敗と並び、同じ物は 2 つ出ない /T32（③のあとに保存の失敗）', async () => {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    await pressSave()
    await pick(input, LATE)
    await moveAway()
    await answerSave(h, down)
    const frame = frameEl()?.textContent ?? ''
    expect(frame).toContain('のメッセージを編集できませんでした。')
    expect(frame.split(LATE)).toHaveLength(2)
    expect(toldKeys()).toHaveLength(1)
  })

  // 枠の中の位置は jsdom にないので、行の位置（offsetTop）と枠の高さ（scrollHeight）だけを決めておく。
  it('「添付していません」の上に失敗が足されたら、いちばん下ではなく、その失敗まで枠を動かす。次の知らせは下まで /段 6 の 28', async () => {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    await pressSave()
    await pick(input, LATE)
    await moveAway()
    const frame = frameEl() as HTMLElement
    const tops: number[] = []
    Object.defineProperty(frame, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(frame, 'scrollTop', { configurable: true, get: () => tops.at(-1) ?? 0, set: (v: number) => { tops.push(v) } })
    await answerSave(h, down)
    expect(frame.textContent?.indexOf('編集できませんでした')).toBeLessThan(frame.textContent?.indexOf(LATE) as number)
    expect(tops).toEqual([0])
    await moveBack()
    await toldNext()
    expect(tops).toEqual([0, 1000])
    expect(document.activeElement?.closest('.away-notices') ?? null).toBeNull()
  })

  it('知らせたあと外された：先の 1 件だけで、退出の知らせは足さない /T32（③のあとに退出）', async () => {
    const { x, input } = await editWindow()
    holdSave(x)
    await pressSave()
    await pick(input, LATE)
    await kicked(x)
    expect(toldKeys()).toHaveLength(1)
    expect((frameEl()?.textContent ?? '').split(LATE)).toHaveLength(2)
    expect(frameEl()?.textContent).not.toContain('退出になったため')
  })

  it('閉じる→一時保存から戻る・読み込み直す・入り直すでは戻らず、次の知らせは新しい番号で 1 件 /T33', async () => {
    const { x } = await told()
    const first = toldKeys()
    expect(first).toHaveLength(1)
    await closeTold()
    expect(toldKeys()).toEqual([])
    act(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    await later(300)
    expect(toldRows()).toEqual([])
    await toldMore()
    expectTold([NEXT])
    expect(toldKeys()).not.toEqual(first)
    await closeTold()
    await reloadHere()
    expect(toldRows()).toEqual([])
    await expire(x)
    await loginAgain()
    await later(600)
    expect(toldRows()).toEqual([])
  })
})
