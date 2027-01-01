import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { at, ch, connect, hangUntilAbort, networkDown, push, server500, stubNarrowScreen } from './test/editWorld.tsx'
import { browserBack, currentLocation, json, pending, renderApp } from './test/helpers.tsx'
import { rowAct } from './test/rowAct.ts'
import { pressBack } from './test/LocationProbe.tsx'
import { freezeWhen, freezing } from './test/frozenOpen.ts'
import {
  DELETE,
  EDIT,
  MAIN_LIST,
  REPLIES,
  T,
  THIN_NAME,
  actionButton,
  closeButton,
  expectReplies,
  findMainRowWith,
  findReplyBox,
  findReplyRowWith,
  findThreadColumn,
  gate,
  jiroUser,
  mainItems,
  mainRowWith,
  mainSeqs,
  makeThreadWorld,
  noticeOf,
  openThread,
  openThreadByCount,
  queryThinInThread,
  queryThreadColumn,
  readonlyBoxWith,
  rep,
  replyBodies,
  replyBox,
  replyRowWith,
  replyRows,
  replySendButton,
  sendReply,
  setToday,
  settle,
  taroUser,
  thinInThread,
  threadColumn,
  tmk,
  trange,
  typeReply,
  type TMsg,
  type User,
} from './test/threadWorld.tsx'

// 「かたまり 8：スレッド（返信）」の画面のテスト（その 1：開く・送る・数・閉じる・URL・削除された親・断り・フォーカス）。
// 根拠は設計書だけ：features.md の F-14（スレッド）・F-13・F-11、screen-design.md の S-05（メッセージ 1 つの形・メッセージの操作・
// スレッドの列の細かいところ・いつもと違う状態）、requirements.md の Q-113〜Q-122。作った側のプログラムは見ていない。
// 偽物のサーバーは web/src/test/threadWorld.tsx（呼び出しの形は thread-contract.md）。
// ほかの画面からの知らせ・つなぎ直し・書きかけ・ログアウトは threads.sync.test.tsx。
//
// ============================================================================
// 全マス表（出来事 × 状況 × 結果）。どのマスも、右端のテスト名（describe 名の頭の記号＋ it）に 1 つ以上ある。
// 「広」＝広い幅、「狭」＝スマホの幅、「入」＝入っているチャンネル、「未入」＝入っていないパブリック。
// ----------------------------------------------------------------------------
// 出来事              | 状況                           | 画面の結果（出る文・フォーカス・URL）                                  | テスト
// ----------------------------------------------------------------------------
// 開く：スレッドで返信 | 広・入・返信 0 件              | 列が開く。見出し「スレッド」「# general」「スレッドを閉じる」・親・返信の入力欄（名前「返信」、薄い文「返信を書く」）・「送信」。区切りの線なし。フォーカス＝返信の入力欄。URL に ?thread=2 | OPEN-1, OPEN-4, URL-1
//                     | 広・入・返信あり               | 区切りの線「返信 2 件」・返信は古い順                                  | OPEN-2
//                     | 広・別のスレッドが開いている   | 列の中身が入れかわる。URL も入れかわる                                 | OPEN-9
//                     | 返信 60 件                     | 新しい 50 件。「さらに古いメッセージを読み込む」で古い分が足される       | OPEN-7
//                     | 本流の親が編集済み             | 列の親にも「（編集済み）」                                             | OPEN-6
//                     | 未入                           | 返信は読める。入力欄の代わりに「参加する」。フォーカス＝見出し「スレッド」 | NJ-1
// 開く：返信 n 件      | 広・入                         | 列が開く。閉じたら「返信 2 件」へフォーカス                             | OPEN-3, CLS-3
// 開く：URL           | ?thread=親（読み込み直し）      | 開いたまま（親・返信が出る）                                           | URL-2
//                     | ?thread=ない番号                | 「このメッセージは見つかりません。」＋「スレッドを閉じる」。入力欄なし。フォーカス＝見出し | REJ-6
//                     | ?thread=返信の番号              | 同上                                                                   | REJ-7
//                     | 別の会話の番号                  | 同上                                                                   | REJ-8
//                     | 読めない（500・通信が切れている）| 「スレッドを読み込めませんでした。」＋「もう一度試す」。本流は読める。押すと読み直す | LD-1, LD-2, LD-3
//                     | 古い分が読めない                | 「古いメッセージを読み込めませんでした。」＋「もう一度試す」。出ている分は残る | LD-4
//                     | 親が 0 件で消されていた         | 親の場所に「このメッセージは削除されました。」。入力欄なし。知らせの枠なし。フォーカス＝見出し | DEL-10
//                     | 狭                             | 会話の列は出ない。列だけ                                               | NAR-1, NAR-3
// 返信を送る          | 広・入                         | POST に parent_id。本流には出ない。親の「返信 〇〇 件」「最後の返信」が（知らせで）変わる | SND-1, SND-3, SND-4
//                     | 返事を待つ間                    | 薄い「送信中のメッセージ」「送っています…」。入力欄は空になり、次の文を書ける（L-204） | SND-2
//                     | 2 回押し                        | 送るのは 1 回                                                          | SND-5
//                     | 空・空白だけ・Enter・Shift+Enter| 送れない／送る／改行                                                   | SND-6
//                     | 4,001 文字                      | 薄いメッセージに残り理由が出る                                         | SND-7
//                     | 本流の書きかけがある            | 混ざらない（本流の入力欄は変わらない）                                  | SND-8
//                     | 通信が切れている・500           | 「送れませんでした」「もう一度送る」「取り消す」・入力欄の下の知らせ     | SND-9
//                     | 返事が来ない（20 秒）           | 同上                                                                   | SND-10
//                     | 「もう一度送る」2 回押し        | 同じ合言葉・同じ返信先。送るのは 1 回                                   | SND-11
//                     | 「取り消す」                    | 薄いメッセージが消える。文は戻らない。次は別の合言葉                     | SND-12
//                     | 直さないと送れない断り（422・合言葉違い）| 薄いメッセージに残り理由が出る。「入力欄に戻す」のあと、別の合言葉で送り直せる                  | SND-13
//                     | 親が消えた（0 件）・親がない     | 入力欄が消え「削除されました。」か「見つかりません。」。書いた文は知らせの枠に | REJ-1, REJ-2, REJ-3
//                     | 返信を親にした（422）           | 薄いメッセージに残り、「入力欄に戻す」で戻せる                              | REJ-4
//                     | 親が「削除されました」（返信あり）| 送れる                                                                | DEL-7
// 返信を直す・消す     | 自分／他人／オーナー            | 操作の出る人は本流と同じ                                               | RE-1
//                     | 保存・キャンセル・Esc            | 「（編集済み）」。親の数は変わらない。フォーカスは「編集」               | RE-2, RE-3
//                     | 削除                            | 確かめ→消える。親の数が減る。フォーカス＝次／スレッドの枠                | RE-4, RE-5
//                     | 本流とスレッドで編集               | それぞれ 1 つずつ                                                   | RE-6
//                     | 編集中・確かめの窓の中の Esc    | 窓・欄だけが閉じ、列は開いたまま                                        | CLS-7
//                     | マークダウン                    | 本流と同じに読む                                                        | RE-7
// 親が消される         | 返信あり（本流）                | 「このメッセージは削除されました」「返信 〇〇 件」。アバター・名前・時刻なし。操作は「スレッドで返信」だけ。続きのまとまりに入れない | DEL-1, DEL-2, DEL-3
//                     | 返信あり・最後の返信も消えた     | 本流から外れる                                                          | DEL-4
//                     | 返信あり（列を開いている）       | 列の親も「削除されました」。返信は残り、書ける                            | DEL-5
//                     | 自分で消す（返信あり）           | 本流が「削除されました」の形に                                           | DEL-6
//                     | 返信 0 件（列を開いている・書きかけあり）| 入力欄が消え、親の場所に文。知らせの枠＋文＋「閉じる」。本流から外れる | DEL-8
//                     | 同上・書きかけなし               | 知らせの枠は出ない                                                       | DEL-9
//                     | 本流で親が直される               | 列の親も置き換わる（「（編集済み）」）                                   | DEL-11
// ほかの人が返信する   | 広・入                          | → threads.sync.test.tsx                                                  | SYN-*
// チャンネルが消される | 列を開いている                  | 列も閉じる。知らせの枠                                                  | CH-1
// ログアウト           | 返信の書きかけ・編集中・薄いメッセージ | → threads.sync.test.tsx                                           | SYN-*
// 閉じる               | ボタン・Esc                     | 列が消える。URL から外れる。フォーカス＝押したボタン                     | CLS-1, CLS-2, URL-4
//                     | 押したボタンが消えていた         | 本流の枠 → 入力欄                                                      | CLS-4, CLS-5, CLS-6
//                     | 狭                             | 会話の列に戻る                                                          | NAR-2
// ほかの会話へ移る     | 列を開いている                  | 列が閉じ、URL から外れる。戻っても閉じたまま                             | URL-3, URL-5
// ----------------------------------------------------------------------------
// 設計書に決まりがなく、テストにしなかったもの（理由は報告）：読み込み中の仮の行（見分ける手がかりがない）・
// 「会話の列の 0 件のときの文」。
// ============================================================================

