import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { leftoverText } from './lib/channelNotices.ts'
import { readMessageDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { reopenUser } from './lib/tabGuard.ts'
import { announceLogout, receiveLogout } from './lib/tabMemory.ts'
import { isInFlight, resetOutboxInFlight } from './messages/outbox.ts'
import { DM_PARTNER_GONE_MESSAGE } from './lib/sendReasons.ts'
import { connect, push, type Handler } from './test/editWorld.tsx'
import { browserPush, json, renderApp } from './test/helpers.tsx'
import { makeJumpWorld, waitMainRow } from './test/jumpWorld.tsx'
import {
  THIN_NAME,
  closeButton,
  findMainBox,
  findReplyBox,
  jiroUser,
  makeThreadWorld,
  noticeOf,
  readonlyBoxWith,
  rep,
  settle,
  taroUser,
  threadColumn,
  tmk,
  trange,
} from './test/threadWorld.tsx'

// 送った文がサーバーに届いたのに返事が届かず、その間に別のタブで（オーナーのこともある）その文が消されたとき（L-100）。
// 表は docs/matrix-sent-deleted.md。テストの名前の終わり（m-S1/E1 など）は、その表のマス。
// m＝会話の本流、t＝スレッドの列。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

type Place = 'm' | 't'
type State = 'S1' | 'S2' | 'S3' | 'S4' | 'S5'
type Ev = 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E6' | 'E7' | 'E8'
// 結果：片づく（薄い文も理由もない）・理由（薄い文はなく、理由だけ）・送っている・送れなかった。
type Want = '片づく' | '理由' | '送っている' | '送れなかった'

const POST = 'POST /api/workspaces/3/conversations/7/messages'
const TEXT = '消される文'
const REASON = '送った文は、届いたあとに削除されました。'
const PATH = { m: '/w/3/c/7', t: '/w/3/c/7?thread=2' }
const PARENT = 2

const box = (place: Place) => (place === 'm' ? findMainBox() : findReplyBox())
const scope = (place: Place) => (place === 'm' ? within(document.body) : within(threadColumn()))
const lost = (): Response | Promise<Response> => Promise.reject(new TypeError('Failed to fetch'))

async function world(place: Place) {
  const w = makeThreadWorld({ messages: [...trange(1, 3), rep(1001, PARENT, { user: jiroUser })] })
  const user = userEvent.setup()
  const waits: ((r: () => Response | Promise<Response>) => void)[] = []
  const on: Handler = (body) => {
    const b = body as { body: string; client_key: string; parent_id?: number }
    if (!w.msgs.some((m) => m.client_key === b.client_key)) {
      // 1 回目：サーバーには入る。返事だけ止める。
      if (b.parent_id === undefined) {
        w.msgs.push(tmk(4, { body: b.body, client_key: b.client_key }))
      } else {
        w.lastChange += 1
        w.msgs.push(rep(2000, PARENT, { body: b.body, user: taroUser, client_key: b.client_key, seq: 2, change_seq: w.lastChange }))
        ;(w.find(PARENT) as { change_seq: number }).change_seq = w.lastChange
      }
    }
    return new Promise<Response>((resolve) => waits.push((r) => resolve(r())))
  }
  w.on(POST, on)
  const id = place === 'm' ? 4 : 2000
  const copy = () => ({ ...(w.find(id) as object) }) as ReturnType<typeof tmk>
  let alive: ReturnType<typeof tmk> | null = null
  return {
    w,
    user,
    id,
    tries: () => waits.length,
    key: () => (w.callsTo(/\/messages$/).find((c) => c.method === 'POST') as { body: { client_key: string } }).body.client_key,
    // 別のタブで消された（知らせは送らない）。
    remove: () => {
      alive = copy()
      w.deleteExt(id)
    },
    notify: async () => {
      push(noticeOf(w))
      await settle(250)
    },
    // 最後の送信の返事を届ける。
    answer: async (kind: 'E2' | 'E3' | 'E4') => {
      const res = {
        E2: lost,
        // 消される前に読んだ形で返る。
        E3: () => json(201, { message: { ...(alive ?? copy()), reply_count: 0, last_reply_at: null } }),
        E4: () => json(409, { code: 'message_deleted', message: REASON }),
      }[kind]
      waits.at(-1)?.(res)
      await settle(250)
    },
    // 最後の送信が、チャンネルに入っていないと断られる。
    refuse: async () => {
      waits.at(-1)?.(() => json(403, { code: 'not_joined', message: 'x' }))
      await settle(300)
    },
  }
}
type World = Awaited<ReturnType<typeof world>>

async function open(place: Place) {
  renderApp(PATH[place])
  await box(place)
  await connect()
  await settle()
}

async function send(s: World, place: Place, text = TEXT) {
  const n = s.tries()
  fireEvent.change(await box(place), { target: { value: text } })
  await s.user.click(scope(place).getByRole('button', { name: '送信' }))
  await waitFor(() => expect(s.tries()).toBe(n + 1))
}

const resendButton = (place: Place) => scope(place).findByRole('button', { name: 'もう一度送る' })

async function resend(s: World, place: Place) {
  const n = s.tries()
  await s.user.click(await resendButton(place))
  await waitFor(() => expect(s.tries()).toBe(n + 1))
}

async function reload(place: Place) {
  cleanup()
  resetOutboxInFlight()
  await open(place)
}

async function leave() {
  await browserPush('/w/3/c/8')
  await settle()
}

async function back(place: Place) {
  await browserPush(PATH[place])
  await box(place)
  await settle(150)
}

// その状態にする。サーバーの文は、まだ消えていない。S5 だけは、読み込み直す前に消えている
// （残っていれば、読み込んだ一覧に出て、その場で「届いていた」と分かる。）
async function reach(state: State, place: Place): Promise<World> {
  const s = await world(place)
  await open(place)
  await send(s, place)
  if (state !== 'S1') {
    await s.answer('E2')
    await resendButton(place)
  }
  if (state === 'S3' || state === 'S4') {
    await resend(s, place)
  }
  if (state === 'S4') {
    await leave()
  }
  if (state === 'S5') {
    s.remove()
    await reload(place)
    await resendButton(place)
  }
  return s
}

async function look(place: Place): Promise<Want> {
  const thin = scope(place).queryByRole('listitem', { name: THIN_NAME })
  if (thin !== null) {
    return within(thin).queryByText('送れませんでした') !== null ? '送れなかった' : '送っている'
  }
  // 消した文は、行にも入力欄にも残らない。
  expect(screen.queryByText(TEXT)).toBeNull()
  expect(await box(place)).toHaveValue('')
  expect(await box(place)).not.toHaveAttribute('readonly')
  expect(scope(place).queryByText(/送れませんでした/)).toBeNull()
  return scope(place).queryByText(REASON) !== null ? '理由' : '片づく'
}

// 表のマス。「なし」は、その出来事が起きないマス（起こす入り口がないことを確かめる）。
const TABLE: Record<State, Record<Ev, Want | 'なし'>> = {
  S1: { E1: '片づく', E2: '送れなかった', E3: '片づく', E4: '理由', E5: 'なし', E6: 'なし', E7: '送っている', E8: '送れなかった' },
  S2: { E1: '片づく', E2: 'なし', E3: 'なし', E4: 'なし', E5: '理由', E6: '片づく', E7: '送れなかった', E8: '送れなかった' },
  S3: { E1: '片づく', E2: '送れなかった', E3: '片づく', E4: '理由', E5: 'なし', E6: 'なし', E7: '送っている', E8: '送れなかった' },
  S4: { E1: '送っている', E2: '送れなかった', E3: '片づく', E4: '理由', E5: 'なし', E6: 'なし', E7: '送っている', E8: '送れなかった' },
  S5: { E1: 'なし', E2: 'なし', E3: 'なし', E4: 'なし', E5: '理由', E6: '片づく', E7: '送れなかった', E8: '送れなかった' },
}
// L-100 で直したマス（直す前のコードでは落ちた）。
const isNew = (state: State, ev: Ev) => (ev === 'E1' && TABLE[state][ev] === '片づく') || TABLE[state][ev] === '理由'

async function run(state: State, ev: Ev, place: Place) {
  const s = await reach(state, place)
  const want = TABLE[state][ev]
  if (state !== 'S5') {
    s.remove()
  }
  if (want === 'なし') {
    if (ev === 'E1') {
      // 消えたあとに開いた画面は、その変化より後ろから聞く。別の文が変わって変わった分を読んでも、消えた文は来ない。
      ;(s.w.find(3) as { change_seq: number }).change_seq = ++s.w.lastChange
      await s.notify()
      expect(await look(place)).toBe('送れなかった')
    } else if (ev === 'E5' || ev === 'E6') {
      expect(screen.queryByRole('button', { name: ev === 'E5' ? 'もう一度送る' : '取り消す' })).toBeNull()
    } else {
      expect(isInFlight(1, s.key())).toBe(false)
    }
    return
  }
  if (ev === 'E1') {
    await s.notify()
  } else if (ev === 'E2' || ev === 'E3' || ev === 'E4') {
    await s.answer(ev)
  } else if (ev === 'E5') {
    await resend(s, place)
    await s.answer('E4')
  } else if (ev === 'E6') {
    await s.user.click(scope(place).getByRole('button', { name: '取り消す' }))
    await settle(200)
  } else if (ev === 'E7') {
    await leave()
    await back(place)
  } else {
    await reload(place)
  }
  if (state === 'S4' && ev !== 'E7' && ev !== 'E8') {
    await back(place)
  }
  expect(await look(place)).toBe(want)
}

for (const fresh of [false, true]) {
  describe(fresh ? 'L-100 で直した' : '前からの動き', () => {
    for (const place of ['m', 't'] as const) {
      for (const state of Object.keys(TABLE) as State[]) {
        for (const ev of Object.keys(TABLE[state]) as Ev[]) {
          // S1/E4 は、送っている途中のタブを複製し、複製した側で送り直して消したとき。
          if (isNew(state, ev) === fresh) {
            it(`${TABLE[state][ev]}：/${place}-${state}/${ev}`, () => run(state, ev, place))
          }
        }
      }
    }
  })
}

describe('前からの動き', () => {
  it('返信が残る文が消された：残った行で届いたと分かり、片づく：/R1', async () => {
    const s = await reach('S2', 'm')
    s.w.replyExt(4, '残る返信')
    s.remove()
    push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 4 })
    await s.notify()
    expect(await look('m')).toBe('片づく')
  })

  it.each([
    ['ほかの人の文が消えても、片づけない：/R5', 1],
    ['自分の別の文が消えても、片づけない：/R6', 3],
  ])('%s', async (_name, id) => {
    // 消えた文が、この送信のものでなければ、「送れませんでした」のまま。
    const s = await reach('S2', 'm')
    // どちらも、同じ場所の、別の合言葉の行（合言葉をくらべない作りなら、ここで片づいてしまう）。
    const row = s.w.find(id) as { client_key?: string; user: unknown }
    if (id === 1) {
      row.user = jiroUser
    } else {
      row.client_key = 'z'.repeat(20)
    }
    s.w.deleteExt(id)
    await s.notify()
    expect(await look('m')).toBe('送れなかった')
    // 画面に残っていても、覚えが消えると、読み込み直したときに文がなくなる。
    expect(readMessageDraft(1, 7).pending?.body).toBe(TEXT)
  })

  it.each([
    ['m', 'R15'],
    ['t', 'R16'],
  ] as const)('消えた知らせのあとに、消える前の形の返事が遅れて届く（%s）：消えた文は生き返らない：/%s', async (place, _row) => {
    const s = await reach('S3', place)
    s.remove()
    await s.notify()
    await s.answer('E3')
    expect(await look(place)).toBe('片づく')
  })

  it('消えたあとに開いたスレッドで、親ももうない：送れなかったとは言わず、文は知らせの枠に残す：/R17', async () => {
    const s = await reach('S2', 't')
    s.w.deleteExt(1001)
    s.remove()
    s.w.deleteExt(PARENT)
    cleanup()
    resetOutboxInFlight()
    renderApp(PATH.t)
    await waitFor(() => expect(readonlyBoxWith(TEXT)).toBeDefined())
    expect(screen.queryByText(/送れませんでした/)).toBeNull()
  })

})

