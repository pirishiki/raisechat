// L-203 の表⑩（入力欄と下の欄。Q-1046・1047・1067・1085）。名前は [⑩状態 列]。1 マス 1 本。
// 入力欄の欄は下から積む（.composer は会話の列の一番下）。だから、返事や進み具合で出入りする物が、ボタンの列（.composer-row）より
// 前（上）にあれば、「送信」は動かない。ここでは並びの順を見る。本物の px は try/l203-composer.mjs。
// ここに書かないマスと理由：
//   - 「枠が出る」「大きさ」の列、「高さが足りない」の行：jsdom は大きさを測れない（try/l203-composer.mjs）。
//   - @channel の確かめ：mentions の各テスト。「参加する」の欄：framePlace.matrix（チャンネルに入る）。相手がいない欄：useFieldRefusals・outbox の各テスト。
//   - 薄いメッセージの行そのもの（背が伸びるのは今のまま。Q-1052）：typedWhileSending.matrix。
//   - 各行の「×」のマス：見本なしの 出る・消える（出る物がない）、送れなかったの 成功・失敗（片づくまで次を送れない）、
//     ログアウト中の 成功・失敗（画面が替わる。失敗は「消える」で見る）、使えない文字・断りの 成功・失敗（送っていない）。
import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { FakeXHR } from '../test/attachWorld.tsx'
import { breakStorage } from '../test/fullStorage.ts'
import { NAME, POST, click, down, go, later, release, start, type, type X } from '../test/goneWorld.ts'
import { until } from '../test/heldClock.ts'
import {
  addFailed,
  addRefused,
  answerPicker,
  composer,
  failUpload,
  finishUpload,
  installLeftoverHooks,
  openPicker,
  reload,
  world,
  xhr,
} from '../test/leftoverWorld.tsx'
import { NEXT, SENT, answers, field, sendBtn, sending, sent, thin, thinButton, thinReasons } from '../test/thinWorld.ts'

installLeftoverHooks()
// 上げている途中のまま次のテストへ行くと、同時に上げている数が合わなくなる（片づけで数を 0 に戻したあとに、止めた分が引かれる）。全部終わらせておく。
afterEach(async () => {
  for (let i = 0; i < FakeXHR.instances.length; i++) {
    if (!xhr(i).done) {
      await failUpload(i)
    }
  }
})

const LEFT = '送れなかったメッセージがあります。片づけると、次のメッセージを送れます。'
const OUT = 'ログアウトしています。この間は、メッセージを送れません。'
const LOSSY = /このブラウザでは、書きかけを覚えておけません/
const WAIT = 'アップロードが終わると送信できます。'
const TOO_LONG = 'メッセージは 4,000 文字までにしてください'

const MANY = Array.from({ length: 9 }, (_, i) => `m${i}.png`)

const row = () => composer().querySelector('.composer-row') as HTMLElement
const tray = () => composer().querySelector<HTMLElement>('.attach-tray')
const band = () => composer().querySelector<HTMLElement>('.attach-tray .attach-band')
const ahead = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
// ボタンの列より後ろ（下）に置いてよいのは、押した瞬間の断り・戻した文の理由（Q-1051・1085）と、見えない文だけ。
function inOrder() {
  const kids = [...composer().children]
  const after = kids.slice(kids.indexOf(row()) + 1).filter((el) => !el.matches('.field-error, .visually-hidden'))
  expect(after.map((el) => el.className)).toEqual([])
  // 案内は、見本の並びより上（案内が出ても、見本の「×」が動かない）。
  const shown = tray()
  if (shown !== null) {
    for (const note of composer().querySelectorAll('.composer-notes > *')) {
      expect(ahead(note, shown)).toBe(true)
    }
  }
}
const noteTexts = () => [...composer().querySelectorAll('.composer-notes [role="status"]')].map((p) => p.textContent?.trim())
const posts = (x: X) => x.count(POST)