const POST_KEY = 'POST /api/workspaces/3/conversations/7/messages'
const REPLIES_2 = 'GET /api/workspaces/3/conversations/7/messages/2/replies'
const KEY_FORMAT = /^[A-Za-z0-9_-]{16,64}$/
const BUSY_EDIT = '編集中の文があります。保存するかキャンセルしてから、ほかのメッセージを直してください。'

// 断られた返信を、「入力欄に戻す」で戻す（L-204）。
const putBack = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await within(threadColumn()).findByRole('button', { name: '入力欄に戻す' }))

let scrollIntoView = vi.fn()

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  scrollIntoView = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
})

// 本流 1〜3（自分のもの）。返信 1001・1002 は、2 番への次郎の返信。
function withReplies(): TMsg[] {
  return [...trange(1, 3), rep(1001, 2), rep(1002, 2)]
}

async function open(opts: { messages?: TMsg[]; path?: string; isOwner?: boolean; cid?: number; channels?: ReturnType<typeof ch>[]; strict?: boolean } = {}) {
  const w = makeThreadWorld({ messages: opts.messages ?? withReplies(), isOwner: opts.isOwner, cid: opts.cid, channels: opts.channels })
  renderApp(opts.path ?? '/w/3/c/7', { strict: opts.strict })
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  return w
}

// 本流の「本文 n」の行の「スレッドで返信」を押して、列を開く。
async function openOf(user: User, text = '本文2') {
  const button = await openThread(user, mainRowWith(text))
  return { button, col: threadColumn() }
}

// 同じタブの読み込み直し（画面を消して、もう一度出す。タブに覚えたもの＝sessionStorage は残る）。
async function reloadAt(path: string) {
  cleanup()
  resetOutboxInFlight()
  renderApp(path)
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
}

// 押したボタンのあった行の中の、名前が name のボタンに、フォーカスがある。
async function expectFocusOnButtonIn(rowOf: () => HTMLElement, name: string | RegExp) {
  await waitFor(() => {
    const active = document.activeElement as HTMLElement
    expect(rowOf().contains(active)).toBe(true)
    expect(active).toHaveAccessibleName(name)
  })
}

// 返信の行の「編集」を押して、出てきた入力欄を返す。
async function startReplyEdit(user: User, row: HTMLElement) {
  await user.click(await actionButton(user, row, '編集'))
  return within(row).findByRole('textbox')
}

async function replaceText(user: User, box: HTMLElement, text: string) {
  await user.clear(box)
  await user.type(box, text)
}

// ---- OP：「スレッドで返信」が出る人（S-05「メッセージの操作」・Q-119） ----

describe('OP：「スレッドで返信」が出る人（S-05・F-14・Q-119）', () => {
  it('OP-1 本流の自分のメッセージに「スレッドで返信」が出る', async () => {
    const user = userEvent.setup()
    await open()
    const row = mainRowWith('本文1')
    await user.hover(row)
    expect(await within(row).findByRole('button', { name: 'スレッドで返信' })).toBeInTheDocument()
  })

  it('OP-2 ほかの人のメッセージ（オーナーでなくても）にも「スレッドで返信」が出る（会話に入っている人）', async () => {
    const user = userEvent.setup()
    await open({ messages: [tmk(1, { user: jiroUser }), tmk(2, { user: jiroUser })] })
    const row = mainRowWith('本文1')
    await user.hover(row)
    expect(await within(row).findByRole('button', { name: 'スレッドで返信' })).toBeInTheDocument()
  })

  it('OP-3 スレッドの列の返信には「スレッドで返信」が出ない（自分の返信には「編集」「削除」は出る）', async () => {
    const user = userEvent.setup()
    await open({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })], path: '/w/3/c/7?thread=2' })
    await findThreadColumn()
    const row = await findReplyRowWith('返信1001')
    await user.hover(row)
    expect(await within(row).findByRole('button', { name: '編集' })).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '削除' })).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'スレッドで返信' })).not.toBeInTheDocument()
  })

  it('OP-4 スレッドの列の親には、操作（編集・削除・スレッドで返信）が何も出ない（Q-119）', async () => {
    const user = userEvent.setup()
    // 親（2 番）は自分のメッセージ。オーナーでもある。それでも、列の親には出さない。
    // 返信のないスレッドにする（返信があると、オーナーには返信の「削除」が出る。RE-1。親の操作だけを見るため）。
    await open({ messages: trange(1, 3), path: '/w/3/c/7?thread=2', isOwner: true })
    const col = await findThreadColumn()
    const parent = within(col).getByText('本文2')
    await user.hover(parent)
    await user.click(parent)
    for (const name of ['編集', '削除', 'スレッドで返信']) {
      expect(within(col).queryByRole('button', { name })).not.toBeInTheDocument()
    }
  })

  it('OP-5 入っていないパブリックチャンネルでは「スレッドで返信」は出ない（会話に入っている人だけ）', async () => {
    const user = userEvent.setup()
    await open({
      messages: trange(1, 2),
      cid: 8,
      path: '/w/3/c/8',
      channels: [ch(7, 'general', { general: true }), ch(8, 'random', { joined: false })],
    })
    const row = mainRowWith('本文1')
    await user.hover(row)
    await user.click(row)
    expect(within(row).queryByRole('button', { name: 'スレッドで返信' })).not.toBeInTheDocument()
  })
})

// ---- VW：「返信 〇〇 件」と「最後の返信 〇〇」の見え方（F-14「見え方」「返信の数」「最後の返信の時刻」） ----

describe('VW：親の下の「返信 〇〇 件」と「最後の返信 〇〇」（F-14・Q-113）', () => {
  it('VW-1 返信が 0 件の親には、どちらも出ない', async () => {
    await open({ messages: trange(1, 3) })
    const row = mainRowWith('本文2')
    expect(within(row).queryByRole('button', { name: /返信 \d+ 件/ })).not.toBeInTheDocument()
    expect(row).not.toHaveTextContent('最後の返信')
  })

  it('VW-2 返信が 2 件ある親には、「返信 2 件」（ボタン）と「最後の返信 〇〇」が出る。返信は本流の一覧には出ない', async () => {
    await open()
    const row = mainRowWith('本文2')
    expect(within(row).getByRole('button', { name: /^返信 2 件/ })).toBeInTheDocument()
    expect(row).toHaveTextContent('最後の返信')
    expect(mainSeqs()).toEqual([1, 2, 3])
    expect(screen.queryByText(/返信100\d/)).not.toBeInTheDocument()
  })

  it.each<[string, Date, string, RegExp | null]>([
    ['今日：「14:05」', new Date(2026, 11, 11, 14, 5), '最後の返信 14:05', /最後の返信 (\d+年|\d+月)/],
    ['ほかの日：「12月9日 14:05」', new Date(2026, 11, 9, 14, 5), '最後の返信 12月9日 14:05', null],
    ['ほかの年：「2025年12月9日 14:05」', new Date(2025, 11, 9, 14, 5), '最後の返信 2025年12月9日 14:05', null],
  ])('VW-3 最後の返信の時刻の形（見ている人の時計）%s', async (_name, when, expected, notExpected) => {
    setToday(2026, 12, 11)
    await open({ messages: [...trange(1, 3), rep(1001, 2, { time: when.toISOString() })] })
    const row = mainRowWith('本文2')
    expect(row).toHaveTextContent(expected)
    if (notExpected !== null) {
      expect(row.textContent).not.toMatch(notExpected)
    }
  })

  it('VW-4 最後の返信の時刻は、消されていない返信のうち一番新しいもの。一番新しい返信が消されると、1 つ前の時刻になる', async () => {
    setToday(2026, 12, 11)
    const w = await open({
      messages: [
        ...trange(1, 3),
        rep(1001, 2, { time: new Date(2026, 11, 11, 9, 1).toISOString() }),
        rep(1002, 2, { time: new Date(2026, 11, 11, 15, 30).toISOString() }),
      ],
    })
    await connect()
    await settle()
    expect(mainRowWith('本文2')).toHaveTextContent('最後の返信 15:30')

    w.deleteExt(1002)
    push(noticeOf(w))

    await waitFor(() => expect(mainRowWith('本文2')).toHaveTextContent('最後の返信 09:01'))
    expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument()
  })
})

// ---- OPEN：スレッドの列を開く（F-14「スレッドの列」・S-05「スレッドの列の細かいところ」） ----

