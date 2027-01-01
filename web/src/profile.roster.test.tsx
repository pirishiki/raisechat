import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { at, connect, findBox, jiroUser, mk, push, settle, type WMsg } from './test/editWorld.tsx'
import { currentLocation, json, renderApp } from './test/helpers.tsx'
import { RETRY_DELAYS_MS } from './lib/roster.tsx'
import { freezeWhen } from './test/frozenOpen.ts'
import {
  T,
  jiro2P,
  jiroP,
  makeProfileWorld,
  nameBox,
  profile,
  replaceName,
  saveButton,
  section,
  srcInfo,
  statusBox,
  waitLoaded,
} from './test/profileWorld.tsx'

// 「かたまり 15：プロフィール」の画面のテスト（その 2：名簿・すぐ届く・版の番号・ほかのタブ・同じ表示名）。
// 根拠は設計書（features.md の F-03「反映」「すぐ届く知らせ」「名簿」「ほかのタブで変えたとき」「同じ表示名」・2.1 の profile、
// screen-design.md の S-05「一覧の列」「メンバーの名前を押したとき」、requirements.md の Q-199・Q-200・Q-204・Q-208）と、
// 呼び出しの形（api15.md）だけ。作った側のプログラムは見ていない。
//
// 場面 × 状態 × 結果（1 マス 1 テスト。大事な順）：
//   [知らせ]   R01 profile→メッセージの名前が替わる／R02 読み直すのはその人だけ（ids）／R03 hello・resync→名簿の全員／R04 名簿にいない人・形の違う知らせ→何もしない
//   [版の番号] R05 古い返事があとから届いても戻らない／R06 ほかの呼び出しの返事の名前は仮／R07 自分の保存の返事も版で守る
//   [出す場所] R08 名前の札（ステータス・開いている間に変わる）／R09 一覧の列の自分の名前とステータス／R10 メンバーの一覧／R11 @ の候補
//              R12 リアクションの札／R13 DM の一覧／R14 スレッド・返信の名前／R15 アバターの場所（版・&user=）
//   [ほかのタブ] R16 まだ変えていない欄だけ新しい値／R17 変えている欄は残る・保存は変えた欄だけ／R18 hello・resync でも同じ
//   [同じ表示名] R19 札・一覧・@ の候補で「@ユーザー ID」で見分ける

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

const jiroMsg = (seq: number, over: Partial<WMsg> = {}) => mk(seq, { user: jiroUser, ...over })

// メインの画面を開き、線がつながって（hello）、最初の読み込みが落ち着くまで待つ。
async function openChat(opts: Parameters<typeof makeProfileWorld>[0] = {}, path = '/w/3/c/7') {
  const s = makeProfileWorld({ messages: [jiroMsg(1), mk(2)], ...opts })
  renderApp(path)
  await findBox()
  await connect()
  await settle()
  return s
}

const profileNotice = (userId: unknown) => ({ type: 'profile', user_id: userId })
const nameButton = (name: string) => screen.queryByRole('button', { name: `${name}さんの札を開く` })
const waitName = (name: string) => waitFor(() => expect(nameButton(name)).not.toBeNull())
const flat = (reads: number[][]) => [...new Set(reads.flat())].sort((a, b) => a - b)

// ======================================================================
// すぐ届く：profile の知らせ
// ======================================================================