describe('L-100 で直した', () => {
  it('理由だけの覚えは、「残っている書きかけ」として出ない：/R9', () => {
    writeMessageDraft(1, 7, { body: '', pending: null, returnedError: REASON })
    expect(readMessageDraft(1, 7).returnedError).toBe(REASON)
    expect(leftoverText(1, 7)).toBe('')
  })

  it('スレッドを開いたまま、自分の返信も親も消えた：「書いていた文がありました」に移さない：/R2', async () => {
    const s = await reach('S2', 't')
    s.w.deleteExt(1001)
    s.remove()
    s.w.deleteExt(PARENT)
    await s.notify()
    expect(readonlyBoxWith(TEXT)).toBeUndefined()
    expect(screen.queryByText(/送れませんでした/)).toBeNull()
  })

  it('スレッドを閉じてから、自分の返信も親も消えた：「書いていた文がありました」に移さない：/R3', async () => {
    const s = await reach('S2', 't')
    await s.user.click(closeButton())
    await settle()
    s.w.deleteExt(1001)
    s.remove()
    s.w.deleteExt(PARENT)
    await s.notify()
    expect(readonlyBoxWith(TEXT)).toBeUndefined()
    expect(readMessageDraft(1, { conversationId: 7, parentId: PARENT }).pending).toBeNull()
  })

  it('別の会話にいる間に、返信も親も消えて「消されている」と返る：戻っても、知らせの枠も「送れませんでした」も出さず、理由だけを出す：/R18', async () => {
    const s = await reach('S4', 't')
    s.w.deleteExt(1001)
    s.remove()
    s.w.deleteExt(PARENT)
    await s.answer('E4')
    await browserPush(PATH.t)
    await settle(250)
    expect(screen.queryByText(TEXT)).toBeNull()
    expect(readonlyBoxWith(TEXT)).toBeUndefined()
    expect(screen.queryByText(/送れませんでした/)).toBeNull()
    // 入力欄がなくても、文がどうなったかは「閉じる」つきで出す（L-204 の K16）。
    expect(screen.getAllByText(REASON)).toHaveLength(1)
  })

  it('理由は、次の文を打っても残り、送ると消える。新しい合言葉でふつうに送れる：/R7', async () => {
    const s = await reach('S2', 'm')
    s.remove()
    await resend(s, 'm')
    await s.answer('E4')
    expect(await screen.findByText(REASON)).toBeInTheDocument()
    fireEvent.change(await findMainBox(), { target: { value: '次の文' } })
    expect(screen.getByText(REASON)).toBeInTheDocument()
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(s.tries()).toBe(3))
    expect(screen.queryByText(REASON)).toBeNull()
    const keys = s.w.posts().map((p) => p.client_key)
    expect(keys[2]).not.toBe(keys[0])
  })

  it('理由が出たあとに、消えた知らせが遅れて届く：理由はそのまま：/R19', async () => {
    const s = await reach('S3', 'm')
    s.remove()
    await s.answer('E4')
    await s.notify()
    expect(await look('m')).toBe('理由')
  })

  it('理由は、読み込み直しても残る（文がなくても覚える）：/R8', async () => {
    const s = await reach('S2', 'm')
    s.remove()
    await resend(s, 'm')
    await s.answer('E4')
    await reload('m')
    expect(await look('m')).toBe('理由')
  })

  it('「もう一度送る」にフォーカスがある時に片づく：入力欄へ移る：/R10', async () => {
    const s = await reach('S2', 'm')
    s.remove()
    const button = await resendButton('m')
    act(() => button.focus())
    await s.notify()
    expect(await findMainBox()).toHaveFocus()
  })

  it.each([
    ['E2', 'R11'],
    ['E4', 'R12'],
  ] as const)('片づいたあとに次の文を打ち、前の返事（%s）が遅れて届く：打った文も理由も変えない：/%s', async (late, _row) => {
    const s = await reach('S3', 'm')
    s.remove()
    await s.notify()
    fireEvent.change(await findMainBox(), { target: { value: '次の文' } })
    await s.answer(late)
    expect(await findMainBox()).toHaveValue('次の文')
    expect(screen.queryByText(REASON)).toBeNull()
    expect(screen.queryByText(/送れませんでした/)).toBeNull()
    expect(readMessageDraft(1, 7)).toMatchObject({ body: '次の文', pending: null })
    expect(readMessageDraft(1, 7).returnedError).toBeUndefined()
  })

  it('添付つきの送信：文も添付も入力欄に戻さず、理由だけを出す：/R4', async () => {
    const key = 'k'.repeat(20)
    const w = makeThreadWorld({ messages: [...trange(1, 3), tmk(4, { client_key: key, deleted: true, body: '', change_seq: 1 })] })
    w.on(POST, () => json(409, { code: 'message_deleted', message: REASON }))
    const attachments = [{ id: 9, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: 'a.png', width: 10, height: 10 }]
    writeMessageDraft(1, 7, { body: '', pending: { body: TEXT, clientKey: key, attachments: attachments as never } })
    await open('m')
    await userEvent.setup().click(await resendButton('m'))
    expect(await screen.findByText(REASON)).toBeInTheDocument()
    expect(await look('m')).toBe('理由')
    expect(screen.queryByText('a.png')).toBeNull()
    expect(screen.queryByRole('button', { name: /a\.png/ })).toBeNull()
  })

  it('送り直しの間に、ほかのタブでログアウトして同じ人が入り直した：文は戻さず、理由を出す：/R13', async () => {
    const s = await reach('S3', 'm')
    s.remove()
    announceLogout(1)
    receiveLogout(1)
    reopenUser(1)
    await s.answer('E4')
    expect(await look('m')).toBe('理由')
  })

  it('途中を出している間に、消えたと届く：片づく：/R14', async () => {
    const key = 'k'.repeat(20)
    const w = makeJumpWorld({ messages: [...trange(1, 120), tmk(121, { client_key: key, body: TEXT })] })
    writeMessageDraft(1, 7, { body: '', pending: { body: TEXT, clientKey: key } })
    renderApp('/w/3/c/7?at=20')
    await waitMainRow(20)
    await connect()
    await settle()
    expect(screen.getByText('送れませんでした')).toBeInTheDocument()
    w.base.deleteExt(121)
    push(noticeOf(w.base))
    await settle(250)
    expect(screen.queryByText('送れませんでした')).toBeNull()
    expect(await findMainBox()).toHaveValue('')
  })
})