describe('OPEN：スレッドの列を開く', () => {
  it('OPEN-1 返信 0 件の親で「スレッドで返信」を押すと、列が開く：見出し「スレッド」・会話の名前・「スレッドを閉じる」・親・返信の入力欄・「送信」。区切りの線は出ない', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    const { col } = await openOf(user)

    expect(within(col).getByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
    expect(within(col).getByText('# general')).toBeInTheDocument()
    expect(within(col).getByRole('button', { name: 'スレッドを閉じる' })).toBeInTheDocument()
    expect(within(col).getByText('本文2')).toBeInTheDocument()
    const box = within(col).getByRole('textbox', { name: '返信' })
    expect(box).toHaveAttribute('placeholder', '返信を書く')
    expect(within(col).getByRole('button', { name: '送信' })).toBeInTheDocument()
    expect(within(col).queryByText(/^返信 \d+ 件$/)).not.toBeInTheDocument()
    // 本流の入力欄は、そのまま出ている（広い幅では会話の列の右に並ぶ）。
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
  })

  it('OPEN-2 返信のある親：親の下に区切りの線と「返信 2 件」、返信は古いものが上。親は本流と同じ形（名前・時刻）', async () => {
    const user = userEvent.setup()
    await open()
    const { col } = await openOf(user)

    await waitFor(() => expect(replyBodies()).toEqual(['返信1001', '返信1002']))
    expect(within(col).getByText(/^返信 2 件$/)).toBeInTheDocument()
    expect(within(col).getByText('山田 太郎')).toBeInTheDocument()
    expect(col.querySelector('time')).not.toBeNull()
  })

  it('OPEN-3 「返信 2 件」を押しても、同じ列が開く', async () => {
    const user = userEvent.setup()
    await open()
    await openThreadByCount(user, mainRowWith('本文2'), 2)

    await waitFor(() => expect(replyBodies()).toEqual(['返信1001', '返信1002']))
    expect(within(threadColumn()).getByText('本文2')).toBeInTheDocument()
  })

  it('OPEN-4 開いたら、フォーカスは返信の入力欄へ移る', async () => {
    const user = userEvent.setup()
    await open()
    await openOf(user)
    await waitFor(() => expect(replyBox()).toHaveFocus())
  })

  it('OPEN-5 開くとき、サーバーに親のスレッドを 1 回聞く（本流の読み込みとは別の呼び出し）', async () => {
    const user = userEvent.setup()
    const w = await open()
    await openOf(user)
    await waitFor(() => expect(replyBodies()).toHaveLength(2))
    expect(w.callsTo(REPLIES)).toHaveLength(1)
    expect(w.callsTo(REPLIES)[0]?.url).toBe('/api/workspaces/3/conversations/7/messages/2/replies')
  })

  it('OPEN-6 本流で「（編集済み）」の親は、列の親にも「（編集済み）」が出る', async () => {
    const user = userEvent.setup()
    await open({
      messages: [tmk(1), tmk(2, { edited_at: '2026-12-10T09:00:00.000Z', body: '直したあとの親', change_seq: 1 }), tmk(3), rep(1001, 2)],
    })
    const { col } = await openOf(user, '直したあとの親')
    await waitFor(() => expect(replyBodies()).toHaveLength(1))
    expect(within(col).getByText('直したあとの親')).toBeInTheDocument()
    expect(col).toHaveTextContent(T.EDITED)
  })

  it('OPEN-7 返信が 60 件：新しい 50 件が出て、一番上の「さらに古いメッセージを読み込む」で古い分が足される（上に足され、順番はそのまま）', async () => {
    const user = userEvent.setup()
    const many: TMsg[] = []
    for (let i = 1; i <= 60; i++) {
      many.push(rep(1000 + i, 2))
    }
    const w = await open({ messages: [...trange(1, 3), ...many] })
    const { col } = await openOf(user)

    await waitFor(() => expect(replyBodies()).toHaveLength(50))
    expect(replyBodies()[0]).toBe('返信1011')
    expect(replyBodies().at(-1)).toBe('返信1060')
    await user.click(within(col).getByRole('button', { name: T.OLDER }))

    await waitFor(() => expect(replyBodies()).toHaveLength(60))
    expect(replyBodies()[0]).toBe('返信1001')
    expect(replyBodies().at(-1)).toBe('返信1060')
    expect(w.callsTo(REPLIES).some((c) => c.url.endsWith('/replies?before=11'))).toBe(true)
    expect(within(col).queryByRole('button', { name: T.OLDER })).not.toBeInTheDocument()
  })

  it('OPEN-8 返信が 50 件以下なら、「さらに古いメッセージを読み込む」は出ない', async () => {
    const user = userEvent.setup()
    await open()
    const { col } = await openOf(user)
    await waitFor(() => expect(replyBodies()).toHaveLength(2))
    expect(within(col).queryByRole('button', { name: T.OLDER })).not.toBeInTheDocument()
  })

  it('OPEN-9 別の親の「スレッドで返信」を押すと、列の中身が入れかわる（親・返信・URL）', async () => {
    const user = userEvent.setup()
    await open({ messages: [...trange(1, 3), rep(1001, 2), rep(1002, 3, { body: '三番への返信' })] })
    await openOf(user, '本文2')
    await waitFor(() => expect(replyBodies()).toEqual(['返信1001']))

    await openThread(user, mainRowWith('本文3'))

    await waitFor(() => expect(within(threadColumn()).getByText('三番への返信')).toBeInTheDocument())
    expect(within(threadColumn()).queryByText('返信1001')).not.toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toContain('thread=3'))
    expect(currentLocation()).not.toContain('thread=2')
    await waitFor(() => expect(replyBox()).toHaveFocus())
  })
})

// ---- URL：場所（Q-117） ----

describe('URL：開いているスレッドは場所（?thread=親の番号）に入る（F-14・Q-117）', () => {
  it('URL-1 開くと、場所が /w/3/c/7?thread=2 になる', async () => {
    const user = userEvent.setup()
    await open()
    await openOf(user)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=2'))
  })

  it('URL-2 読み込み直しても（同じ場所を開き直しても）、そのスレッドが開いたまま（親・返信が出る）', async () => {
    const user = userEvent.setup()
    await open()
    await openOf(user)
    await waitFor(() => expect(replyBodies()).toHaveLength(2))

    await reloadAt(currentLocation())

    const col = await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toEqual(['返信1001', '返信1002']))
    expect(within(col).getByText('本文2')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=2'))
  })

  it('URL-3 リンクを開く：?thread=2 つきの場所を最初に開くと、そのスレッドが開く', async () => {
    await open({ path: '/w/3/c/7?thread=2' })
    const col = await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))
    expect(within(col).getByText('本文2')).toBeInTheDocument()
  })

  it('URL-4 閉じると、場所から ?thread が外れる', async () => {
    const user = userEvent.setup()
    await open()
    await openOf(user)
    await user.click(closeButton())
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('URL-5 ほかの会話へ移ると、列が閉じて、場所から外れる。元の会話に戻っても閉じたまま', async () => {
    const user = userEvent.setup()
    await open()
    await openOf(user)

    await user.click(await screen.findByRole('link', { name: /random/ }))
    await screen.findByRole('heading', { name: '# random' })

    expect(queryThreadColumn()).toBeNull()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))

    await user.click(await screen.findByRole('link', { name: /general/ }))
    await screen.findByRole('heading', { name: '# general' })
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
    expect(queryThreadColumn()).toBeNull()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })
})

// ---- CLS：閉じる・フォーカス（F-14「押したものが消えるとき」） ----