describe('profile の知らせ（F-03「すぐ届く知らせ」・2.1・Q-199）', () => {
  it('[R01] 知らせを受けると、その人の名前が、出ているメッセージも含めて新しい名前になる（返事の中の古い名前のままにならない）', async () => {
    const s = await openChat()
    expect(nameButton('鈴木 次郎')).not.toBeNull()
    s.changeExt(2, { display_name: '次郎改' })
    push(profileNotice(2))
    await waitName('次郎改')
    expect(nameButton('鈴木 次郎')).toBeNull()
  })

  it('[R01s] 開発中と同じ StrictMode（効果を付ける → 外す → 付け直す）でも、名簿は読みに行き、知らせで名前が新しくなる', async () => {
    const s = makeProfileWorld({ messages: [jiroMsg(1), mk(2)] })
    renderApp('/w/3/c/7', { strict: true })
    await findBox()
    await connect()
    await settle()
    // 名前を出した人を、まとめて読みに行っている（止まったきりにならない）。
    await waitFor(() => expect(s.readsOf(2)).toBeGreaterThan(0))
    s.changeExt(2, { display_name: '次郎改' })
    push(profileNotice(2))
    await waitName('次郎改')
  })

  it('[R02] 知らせを受けたら、その人のプロフィールだけを読み直す（GET /api/users/profiles?ids=その人の番号）。ほかの人は読み直さない', async () => {
    const s = await openChat()
    const before = s.reads.length
    s.changeExt(2, { display_name: '次郎改' })
    push(profileNotice(2))
    await waitName('次郎改')
    const added = s.reads.slice(before)
    expect(added).toEqual([[2]])
    const call = s.w.calls.filter((c) => c.path === '/api/users/profiles').at(-1)
    expect(new URL(call?.url ?? '', 'http://localhost').searchParams.get('ids')).toBe('2')
  })

  it('[R03a] hello が届いたら、名簿の全員を読み直す（切れていた間の変化を取りこぼさない）。通知なしで変わっていた名前も直る', async () => {
    const s = await openChat()
    s.changeExt(2, { display_name: '次郎改' })
    const before = s.reads.length
    push({ type: 'hello' })
    await waitName('次郎改')
    expect(flat(s.reads.slice(before))).toEqual(expect.arrayContaining([1, 2]))
  })

  it('[R03b] resync が届いたときも、名簿の全員を読み直す', async () => {
    const s = await openChat()
    s.changeExt(2, { display_name: '次郎改' })
    const before = s.reads.length
    push({ type: 'resync' })
    await waitName('次郎改')
    expect(flat(s.reads.slice(before))).toEqual(expect.arrayContaining([1, 2]))
  })

  it('[R03c] つなぎ直して（切れて、新しい線で hello）も、名簿の全員を読み直す', async () => {
    const s = await openChat()
    s.changeExt(2, { display_name: '次郎改' })
    const before = s.reads.length
    const n = FakeWebSocket.instances.length
    act(() => {
      lastSocket().serverClose(1006)
    })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(n), { timeout: 5000 })
    act(() => {
      lastSocket().serverHello()
    })
    await waitName('次郎改')
    expect(flat(s.reads.slice(before))).toEqual(expect.arrayContaining([2]))
  })

  it('[R04a] 名簿にいない人（画面に出たことのない人）の知らせでは、何も読み直さない', async () => {
    const s = await openChat({ people: [jiroP, profile(99, 'nobody', '知らない人')] })
    const before = s.reads.length
    push(profileNotice(99))
    await settle(150)
    expect(s.reads.length).toBe(before)
  })

  it.each([
    ['番号がない', { type: 'profile' }],
    ['番号が文字', { type: 'profile', user_id: 'abc' }],
    ['番号が負', { type: 'profile', user_id: -1 }],
    ['番号が小数', { type: 'profile', user_id: 1.5 }],
    ['番号が null', { type: 'profile', user_id: null }],
  ])('[R04b] 形の違う知らせ（%s）は使わない：読み直さず、画面も壊れない', async (_label, notice) => {
    const s = await openChat()
    const before = s.reads.length
    push(notice)
    await settle(150)
    expect(s.reads.length).toBe(before)
    expect(nameButton('鈴木 次郎')).not.toBeNull()
  })

  it('[R04c] 本人の知らせ（ほかのタブで自分を変えた）でも、自分のプロフィールだけを読み直す', async () => {
    const s = await openChat()
    const before = s.reads.length
    s.changeExt(1, { display_name: '太郎改' })
    push(profileNotice(1))
    await waitName('太郎改')
    expect(s.reads.slice(before)).toEqual([[1]])
  })

  it('[R04d] 読み直しが届かなかったとき：画面は壊れず、出ている名前はそのまま。次の知らせ（hello）で直る', async () => {
    const s = await openChat()
    s.changeExt(2, { display_name: '次郎改' })
    s.w.on('GET /api/users/profiles?ids=2', () => Promise.reject(new TypeError('Failed to fetch')))
    push(profileNotice(2))
    await settle(150)
    expect(nameButton('鈴木 次郎')).not.toBeNull()
    delete s.w.overrides['GET /api/users/profiles?ids=2']
    push({ type: 'hello' })
    await waitName('次郎改')
  })
  it('[R04e] 読み直しがログインの確かめ（401）で断られても、その人を読む一覧から落とさず、少し待って読み直す（次の hello を待たない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = await openChat()
    s.changeExt(2, { display_name: '次郎改' })
    let calls = 0
    s.w.on('GET /api/users/profiles?ids=2', () => {
      calls++
      // 1 回目だけ 401。そのあとは、ふつうの返事に戻す。
      delete s.w.overrides['GET /api/users/profiles?ids=2']
      return json(401, { code: 'unauthorized', message: 'ログインしてください' })
    })
    const reads0 = s.reads.length
    // 401 のあと、製品が読み直しの待ちを置いた瞬間に印をつけ、待ちのちょうど前後で見る（画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      push(profileNotice(2))
      await waitFor(() => expect(calls).toBe(1))
    }, { timer: RETRY_DELAYS_MS[0], site: 'spreadReader.ts' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(RETRY_DELAYS_MS[0]) - 1)
    })
    // 待ちの 1ms 前は、まだ読み直さない（早く読み直す作りを見逃さない）。
    expect(s.reads.length).toBe(reads0)
    expect(nameButton('次郎改')).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 待ちちょうどで、読み直す（時計を戻す前に見る）。
    expect(s.reads.length).toBe(reads0 + 1)
    clock.resume()
    await waitName('次郎改')
  })
})