// 見本を 1 つ足して、上げている途中にする。
async function addUploading() {
  await answerPicker(await openPicker(composer()), NAME)
  await until(() => expect(xhr(0)).toBeTruthy())
}

type Row = {
  name: string
  // その状態にする（前の送信の返事を待っている間でも、できる操作だけ）。
  make: (x: X) => Promise<void>
  shown: () => unknown
  // 消す。
  clear: (x: X) => Promise<void>
  // 「送信」を押せるか。
  sendable: boolean
  // 会話を移って戻ったあと・読み込み直したあとに、出ているか。
  afterMove: boolean
  afterReload: boolean
}
const ROWS: Row[] = [
  {
    name: '見本・アップロード中',
    make: addUploading,
    shown: () => composer().querySelector('.attach-thumb [role="progressbar"]'),
    clear: () => finishUpload(0),
    sendable: false,
    afterMove: true,
    afterReload: false,
  },
  {
    name: '文「アップロードが終わると送信できます。」',
    make: addUploading,
    shown: () => band(),
    clear: () => finishUpload(0),
    sendable: false,
    afterMove: true,
    afterReload: false,
  },
  {
    name: '見本・待っている',
    // 同時に上げるのは 3 つまで。残りが待つ。
    make: async () => answerPicker(await openPicker(composer()), ...MANY),
    shown: () => screen.queryAllByText('待っています')[0] ?? null,
    clear: async () => { for (const [i, n] of MANY.entries()) await finishUpload(i, n) },
    sendable: false,
    afterMove: true,
    afterReload: false,
  },
  {
    name: '見本・失敗（もう一度）',
    make: () => addFailed(composer()),
    shown: () => screen.queryByRole('button', { name: 'failed.png をもう一度アップロード' }),
    clear: () => click(screen.getByRole('button', { name: 'failed.png を外す' })),
    sendable: false,
    afterMove: true,
    afterReload: false,
  },
  {
    name: '添付の断りの並び',
    make: () => addRefused(composer()),
    shown: () => composer().querySelector('.attach-reasons .attach-reason .attach-remove'),
    clear: () => click(screen.getByRole('button', { name: 'big.png を外す' })),
    sendable: true,
    afterMove: true,
    afterReload: true,
  },
]

describe.each(ROWS)('⑩$name', (r) => {
  it('[出る] ボタンの列の上に出る', async () => {
    const x = world()
    await start()
    await type(field(), NEXT)
    await r.make(x)
    expect(r.shown()).not.toBeNull()
    inOrder()
    expect(ahead(tray() as HTMLElement, row())).toBe(true)
  })
  it('[消える] 消えても、ボタンの列の下には何も増えない', async () => {
    const x = world()
    await start()
    await type(field(), NEXT)
    await r.make(x)
    await r.clear(x)
    expect(r.shown()).toBeNull()
    inOrder()
  })
  it('[送信] 押せるかどうかは、今までと同じ（2 回押しても 1 つ）', async () => {
    const x = world()
    await start()
    await type(field(), NEXT)
    await r.make(x)
    expect(sendBtn().disabled).toBe(!r.sendable)
    const h = x.hold(POST)
    await click(sendBtn())
    await click(sendBtn())
    await later(100)
    expect(h.hit).toBe(r.sendable)
    expect(posts(x)).toBe(r.sendable ? 1 : 0)
  })
  it('[成功] 前の送信の返事が成功しても、そのまま', async () => {
    const x = world()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    await r.make(x)
    await release(() => h.go())
    await later(300)
    expect(thin()).toBeNull()
    expect(r.shown()).not.toBeNull()
    inOrder()
  })
  it('[失敗] 前の送信が失敗したら、案内は見本の上に出て、見本はそのまま', async () => {
    const x = world()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    await r.make(x)
    await release(() => h.go(down))
    expect(r.shown()).not.toBeNull()
    expect(noteTexts()).toEqual([LEFT])
    inOrder()
  })
  it('[移る・直す] 移って戻る・読み込み直す、のどちらも、並びは同じ', async () => {
    const x = world()
    await start()
    await type(field(), NEXT)
    await r.make(x)
    await go(8)
    await go(7)
    await later(300)
    expect(r.shown() !== null).toBe(r.afterMove)
    inOrder()
    await reload()
    await later(300)
    expect(r.shown() !== null).toBe(r.afterReload)
    // 途中だったファイルの知らせ（「閉じる」がある）も、ボタンの列の上。
    inOrder()
  })
})