describe('CLS：閉じる・フォーカスの行き先（F-14）', () => {
  it('CLS-1 「スレッドを閉じる」を押すと列が消え、フォーカスは開くとき押した「スレッドで返信」へ戻る', async () => {
    const user = userEvent.setup()
    await open()
    await openOf(user)
    await user.click(closeButton())

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await expectFocusOnButtonIn(() => mainRowWith('本文2'), 'スレッドで返信')
  })

  it('CLS-2 Esc で閉じても同じ：フォーカスは押した「スレッドで返信」へ戻る', async () => {
    const user = userEvent.setup()
    await open()
    await openOf(user)
    await waitFor(() => expect(replyBox()).toHaveFocus())
    await user.keyboard('{Escape}')

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await expectFocusOnButtonIn(() => mainRowWith('本文2'), 'スレッドで返信')
  })

  it('CLS-3 「返信 2 件」から開いたときは、閉じると「返信 2 件」へ戻る', async () => {
    const user = userEvent.setup()
    await open()
    await openThreadByCount(user, mainRowWith('本文2'), 2)
    await user.click(closeButton())

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await expectFocusOnButtonIn(() => mainRowWith('本文2'), /^返信 2 件/)
  })

  it('CLS-4 押した「スレッドで返信」の親が（ほかで）消えて本流から外れていたら、閉じたとき、フォーカスは本流のメッセージの枠へ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await connect()
    await settle()
    await openOf(user)
    w.deleteExt(2)
    push(noticeOf(w))
    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))

    await user.click(closeButton())

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await waitFor(() => expect(screen.getByRole('region', { name: '会話のメッセージ' })).toHaveFocus())
  })

  it('CLS-5 本流のメッセージが 0 件になっていたら、フォーカスは入力欄へ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [tmk(1)] })
    await connect()
    await settle()
    await openOf(user, '本文1')
    w.deleteExt(1)
    push(noticeOf(w))
    await waitFor(() => expect(screen.getByText(/まだメッセージがありません/)).toBeInTheDocument())

    await user.click(closeButton())

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('CLS-6 リンク（URL）から開いて、押したボタンがないときに閉じたら、本流のメッセージの枠へ', async () => {
    const user = userEvent.setup()
    await open({ path: '/w/3/c/7?thread=2' })
    await findThreadColumn()
    await user.click(closeButton())

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await waitFor(() => expect(screen.getByRole('region', { name: '会話のメッセージ' })).toHaveFocus())
  })

  it('CLS-7 編集の欄・確かめの窓が開いているときの Esc は、そちらだけが閉じる（スレッドの列は開いたまま）', async () => {
    const user = userEvent.setup()
    await open({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })], path: '/w/3/c/7?thread=2' })
    await findThreadColumn()
    const row = await findReplyRowWith('返信1001')

    const box = await startReplyEdit(user, row)
    await replaceText(user, box, '直しかけ')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(within(replyRowWith('返信1001')).queryByRole('textbox')).not.toBeInTheDocument())
    expect(queryThreadColumn()).not.toBeNull()

    await user.click(await actionButton(user, replyRowWith('返信1001'), '削除'))
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(queryThreadColumn()).not.toBeNull()
  })

  // ここから 2 つは、作る途中で見つけた場面（テストの最初の一覧にはなかった。F-14「押したものが消えるとき」から）。
  it('CLS-8 開いているスレッドの「スレッドで返信」をもう一度押すと、フォーカスは返信の入力欄へ（列は作り直さない）', async () => {
    const user = userEvent.setup()
    const w = await open()
    await openOf(user)
    await waitFor(() => expect(replyBodies()).toHaveLength(2))
    const reads = w.callsTo(REPLIES).length

    await user.click(await actionButton(user, mainRowWith('本文2'), 'スレッドで返信'))

    await waitFor(() => expect(replyBox()).toHaveFocus())
    expect(w.callsTo(REPLIES)).toHaveLength(reads)
  })

  it('CLS-9 ブラウザの「戻る」で閉じたときも、フォーカスは開くとき押した「スレッドで返信」へ戻る（迷子にしない）', async () => {
    const user = userEvent.setup()
    await open()
    await openOf(user)
    await waitFor(() => expect(replyBox()).toHaveFocus())

    act(() => pressBack())

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await expectFocusOnButtonIn(() => mainRowWith('本文2'), 'スレッドで返信')
  })
})

// ---- SND：返信を送る（F-14「返信を送る」・F-11） ----

describe('SND：返信を送る', () => {
  it('SND-1 送ると、POST に本文・合言葉・返信先（parent_id）が付く', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await openOf(user)
    await sendReply(user, 'こんにちは')

    await waitFor(() => expect(w.posts()).toHaveLength(1))
    const [first] = w.posts()
    expect(first?.body).toBe('こんにちは')
    expect(first?.client_key).toMatch(KEY_FORMAT)
    expect(first?.parent_id).toBe(2)
  })

  it('SND-2 返事を待つ間：スレッドの列の中に薄い「送信中のメッセージ」と「送っています…」。入力欄は空になり、続きを書ける（空の間は「送信」を押せない）。本流には薄いメッセージは出ない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    const g = gate()
    w.on(POST_KEY, g.handler)
    const { col } = await openOf(user)
    const box = await sendReply(user, 'ゆっくり')

    const thin = await within(col).findByRole('listitem', { name: '送信中のメッセージ' })
    expect(within(thin).getByText('ゆっくり')).toBeInTheDocument()
    expect(within(thin).getByRole('status')).toHaveTextContent(T.SENDING)
    expect(box).toHaveValue('')
    expect(box).not.toHaveAttribute('readonly')
    expect(replySendButton()).toBeDisabled()
    expect(screen.getAllByRole('listitem', { name: THIN_NAME })).toHaveLength(1)
    g.open()
    await waitFor(() => expect(queryThinInThread()).toBeNull())
  })

  it('SND-3 送れたら、薄いメッセージが消えて返信が 1 つ出る。本流には出ない。入力欄は使える', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    await openOf(user)
    const box = await sendReply(user, 'とどいた返信')

    expect(await findReplyRowWith('とどいた返信')).toBeInTheDocument()
    await waitFor(() => expect(queryThinInThread()).toBeNull())
    expect(replyRows()).toHaveLength(1)
    expect(box).not.toHaveAttribute('readonly')
    expect(box).toHaveValue('')
    // 本流：番号の並びは変わらず、返信の本文も出ない。
    expect(mainSeqs()).toEqual([1, 2, 3])
    expect(mainItems().some((li) => (li.textContent ?? '').includes('とどいた返信'))).toBe(false)
  })

  it('SND-4 送ったあと、知らせ message_changed で、親の下の「返信 〇〇 件」と「最後の返信」が出る（0 件 → 1 件 → 2 件）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await connect()
    await settle()
    await openOf(user)
    expect(mainRowWith('本文2')).not.toHaveTextContent('最後の返信')

    await sendReply(user, 'ひとつめ')
    await findReplyRowWith('ひとつめ')
    push(noticeOf(w))

    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument())
    expect(mainRowWith('本文2')).toHaveTextContent('最後の返信')
    // 本流の通し番号の取り直し（after=）は動かさない（返信のたびに本流を読み直さない）。
    const mainReads = w.count(/^GET \/api\/workspaces\/3\/conversations\/7\/messages\?after=/)

    await sendReply(user, 'ふたつめ')
    await findReplyRowWith('ふたつめ')
    push(noticeOf(w))
    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 2 件/ })).toBeInTheDocument())
    expect(w.count(/^GET \/api\/workspaces\/3\/conversations\/7\/messages\?after=/)).toBe(mainReads)
  })

  it('SND-5 「送信」の 2 回押し・Enter の連打でも、送るのは 1 回', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    const g = gate()
    w.on(POST_KEY, g.handler)
    await openOf(user)
    const box = await typeReply(user, 'ひとつだけ')
    await user.dblClick(replySendButton())
    await user.type(box, '{Enter}')
    await user.type(box, 'あ{Enter}')

    expect(w.posts()).toHaveLength(1)
    g.open()
    await findReplyRowWith('ひとつだけ')
    expect(w.posts()).toHaveLength(1)
  })

  it('SND-6 空・空白だけは「送信」を押せず、Enter でも送らない。Enter で送り、Shift+Enter は改行', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await openOf(user)
    const box = await findReplyBox()

    expect(replySendButton()).toBeDisabled()
    await user.type(box, '   ')
    expect(replySendButton()).toBeDisabled()
    await user.keyboard('{Enter}')
    expect(w.posts()).toHaveLength(0)

    await user.clear(box)
    await user.type(box, '1 行目')
    await user.keyboard('{Shift>}{Enter}{/Shift}')
    expect(box).toHaveValue('1 行目\n')
    expect(w.posts()).toHaveLength(0)
    await user.keyboard('2 行目{Enter}')

    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(w.posts()[0]?.body).toBe('1 行目\n2 行目')
  })

  it('SND-7 4,001 文字：薄いメッセージの下に「メッセージは 4,000 文字までにしてください」。「入力欄に戻す」で戻せる', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    await openOf(user)
    const box = await findReplyBox()
    const long = 'あ'.repeat(4001)
    fireEvent.change(box, { target: { value: long } })
    await user.click(replySendButton())

    expect(await within(threadColumn()).findByText('メッセージは 4,000 文字までにしてください')).toBeInTheDocument()
    expect(box).toHaveValue('')
    await putBack(user)
    expect(box).toHaveValue(long)
    expect(queryThinInThread()).toBeNull()
    expect(box).not.toHaveAttribute('readonly')
  })

  it('SND-8 本流の書きかけがあっても、返信とは混ざらない：返信を送っても本流の入力欄の文は残り、本流には何も送らない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    const main = await screen.findByRole('textbox', { name: 'メッセージ' })
    await user.type(main, '本流の書きかけ')
    await openOf(user)
    await sendReply(user, '返信だけ')

    await findReplyRowWith('返信だけ')
    expect(main).toHaveValue('本流の書きかけ')
    expect(w.posts()).toHaveLength(1)
    expect(w.posts()[0]?.parent_id).toBe(2)
    expect(replyBox()).toHaveValue('')
  })

  it.each<[string, ReturnType<typeof makeThreadWorld>['overrides'][string]]>([
    ['届かない（fetch が失敗）', networkDown],
    ['サーバーの中の失敗（500）', server500],
  ])('SND-9 %s → 薄いメッセージが残り、「送れませんでした」「もう一度送る」「取り消す」と、入力欄の下の知らせ。入力欄には次の文を書ける', async (_name, failure) => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    w.on(POST_KEY, failure)
    const { col } = await openOf(user)
    const box = await sendReply(user, '届かない返信')

    await waitFor(() => expect(within(thinInThread()).getByRole('alert')).toBeInTheDocument())
    const thin = thinInThread()
    expect(thin).toHaveAccessibleName('送れなかったメッセージ')
    expect(within(thin).getByText('届かない返信')).toBeInTheDocument()
    expect(within(thin).getByRole('alert')).toHaveTextContent(T.FAILED)
    expect(within(thin).getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(within(thin).getByRole('button', { name: '取り消す' })).toBeInTheDocument()
    expect(box).not.toHaveAttribute('readonly')
    expect(box).toHaveValue('')
    expect(within(col).getByText(T.FAILED_NOTICE).closest('[role="status"]')).not.toBeNull()
  })

  it('SND-10 20 秒返事がないときも、「送れませんでした」の形になる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = await open({ messages: trange(1, 3) })
    // 送った瞬間（偽のサーバーが頼みを受けた瞬間＝製品が 20 秒の待ちを置いた瞬間）に印をつけ、20 秒のちょうど前後で見る
    // （画面設計書 5・L-73・Q-563。20 秒の待ちはどの頼みも置くので、長さでは見分けず、この頼みで見分ける）。
    w.on(POST_KEY, freezing(hangUntilAbort))
    await openOf(user)
    const sending = () => within(within(threadColumn()).getByRole('listitem', { name: '送信中のメッセージ' })).getByText(T.SENDING)
    const clock = await freezeWhen(async () => {
      await sendReply(user, '返事がない返信')
      await within(threadColumn()).findByRole('listitem', { name: '送信中のメッセージ' })
    })
    expect(sending()).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
    })
    expect(sending()).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 20 秒ちょうどで、もう送れなかった形になっている（時計を戻す前に見る）。
    expect(within(thinInThread()).getByRole('alert')).toHaveTextContent(T.FAILED)
    clock.resume()
  })

  it('SND-11 「もう一度送る」は、同じ合言葉・同じ本文・同じ返信先で送る。表示は「送っています…」に戻り、2 回押しても送るのは 1 回（合計 2 回）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    const g = gate()
    let n = 0
    w.on(POST_KEY, (b, s) => (++n === 1 ? networkDown(b, s) : g.handler(b, s)))
    await openOf(user)
    await sendReply(user, 'もういちど')
    await waitFor(() => expect(within(thinInThread()).getByRole('alert')).toBeInTheDocument())

    await user.dblClick(within(thinInThread()).getByRole('button', { name: 'もう一度送る' }))

    await waitFor(() => expect(within(thinInThread()).getByText(T.SENDING)).toBeInTheDocument())
    expect(w.posts()).toHaveLength(2)
    const [a, b] = w.posts()
    expect(b?.client_key).toBe(a?.client_key)
    expect(b?.body).toBe('もういちど')
    expect(b?.parent_id).toBe(2)
    g.open()
    await findReplyRowWith('もういちど')
    expect(queryThinInThread()).toBeNull()
    expect(w.posts()).toHaveLength(2)
    expect(replyRows()).toHaveLength(1)
  })

  it('SND-12 「取り消す」は、薄いメッセージを捨てる。文は入力欄に戻さず、入力欄は使える。次の文は別の合言葉で、返信先は同じ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    let n = 0
    w.on(POST_KEY, (b, s) => (++n === 1 ? networkDown(b, s) : undefined))
    await openOf(user)
    const box = await sendReply(user, 'まえの文')
    await waitFor(() => expect(within(thinInThread()).getByRole('alert')).toBeInTheDocument())

    await user.click(within(thinInThread()).getByRole('button', { name: '取り消す' }))

    await waitFor(() => expect(queryThinInThread()).toBeNull())
    expect(box).toHaveValue('')
    expect(box).not.toHaveAttribute('readonly')
    await user.type(box, 'つぎの文')
    await user.click(replySendButton())
    await findReplyRowWith('つぎの文')
    const [first, second] = w.posts()
    expect(second?.client_key).not.toBe(first?.client_key)
    expect(second?.parent_id).toBe(2)
    expect(replyRows()).toHaveLength(1)
  })

  it.each<[string, () => Response, string]>([
    [
      '422 validation（本文が決まりに合わない）',
      () => json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージは 4,000 文字までにしてください' } }),
      'メッセージは 4,000 文字までにしてください',
    ],
    ['409 client_key_mismatch（合言葉が合わない）', () => json(409, { code: 'client_key_mismatch', message: '合言葉が合いません' }), T.MISMATCH],
  ])('SND-13 直さないと送れない断り：%s → 薄いメッセージに残る。「入力欄に戻す」で戻すと理由も出る。別の合言葉で送れる', async (_name, rejection, reason) => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    let n = 0
    w.on(POST_KEY, () => (++n === 1 ? rejection() : undefined))
    await openOf(user)
    const box = await sendReply(user, 'なおす前の文')

    await putBack(user)
    expect(await within(threadColumn()).findByText(reason)).toBeInTheDocument()
    expect(box).toHaveValue('なおす前の文')
    expect(queryThinInThread()).toBeNull()
    expect(within(threadColumn()).queryByRole('button', { name: 'もう一度送る' })).not.toBeInTheDocument()
    expect(box).not.toHaveAttribute('readonly')

    await user.click(replySendButton())
    await findReplyRowWith('なおす前の文')
    const [first, second] = w.posts()
    expect(second?.client_key).not.toBe(first?.client_key)
    expect(second?.parent_id).toBe(2)
  })
})