// ======================================================================
// 版の番号
// ======================================================================

describe('版の番号（F-03「名簿」・Q-208）', () => {
  it('[R05] 読んでいる途中に次の知らせが来たら、並べて読まず、終わってからもう 1 回読む。最後は新しい名前になる（Q-585）', async () => {
    const s = await openChat()
    let armed = true
    let release: () => void = () => {}
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    let n = 0
    s.w.on('GET /api/users/profiles?ids=2', async () => {
      n += 1
      if (!armed || n > 1) {
        return undefined
      }
      // 1 回目の返事は、呼ばれた時点の中身（版 2「B」）のまま、あとで届ける。
      const snapshot = { profiles: [{ ...s.profileOf(2) }] }
      await wait
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    s.changeExt(2, { display_name: 'B名' })
    push(profileNotice(2))
    await waitFor(() => expect(n).toBe(1))
    s.changeExt(2, { display_name: 'C名' })
    push(profileNotice(2))
    await settle(50)
    expect(n).toBe(1)
    armed = false
    release()
    await waitName('C名')
    await settle(150)
    expect(n).toBe(2)
    expect(nameButton('C名')).not.toBeNull()
    expect(nameButton('B名')).toBeNull()
  })

  it('[R05b] 同じ版の返事は、書き換えない（版が大きいときだけ）。内容が違う同じ版の返事で、名前が行き来しない', async () => {
    const s = await openChat()
    s.changeExt(2, { display_name: 'B名' })
    push(profileNotice(2))
    await waitName('B名')
    // 版を進めずに、中身だけ違う返事（行き違いの再現）。
    s.profileOf(2).display_name = 'B名の別の返事'
    push(profileNotice(2))
    await settle(150)
    expect(nameButton('B名')).not.toBeNull()
    expect(nameButton('B名の別の返事')).toBeNull()
  })

  it('[R06] ほかの呼び出しの返事に入っている表示名（メッセージの user）は、名簿にまだいない人の仮の名前にだけ使う。名簿に新しい名前があれば、あとから届いた古い名前のメッセージも新しい名前で出る', async () => {
    const s = await openChat()
    s.changeExt(2, { display_name: '次郎改' })
    push(profileNotice(2))
    await waitName('次郎改')
    // 偽物のサーバーは、メッセージの返事では古い名前（鈴木 次郎）を返し続ける。
    s.w.msgs.push(jiroMsg(3, { created_at: at(300) }))
    push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 3 })
    await screen.findByText('本文3')
    expect(nameButton('鈴木 次郎')).toBeNull()
    expect(screen.getAllByRole('button', { name: '次郎改さんの札を開く' }).length).toBeGreaterThan(0)
  })

  it('[R07] 自分の保存の返事（版が進んだプロフィール）も名簿に入る。そのあと古い版の読み直しが届いても、戻らない', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld({ messages: [mk(1), jiroMsg(2)] })
    renderApp('/w/3/c/7')
    await findBox()
    await connect()
    await settle()
    await user.click(await screen.findByRole('link', { name: '自分の設定（山田 太郎）' }))
    await waitLoaded()
    // 版 1 のまま返事を遅らせる読み直し（hello）を先に出し、そのあと保存する。
    let armed = true
    let release: () => void = () => {}
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    s.w.on('GET /api/users/profiles', async () => {
      if (!armed) {
        return undefined
      }
      armed = false
      const snapshot = { profiles: [{ ...s.profileOf(1) }, { ...s.profileOf(2) }] }
      await wait
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    push({ type: 'hello' })
    await waitFor(() => expect(armed).toBe(false))
    await replaceName(user, '太郎改')
    await user.click(saveButton())
    await screen.findByText(T.SAVED)
    release()
    await settle(150)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(await screen.findByRole('link', { name: '自分の設定（太郎改）' })).toBeInTheDocument()
  })
})

// ======================================================================
// 名簿から出す場所
// ======================================================================

describe('名簿から出す場所（F-03「反映」・S-05）', () => {
  async function openCard(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(screen.getByRole('button', { name: `${name}さんの札を開く` }))
    return screen.findByRole('group', { name: `${name}さんの札` })
  }

  it('[R08a] 名前の札：表示名・「@ユーザー ID」・ステータス（絵文字と文）。メッセージの一覧にはステータスを出さない', async () => {
    const user = userEvent.setup()
    await openChat({ people: [profile(2, 'jiro', '鈴木 次郎', { status_emoji: '🍜', status_text: '昼ごはん' })] })
    const card = await openCard(user, '鈴木 次郎')
    expect(within(card).getByText('@jiro')).toBeInTheDocument()
    expect(within(card).getByText(/🍜/)).toBeInTheDocument()
    expect(within(card).getByText(/昼ごはん/)).toBeInTheDocument()
    // 札はメッセージの一覧の中に開くので、札の外（メッセージの行）だけを見る。
    const list = screen.getByRole('list', { name: 'メッセージの一覧' })
    expect(within(list).queryAllByText(/昼ごはん/).filter((el) => !card.contains(el))).toHaveLength(0)
  })

  it.each([
    ['絵文字なし・文だけ', '', '会議中', /会議中/, null],
    ['絵文字だけ', '🎉', '', /🎉/, null],
    ['なし', '', '', null, /会議中|🎉/],
  ])('[R08b] 札のステータス（%s）。文だけのときは代わりの絵文字を出さない', async (_label, emoji, text, shown, hidden) => {
    const user = userEvent.setup()
    await openChat({ people: [profile(2, 'jiro', '鈴木 次郎', { status_emoji: emoji, status_text: text })] })
    const card = await openCard(user, '鈴木 次郎')
    if (shown !== null) {
      expect(within(card).getByText(shown)).toBeInTheDocument()
    }
    if (hidden !== null) {
      expect(within(card).queryByText(hidden)).not.toBeInTheDocument()
    }
    if (emoji === '' && text !== '') {
      // 文だけ：札の中に絵文字（顔・食べ物などの記号）は 1 つも出ない。
      expect(card.textContent).not.toMatch(/\p{Extended_Pictographic}/u)
    }
  })

  it('[R08c] 札を開いている間にその人のプロフィールが変わったら、札の中身も新しいものになる（札は開いたまま）', async () => {
    const user = userEvent.setup()
    const s = await openChat()
    const card = await openCard(user, '鈴木 次郎')
    expect(within(card).queryByText(/出張中/)).not.toBeInTheDocument()
    s.changeExt(2, { display_name: '次郎改', status_emoji: '✈️', status_text: '出張中' })
    push(profileNotice(2))
    const next = await screen.findByRole('group', { name: '次郎改さんの札' })
    expect(within(next).getByText(/出張中/)).toBeInTheDocument()
    expect(within(next).getByText(/✈️/)).toBeInTheDocument()
    expect(within(next).getByText('@jiro')).toBeInTheDocument()
  })

  it('[R08d] 札のステータスを外した（ステータスなしにした）ら、札からも消える', async () => {
    const user = userEvent.setup()
    const s = await openChat({ people: [profile(2, 'jiro', '鈴木 次郎', { status_emoji: '🍜', status_text: '昼ごはん' })] })
    const card = await openCard(user, '鈴木 次郎')
    expect(within(card).getByText(/昼ごはん/)).toBeInTheDocument()
    s.changeExt(2, { status_emoji: '', status_text: '' })
    push(profileNotice(2))
    await waitFor(() => expect(within(screen.getByRole('group', { name: '鈴木 次郎さんの札' })).queryByText(/昼ごはん/)).not.toBeInTheDocument())
  })

  it('[R09a] 一覧の列の一番下の自分の名前（「自分の設定（〇〇）」）の横にステータス（絵文字と文）を出す', async () => {
    await openChat({ me: profile(1, 'taro', '山田 太郎', { status_emoji: '🍜', status_text: '昼ごはん' }) })
    const link = await screen.findByRole('link', { name: '自分の設定（山田 太郎）' })
    const area = link.parentElement as HTMLElement
    expect(area.textContent).toContain('🍜')
    expect(area.textContent).toContain('昼ごはん')
  })

  it('[R09b] ほかのタブで自分の名前・ステータスを変えたら（profile の知らせ）、一覧の列の自分の名前も変わる', async () => {
    const s = await openChat()
    s.changeExt(1, { display_name: '太郎改', status_text: '外出中' })
    push(profileNotice(1))
    const link = await screen.findByRole('link', { name: '自分の設定（太郎改）' })
    expect((link.parentElement as HTMLElement).textContent).toContain('外出中')
    expect(screen.queryByRole('link', { name: '自分の設定（山田 太郎）' })).not.toBeInTheDocument()
  })

  it('[R09c] 文だけのステータス（絵文字なし）は、文だけを出す', async () => {
    await openChat({ me: profile(1, 'taro', '山田 太郎', { status_text: '外出中' }) })
    const link = await screen.findByRole('link', { name: '自分の設定（山田 太郎）' })
    const area = link.parentElement as HTMLElement
    expect(area.textContent).toContain('外出中')
    expect(area.textContent).not.toMatch(/\p{Extended_Pictographic}/u)
  })

  it('[R10a] メンバーの一覧（設定の画面）：表示名と「@ユーザー ID」を出し、知らせのあと新しい名前になる', async () => {
    const s = makeProfileWorld({ isOwner: true, people: [jiroP] })
    renderApp('/w/3/settings')
    await screen.findByRole('heading', { name: '開発チーム の設定' })
    await connect()
    await screen.findByText('@jiro')
    s.changeExt(2, { display_name: '次郎改' })
    push(profileNotice(2))
    await waitFor(() => expect(screen.getByText(/次郎改/)).toBeInTheDocument())
    expect(screen.queryByText('鈴木 次郎')).not.toBeInTheDocument()
    expect(screen.getByText('@jiro')).toBeInTheDocument()
  })

  it('[R11a] @ の候補：表示名と「@ユーザー ID」を出す。名前が変わったあとに開くと、新しい名前で出る', async () => {
    const user = userEvent.setup()
    const s = await openChat()
    const box = await findBox()
    await user.type(box, '@')
    let list = await screen.findByRole('listbox')
    expect(within(list).getByText(/鈴木 次郎/)).toBeInTheDocument()
    expect(within(list).getByText(/@jiro/)).toBeInTheDocument()
    await user.keyboard('{Escape}')
    s.changeExt(2, { display_name: '次郎改' })
    push(profileNotice(2))
    await waitName('次郎改')
    await user.clear(box)
    await user.type(box, '@')
    list = await screen.findByRole('listbox')
    expect(within(list).getByText(/次郎改/)).toBeInTheDocument()
    expect(within(list).queryByText(/鈴木 次郎/)).not.toBeInTheDocument()
  })

  it('[R12] リアクションの札（ボタンの説明「A、B が付けました」）の名前も、新しい名前になる', async () => {
    const s = await openChat({
      messages: [
        {
          ...mk(1),
          reactions: [{ emoji: '👍', count: 1, mine: false, users: [{ id: 2, display_name: '鈴木 次郎' }] }],
          parent_id: null,
          reply_count: 0,
          last_reply_at: null,
        } as WMsg,
      ],
    })
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: '👍 1 人' })
    await user.hover(button)
    expect(button).toHaveAccessibleDescription('鈴木 次郎 が付けました')
    await user.unhover(button)
    s.changeExt(2, { display_name: '次郎改' })
    push(profileNotice(2))
    await waitFor(async () => {
      const b = screen.getByRole('button', { name: '👍 1 人' })
      await user.hover(b)
      expect(b).toHaveAccessibleDescription('次郎改 が付けました')
    })
  })

  it('[R13] DM の一覧（相手の表示名）も、新しい名前になる', async () => {
    const s = makeProfileWorld({
      messages: [],
      dms: [{ id: 20, partner: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active: true } }],
    })
    renderApp('/w/3/c/7')
    await findBox()
    await connect()
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()
    s.changeExt(2, { display_name: '次郎改' })
    push(profileNotice(2))
    expect(await screen.findByText('次郎改')).toBeInTheDocument()
    expect(screen.queryByText('鈴木 次郎')).not.toBeInTheDocument()
  })

  it('[R15a] メッセージのアバター画像の場所：/api/users/〇〇/avatar?v=版&user=自分の番号。版が変われば別の場所（読み直させる）', async () => {
    const s = await openChat({ people: [profile(2, 'jiro', '鈴木 次郎', { avatar_url: '/api/users/2/avatar?v=1' })] })
    const list = screen.getByRole('list', { name: 'メッセージの一覧' })
    await waitFor(() => expect(list.querySelector('img[src*="/api/users/2/avatar"]')).not.toBeNull())
    const first = srcInfo(list.querySelector('img[src*="/api/users/2/avatar"]') as HTMLImageElement)
    expect(first.params.get('v')).toBe('1')
    expect(first.params.get('user')).toBe('1')
    s.changeExt(2, { avatar_url: '/api/users/2/avatar?v=2' })
    push(profileNotice(2))
    await waitFor(() => {
      const img = list.querySelector('img[src*="/api/users/2/avatar"]') as HTMLImageElement
      expect(srcInfo(img).params.get('v')).toBe('2')
      expect(srcInfo(img).params.get('user')).toBe('1')
    })
  })

  it('[R15b] アバターを外された人は、画像が消えて頭文字の丸になる', async () => {
    const s = await openChat({ people: [profile(2, 'jiro', '鈴木 次郎', { avatar_url: '/api/users/2/avatar?v=1' })] })
    const list = screen.getByRole('list', { name: 'メッセージの一覧' })
    await waitFor(() => expect(list.querySelector('img[src*="/api/users/2/avatar"]')).not.toBeNull())
    s.changeExt(2, { avatar_url: null })
    push(profileNotice(2))
    await waitFor(() => expect(list.querySelector('img[src*="/api/users/2/avatar"]')).toBeNull())
  })

  // S-05「アバター」：一覧の列の自分・メンバーの一覧・DM の一覧・@ の候補は 24px。名前が横にあるので、アバターは読み上げない。
  const jiroWithAvatar = profile(2, 'jiro', '鈴木 次郎', { avatar_url: '/api/users/2/avatar?v=1' })
  function avatarIn(area: Element): HTMLImageElement | null {
    return area.querySelector('img[src*="/api/users/2/avatar"]')
  }

  it('[R19a] DM の一覧：相手の 24px のアバター（読み上げない）。アバターを外したら頭文字の丸になる', async () => {
    const s = makeProfileWorld({
      messages: [],
      people: [jiroWithAvatar],
      dms: [{ id: 20, partner: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active: true } }],
    })
    renderApp('/w/3/c/7')
    await findBox()
    await connect()
    const link = (await screen.findByText('鈴木 次郎')).closest('a') as HTMLElement
    await waitFor(() => expect(avatarIn(link)).not.toBeNull())
    const img = avatarIn(link) as HTMLImageElement
    expect(img).toHaveAttribute('aria-hidden', 'true')
    expect(img).toHaveClass('avatar-24')
    s.changeExt(2, { avatar_url: null })
    push(profileNotice(2))
    await waitFor(() => expect(avatarIn(link)).toBeNull())
  })

  it('[R19b] メンバーの一覧（設定の画面）：24px のアバター', async () => {
    makeProfileWorld({ isOwner: true, people: [jiroWithAvatar] })
    renderApp('/w/3/settings')
    await screen.findByRole('heading', { name: '開発チーム の設定' })
    await connect()
    const row = (await screen.findByText('@jiro')).closest('li') as HTMLElement
    await waitFor(() => expect(avatarIn(row)).not.toBeNull())
    expect(avatarIn(row)).toHaveClass('avatar-24')
  })

  it('[R19c] @ の候補：24px のアバター', async () => {
    const user = userEvent.setup()
    await openChat({ people: [jiroWithAvatar] })
    const box = await findBox()
    await user.type(box, '@')
    const list = await screen.findByRole('listbox')
    const option = within(list).getByText(/鈴木 次郎/).closest('[role="option"]') as HTMLElement
    await waitFor(() => expect(avatarIn(option)).not.toBeNull())
    expect(avatarIn(option)).toHaveClass('avatar-24')
  })

  it('[R19d] 一覧の列の自分の名前・ステータスは、「…」で省いても、マウスを乗せると全部見える（title。F-03「長い名前」）', async () => {
    const long = 'あ'.repeat(30)
    await openChat({ me: profile(1, 'taro', long, { status_emoji: '🍜', status_text: 'い'.repeat(50) }) })
    const link = await screen.findByRole('link', { name: `自分の設定（${long}）` })
    expect(link.querySelector('.ws-me-display')).toHaveAttribute('title', long)
    expect(link.querySelector('.ws-me-status')).toHaveAttribute('title', `🍜 ${'い'.repeat(50)}`)
  })
})

