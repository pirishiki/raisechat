import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  N, O, OUT, X, badName, closeFrame, endLateSave, enter, failed500, flush, goTo, goButton, json, leave, look, nameBox, open, pass, pickButton, pickDone, picture, press,
  pressLogout, pressSave, reread, saveButton, section, startLateSave, startPick, stayButton, type, wholeFrame, withAvatar, type World,
} from './test/lateSaveWorld.tsx'
import { currentLocation as currentPath } from './test/helpers.tsx'
import { imageFile, chooseFile, AV, SV } from './test/profileWorld.tsx'

// プロフィールの画面（S-08）× 出来事：結果の文は、どれも上の知らせの枠に出て、画面の中には何も足さない
// （L-203 の段 16。Q-1036・Q-1037・Q-1083・Q-1084・Q-983。画面設計書の S-08）。
// テストの名前の終わり（/⑫…）が、L-203 の表⑫のマスの名前。前からのテストで見ている「読んだ」マスは、ここでは見ない。

beforeEach(startLateSave)
afterEach(endLateSave)

const LATE = { name: 'ほかのタブの名前', status: 'ほかのタブの文' }

// まとまりの中の部品の並び。読み上げだけの文と、大きさを取るだけの見えない文は数えない。同じなら、押す物の位置を変える物は足されていない。
const shape = () => [...section().querySelectorAll('*')].filter((e) => e.closest('.visually-hidden, .steady-other') === null).map((e) => e.tagName + '.' + (e.getAttribute('class') ?? ''))
// ほかのタブで、ステータスだけが変わった知らせが来た。
const elsewhere = async (o: World) => { o.s.changeExt(1, { status_text: LATE.status }); await reread() }
const statusValue = () => (within(section()).getByPlaceholderText('例：会議中') as HTMLInputElement).value
const again = () => within(section()).queryByRole('button', { name: 'もう一度' })
// 送れない形（GIF）を選ぶ：「もう一度」のない失敗。
const pickBad = async () => { act(() => chooseFile(imageFile('a.gif', 'image/gif'))); await flush() }
// 送りが失敗した：「もう一度」のある失敗。
const pickFail = async (o: World) => {
  const x = await startPick(o)
  act(() => o.s.failUpload(x, 500, 'internal', 'x'))
  await flush()
}
const unknownAnswer = (o: World) => json(200, { answer: 'unknown', profile: o.s.profileOf(1) })

describe('表⑫ 画像', () => {
  it('送りの失敗は枠に出て、画面に足すのは「もう一度」だけ /⑫アップロード中/失敗', async () => {
    const o = await open()
    const before = shape()
    await pickFail(o)
    expect(wholeFrame()).toEqual([AV(X.UP_SERVER)])
    expect(again()).not.toBeNull()
    // 「もう一度」は「画像を選ぶ」の並びの中に足す（下の欄の位置は、本物の画面の台本 try/l203-profile.mjs で見る）。
    expect(again()?.parentElement).toBe(pickButton().parentElement)
    // 「もう一度」は、前から取ってあった場所に出る（部品の数は同じ）。
    expect(shape()).toHaveLength(before.length)
  })
  it('送っている間にほかのタブで変わる：欄は新しくなり、送りは続いて、終われば見本になる /⑫アップロード中/ほかのタブで変わる', async () => {
    const o = await open()
    const idle = shape()
    const x = await startPick(o)
    // 「アップロードしています…」は案内と同じ場所で替わり、行を足さない（増えるのは、見本の上の進みの棒だけ）。
    expect(shape().filter((e) => e.startsWith('P.'))).toEqual(idle.filter((e) => e.startsWith('P.')))
    await elsewhere(o)
    expect(statusValue()).toBe(LATE.status)
    const id = o.s.finishUpload(x)
    await flush()
    expect(picture()).toBe(id)
  })
  it.each([
    ['もう一度あり', pickFail, X.UP_SERVER, true],
    ['もう一度なし', async () => pickBad(), X.UNSUPPORTED, false],
  ] as const)('画像の失敗（%s）：保存の結果と、ほかのタブの変更で消えない', async (name, fail, text, retry) => {
    const o = await open({ me: withAvatar() })
    await fail(o)
    expect([wholeFrame(), again() !== null]).toEqual([[AV(text)], retry])
    // ほかのタブで変わる
    await elsewhere(o)
    expect([name, statusValue(), wholeFrame(), again() !== null]).toEqual([name, LATE.status, [AV(text)], retry])
    // 保存が失敗する：並ぶ
    await type(N)
    await pressSave()
    await o.reply('save', badName())
    expect(wholeFrame().toSorted()).toEqual([AV(text), SV(X.NAME_LONG)].toSorted())
    // 返事が分からない：待つ文も並ぶ
    await pressSave()
    await o.reply('save', 'lost')
    await o.reply('settle', 'lost')
    expect(wholeFrame().toSorted()).toEqual([AV(text), X.CHECKING].toSorted())
    expect(again() !== null).toBe(retry)
  })
})