// ---- REJ：3 つの断り・見つからない・読み込めない（F-14） ----

describe('REJ：親が見つからない・消えた・返信だった（F-14「親が消えたあとの返信」「返信先が見つからない」）', () => {
  it('REJ-1 送ったとき parent_deleted で断られる：入力欄が消え、親の場所に「このメッセージは削除されました。」。書いた文は知らせの枠に、選んでコピーできる形で出る。「閉じる」がある', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    const { col } = await openOf(user)
    await typeReply(user, '送る前に消された')
    w.deleteExt(2)
    await user.click(replySendButton())

    await waitFor(() => expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument())
    expect(within(col).getByText(T.PARENT_DELETED_DOT)).toBeInTheDocument()
    expect(screen.getByText(T.DELETED_NOTICE)).toBeInTheDocument()
    const copy = readonlyBoxWith('送る前に消された')
    expect(copy).toBeDefined()
    expect(copy).toHaveAccessibleName('書いていた文')
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
    expect(queryThinInThread()).toBeNull()
    expect(w.posts()).toHaveLength(1)
  })

  it('REJ-2 知らせの枠の「閉じる」を押すと、枠と文が消え、フォーカスはスレッドの列の見出しへ移る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await openOf(user)
    await typeReply(user, '捨てる文')
    w.deleteExt(2)
    await user.click(replySendButton())
    await screen.findByText(T.DELETED_NOTICE)

    await user.click(screen.getByRole('button', { name: '閉じる' }))

    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
    expect(readonlyBoxWith('捨てる文')).toBeUndefined()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'スレッド' })).toHaveFocus())
  })

  it('REJ-3 送ったとき parent_not_found で断られる：列に「このメッセージは見つかりません。」。入力欄は出ない。書いた文は知らせの枠に残る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    let n = 0
    w.on(POST_KEY, () =>
      ++n === 1 ? json(404, { code: 'parent_not_found', message: T.PARENT_NOT_FOUND_MSG }) : undefined,
    )
    const { col } = await openOf(user)
    await sendReply(user, 'ない親への文')

    expect(await within(col).findByText(T.NOT_FOUND)).toBeInTheDocument()
    expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
    await waitFor(() => expect(readonlyBoxWith('ない親への文')).toBeDefined())
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
  })

  it('REJ-4 送ったとき parent_is_reply で断られる（画面を通さない返信）：薄いメッセージに残り、入力欄に戻せる。列は壊れない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    let n = 0
    w.on(POST_KEY, () => (++n === 1 ? json(422, { code: 'parent_is_reply', message: T.PARENT_IS_REPLY_MSG }) : undefined))
    await openOf(user)
    const box = await sendReply(user, '返信への返信')

    await putBack(user)
    expect(box).toHaveValue('返信への返信')
    expect(queryThinInThread()).toBeNull()
    expect(queryThreadColumn()).not.toBeNull()
  })

  it('REJ-5 見つからないスレッドには、書いていた文がなければ知らせの枠は出ない', async () => {
    await open({ path: '/w/3/c/7?thread=99' })
    const col = await findThreadColumn()
    expect(await within(col).findByText(T.NOT_FOUND)).toBeInTheDocument()
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
  })

  it('REJ-6 ない番号のスレッドを開く：「このメッセージは見つかりません。」と閉じるボタン。入力欄は出さない。フォーカスは見出しへ', async () => {
    const user = userEvent.setup()
    await open({ path: '/w/3/c/7?thread=99' })
    const col = await findThreadColumn()

    expect(await within(col).findByText(T.NOT_FOUND)).toBeInTheDocument()
    expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
    await waitFor(() => expect(within(col).getByRole('heading', { name: 'スレッド' })).toHaveFocus())
    await user.click(within(col).getByRole('button', { name: 'スレッドを閉じる' }))
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('REJ-7 返信の番号を親にしたスレッド（?thread=1001）も、同じ「見つかりません。」', async () => {
    await open({ path: '/w/3/c/7?thread=1001' })
    const col = await findThreadColumn()
    expect(await within(col).findByText(T.NOT_FOUND)).toBeInTheDocument()
    expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
  })

  it('REJ-8 ほかの会話のメッセージの番号（会話 8 で ?thread=2）も、同じ「見つかりません。」', async () => {
    // 偽物のサーバーでは、メッセージを持つのは会話 7 だけ。会話 8 を開いて、会話 7 の 2 番を親にする。
    makeThreadWorld({ messages: withReplies() })
    renderApp('/w/3/c/8?thread=2')
    const col = await findThreadColumn()
    expect(await within(col).findByText(T.NOT_FOUND)).toBeInTheDocument()
    expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
  })
})