// ======================================================================
// ほかのタブで変わった（Q-200）
// ======================================================================

describe('ほかのタブで変わったとき（F-03「ほかのタブで変えたとき」・Q-200）', () => {
  async function openMe(opts: Parameters<typeof makeProfileWorld>[0] = {}) {
    const s = makeProfileWorld(opts)
    renderApp('/me')
    await waitLoaded()
    await connect()
    await settle()
    return s
  }

  it('[R16] まだ変えていない欄は、新しい値に替わる（表示名・ステータスの文・絵文字）', async () => {
    const s = await openMe()
    s.changeExt(1, { display_name: '太郎改', status_text: '会議中', status_emoji: '🎉' })
    push(profileNotice(1))
    await waitFor(() => expect(nameBox()).toHaveValue('太郎改'))
    expect(statusBox()).toHaveValue('会議中')
    expect(within(section()).getByRole('button', { name: 'ステータスの絵文字：🎉' })).toBeInTheDocument()
    // 変えた欄がないので、「保存する」は押せないまま。
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
  })

  it('[R17a] 変えている途中の欄は、上書きしない（この画面の値が残る）。ほかの欄だけ新しい値になる', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '書きかけの名前')
    s.changeExt(1, { display_name: '太郎改', status_text: '会議中' })
    push(profileNotice(1))
    await waitFor(() => expect(statusBox()).toHaveValue('会議中'))
    expect(nameBox()).toHaveValue('書きかけの名前')
  })

  it('[R17b] そのあと保存すると、変えた欄（表示名）だけを送る。新しい値に替わった欄は「変えていない」ままなので送らない（後勝ち）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '書きかけの名前')
    s.changeExt(1, { display_name: '太郎改', status_text: '会議中' })
    push(profileNotice(1))
    await waitFor(() => expect(statusBox()).toHaveValue('会議中'))
    await user.click(saveButton())
    await screen.findByText(T.SAVED)
    expect(s.saves).toEqual([{ display_name: '書きかけの名前' }])
    expect(s.profileOf(1)).toMatchObject({ display_name: '書きかけの名前', status_text: '会議中' })
  })

  it('[R17c] 変えている途中の欄を、元の値に戻したら、それは変えていない欄に戻る（次の知らせで新しい値になる）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '書きかけ')
    await replaceName(user, '山田 太郎')
    s.changeExt(1, { display_name: '太郎改' })
    push(profileNotice(1))
    await waitFor(() => expect(nameBox()).toHaveValue('太郎改'))
  })

  it('[R18] 知らせでなく hello・resync でも、同じ決まりで新しい値に替わる（入力中の欄は残す）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await user.type(statusBox(), 'あ')
    s.changeExt(1, { display_name: '太郎改', status_text: 'ほかのタブの文' })
    push({ type: 'resync' })
    await waitFor(() => expect(nameBox()).toHaveValue('太郎改'))
    expect(statusBox()).toHaveValue('あ')
  })

  it('[R18b] 保存できた直後は「保存しました。」を出す。そのあとほかのタブで変わったら、「保存しました。」は消え（Q-1084）、欄は新しい値になる', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '太郎２')
    await user.click(saveButton())
    await screen.findByText(T.SAVED)
    s.changeExt(1, { display_name: '太郎３' })
    push(profileNotice(1))
    await waitFor(() => expect(nameBox()).toHaveValue('太郎３'))
    expect(screen.queryByText(T.SAVED)).toBeNull()
  })
})