describe('表⑫ 保存中', () => {
  it('成功：「保存しました。」は枠だけ。画面の部品は増えも減りもしない /⑫保存中/成功 残111', async () => {
    const o = await open()
    const idle = shape()
    await type(N)
    expect(shape()).toEqual(idle)
    await pressSave()
    expect(shape()).toEqual(idle)
    await o.reply('save', 'real')
    expect(wholeFrame()).toEqual([X.SAVED])
    expect(shape()).toEqual(idle)
  })
  it('失敗：枠に出る。欄を元に戻すと「もう一度押して」が消え、また直すと戻る。閉じた文は戻さない /⑫保存中/失敗 残13', async () => {
    const o = await open()
    const idle = shape()
    await type(N)
    await pressSave()
    await o.reply('save', 'lost')
    await o.reply('settle', 'real')
    expect(wholeFrame()).toEqual([X.SAVE_NETWORK])
    expect(shape()).toEqual(idle)
    await type(O)
    expect(wholeFrame()).toEqual([X.SHORT_NETWORK])
    await type('また直した')
    expect(wholeFrame()).toEqual([X.SAVE_NETWORK])
    await pass(600)
    await closeFrame()
    expect(wholeFrame()).toEqual([])
    await type(O)
    await type('もう一度直した')
    expect(wholeFrame()).toEqual([])
  })
  it('失敗したまま離れる：「もう一度押して」とは言わない（変えた欄は捨てた） /⑫保存中/失敗→移る 残13', async () => {
    const o = await open()
    await type(N)
    await pressSave()
    await o.reply('save', 'lost')
    await o.reply('settle', 'real')
    await leave()
    expect(wholeFrame()).toEqual([X.SHORT_NETWORK])
  })
  it('分からない：「まだ確かめられません」は枠だけ /⑫保存中/分からない', async () => {
    const o = await open()
    const idle = shape()
    await enter('P3', o)
    expect(wholeFrame()).toEqual([X.CHECKING])
    expect(shape()).toEqual(idle)
  })
  it('待つ間に選べた画像は受け取り、そのあとの保存の失敗は枠に出て、画面は移らない /⑫保存中/画像 Q-1083', async () => {
    const o = await open()
    // 選ぶ窓は、保存の前から開いていた。
    await type(N)
    await pressSave()
    const id = await pickDone(o)
    await o.reply('save', failed500())
    await o.reply('settle', 'real')
    expect([currentPath(), picture(), look().文, wholeFrame()]).toEqual(['/me', id, [X.PICKED], [X.SAVE_SERVER]])
  })
  it('待つ間に選んだ画像の送りの失敗・断りも、移らずに枠へ出す /⑫保存中/画像の失敗 Q-983', async () => {
    const o = await open()
    await type(N)
    await pressSave()
    await pickFail(o)
    await pickBad()
    expect([currentPath(), wholeFrame().toSorted()]).toEqual(['/me', [AV(X.UP_SERVER), AV(X.UNSUPPORTED)].toSorted()])
  })
  it('待つ間にほかのタブで変わる：打っていない欄だけ新しくなり、返事の結果はそのまま出る /⑫保存中/ほかのタブで変わる Q-1084', async () => {
    const o = await open()
    await type(N)
    await pressSave()
    await elsewhere(o)
    expect([nameBox().value, statusValue()]).toEqual([N, LATE.status])
    await o.reply('save', badName())
    expect(wholeFrame()).toEqual([SV(X.NAME_LONG)])
  })
})