// ---- LD：読み込めなかったとき（F-14「スレッドの列の読み込みに失敗」） ----

describe('LD：スレッドの読み込みに失敗（F-14・F-11「読み込めなかったとき」）', () => {
  it.each<[string, ReturnType<typeof makeThreadWorld>['overrides'][string]]>([
    ['500（サーバーの中の失敗）', server500],
    ['通信が切れている', networkDown],
  ])('LD-1 %s → 列の中に「スレッドを読み込めませんでした。」と「もう一度試す」。0 件とは出さない。押すと読み直し、出る', async (_name, failure) => {
    const user = userEvent.setup()
    const w = await open()
    let n = 0
    w.on(REPLIES_2, (b, s) => (++n === 1 ? failure(b, s) : undefined))
    await openOf(user)
    const col = threadColumn()

    expect(await within(col).findByText(T.LOAD_FAILED)).toBeInTheDocument()
    expect(within(col).queryByText(/^返信 \d+ 件$/)).not.toBeInTheDocument()
    expect(replyBodies()).toEqual([])
    await user.click(within(col).getByRole('button', { name: T.RETRY }))

    await waitFor(() => expect(replyBodies()).toEqual(['返信1001', '返信1002']))
    expect(within(col).queryByText(T.LOAD_FAILED)).not.toBeInTheDocument()
    expect(w.callsTo(REPLIES)).toHaveLength(2)
  })

  it('LD-2 スレッドが読めなくても、本流は読めたまま（本流の一覧は変わらない）', async () => {
    const user = userEvent.setup()
    const w = await open()
    w.on(REPLIES_2, server500)
    await openOf(user)
    await within(threadColumn()).findByText(T.LOAD_FAILED)
    expect(mainSeqs()).toEqual([1, 2, 3])
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
  })

  it('LD-3 開いたときの読み込みを待つ間、開いたことは分かる（見出しと「スレッドを閉じる」は出ている）。閉じられる', async () => {
    const user = userEvent.setup()
    const w = await open()
    const g = gate()
    w.on(REPLIES_2, g.handler)
    await openOf(user)

    expect(screen.getByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
    await user.click(closeButton())
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    g.open()
    await settle()
    expect(queryThreadColumn()).toBeNull()
  })

  it('LD-4 古い分の読み込みに失敗：一番上に「古いメッセージを読み込めませんでした。」。出ている分は消えず、ボタンの名前が「もう一度試す」に変わり、押すと読める', async () => {
    const user = userEvent.setup()
    const many: TMsg[] = []
    for (let i = 1; i <= 60; i++) {
      many.push(rep(1000 + i, 2))
    }
    const w = await open({ messages: [...trange(1, 3), ...many] })
    let n = 0
    w.on('GET /api/workspaces/3/conversations/7/messages/2/replies?before=11', (b, s) => (++n === 1 ? server500(b, s) : undefined))
    const { col } = await openOf(user)
    await waitFor(() => expect(replyBodies()).toHaveLength(50))

    await user.click(within(col).getByRole('button', { name: T.OLDER }))

    expect(await screen.findByText(/^#\S+ の古いメッセージを読み込めませんでした。/)).toBeInTheDocument()
    expect(replyBodies()).toHaveLength(50)
    await user.click(within(col).getByRole('button', { name: T.RETRY }))
    await waitFor(() => expect(replyBodies()).toHaveLength(60))
  })
})

// ---- DEL：親が消される（F-14「親が削除済み」・Q-116・Q-120） ----

// 2 番の親が消されていて、消されていない返信が 2 つある（change_seq 1）。
function deletedParentWithReplies(): TMsg[] {
  return [tmk(1, { time: at(10) }), tmk(2, { deleted: true, body: '', time: at(11), change_seq: 1 }), tmk(3, { time: at(12) }), rep(1001, 2), rep(1002, 2)]
}

describe('DEL：親が消される', () => {
  it('DEL-1 消されて返信が残る親（本流）：「このメッセージは削除されました」と「返信 2 件」「最後の返信」。アバター・名前・時刻はなく、操作は「スレッドで返信」だけ（オーナーでも「編集」「削除」は出ない）', async () => {
    const user = userEvent.setup()
    await open({ messages: deletedParentWithReplies(), isOwner: true })
    const row = await findMainRowWith(T.PARENT_DELETED)

    expect(row).toHaveTextContent(T.PARENT_DELETED)
    expect(within(row).getByRole('button', { name: /^返信 2 件/ })).toBeInTheDocument()
    expect(row).toHaveTextContent('最後の返信')
    expect(row.querySelector('time')).toBeNull()
    expect(row.textContent).not.toContain('山田 太郎')
    expect(row.textContent).not.toContain('山')
    await user.hover(row)
    await user.click(row)
    expect(await within(row).findByRole('button', { name: 'スレッドで返信' })).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: '削除' })).not.toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'リアクションを付ける' })).not.toBeInTheDocument()
  })

  it('DEL-2 同じ人の続きのまとまりには入れない：消された親を「ないもの」として、前後を決める（1 番と 3 番は 2 分差なので、3 番は名前を省く）', async () => {
    await open({ messages: deletedParentWithReplies() })
    await findMainRowWith(T.PARENT_DELETED)

    expect(within(mainRowWith('本文1')).getByText('山田 太郎')).toBeInTheDocument()
    expect(within(mainRowWith('本文3')).queryByText('山田 太郎')).not.toBeInTheDocument()
  })

  it('DEL-3 本流の一覧に、消された親は 1 つだけ。返信は出ない', async () => {
    await open({ messages: deletedParentWithReplies() })
    await findMainRowWith(T.PARENT_DELETED)
    expect(mainItems().filter((li) => (li.textContent ?? '').includes(T.PARENT_DELETED))).toHaveLength(1)
    expect(mainSeqs()).toEqual([1, 3])
    expect(screen.queryByText(/返信100\d/)).not.toBeInTheDocument()
  })

  it('DEL-4 最後の返信も消されたら、知らせで、消された親が本流から外れる（途中は「返信 1 件」）', async () => {
    const w = await open({ messages: deletedParentWithReplies() })
    await connect()
    await settle()
    await findMainRowWith(T.PARENT_DELETED)

    w.deleteExt(1001)
    push(noticeOf(w))
    await waitFor(() => expect(within(mainRowWith(T.PARENT_DELETED)).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument())

    w.deleteExt(1002)
    push(noticeOf(w))
    await waitFor(() => expect(mainItems().some((li) => (li.textContent ?? '').includes(T.PARENT_DELETED))).toBe(false))
    expect(mainSeqs()).toEqual([1, 3])
  })

  it('DEL-5 列を開いている間に、ほかで親が消された（返信あり）：本流も列の親も「このメッセージは削除されました」に変わる。返信は残り、入力欄も残る（書ける）', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    const { col } = await openOf(user)
    await waitFor(() => expect(replyBodies()).toHaveLength(2))

    w.deleteExt(2)
    push(noticeOf(w))

    await waitFor(() => expect(within(col).getByText(T.PARENT_DELETED)).toBeInTheDocument())
    expect(within(col).queryByText('本文2')).not.toBeInTheDocument()
    expect(replyBodies()).toEqual(['返信1001', '返信1002'])
    expect(within(col).getByRole('textbox', { name: '返信' })).toBeInTheDocument()
    await waitFor(() => expect(within(mainRowWith(T.PARENT_DELETED)).getByRole('button', { name: /^返信 2 件/ })).toBeInTheDocument())
    expect(within(col).queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
  })

  it('DEL-6 自分で親を消す（返信あり）：確かめ → 「削除する」で、本流が「削除されました」の形に変わり、「返信 2 件」は残る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await user.click(await actionButton(user, mainRowWith('本文2'), '削除'))
    await user.click(await screen.findByRole('button', { name: '削除する' }))

    const row = await findMainRowWith(T.PARENT_DELETED)
    expect(within(row).getByRole('button', { name: /^返信 2 件/ })).toBeInTheDocument()
    expect(w.count(DELETE)).toBe(1)
    expect(mainSeqs()).toEqual([1, 3])
  })

  it('DEL-7 消されて返信が残る親には、新しい返信を書ける（スレッドの会話は続けられる）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: deletedParentWithReplies(), path: '/w/3/c/7?thread=2' })
    const col = await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))
    expect(within(col).getByText(T.PARENT_DELETED)).toBeInTheDocument()

    await sendReply(user, '消えた親への続き')

    await findReplyRowWith('消えた親への続き')
    expect(w.posts()).toHaveLength(1)
    expect(w.posts()[0]?.parent_id).toBe(2)
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
  })

  it('DEL-8 列を開いている間に、ほかで親が消されて返信が 0 件になった（書きかけあり）：入力欄が消え、親の場所に「このメッセージは削除されました。」。知らせの枠に書いていた文と「閉じる」。本流から外れる。フォーカスは列の中に残る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await connect()
    await settle()
    const { col } = await openOf(user)
    const box = await typeReply(user, 'かきかけの返信')
    expect(box).toHaveFocus()

    w.deleteExt(2)
    push(noticeOf(w))

    await waitFor(() => expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument())
    expect(within(col).getByText(T.PARENT_DELETED_DOT)).toBeInTheDocument()
    expect(screen.getByText(T.DELETED_NOTICE)).toBeInTheDocument()
    expect(readonlyBoxWith('かきかけの返信')).toBeDefined()
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))
    await waitFor(() => expect(col.contains(document.activeElement)).toBe(true))
  })

  it('DEL-9 同じ場面で、書いていた文がなければ、知らせの枠は出ない（親の場所の文だけ）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await connect()
    await settle()
    const { col } = await openOf(user)
    await waitFor(() => expect(replyBox()).toHaveFocus())

    w.deleteExt(2)
    push(noticeOf(w))

    await waitFor(() => expect(within(col).getByText(T.PARENT_DELETED_DOT)).toBeInTheDocument())
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
    expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
    await waitFor(() => expect(col.contains(document.activeElement)).toBe(true))
  })

  it('DEL-10 開く前から、返信 0 件で消されていた親（?thread=2）：親の場所に「このメッセージは削除されました。」。入力欄なし。知らせの枠なし。フォーカスは見出しへ', async () => {
    await open({ messages: [tmk(1), tmk(2, { deleted: true, body: '', change_seq: 1 }), tmk(3)], path: '/w/3/c/7?thread=2' })
    const col = await findThreadColumn()

    expect(await within(col).findByText(T.PARENT_DELETED_DOT)).toBeInTheDocument()
    expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
    await waitFor(() => expect(within(col).getByRole('heading', { name: 'スレッド' })).toHaveFocus())
  })

  it('DEL-11 本流で親が直されると、開いているスレッドの列の親にも、直した本文と「（編集済み）」がすぐ出る', async () => {
    const user = userEvent.setup()
    await open()
    const { col } = await openOf(user)
    await waitFor(() => expect(replyBodies()).toHaveLength(2))

    const row = mainRowWith('本文2')
    const box = await startReplyEdit(user, row)
    await replaceText(user, box, '直した親の本文')
    await user.click(within(row).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(within(col).getByText('直した親の本文')).toBeInTheDocument())
    expect(col).toHaveTextContent(T.EDITED)
    expect(within(col).queryByText('本文2')).not.toBeInTheDocument()
  })
})