describe('前からの動き（あとから足した場面）', () => {
  it('窓に戻った時の取り直しで、自分の返信も親も消えたと分かる：送れなかったとは言わず、文は知らせの枠に残る：/R20', async () => {
    const s = await reach('S2', 't')
    s.w.deleteExt(1001)
    s.remove()
    s.w.deleteExt(PARENT)
    act(() => void window.dispatchEvent(new Event('focus')))
    await settle(400)
    expect(screen.queryByText(/送れませんでした/)).toBeNull()
    expect(readonlyBoxWith(TEXT)).toBeDefined()
  })

  it('消えたと届く前にスレッドを閉じ、確かめで親が消えたと分かる：送れなかったとは言わず、文は知らせの枠に残る：/R27', async () => {
    const s = await reach('S2', 't')
    s.w.deleteExt(1001)
    s.remove()
    s.w.deleteExt(PARENT)
    await s.user.click(closeButton())
    await settle(400)
    expect(screen.queryByText(/送れませんでした/)).toBeNull()
    expect(readonlyBoxWith(TEXT)).toBeDefined()
  })

  it('消えた変化を聞かないまま、最新を読み直した：送れなかったのまま残る（もう一度送るで分かる）：/R21', async () => {
    const key = 'k'.repeat(20)
    const w = makeJumpWorld({ messages: [...trange(1, 120), tmk(121, { client_key: key, body: TEXT })] })
    writeMessageDraft(1, 7, { body: '', pending: { body: TEXT, clientKey: key } })
    renderApp('/w/3/c/7?at=20')
    await waitMainRow(20)
    await settle()
    w.base.deleteExt(121)
    await userEvent.setup().click(screen.getByRole('button', { name: /最新のメッセージへ/ }))
    await waitMainRow(120)
    await settle(250)
    expect(screen.getByText('送れませんでした')).toBeInTheDocument()
  })
})