describe('⑩見本なし', () => {
  it('[送信] 本文だけ送る', async () => {
    const x = world()
    await start()
    await sending(x)
    expect(posts(x)).toBe(1)
    inOrder()
  })
  it('[成功] 欄は空のまま', async () => {
    const x = world()
    await start()
    const h = await sending(x)
    await release(() => h.go())
    expect(field().value).toBe('')
    expect(composer().querySelector('.composer-notes')?.childElementCount).toBe(0)
    inOrder()
  })
  it('[失敗] 理由は薄いメッセージの下。入力欄の下には足さない', async () => {
    const x = world()
    await start()
    await sent(x, answers.tooLong)
    expect(thinReasons()).toEqual([TOO_LONG])
    expect(composer().querySelector('.field-error')).toBeNull()
    inOrder()
  })
  it('[移る・直す] 書きかけは残る', async () => {
    world()
    await start()
    await type(field(), NEXT)
    await go(8)
    await go(7)
    expect(field().value).toBe(NEXT)
    await reload()
    expect(field().value).toBe(NEXT)
  })
})

// 添付の理由の行（Q-1099）。返事で出る物なので、見本の並びより上に出す。見本は、うまくいっても失敗しても、絵と「×」だけ。
describe('⑩添付の理由の行', () => {
  const rows = () => [...composer().querySelectorAll<HTMLElement>('.attach-reason')].map((r) => r.textContent ?? '')
  const names = () => rows().map((r) => r.slice(0, r.indexOf('：')))
  const previews = () => composer().querySelector('.attach-previews') as HTMLElement
  const pickTwo = async () => {
    await answerPicker(await openPicker(composer()), 'a.png', 'b.png', 'c.png')
    await until(() => expect(xhr(2)).toBeTruthy())
  }
  it('[出る] 名前・理由・「もう一度」が、見本の並びの上の 1 行に出る。見本は絵と「×」だけ', async () => {
    world()
    await start()
    await pickTwo()
    const before = [...previews().children]
    await failUpload(1)
    expect(names()).toEqual(['b.png'])
    expect(rows()[0]).toContain('b.png：アップロードできませんでした。少ししてから、もう一度試してください。')
    const again = screen.getByRole('button', { name: 'b.png をもう一度アップロード' })
    expect(ahead(again, previews())).toBe(true)
    expect([...previews().children], '見本の並びは同じ').toEqual(before)
    for (const li of before) {
      expect(li.querySelectorAll('button')).toHaveLength(1)
      expect(li.querySelector('.attach-error')).toBeNull()
    }
    expect(before.map((li) => li.classList.contains('attach-preview-failed'))).toEqual([false, true, false])
  })
  it('[続けて失敗・断り] 新しい行は一番上。先の行の並びは変わらない', async () => {
    world()
    await start()
    await pickTwo()
    await failUpload(2)
    await failUpload(0)
    expect(names()).toEqual(['a.png', 'c.png'])
    await addRefused(composer())
    expect(rows()).toHaveLength(3)
    expect(rows()[0]).toContain('big.png')
    expect(names().slice(1)).toEqual(['a.png', 'c.png'])
  })
  it('[もう一度] 行が消え、フォーカスはその見本の「×」へ。また失敗したら、一番上に出る', async () => {
    world()
    await start()
    await pickTwo()
    await failUpload(1)
    await failUpload(0)
    expect(names()).toEqual(['a.png', 'b.png'])
    await click(screen.getByRole('button', { name: 'b.png をもう一度アップロード' }))
    expect(names()).toEqual(['a.png'])
    expect(screen.getByRole('button', { name: 'b.png を外す' })).toHaveFocus()
    await until(() => expect(xhr(3)).toBeTruthy())
    await failUpload(3)
    expect(names()).toEqual(['b.png', 'a.png'])
    expect(screen.getByRole('button', { name: 'b.png を外す' })).toHaveFocus()
  })
  it('[外す] 見本の「×」で、行も消える', async () => {
    world()
    await start()
    await pickTwo()
    await failUpload(1)
    await click(screen.getByRole('button', { name: 'b.png を外す' }))
    expect(rows()).toEqual([])
    expect(previews().children).toHaveLength(2)
  })
  it('[移る] 戻っても、行は見本の上', async () => {
    world()
    await start()
    await pickTwo()
    await failUpload(0)
    await failUpload(1)
    await go(8)
    await go(7)
    await later(300)
    // 開いた時にもうあった行どうしは、見本の順。
    expect(names()).toEqual(['a.png', 'b.png'])
    expect(ahead(composer().querySelector('.attach-reason') as HTMLElement, previews())).toBe(true)
  })
  it('[途中だったファイルの知らせと重なる] 行は、知らせより上（返事で、知らせの「閉じる」を動かさない）', async () => {
    world()
    await start()
    await type(field(), NEXT)
    await addUploading()
    await reload()
    await later(300)
    const note = composer().querySelector('.attach-interrupted') as HTMLElement
    expect(note).not.toBeNull()
    await addRefused(composer())
    expect(ahead(composer().querySelector('.attach-reason') as HTMLElement, composer().querySelector('.attach-interrupted') as HTMLElement)).toBe(true)
  })
})