// ======================================================================
// 同じ表示名の 2 人（Q-204）
// ======================================================================

describe('同じ表示名の 2 人（F-03「同じ表示名」・Q-204）', () => {
  const twoMsgs = () => [jiroMsg(1), mk(2, { user: { id: 8, display_name: '鈴木 次郎' } })]

  it('[R19a] 名前の札は、表示名と一緒に「@ユーザー ID」を出す。同じ表示名でも、どちらの札か分かる', async () => {
    const user = userEvent.setup()
    await openChat({ messages: twoMsgs(), people: [jiroP, jiro2P] })
    const buttons = screen.getAllByRole('button', { name: '鈴木 次郎さんの札を開く' })
    expect(buttons).toHaveLength(2)
    await user.click(buttons[0] as HTMLElement)
    const card1 = await screen.findByRole('group', { name: '鈴木 次郎さんの札' })
    expect(within(card1).getByText('@jiro')).toBeInTheDocument()
    await user.click(buttons[0] as HTMLElement)
    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
    await user.click(screen.getAllByRole('button', { name: '鈴木 次郎さんの札を開く' })[1] as HTMLElement)
    const card2 = await screen.findByRole('group', { name: '鈴木 次郎さんの札' })
    expect(within(card2).getByText('@suzuki2')).toBeInTheDocument()
  })

  it('[R19b] メンバーの一覧にも、2 人それぞれの「@ユーザー ID」を出す（重なりを断らない）', async () => {
    makeProfileWorld({ isOwner: true, people: [jiroP, jiro2P] })
    renderApp('/w/3/settings')
    await screen.findByRole('heading', { name: '開発チーム の設定' })
    expect(await screen.findByText('@jiro')).toBeInTheDocument()
    expect(screen.getByText('@suzuki2')).toBeInTheDocument()
  })

  it('[R19c] @ の候補にも、同じ表示名の 2 人が「@ユーザー ID」つきで並ぶ。宛先は混ざらない', async () => {
    const user = userEvent.setup()
    await openChat({ messages: twoMsgs(), people: [jiroP, jiro2P] })
    await user.type(await findBox(), '@')
    const list = await screen.findByRole('listbox')
    const options = within(list).getAllByRole('option')
    expect(options.some((o) => /@jiro/.test(o.textContent ?? ''))).toBe(true)
    expect(options.some((o) => /@suzuki2/.test(o.textContent ?? ''))).toBe(true)
  })

  it('[R19d] 表示名を、ほかの人と同じにして保存できる（重なりを断らない）', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld({ people: [jiroP] })
    renderApp('/me')
    await waitLoaded()
    await replaceName(user, '鈴木 次郎')
    await user.click(saveButton())
    await screen.findByText(T.SAVED)
    expect(s.profileOf(1).display_name).toBe('鈴木 次郎')
  })
})