// ---- RE：返信の編集・削除・マークダウン（F-14「返信でできること」・F-13） ----

describe('RE：返信の編集・削除・マークダウン', () => {
  const mine = () => [...trange(1, 3), rep(1001, 2, { user: taroUser }), rep(1002, 2, { user: jiroUser })]

  it('RE-1 操作の出る人は本流と同じ：自分の返信に「編集」「削除」。他人の返信には出ない。オーナーは他人の返信に「削除」だけ', async () => {
    const user = userEvent.setup()
    await open({ messages: mine(), path: '/w/3/c/7?thread=2', isOwner: true })
    await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))

    const own = replyRowWith('返信1001')
    await user.hover(own)
    expect(await within(own).findByRole('button', { name: '編集' })).toBeInTheDocument()
    expect(within(own).getByRole('button', { name: '削除' })).toBeInTheDocument()
    const other = replyRowWith('返信1002')
    await user.hover(other)
    expect(await within(other).findByRole('button', { name: '削除' })).toBeInTheDocument()
    expect(within(other).queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
  })

  it('RE-1b オーナーでなければ、他人の返信には何も出ない', async () => {
    const user = userEvent.setup()
    await open({ messages: mine(), path: '/w/3/c/7?thread=2' })
    await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))
    const other = replyRowWith('返信1002')
    await user.hover(other)
    await user.click(other)
    expect(within(other).queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
    expect(within(other).queryByRole('button', { name: '削除' })).not.toBeInTheDocument()
  })

  it('RE-2 返信を直して保存：直した本文と「（編集済み）」が出る。サーバーには本文と、編集を始めたときの版を送る。親の「返信 2 件」は変わらず、フォーカスは「編集」へ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: mine(), path: '/w/3/c/7?thread=2' })
    await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))

    const row = replyRowWith('返信1001')
    const box = await startReplyEdit(user, row)
    expect(box).toHaveValue('返信1001')
    await replaceText(user, box, '直した返信')
    await user.click(within(row).getByRole('button', { name: '保存' }))

    const after = await findReplyRowWith('直した返信')
    expect(after).toHaveTextContent(T.EDITED)
    expect(w.callsTo(EDIT)).toHaveLength(1)
    expect(w.callsTo(EDIT)[0]?.url).toContain('/messages/1001/edit')
    expect(w.callsTo(EDIT)[0]?.body).toEqual({ body: '直した返信', base: 0, mentions: [], mention_channel: false })
    expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 2 件/ })).toBeInTheDocument()
    await waitFor(() => expect(within(after).getByRole('button', { name: '編集' })).toHaveFocus())
  })

  it('RE-3 「キャンセル」と Esc：元のまま、サーバーには送らず、フォーカスは「編集」へ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: mine(), path: '/w/3/c/7?thread=2' })
    await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))

    const row = replyRowWith('返信1001')
    const box = await startReplyEdit(user, row)
    await replaceText(user, box, '捨てる')
    await user.click(within(row).getByRole('button', { name: 'キャンセル' }))
    await waitFor(() => expect(within(replyRowWith('返信1001')).getByRole('button', { name: '編集' })).toHaveFocus())

    const box2 = await startReplyEdit(user, replyRowWith('返信1001'))
    await replaceText(user, box2, '捨てる 2')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(within(replyRowWith('返信1001')).getByRole('button', { name: '編集' })).toHaveFocus())
    expect(w.count(EDIT)).toBe(0)
    expect(replyRowWith('返信1001')).not.toHaveTextContent(T.EDITED)
  })

  it('RE-4 返信を消す：確かめの窓 → 「削除する」で、返信が列から消える。知らせで、親の「返信 2 件」が「返信 1 件」になる。消えたあと、フォーカスは次の返信の行へ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: mine(), path: '/w/3/c/7?thread=2' })
    await connect()
    await settle()
    await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))

    await user.click(await actionButton(user, replyRowWith('返信1001'), '削除'))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('メッセージを削除しますか？')).toBeInTheDocument()
    expect(within(dialog).getByText('元に戻せません。')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))

    await expectReplies(['返信1002'])
    expect(w.callsTo(DELETE)).toHaveLength(1)
    expect(w.callsTo(DELETE)[0]?.url).toContain('/messages/1001/delete')
    push(noticeOf(w))
    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument())
    await waitFor(() => expect(replyRowWith('返信1002').contains(document.activeElement)).toBe(true))
  })

  it('RE-5 最後の 1 件の返信を消したら、フォーカスはスレッドの枠へ（親の文が残るため。Q-756）。親の「返信 〇〇 件」は消える', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })], path: '/w/3/c/7?thread=2' })
    await connect()
    await settle()
    await findThreadColumn()
    await findReplyRowWith('返信1001')

    await user.click(await actionButton(user, replyRowWith('返信1001'), '削除'))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '削除する' }))

    await expectReplies([])
    await waitFor(() => expect(screen.getByRole('region', { name: 'スレッドのメッセージ' })).toHaveFocus())
    push(noticeOf(w))
    await waitFor(() => expect(within(mainRowWith('本文2')).queryByRole('button', { name: /返信 \d+ 件/ })).not.toBeInTheDocument())
    expect(mainRowWith('本文2')).not.toHaveTextContent('最後の返信')
  })

  it('RE-5b 返信が 0 件のスレッドで、見つからないの文の「閉じる」を押したら、フォーカスはスレッドの枠へ（親の文が残るため。F-19・Q-756）', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3), path: '/w/3/c/7?thread=2&thread_at=9999' })
    const col = await findThreadColumn()

    const notice = await waitFor(() => {
      const el = col.querySelector<HTMLElement>('.jump-missing')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    await user.click(within(notice).getByRole('button', { name: '閉じる' }))
    await waitFor(() => expect(screen.getByRole('region', { name: 'スレッドのメッセージ' })).toHaveFocus())
  })

  it('RE-6 編集を始められるのは、本流とスレッドの列で 1 つずつ：本流で編集中でも、列の返信は編集できる。列の中で 2 つ目を始めようとすると「編集中の文があります。…」', async () => {
    const user = userEvent.setup()
    await open({
      messages: [...trange(1, 3), rep(1001, 2, { user: taroUser }), rep(1002, 2, { user: taroUser })],
      path: '/w/3/c/7?thread=2',
    })
    const col = await findThreadColumn()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))

    const mainBox = await startReplyEdit(user, mainRowWith('本文1'))
    await replaceText(user, mainBox, '本流で直している')
    const replyEditBox = await startReplyEdit(user, replyRowWith('返信1001'))
    expect(replyEditBox).toHaveValue('返信1001')
    expect(screen.queryByText(BUSY_EDIT)).not.toBeInTheDocument()
    expect(mainBox).toHaveValue('本流で直している')

    await user.click(await actionButton(user, replyRowWith('返信1002'), '編集'))
    expect(await within(col).findByText(BUSY_EDIT)).toBeInTheDocument()
    expect(replyEditBox).toHaveValue('返信1001')
  })

  it('RE-7 返信の本文もマークダウンとして出す（太字）。HTML のタグは文字のまま', async () => {
    await open({
      messages: [...trange(1, 3), rep(1001, 2, { body: '返信1001 **ふとい** <b>ばつ</b>' })],
      path: '/w/3/c/7?thread=2',
    })
    const col = await findThreadColumn()
    const row = await findReplyRowWith('返信1001')
    expect(within(row).getByText('ふとい').tagName).toBe('STRONG')
    expect(row).toHaveTextContent('<b>ばつ</b>')
    expect(col.querySelector('b')).toBeNull()
  })
})