describe('⑩見本・使えない', () => {
  // 添付つきで送って「使えなくなった」と断られ、「入力欄に戻す」を押した形。
  const make = async (x: X) => {
    await type(field(), SENT)
    await addUploading()
    await finishUpload(0)
    await sent(x, answers.unavailable)
    await click(thinButton('入力欄に戻す'))
  }
  const shown = () => composer().querySelector('.attach-preview-unavailable')
  it('[出る] 見本はボタンの列の上、戻した文の理由は欄の下', async () => {
    const x = world()
    await start()
    await make(x)
    expect(shown()).not.toBeNull()
    expect(composer().querySelector('.composer-row ~ .field-error')).not.toBeNull()
    inOrder()
  })
  it('[消える] 「×」で外すと、理由も消える', async () => {
    const x = world()
    await start()
    await make(x)
    await click(screen.getByRole('button', { name: `${NAME} を外す` }))
    expect(tray()).toBeNull()
    expect(composer().querySelector('.field-error')).toBeNull()
    inOrder()
  })
  it('[送信] 押しても送らない', async () => {
    const x = world()
    await start()
    await make(x)
    const before = posts(x)
    await click(sendBtn())
    await later(100)
    expect(posts(x)).toBe(before)
  })
  it('[移る・直す] 印は覚えから戻り、並びは同じ', async () => {
    const x = world()
    await start()
    await make(x)
    await reload()
    expect(shown()).not.toBeNull()
    inOrder()
  })
})

describe('⑩文「ログアウトしています。…」', () => {
  const make = async (x: X) => {
    const h = x.hold(/^POST \/api\/logout$/)
    await type(field(), NEXT)
    await click(screen.getAllByRole('button', { name: 'ログアウト' })[0] as HTMLElement)
    await until(() => expect(h.hit).toBe(true))
    return h
  }
  it('[出る] ボタンの列の上', async () => {
    const x = world()
    await start()
    await make(x)
    expect(noteTexts()).toEqual([OUT])
    inOrder()
  })
  it('[消える] ログアウトが失敗すると消え、失敗は上の枠に出る', async () => {
    const x = world()
    await start()
    const h = await make(x)
    await release(() => h.go(down))
    await later(300)
    expect(noteTexts()).toEqual([])
    expect(document.querySelector('.away-notices')?.textContent).toContain('ログアウト')
    inOrder()
  })
  it('[送信] 押せない', async () => {
    const x = world()
    await start()
    await make(x)
    expect(sendBtn().disabled).toBe(true)
  })
})