describe('L-100 で直した（あとから足した場面）', () => {
  // スレッドを閉じて、同じ会話の本流だけを見ている時。
  async function closed(state: 'S2' | 'S3') {
    const s = await reach(state, 't')
    await s.user.click(closeButton())
    await settle()
    s.remove()
    return s
  }

  it('閉じたスレッドの返信が消えた（親は残る）：開き直すと片づいている：/R22', async () => {
    const s = await closed('S2')
    await s.notify()
    await back('t')
    expect(await look('t')).toBe('片づく')
  })

  it('閉じたスレッドの送り直しに「消されている」と返る：開き直すと理由が出る：/R23', async () => {
    const s = await closed('S3')
    await s.answer('E4')
    await back('t')
    expect(await look('t')).toBe('理由')
  })

  it('返信が消えたあとにスレッドを開き、そのあとで消えたと届く：片づく：/R24', async () => {
    const s = await closed('S2')
    await back('t')
    await s.notify()
    expect(await look('t')).toBe('片づく')
  })

  it('入力欄に別の文が残っている時に「消されている」と返る：別の文は残し、理由を出す：/R25', async () => {
    const key = 'k'.repeat(20)
    const w = makeThreadWorld({ messages: [...trange(1, 3), tmk(4, { client_key: key, deleted: true, body: '', change_seq: 1 })] })
    w.on(POST, () => json(409, { code: 'message_deleted', message: REASON }))
    writeMessageDraft(1, 7, { body: '別の文', pending: { body: TEXT, clientKey: key } })
    await open('m')
    await userEvent.setup().click(await resendButton('m'))
    expect(await screen.findByText(REASON)).toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: THIN_NAME })).toBeNull()
    expect(await findMainBox()).toHaveValue('別の文')
  })

  it('添付だけの送信に「消されている」と返る：理由だけを出し、読み込み直しても残る：/R28', async () => {
    const key = 'k'.repeat(20)
    const w = makeThreadWorld({ messages: [...trange(1, 3), tmk(4, { client_key: key, deleted: true, body: '', change_seq: 1 })] })
    w.on(POST, () => json(409, { code: 'message_deleted', message: REASON }))
    const attachments = [{ id: 9, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: 'a.png', width: 10, height: 10 }]
    writeMessageDraft(1, 7, { body: '', pending: { body: '', clientKey: key, attachments: attachments as never } })
    await open('m')
    await userEvent.setup().click(await resendButton('m'))
    expect(await screen.findByText(REASON)).toBeInTheDocument()
    await reload('m')
    expect(await look('m')).toBe('理由')
    expect(screen.queryByText('a.png')).toBeNull()
  })

  it('変わったものが 50 件より多く、消えた文が 2 回目の読みに入っている：片づく：/R29', async () => {
    const s = await reach('S2', 'm')
    for (let i = 0; i < 60; i++) {
      s.w.msgs.push(tmk(100 + i, { change_seq: ++s.w.lastChange }))
    }
    s.remove()
    await s.notify()
    expect(await look('m')).toBe('片づく')
  })

  it('DM の相手が戻った：スレッドに覚えた「この人はワークスペースにいません」も消す：/R30', async () => {
    const dms = [{ id: 20, partner: { id: 2, login_id: 'jiro', display_name: '次郎', active: false } }]
    makeThreadWorld({ cid: 20, dms, messages: [...trange(1, 3), rep(1001, PARENT, { user: jiroUser })] })
    const place = { conversationId: 20, parentId: PARENT }
    writeMessageDraft(1, place, { body: '戻った文', pending: null, returnedError: DM_PARTNER_GONE_MESSAGE })
    renderApp('/w/3/c/20?thread=2')
    await screen.findAllByText(/この人はワークスペースにいません/)
    await connect()
    ;(dms[0] as (typeof dms)[0]).partner.active = true
    push({ type: 'members', workspace_id: 3 })
    await waitFor(async () => expect(await findReplyBox()).toHaveValue('戻った文'))
    await settle(200)
    expect(readMessageDraft(1, place).returnedError).toBeUndefined()
  })

  it('離れている間に DM の相手が戻った：開いた時に「この人はワークスペースにいません」を出さない：/R32', async () => {
    const dms = [{ id: 20, partner: { id: 2, login_id: 'jiro', display_name: '次郎', active: true } }]
    makeThreadWorld({ cid: 20, dms, messages: trange(1, 3) })
    writeMessageDraft(1, 20, { body: '戻った文', pending: null, returnedError: DM_PARTNER_GONE_MESSAGE })
    renderApp('/w/3/c/20')
    expect(await findMainBox()).toHaveValue('戻った文')
    await settle(200)
    expect(screen.queryByText(DM_PARTNER_GONE_MESSAGE)).toBeNull()
  })

  // 出来事の順番を混ぜて、守ること（H1・H2。H3 は R5・R6、H4 は R11・R12 で見る）を毎回確かめる。乱数の種は決めてあるので、いつも同じ順番になる。
  // 会話に戻ったあとの「返事が成功（消える前の形）」は、X1 と lateAnswers.test.tsx（L-138）で見る。
  it.each(Array.from({ length: 16 }, (_, i) => i + 1))('順番を混ぜる（種 %i）：消えた文は戻らず、最後は必ず片づく：/R31', { timeout: 30000 }, async (seed) => {
    let n = seed * 7919
    const pick = <T,>(xs: T[]): T => {
      n = (n * 1103515245 + 12345) % 2147483648
      return xs[Math.floor((n / 2147483648) * xs.length)] as T
    }
    const place: Place = seed % 2 === 0 ? 'm' : 't'
    const s = await reach(pick(['S1', 'S2', 'S3'] as State[]), place)
    s.remove()
    let away = false
    let moved = false
    const log: string[] = []
    const button = (name: string) => (away ? null : scope(place).queryByRole('button', { name }))
    for (let i = 0; i < 7; i++) {
      const can = ['知らせ', '移る', '読み込み直す']
      if (isInFlight(1, s.key())) {
        can.push('失敗', '消されている', ...(moved ? [] : ['成功']))
      }
      if (button('もう一度送る') !== null) {
        can.push('もう一度送る', '取り消す')
      }
      const step = pick(can)
      log.push(step)
      if (step === '知らせ') {
        await s.notify()
      } else if (step === '移る') {
        if (away) {
          await back(place)
        } else {
          await leave()
        }
        away = !away
        moved = true
      } else if (step === '読み込み直す') {
        await reload(place)
        away = false
        moved = true
      } else if (step === '失敗') {
        await s.answer('E2')
      } else if (step === '成功') {
        await s.answer('E3')
        await settle(250)
      } else if (step === '消されている') {
        await s.answer('E4')
      } else if (step === 'もう一度送る') {
        await resend(s, place)
      } else {
        await s.user.click(button('取り消す') as HTMLElement)
        await settle(200)
      }
      if (!away) {
        // 薄い文があるか、入力欄が空で書けるか（look の中で、消えた文がどこにもないことも見る）。
        await look(place)
      }
    }
    if (away) {
      await back(place)
    }
    if (isInFlight(1, s.key())) {
      await s.answer('E2')
    }
    if (button('もう一度送る') !== null) {
      await resend(s, place)
      await s.answer('E4')
    }
    expect(['片づく', '理由'], log.join(' → ')).toContain(await look(place))
  })

  it('消えた文に付いていた最後の返信が、読み込み直したあとに消える：片づく：/R26', async () => {
    const key = 'k'.repeat(20)
    const w = makeThreadWorld({
      messages: [tmk(1, { client_key: key, deleted: true, body: '' }), rep(1001, 1, { user: jiroUser }), ...trange(2, 80)],
    })
    writeMessageDraft(1, 7, { body: '', pending: { body: TEXT, clientKey: key } })
    await open('m')
    expect(await look('m')).toBe('送れなかった')
    w.deleteExt(1001)
    push(noticeOf(w))
    await settle(250)
    expect(await look('m')).toBe('片づく')
  })
})