describe('表⑫ 確かめ中', () => {
  it('保存できていた：待つ文が「保存しました。」に差しかわる（2 つ並ばない） /⑫確かめ中/成功', async () => {
    const o = await open()
    await enter('P4', o, { applied: true })
    expect(wholeFrame()).toEqual([X.CHECKING])
    await o.reply('settle', 'real')
    expect(wholeFrame()).toEqual([X.SAVED])
  })
  it('入っていなかった：失敗の文に差しかわる /⑫確かめ中/失敗', async () => {
    const o = await open()
    await enter('P4', o)
    await o.reply('settle', 'real')
    expect(wholeFrame()).toEqual([X.SAVE_NETWORK])
  })
  it('聞いても分からなかった：「保存できたか分かりません」に差しかわる /⑫確かめ中/分かりません', async () => {
    const o = await open()
    await enter('P4', o)
    await o.reply('settle', unknownAnswer(o))
    expect(wholeFrame()).toEqual([X.UNKNOWN])
  })
  it('また届かない：同じ文が 1 つのまま（読み上げ直さない） /⑫確かめ中/分からない', async () => {
    const o = await open()
    await enter('P3', o)
    const item = screen.getByText(X.CHECKING)
    await pass(2_000)
    await flush()
    await o.reply('settle', 'lost')
    expect(wholeFrame()).toEqual([X.CHECKING])
    expect(screen.getByText(X.CHECKING)).toBe(item)
  })
  it('ほかのタブで変わる：欄は新しくなり、待つ文と確かめは続く /⑫確かめ中/ほかのタブで変わる', async () => {
    const o = await open()
    await enter('P3', o)
    await elsewhere(o)
    expect([statusValue(), wholeFrame(), look().押せる]).toEqual([LATE.status, [X.CHECKING], false])
    await pass(2_000)
    await flush()
    expect(o.settles).toHaveLength(1)
  })
  it.each([['画面にいる', false], ['移ったあと', true]] as const)('待つ文を閉じても、確かめは続き、答えが出たらまた知らせる（%s） /⑫確かめ中/閉じる', async (_n, away) => {
    const o = await open()
    await enter('P3', o, { applied: true })
    if (away) await leave()
    await pass(600)
    await closeFrame()
    expect(wholeFrame()).toEqual([])
    await pass(2_000)
    await flush()
    await o.reply('settle', 'real')
    expect(wholeFrame()).toEqual([away ? X.F_SAVED : X.SAVED])
  })
})

describe('表⑫ 保存した・分からない', () => {
  const savedNow = async () => {
    const o = await open()
    await type(N)
    await pressSave()
    await o.reply('save', 'real')
    expect(wholeFrame()).toEqual([X.SAVED])
    return o
  }
  it('欄を直すと「保存しました。」が消える /⑫保存した/直す', async () => {
    await savedNow()
    await type('また直した')
    expect(wholeFrame()).toEqual([])
  })
  it('画像を選んでも「保存しました。」が消える /⑫保存した/画像', async () => {
    const o = await savedNow()
    await pickDone(o)
    expect(wholeFrame()).toEqual([])
  })
  it('読み込み直すと消える /⑫保存した/読み込み直し', async () => {
    const o = await savedNow()
    await o.leavePage()
    await o.show()
    expect(wholeFrame()).toEqual([])
  })
  it('ほかのタブでプロフィールが変わると「保存しました。」が消える /⑫保存した/ほかのタブで変わる 残42 Q-1084', async () => {
    const o = await savedNow()
    await elsewhere(o)
    expect([statusValue(), wholeFrame()]).toEqual([LATE.status, []])
  })
  it('自分の保存の知らせ（中身は同じ）では消えない', async () => {
    await savedNow()
    await reread()
    expect(wholeFrame()).toEqual([X.SAVED])
  })
  it.each([['成功', true], ['失敗', false]] as const)('「分かりません」のあと、押し直して%s：文が差しかわる /⑫分からない/成功・失敗', async (_n, good) => {
    const o = await open()
    await enter('P2', o)
    await o.reply('settle', unknownAnswer(o))
    expect(wholeFrame()).toEqual([X.UNKNOWN])
    await type('押し直す')
    await pressSave()
    expect(wholeFrame()).toEqual([])
    await o.reply('save', good ? 'real' : badName())
    expect(wholeFrame()).toEqual([good ? X.SAVED : SV(X.NAME_LONG)])
  })
  it('「分かりません」の間にほかのタブで変わる：欄は新しくなり、文は残る /⑫分からない/ほかのタブで変わる', async () => {
    const o = await open()
    await enter('P2', o)
    await o.reply('settle', unknownAnswer(o))
    await elsewhere(o)
    expect([statusValue(), wholeFrame()]).toEqual([LATE.status, [X.UNKNOWN]])
  })
})