describe('⑩文「送れなかったメッセージがあります」', () => {
  it('[出る] ボタンの列の上', async () => {
    const x = world()
    await start()
    await sent(x, down)
    expect(noteTexts()).toEqual([LEFT])
    inOrder()
  })
  it('[消える] 片づけると消える', async () => {
    const x = world()
    await start()
    await sent(x, down)
    await click(thinButton('取り消す'))
    await later(100)
    expect(noteTexts()).toEqual([])
    inOrder()
  })
  it('[送信] 送らず、同じ場所の文を目立たせる（読み上げの説明も、その文）', async () => {
    const x = world()
    await start()
    await sent(x, down)
    await type(field(), NEXT)
    await click(sendBtn())
    expect(posts(x)).toBe(1)
    expect(composer().querySelector('.composer-notes .held-on')?.textContent).toBe(LEFT)
    expect(document.getElementById(sendBtn().getAttribute('aria-describedby') as string)?.textContent).toBe(LEFT)
    inOrder()
  })
  it('[移る・直す] 覚えから戻り、並びは同じ', async () => {
    const x = world()
    await start()
    await sent(x, down)
    await reload()
    expect(noteTexts()).toEqual([LEFT])
    inOrder()
  })
})

describe('⑩文「このブラウザでは覚えておけません」', () => {
  it('[出る] ボタンの列の上', async () => {
    world()
    await start()
    breakStorage()
    await type(field(), NEXT)
    expect(noteTexts()[0]).toMatch(LOSSY)
    inOrder()
  })
  it('[消える] 覚えられるようになると消える', async () => {
    world()
    await start()
    const fix = breakStorage()
    await type(field(), NEXT)
    fix()
    await type(field(), `${NEXT}！`)
    expect(noteTexts()).toEqual([])
    inOrder()
  })
  it('[送信] 送れる', async () => {
    const x = world()
    await start()
    breakStorage()
    await sending(x)
    expect(posts(x)).toBe(1)
  })
  it.each([
    ['成功', undefined, 1],
    ['失敗', down, 2],
  ] as const)('[%s] 前の送信の返事が来ても、ボタンの列の上のまま', async (_n, answer, count) => {
    const x = world()
    await start()
    breakStorage()
    const h = await sending(x)
    await type(field(), NEXT)
    await release(() => h.go(answer))
    expect(noteTexts()).toHaveLength(count)
    inOrder()
  })
  it('[移る・直す] 移っても出たまま', async () => {
    world()
    await start()
    breakStorage()
    await type(field(), NEXT)
    await go(8)
    await go(7)
    expect(noteTexts()[0]).toMatch(LOSSY)
    inOrder()
  })
})

describe('⑩返事の理由が欄に戻った', () => {
  const make = async (x: X) => {
    await sent(x, answers.tooLong)
    await click(thinButton('入力欄に戻す'))
  }
  const reason = () => composer().querySelector('.composer-row ~ .field-error')?.textContent ?? null
  const frame = () => document.querySelector('.away-notices')?.textContent ?? ''
  it('[出る] 欄の下だけ。上の枠には出さない（Q-1085）', async () => {
    const x = world()
    await start()
    await make(x)
    expect(reason()).toBe(TOO_LONG)
    expect(frame()).not.toContain(TOO_LONG)
  })
  it('[消える] 打ち直すと消え、フォーカスは欄のまま', async () => {
    const x = world()
    await start()
    await make(x)
    act(() => field().focus())
    await type(field(), '直した')
    expect(reason()).toBeNull()
    expect(field()).toHaveFocus()
  })
  it('[送信] 送り直せば消える', async () => {
    const x = world()
    await start()
    await make(x)
    x.hold(POST)
    await click(sendBtn())
    await later(100)
    expect(reason()).toBeNull()
  })
  it('[成功] 消えたまま', async () => {
    const x = world()
    await start()
    await make(x)
    const h = x.hold(POST)
    await click(sendBtn())
    await until(() => expect(h.hit).toBe(true))
    await release(() => h.go())
    expect(reason()).toBeNull()
  })
  it('[失敗] 新しい薄いメッセージの理由になり、欄の下には出ない', async () => {
    const x = world()
    await start()
    await make(x)
    const h = x.hold(POST)
    await click(sendBtn())
    await until(() => expect(h.hit).toBe(true))
    await release(() => h.go(answers.tooLong))
    expect(reason()).toBeNull()
    expect(thinReasons()).toEqual([TOO_LONG])
  })
  it('[移る・直す] 読み込み直しても、欄の下だけ', async () => {
    const x = world()
    await start()
    await make(x)
    await reload()
    expect(reason()).toBe(TOO_LONG)
    expect(frame()).not.toContain(TOO_LONG)
    inOrder()
  })
})