// PR の前のレビューで見つけたもの（決まり K1・K4 とのずれ）。
describe('レビューで直した', () => {
  it('途中を出している間に片づいたあと、「送れた」の返事が遅れて届く：読んでいる所を動かさない：/W1', async () => {
    const w = makeJumpWorld({ messages: trange(1, 120) })
    const waits: ((r: Response) => void)[] = []
    w.base.on(POST, (body) => {
      w.base.msgs.push(tmk(121, { body: TEXT, client_key: (body as { client_key: string }).client_key }))
      return new Promise<Response>((resolve) => waits.push(resolve))
    })
    renderApp('/w/3/c/7?at=20')
    await waitMainRow(20)
    await connect()
    await settle()
    fireEvent.change(await findMainBox(), { target: { value: TEXT } })
    await userEvent.setup().click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(waits).toHaveLength(1))
    const alive = { ...(w.base.find(121) as object), reply_count: 0, last_reply_at: null }
    w.base.deleteExt(121)
    push(noticeOf(w.base))
    await waitFor(() => expect(screen.queryByRole('listitem', { name: THIN_NAME })).toBeNull())
    const before = screen.queryByText('本文120')
    waits[0]?.(json(201, { message: alive }))
    await settle(400)
    expect(before).toBeNull()
    expect(screen.queryByText('本文120')).toBeNull()
    expect(screen.getByText('本文20')).toBeInTheDocument()
  })

  it('途中を出している間に、届いていた文がほかのタブで直された（消えてはいない）：ふつうに送れたとして、一番新しい所へ移る：/W6', async () => {
    const w = makeJumpWorld({ messages: trange(1, 120) })
    const waits: ((r: Response) => void)[] = []
    w.base.on(POST, (body) => {
      w.base.msgs.push(tmk(121, { body: TEXT, client_key: (body as { client_key: string }).client_key }))
      return new Promise<Response>((resolve) => waits.push(resolve))
    })
    renderApp('/w/3/c/7?at=20')
    await waitMainRow(20)
    await connect()
    await settle()
    fireEvent.change(await findMainBox(), { target: { value: TEXT } })
    await userEvent.setup().click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(waits).toHaveLength(1))
    const alive = { ...(w.base.find(121) as object), reply_count: 0, last_reply_at: null }
    // 消えていない行で片づけてしまうと、このあとの「送れた」が捨てられて、送った文が見えないままになる。
    w.base.editExt(121, '直した文')
    push(noticeOf(w.base))
    await settle(250)
    waits[0]?.(json(201, { message: alive }))
    expect(await screen.findByText('直した文')).toBeInTheDocument()
    expect(screen.getByText('本文120')).toBeInTheDocument()
    expect(readMessageDraft(1, 7).pending).toBeNull()
  })

  const dmWorld = (active: boolean) => {
    const dms = [{ id: 20, partner: { id: 2, login_id: 'jiro', display_name: '次郎', active } }]
    const w = makeThreadWorld({ cid: 20, dms, messages: trange(1, 3) })
    w.on('POST /api/workspaces/3/conversations/20/messages', () => json(409, { code: 'dm_partner_gone', message: DM_PARTNER_GONE_MESSAGE }))
    return w
  }
  const WS = 'GET /api/workspaces/3'

  it('DM の相手がいないと断られ、一覧がまだ古いうちに開き直す：文と一緒に理由も出す：/W2', async () => {
    const w = dmWorld(true)
    renderApp('/w/3/c/20')
    await connect()
    fireEvent.change(await findMainBox(), { target: { value: '次郎へ' } })
    // 一覧の読み直しは、返事が来ないまま。
    w.on(WS, () => new Promise<Response>(() => {}))
    await userEvent.setup().click(screen.getByRole('button', { name: '送信' }))
    expect(await screen.findByText(DM_PARTNER_GONE_MESSAGE)).toBeInTheDocument()
    await browserPush('/w/3/c/7')
    await settle()
    await browserPush('/w/3/c/20')
    expect(await findMainBox()).toHaveValue('')
    expect(screen.getByText('次郎へ')).toBeInTheDocument()
    expect(screen.getByText(DM_PARTNER_GONE_MESSAGE)).toBeInTheDocument()
  })

  it('DM の相手がいないと断られ、読み直した一覧では、もう戻っている：理由を消し、文は残す：/W3', async () => {
    dmWorld(true)
    renderApp('/w/3/c/20')
    await connect()
    fireEvent.change(await findMainBox(), { target: { value: '次郎へ' } })
    await userEvent.setup().click(screen.getByRole('button', { name: '送信' }))
    await settle(400)
    expect(screen.getByText('次郎へ')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '入力欄に戻す' })).toBeInTheDocument()
    expect(screen.queryByText(DM_PARTNER_GONE_MESSAGE)).toBeNull()
  })

  it('一覧に出ない DM（相手が始めた空の DM）で、相手が戻った：理由を消し、文は残す：/W4', async () => {
    const dm = { active: false, hidden: true }
    makeJumpWorld({ messages: [], cid: 20, dm })
    writeMessageDraft(1, 20, { body: '次郎へ', pending: null, returnedError: DM_PARTNER_GONE_MESSAGE })
    renderApp('/w/3/c/20')
    expect(await screen.findByRole('textbox', { name: '書きかけの文' })).toHaveValue('次郎へ')
    await connect()
    await settle()
    dm.active = true
    push({ type: 'members', workspace_id: 3 })
    await waitFor(async () => expect(await findMainBox()).toHaveValue('次郎へ'))
    await settle(200)
    expect(screen.queryByText(DM_PARTNER_GONE_MESSAGE)).toBeNull()
    expect(readMessageDraft(1, 20).returnedError).toBeUndefined()
  })

  it('片づいたあとに「チャンネルに入っていない」と断られる：文は戻さず、一覧は読み直す：/W5', async () => {
    const s = await reach('S3', 'm')
    s.remove()
    await s.notify()
    const n = s.w.count(/^GET \/api\/workspaces\/3$/)
    await s.refuse()
    expect(await look('m')).toBe('片づく')
    expect(s.w.count(/^GET \/api\/workspaces\/3$/)).toBeGreaterThan(n)
  })
})

describe('L-138・L-139 で直した 2 つ（全部の場面は lateAnswers.test.tsx）', () => {
  it('会話に戻ってから、消える前の形の返事が届いても、消えた文は行に出ない：/X1', async () => {
    const s = await reach('S4', 'm')
    s.remove()
    // この偽のサーバーは、会話の一番新しい番号を返さない。一覧の一番下の行の番号で分かるように、あとの文を足しておく。
    s.w.msgs.push(tmk(5))
    await back('m')
    await s.answer('E3')
    await settle(300)
    expect(screen.queryByRole('listitem', { name: THIN_NAME })).toBeNull()
    expect(screen.queryByText(TEXT)).toBeNull()
  })

  it('届いていた文の送り直しが、チャンネルを抜けていて断られても、「届いている」の印があれば、文を入力欄に戻さない：/X2', async () => {
    const s = await reach('S2', 'm')
    s.w.on(POST, () => json(403, { code: 'not_joined', message: 'x', delivered: true }))
    await s.user.click(await resendButton('m'))
    await settle(300)
    expect(readMessageDraft(1, 7)).toMatchObject({ body: '', pending: null })
    expect(readMessageDraft(1, 7).returnedError).toBeUndefined()
  })
})