describe('表⑫ ログアウト中', () => {
  it('「保存する」は押せない。理由は読み上げだけで、画面には出さない /⑫ログアウト中/保存・もう一度押し', async () => {
    const o = await open()
    await type(N)
    const before = shape()
    await pressLogout(o)
    expect([look().押せる, look().理由]).toEqual([false, X.WAIT_LOGOUT])
    await pressSave()
    await pressSave()
    expect(o.saveCount()).toBe(0)
    const id = saveButton().getAttribute('aria-describedby') as string
    expect(document.getElementById(id)?.closest('.visually-hidden')).not.toBeNull()
    expect(shape()).toEqual(before)
  })
  it.each([
    ['成功', (o: World) => o.reply('save', 'real'), [X.SAVED]],
    ['失敗', (o: World) => o.reply('save', badName()), [SV(X.NAME_LONG)]],
    ['分からない', async (o: World) => o.reply('save', 'lost'), [X.SAVED]],
  ] as const)('保存の返事（%s）が、ログアウトの返事を待つ間に来る：ログアウトが失敗したら、枠に出る /⑫ログアウト中/結果', async (name, answer, want) => {
    const o = await open()
    await type(N)
    await pressSave()
    if (name === '分からない') o.s.applySave((o.saves[0] as { body: Record<string, unknown> }).body)
    const out = await pressLogout(o)
    await answer(o)
    await out.fail()
    if (name === '分からない') await o.reply('settle', 'real')
    expect(wholeFrame().filter((t) => t.startsWith('プロフィールを'))).toEqual(want)
  })
  it('ほかのタブで変わる：欄は新しくなる /⑫ログアウト中/ほかのタブで変わる', async () => {
    const o = await open()
    const out = await pressLogout(o)
    await elsewhere(o)
    await out.fail()
    expect(statusValue()).toBe(LATE.status)
  })
})

describe('表⑫ 欄の断り・移る確かめ', () => {
  const refused = async () => {
    const o = await open()
    await type(N)
    await pressSave()
    await o.reply('save', badName())
    expect(wholeFrame()).toEqual([SV(X.NAME_LONG)])
    return o
  }
  it('返事で出た断りは枠だけ。出て 0.5 秒より前の字では消えず、後の字で消える /⑫欄の断り/失敗 Q-1073', async () => {
    await refused()
    await type('すぐ')
    expect(wholeFrame()).toEqual([SV(X.NAME_LONG)])
    // 0.5 秒は本物の時計（performance.now）で数えるので、時計の答えの方を進める。
    const later = performance.now() + 600
    vi.spyOn(performance, 'now').mockImplementation(() => later)
    await type('あと')
    expect(wholeFrame()).toEqual([])
  })
  it('ほかのタブの入れ替わりは「打った」に数えない：断りは残る /⑫欄の断り/ほかのタブで変わる Q-1084', async () => {
    const o = await refused()
    const later = performance.now() + 600
    vi.spyOn(performance, 'now').mockImplementation(() => later)
    await elsewhere(o)
    expect([statusValue(), wholeFrame()]).toEqual([LATE.status, [SV(X.NAME_LONG)]])
  })
  it('断りのあとの保存が届かない：断りは消え、待つ文になる /⑫欄の断り/分からない', async () => {
    const o = await refused()
    await pressSave()
    await o.reply('save', 'lost')
    await o.reply('settle', 'lost')
    expect(wholeFrame()).toEqual([X.CHECKING])
  })
  it('「移る」の確かめの間に保存が失敗する：確かめは残り、失敗は枠に出る /⑫移る確かめ/失敗', async () => {
    const o = await open()
    await type(N)
    await goTo(OUT)
    expect(goButton()).not.toBeNull()
    await pressSave()
    await o.reply('save', badName())
    expect([currentPath(), stayButton() !== null, wholeFrame()]).toEqual(['/me', true, [SV(X.NAME_LONG)]])
  })
  it('「移る」の確かめの間に保存が分からなくなる：文が「確かめている途中」に替わり、待つ文は枠に出る /⑫移る確かめ/分からない', async () => {
    const o = await open()
    await type(N)
    await goTo(OUT)
    await pressSave()
    await o.reply('save', 'lost')
    await o.reply('settle', 'lost')
    expect([currentPath(), screen.queryByText(X.LEAVE_CHECKING) !== null, wholeFrame()]).toEqual(['/me', true, [X.CHECKING]])
    await press(stayButton())
    expect(nameBox().value).toBe(N)
  })
  it('失敗の文が出ていても、画面の中に赤い文はない', async () => {
    await refused()
    expect([...section().querySelectorAll('[role=alert], .alert-box')].filter((e) => e.textContent !== '')).toEqual([])
    fireEvent.click(saveButton())
  })
})