describe('⑩「入力欄に戻す」が断られた理由', () => {
  // 添付つきで断られた文があり、入力欄にはもう 10 個ある。
  const make = async (x: X) => {
    await type(field(), SENT)
    await addUploading()
    await finishUpload(0)
    await sent(x, answers.tooLong)
    await answerPicker(await openPicker(composer()), ...Array.from({ length: 10 }, (_, i) => `n${i}.png`))
    await click(thinButton('入力欄に戻す'))
  }
  it('[出る] ボタンの上に出る（？12）', async () => {
    const x = world()
    await start()
    await make(x)
    const reason = screen.getByText(/10 個をこえるので戻せません/)
    expect(ahead(reason, thinButton('入力欄に戻す'))).toBe(true)
    expect(composer().contains(reason)).toBe(false)
  })
  it('[消える] 減らして押し直すと戻り、理由も消える', async () => {
    const x = world()
    await start()
    await make(x)
    await click(screen.getByRole('button', { name: 'n9.png を外す' }))
    await click(thinButton('入力欄に戻す'))
    expect(screen.queryByText(/10 個をこえるので戻せません/)).toBeNull()
    expect(thin()).toBeNull()
  })
})

describe('⑩帯（Q-1046）', () => {
  it('1 本だけ・読み上げは status・入力欄の説明でもある。見本の並びの中で、「×」より後ろに描く（押しは CSS で下へ通す）', async () => {
    world()
    await start()
    await type(field(), NEXT)
    await answerPicker(await openPicker(composer()), 'a.png', 'b.png', 'c.png', 'd.png', 'e.png')
    expect(screen.getAllByText(WAIT)).toHaveLength(1)
    expect(band()).toHaveAttribute('role', 'status')
    expect(field().getAttribute('aria-describedby')?.split(' ')).toContain(band()?.id)
  })
  it('途中で 1 つ失敗しても、残りが終わるまで帯は出たまま。全部終わると消える', async () => {
    world()
    await start()
    await type(field(), NEXT)
    await answerPicker(await openPicker(composer()), 'a.png', 'b.png')
    await failUpload(0)
    expect(band()).not.toBeNull()
    await finishUpload(1, 'b.png')
    expect(band()).toBeNull()
    inOrder()
  })
  it('進みの線・「待っています」は、見本の枠（.attach-thumb）の中。終わっても見本の高さが変わらない', async () => {
    world()
    await start()
    await answerPicker(await openPicker(composer()), ...MANY)
    for (const el of [...screen.getAllByRole('progressbar'), ...screen.getAllByText('待っています')]) {
      expect(el.closest('.attach-thumb')).not.toBeNull()
    }
  })
  it('Enter でも、終わるまで送らない', async () => {
    const x = world()
    await start()
    await type(field(), NEXT)
    await addUploading()
    fireEvent.keyDown(field(), { key: 'Enter' })
    await later(100)
    expect(posts(x)).toBe(0)
  })
})