// ---- NAR：スマホの幅（Q-118） ----

describe('NAR：スマホの幅では、スレッドの列が会話の列の代わりに出る（Q-118）', () => {
  // 狭い画面では、メッセージを押すと操作が出る。
  async function openNarrow(user: User, text = '本文2') {
    await user.click(await rowAct(user, mainRowWith(text), 'スレッドで返信'))
    await screen.findByRole('heading', { name: 'スレッド' })
  }

  it('NAR-1 開くと、スレッドの列だけが出る：会話の列（本流の入力欄・ほかのメッセージ）は見えない', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    await open()
    await openNarrow(user)

    const col = threadColumn()
    expect(within(col).getByRole('textbox', { name: '返信' })).toBeInTheDocument()
    expect(within(col).getByText('本文2')).toBeInTheDocument()
    // 会話の列は、作り直さないように残したまま隠す（NAR-5）。見えないことを確かめる。
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
    expect(screen.getByText('本文1')).not.toBeVisible()
    expect(screen.getByText('本文3')).not.toBeVisible()
  })

  it('NAR-2 「←」（会話へ戻る）で会話の列に戻る（入力欄・ほかのメッセージが出る）。フォーカスは「…」へ戻る（迷子にしない）', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    await open()
    await openNarrow(user)
    await user.click(closeButton())

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeVisible()
    expect(screen.getByText('本文1')).toBeVisible()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    // 実物の画面で見つけた（12-11）：閉じたとき会話の列を作り直すと、読み込みの前でボタンがまだなく、入力欄へ落ちていた。
    await expectFocusOnButtonIn(() => mainRowWith('本文2'), /のメッセージの操作$/)
  })

  // 実物の画面で見つけた（12-11）：開発中の StrictMode では、開いたときに入れたフォーカスを、見出しへ取り上げていた。
  it.each([
    ['広い幅', false],
    ['狭い幅', true],
  ])('NAR-6 %s・StrictMode で開いたときも、フォーカスは返信の入力欄へ（見出しではない）', async (_name, narrowScreen) => {
    if (narrowScreen) {
      stubNarrowScreen()
    }
    const user = userEvent.setup()
    await open({ strict: true })
    if (narrowScreen) {
      await openNarrow(user)
    } else {
      await openOf(user)
    }

    await waitFor(() => expect(replyBox()).toHaveFocus())
    await settle()
    expect(replyBox()).toHaveFocus()
  })

  it('NAR-5 スレッドを開いて閉じても、会話の列は作り直さない（一覧を読み直さない・書きかけの入力欄の文が残る）', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    const w = await open()
    await user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '書きかけ')
    const reads = w.callsTo(MAIN_LIST).length
    await openNarrow(user)
    await user.click(closeButton())

    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('書きかけ')
    expect(w.callsTo(MAIN_LIST)).toHaveLength(reads)
  })

  it('NAR-3 リンク（?thread=2）で開いたときも、スレッドの列だけが出る。読み込み直してもそのまま', async () => {
    stubNarrowScreen()
    makeThreadWorld({ messages: withReplies() })
    renderApp('/w/3/c/7?thread=2')
    await findThreadColumn()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
    await waitFor(() => expect(replyBodies()).toHaveLength(2))
  })

  it('NAR-4 狭い幅で返信を送ると、Enter は改行で、「送信」ボタンで送る', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await openNarrow(user)
    const box = await findReplyBox()
    await user.type(box, 'あ{Enter}い')
    expect(w.posts()).toHaveLength(0)
    expect(box).toHaveValue('あ\nい')
    await user.click(replySendButton())
    await findReplyRowWith('あ')
    expect(w.posts()).toHaveLength(1)
  })
})

// ---- NJ：入っていないパブリックチャンネル（S-05） ----

describe('NJ：入っていないパブリックチャンネルのスレッド', () => {
  it('NJ-1 返信は読める。入力欄の代わりに「参加する」。開いたとき、フォーカスは見出し「スレッド」へ', async () => {
    await open({
      messages: [...trange(1, 3), rep(1001, 2)],
      cid: 8,
      path: '/w/3/c/8?thread=2',
      channels: [ch(7, 'general', { general: true }), ch(8, 'random', { joined: false })],
    })
    const col = await findThreadColumn()

    await waitFor(() => expect(replyBodies()).toEqual(['返信1001']))
    expect(within(col).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
    expect(within(col).getByRole('button', { name: '参加する' })).toBeInTheDocument()
    await waitFor(() => expect(within(col).getByRole('heading', { name: 'スレッド' })).toHaveFocus())
  })
})

// ---- CH：会話が使えなくなったとき ----

describe('CH：チャンネルが削除されたとき、スレッドの列も閉じる（F-14「会話が使えなくなったとき」）', () => {
  it('CH-1 開いているスレッドの会話が削除された：列が閉じ、全員のチャンネルに移って、削除の知らせの枠が出る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [...trange(1, 3), rep(1001, 2)], cid: 8, path: '/w/3/c/8' })
    await connect()
    await settle()
    await openOf(user)
    await waitFor(() => expect(replyBodies()).toHaveLength(1))

    w.removeChannel(8)
    push({ type: 'channels', workspace_id: 3 })
    push(noticeOf(w))

    expect(await screen.findByText('#random は削除されました')).toBeInTheDocument()
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    // 列は、一覧からチャンネルが消えた時点で消える。全員のチャンネルへ移る（場所が変わる）のは、そのあと。
    // 列が消えた直後に場所を待たずに見ると、PC が重いときに間に合わず落ちた（2026-12-11、列 1 の全体のテスト）。
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })
})

describe('返信の削除の返事を待つ間に、スレッドの列が閉じた（U-02・Q-333）', () => {
  // スレッドの列（MessagePane）は「戻る」で消える。返事はもう列のない所に届くので、ワークスペースの画面の知らせの枠に出す。
  const mine = () => [...trange(1, 3), rep(1001, 2, { user: taroUser }), rep(1002, 2, { user: jiroUser })]

  async function deleteThenBack(user: User) {
    const w = await open({ messages: mine() })
    await openOf(user)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=2'))
    await findReplyRowWith('返信1001')
    const waiting = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/1001/delete', waiting.handler)
    await user.click(await actionButton(user, replyRowWith('返信1001'), '削除'))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.callsTo(DELETE)).toHaveLength(1))
    await browserBack()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    return waiting
  }

  it('失敗：ワークスペースの画面の知らせの枠に「#general のメッセージを削除できませんでした。…」と「閉じる」を出す', async () => {
    const user = userEvent.setup()
    const waiting = await deleteThenBack(user)
    const focused = document.activeElement

    waiting.resolve(json(500, { code: 'internal', message: '' }))
    const text = '#general のメッセージを削除できませんでした。少ししてから、もう一度試してください。'
    expect(await screen.findByText(text)).toBeInTheDocument()
    // 移った先から、フォーカスを取り上げない。
    expect(document.activeElement).toBe(focused)
    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByText(text)).not.toBeInTheDocument()
  })

  it('成功：知らせは出さない。画面もフォーカスも動かさない', async () => {
    const user = userEvent.setup()
    const waiting = await deleteThenBack(user)
    const focused = document.activeElement

    waiting.resolve(new Response(null, { status: 204 }))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(screen.queryByText(/のメッセージを削除できませんでした/)).not.toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(document.activeElement).toBe(focused)
  })
})
