import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
  E0, expectTexts, failWith, inviteRow, innermostRow, memberList, noContent, noticeTexts, open, OPS, OWNER, person,
  REASON_A, REASON_B, rowWith, SETTINGS_HANDLERS, TOKEN, type S,
} from './test/awayOps.tsx'
import { loadFailureMessage } from './lib/messages.ts'
import { json, pending, returnToTab } from './test/helpers.tsx'
import { connect, openDmDialog, push, pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'
import { chooseFile, imageFile } from './test/profileWorld.tsx'

// 頼んだことの失敗の赤い文（L-191）の、組み合わせのテスト。表は docs/matrix-failure-list.md の段 3。
// 名前の終わりの /L1/H1 が表 2（場所 × なくなり方）、/O1/R1 が表 3（2 つの相手 × 届き方）のマス。1 マス 1 本。
// 置き場と部品だけのテスト（表 1・表 6）は failureStore.matrix.test.tsx。
setupMobileSuite()

// 画面の中の赤い文（枠の中・隠れた列の中もふくめて数える。隠れた列に残っていたら、出す場所の決め方が壊れている）。
// 偽物のサーバーが返事を決めていない読み込み（プロフィールなど）の「届きません」は、頼んだことの失敗ではないので数えない。
const reds = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll('[role="alert"]')).filter((a) => a.closest('.away-notices') === null).map((a) => a.textContent ?? '').filter((t) => t !== loadFailureMessage('network'))
// 画面の中には place だけ、枠には frame だけが、この順に出ている（T9・Z3）。
async function shows(place: string[], frame: string[]): Promise<void> {
  await waitFor(() => expect({ 中: reds(), 枠: noticeTexts() }).toEqual({ 中: place, 枠: frame }))
}
const wait = (ms = 60) => settleFor(ms)
const opOf = (name: string) => OPS.find((o) => o.name === name) as (typeof OPS)[number]

// ---- 場所がなくなる時の、サーバーの側の出来事 ----

// オーナーでなくなった（設定の画面が「オーナーではなくなった」に替わる）。
async function loseOwner(s: S): Promise<void> {
  s.mw.owner = false
  s.on('GET /api/workspaces/3/members', () => json(200, { members: memberList.map((m) => ({ ...m, is_owner: m.id === 2 })) }))
  act(() => push({ type: 'members', workspace_id: 3 }))
  await screen.findByText(/オーナーではなくなったため/)
}
async function deleteChannel8(s: S): Promise<void> {
  act(() => s.mw.deleteChannelAndNotify(8))
  await waitFor(() => expect(screen.queryByRole('heading', { name: /random/ })).toBeNull())
}
// ほかの人が消したメッセージが、会話の列から外れる。
async function vanish(s: S, id: number, text: string): Promise<void> {
  const msg = (s.mw.w.msgs[8] ?? []).find((m) => m.id === id)
  const gone = { ...msg, deleted: true, body: '', reactions: [], change_seq: 1, parent_id: null, reply_count: 0 }
  for (const u of [0, 1]) s.on(`GET /api/workspaces/3/conversations/8/messages?changed_after=${u}`, () => json(200, { messages: [gone], has_more: false, last_change: 1, last_seq: 5 }))
  act(() => push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 1 }))
  await waitFor(() => expect(screen.queryByText(text)).toBeNull())
}

// ---- 表 2：文が場所に出ている時に、場所がなくなる ----

type Spot = {
  s: S
  // 頼んで失敗させる（文が場所に出る）。
  fail: () => Promise<void>
  // 画面の中の文（枠は、この前に「場所」が付く。Z8）。
  text: string
  place: string
}
type How = (x: Spot) => Promise<void>
// 「場所に残る」マス。
const STAYS = 'stays'
// 失敗を、いつも上の枠に出す場所（リアクション。L-203 の K23）。画面の中には出さないので、場所がなくなっても枠のまま。
const FRAME_IDS = ['L6']
const op = (name: string, place: string, text: string) => async (): Promise<Spot> => {
  const r = await opOf(name).make()
  connect()
  return { s: r.s, place, text: text + REASON_A, fail: async () => { r.s.on(r.key, () => failWith(REASON_A)); await r.start(); await waitFor(() => expect(r.s.count(r.key)).toBe(1)) } }
}
// スレッドの列を開いておく（狭めると、本流の列だけが隠れる）。
const withThread = (name: string, place: string, text: string, conv = 8) => async (): Promise<Spot> => {
  const x = await op(name, place, text)()
  await pushTo(`/w/3/c/${conv}?thread=2`)
  await screen.findByRole('region', { name: 'スレッドのメッセージ' })
  return x
}
const away = (to = E0): How => async () => pushTo(to)
const esc: How = async ({ s }) => { await s.user.keyboard('{Escape}') }
const narrow: How = async ({ s }) => { await s.vp.setNarrow(true) }
const lose: How = ({ s }) => loseOwner(s)
const gone8: How = ({ s }) => deleteChannel8(s)

async function cardSpot(thread = false): Promise<Spot> {
  const s = open(thread ? { pathname: '/w/3/c/8', search: '?thread=2' } : '/w/3/c/8')
  connect()
  if (thread) await screen.findByRole('region', { name: 'スレッドのメッセージ' })
  s.on('POST /api/workspaces/3/dms', () => failWith(REASON_A))
  return {
    s, place: '', text: `鈴木 次郎（@jiro）さんとの DM を始められませんでした。${REASON_A}`,
    fail: async () => {
      await s.user.click((await screen.findAllByRole('button', { name: '鈴木 次郎さんの札を開く' }))[0] as HTMLElement)
      await s.user.click(await screen.findByRole('button', { name: 'メッセージを送る' }))
    },
  }
}
async function logoutSpot(): Promise<Spot> {
  const s = open('/w/3/c/8')
  connect()
  s.on('POST /api/logout', () => failWith(REASON_A))
  return { s, place: '', text: `ログアウトできませんでした。${REASON_A}`, fail: async () => { await s.user.click(await screen.findByRole('button', { name: 'ログアウト' })) } }
}
// プロフィール画像の断り（送る前に、画面が断る）。
async function avatarSpot(): Promise<Spot> {
  const s = open('/me', { handlers: { 'GET /api/me/profile': () => json(200, { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 }) } })
  connect()
  const reason = '画像が大きすぎます（5MB まで）。'
  return {
    s, place: 'プロフィール画像：', text: reason,
    fail: async () => {
      await screen.findByRole('button', { name: '画像を選ぶ' })
      act(() => chooseFile(imageFile('big.png', 'image/png', 6 * 1024 * 1024)))
      await screen.findByText(reason)
    },
  }
}

type Row = [id: string, name: string, make: () => Promise<Spot>, how: Partial<Record<'H1' | 'H2' | 'H3' | 'H4', [How, (typeof STAYS)?, (() => Promise<Spot>)?]>>]
const HOW_NAME = { H1: '人が離れる', H2: '列が隠れる', H3: 'アプリが画面・窓を替える', H4: '相手の行だけが消える' }
const PLACES: Row[] = [
  ['L1', 'チャンネルの削除', op('チャンネルの削除', '', '#random を削除できませんでした。'), {
    H1: [away()], H3: [lose],
    H4: [async ({ s }) => {
      s.mw.w.channels = s.mw.w.channels.filter((c) => c.id !== 8)
      act(() => push({ type: 'channels', workspace_id: 3 }))
      await waitFor(() => expect(document.querySelector('li[data-channel-id="8"]')).toBeNull())
    }, STAYS],
  }],
  ['L2', 'リンクを無効に', op('招待リンクを無効にする', '『開発チーム』の', '招待リンク（…bCdE）を無効にできませんでした。'), {
    H1: [away()], H3: [lose],
    H4: [async ({ s }) => {
      s.on('GET /api/workspaces/3/invites', () => json(200, { invites: [] }))
      await returnToTab()
      await waitFor(() => expect(document.querySelector('li[data-invite-id]')).toBeNull())
    }, STAYS],
  }],
  ['L3', '退出させる', op('退出させる', '『開発チーム』から ', '鈴木 次郎（@jiro）さん を退出させられませんでした。'), {
    H1: [away()], H3: [lose],
    H4: [async ({ s }) => {
      s.on('GET /api/workspaces/3/members', () => json(200, { members: memberList.filter((m) => m.id !== 2) }))
      act(() => push({ type: 'members', workspace_id: 3 }))
      await waitFor(() => expect(document.querySelector('li[data-member-id="2"]')).toBeNull())
    }, STAYS],
  }],
  ['L4', 'ワークスペースをやめる', op('ワークスペースをやめる', '', '『デザイン』をやめられませんでした。'), {
    H1: [away()],
    H4: [async ({ s }) => {
      s.mw.w.workspaces.splice(0, 9, { id: 3, name: '開発チーム', is_owner: false })
      act(() => push({ type: 'members', workspace_id: 4 }))
      await returnToTab()
      await waitFor(() => expect(document.querySelector('li[data-workspace-id="4"]')).toBeNull())
    }, STAYS],
  }],
  ['L5', '招待の窓', op('チャンネルに招待', '#secret に ', '佐藤 三郎（@saburo）さん を招待できませんでした。'), {
    H1: [esc],
    H3: [async ({ s }) => {
      s.on('GET /api/workspaces/3/conversations/13/members', () => json(404, { code: 'not_found', message: '見つかりません' }))
      act(() => push({ type: 'channels', workspace_id: 3 }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    }],
    H4: [async ({ s }) => {
      s.on('GET /api/workspaces/3/conversations/13/members', () => json(200, { members: [person(1, 'taro', '山田 太郎')], candidates: [] }))
      act(() => push({ type: 'members', workspace_id: 3 }))
      // 候補に残っていた次郎の行は消え、この窓で押した三郎の行は残る（L-203 の K6）。
      await waitFor(() => expect(screen.queryByText(/鈴木 次郎/, { selector: '[role="dialog"] *' })).toBeNull())
      expect(within(innermostRow('佐藤 三郎', /招待/)).getByRole('button', { name: '招待する' })).toBeVisible()
    }, STAYS],
  }],
  ['L6', 'リアクション', op('リアクション（外す）', '#random の ', '👍 を外せませんでした。'), {
    H1: [away()],
    H2: [narrow, undefined, withThread('リアクション（外す）', '#random の ', '👍 を外せませんでした。')],
    H3: [gone8],
    H4: [({ s }) => vanish(s, 5, 'リアクション付き')],
  }],
  ['L7', 'DM の窓', op('DM を始める', '', '佐藤 三郎（@saburo）さんとの DM を始められませんでした。'), {
    H1: [esc],
    H3: [async ({ s }) => { act(() => s.mw.kickAndNotify(3)); await screen.findByRole('heading', { name: /退出になりました/ }) }],
    H4: [async ({ s }) => {
      s.on('GET /api/workspaces/3/people', () => json(200, { people: [person(2, 'jiro', '鈴木 次郎')] }))
      act(() => push({ type: 'members', workspace_id: 3 }))
      await waitFor(() => expect(within(screen.getByRole('dialog')).queryByRole('button', { name: /佐藤 三郎/ })).toBeNull())
    }, STAYS],
  }],
  ['L8', '抜ける', op('チャンネルから抜ける', '', '#random から抜けられませんでした。'), {
    H1: [away()], H2: [narrow, undefined, withThread('チャンネルから抜ける', '', '#random から抜けられませんでした。')], H3: [gone8],
  }],
  ['L9', 'ログアウト', logoutSpot, {
    // 「ログアウト」のある画面へ移ると、そこの「ログアウト」の上に出る（同じ鍵の場所。T9）。ない画面へ移ると枠。
    H1: [away('/w/3/settings')], H2: [narrow],
    H3: [async ({ s }) => { act(() => s.mw.kickAndNotify(3)); await screen.findByRole('heading', { name: /退出になりました/ }) }],
  }],
  ['L10', 'リンクを作る', op('招待リンクを作る', '『開発チーム』の', '招待リンクを作れませんでした。'), { H1: [away()], H3: [lose] }],
  ['L11', '名前の札', cardSpot, {
    H1: [async ({ s }) => { await s.user.click(screen.getByRole('region', { name: '会話のメッセージ' })) }],
    H2: [narrow, undefined, () => cardSpot(true)],
    H3: [gone8],
    H4: [({ s }) => vanish(s, 1, '本文1')],
  }],
  ['L12', '参加する', op('チャンネルに入る', '', '#lounge に入れませんでした。'), {
    H1: [away()],
    H3: [async ({ s }) => {
      Object.assign(s.mw.w.channels.find((c) => c.id === 10) as object, { joined: true })
      act(() => push({ type: 'channels', workspace_id: 3 }))
      await waitFor(() => expect(screen.queryByRole('button', { name: '参加する' })).toBeNull())
    }],
  }],
  ['L13', '削除の窓', op('メッセージの削除', '#random の', 'メッセージを削除できませんでした。'), {
    H1: [async ({ s }) => { await s.user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'やめる' })) }],
    H3: [gone8],
    H4: [({ s }) => vanish(s, 4, '自分の本文'), STAYS],
  }],
  ['L14', '招待から参加', op('招待から参加', '', '『開発チーム』に参加できませんでした。'), { H1: [away()] }],
  ['L15', 'チャンネルを作る', async () => {
    const x = await op('チャンネルを作る', '', '#planning を作れませんでした。')()
    return { ...x, text: `${x.text} 入力は、作る画面を開くと残っています。` }
  }, { H1: [away()] }],
  ['L16', 'ワークスペースを作る', op('ワークスペースを作る', '', '『テスト工房』を作れませんでした。'), {
    H1: [away()],
    H3: [async ({ s }) => {
      s.on('POST /api/workspaces', () => json(201, { workspace: { id: 6, name: 'べつの工房' }, general_conversation_id: 60 }))
      const box = screen.getByLabelText('ワークスペースの名前')
      await s.user.clear(box)
      await s.user.type(box, 'べつの工房')
      await s.user.click(screen.getByRole('button', { name: '作る' }))
      await waitFor(() => expect(screen.queryByLabelText('ワークスペースの名前')).toBeNull())
    }],
  }],
]

describe('表 2：文が出ている場所がなくなる', () => {
  for (const [id, name, make, hows] of PLACES)
    for (const h of ['H1', 'H2', 'H3', 'H4'] as const) {
      const cell = hows[h]
      if (cell === undefined) continue
      const [how, stays, special] = cell
      it(`${name}：${HOW_NAME[h]} → ${FRAME_IDS.includes(id) ? '枠のまま' : stays === undefined ? '枠に移る' : '場所に残る'} /${id}/${h}`, async () => {
        const x = await (special ?? make)()
        await x.fail()
        await (FRAME_IDS.includes(id) ? shows([], [x.place + x.text]) : shows([x.text], []))
        await how(x)
        await wait()
        if (stays === undefined) await shows([], [x.place + x.text])
        else await shows([x.text], [])
      }, 20000)
    }

  it('参加する：本流の列が隠れても、スレッドの列の「参加する」が見えていれば、そこに出る（枠には出さない。T9） /L12/H2', async () => {
    const s = open({ pathname: '/w/3/c/10', search: '?thread=2' }, { prepare: (mw) => { mw.w.msgs[10] = [{ ...(mw.w.msgs[8] ?? [])[1], id: 2, seq: 2 } as never] } })
    await waitFor(() => expect(screen.getAllByRole('button', { name: '参加する' })).toHaveLength(2))
    s.on('POST /api/workspaces/3/conversations/10/join', () => failWith(REASON_A))
    await s.user.click(screen.getAllByRole('button', { name: '参加する' })[0] as HTMLElement)
    const text = `#lounge に入れませんでした。${REASON_A}`
    await shows([text, text], [])
    await s.vp.setNarrow(true)
    await shows([text], [])
    await s.vp.setNarrow(false)
    await shows([text, text], [])
  }, 20000)
  it('招待から参加：もう一度押したら、リンクが使えなくなっていた → 枠に、今の理由だけ /L14/H3', async () => {
    const r = await opOf('招待から参加').make()
    r.s.on(r.key, () => failWith(REASON_A))
    await r.start()
    await shows([`『開発チーム』に参加できませんでした。${REASON_A}`], [])
    r.s.on(r.key, () => json(404, { code: 'invite_unusable', message: 'このリンクは使えません。' }))
    await r.start()
    await waitFor(() => expect(screen.queryByRole('button', { name: '参加する' })).toBeNull())
    await expectTexts(['『開発チーム』に参加できませんでした。このリンクは使えません。'])
  }, 20000)
  it('チャンネルを作る：オーナーでなくなった → 枠に移る。作る画面を開けないので、続きは付けない（T18） /L15/H3', async () => {
    const x = await op('チャンネルを作る', '', '#planning を作れませんでした。')()
    await x.fail()
    await shows([`${x.text} 入力は、作る画面を開くと残っています。`], [])
    await loseOwner(x.s)
    // 左の一覧が「オーナーでない」と分かるまでは、読み直しを待つ。
    await returnToTab()
    await shows([], [x.text])
  }, 20000)
})

// ---- 表 3：2 つの相手（X が先・Y があと） ----

type Two = {
  s: S
  key: { X: string; Y: string }
  // 頼む（返事の前まで）。確かめがもう開いていれば、そのまま決める側を押す。
  ask: (who: 'X' | 'Y') => Promise<void>
  // Y の確かめを開いて「やめる」（確かめのない場所では undefined）。
  peek?: () => Promise<void>
  // X を待つ間に、Y を頼めるようにする（順番にしか頼めない所で、画面を離れて戻る・窓を開き直す）。
  again?: () => Promise<void>
  text: { X: string; Y: string }
  place: { X: string; Y: string }
  ok: () => Response
}
const rowsOf = (sel: string) => waitFor(() => { const e = document.querySelector<HTMLElement>(sel); if (e === null) throw new Error(`${sel} がない`); return e })
async function askRow(s: S, sel: string, openName: string, actName: string): Promise<void> {
  const row = await rowsOf(sel)
  if (row.querySelector('.invite-confirm') === null) await s.user.click(within(row).getByRole('button', { name: openName }))
  const box = await waitFor(() => { const b = row.querySelector<HTMLElement>('.invite-confirm'); if (b === null) throw new Error('確かめがない'); return b })
  await s.user.click(within(box).getByRole('button', { name: actName }))
}
async function peekRow(s: S, sel: string, openName: string, cancel: string): Promise<void> {
  const row = await rowsOf(sel)
  await s.user.click(within(row).getByRole('button', { name: openName }))
  await s.user.click(within(await waitFor(() => { const b = row.querySelector<HTMLElement>('.invite-confirm'); if (b === null) throw new Error('確かめがない'); return b })).getByRole('button', { name: cancel }))
}
const settingsWorld = (more = {}) => { const s = open('/w/3/settings', { world: OWNER, handlers: { ...SETTINGS_HANDLERS(), ...more } }); connect(); return s }
const backTo = (path: string) => async () => { await pushTo(E0); await pushTo(path); await wait() }

const TOKEN2 = `${'B'.repeat(39)}WxYz`
const TWOS: Record<string, [string, () => Promise<Two>]> = {
  L1: ['チャンネルの削除', async () => {
    const s = settingsWorld()
    const sel = { X: 'li[data-channel-id="8"]', Y: 'li[data-channel-id="9"]' }
    return {
      s, key: { X: 'POST /api/workspaces/3/conversations/8/delete', Y: 'POST /api/workspaces/3/conversations/9/delete' },
      ask: (w) => askRow(s, sel[w], '削除', '削除する'), peek: () => peekRow(s, sel.Y, '削除', 'やめる'),
      text: { X: '#random を削除できませんでした。', Y: '#dev を削除できませんでした。' }, place: { X: '', Y: '' }, ok: noContent,
    }
  }],
  L2: ['リンクを無効に', async () => {
    const s = settingsWorld({ 'GET /api/workspaces/3/invites': () => json(200, { invites: [inviteRow, { ...inviteRow, id: 2, token: TOKEN2 }] }) })
    const sel = { X: 'li[data-invite-id="1"]', Y: 'li[data-invite-id="2"]' }
    return {
      s, key: { X: 'POST /api/workspaces/3/invites/1/revoke', Y: 'POST /api/workspaces/3/invites/2/revoke' },
      ask: (w) => askRow(s, sel[w], '無効にする', '無効にする'), peek: () => peekRow(s, sel.Y, '無効にする', 'やめる'),
      text: { X: '招待リンク（…bCdE）を無効にできませんでした。', Y: '招待リンク（…WxYz）を無効にできませんでした。' }, place: { X: '『開発チーム』の', Y: '『開発チーム』の' }, ok: noContent,
    }
  }],
  L5: ['招待の窓', async () => {
    const s = open('/w/3/c/13', { handlers: { 'GET /api/workspaces/3/conversations/13/members': () => json(200, { members: [person(1, 'taro', '山田 太郎')], candidates: [person(2, 'jiro', '鈴木 次郎'), person(5, 'saburo', '佐藤 三郎')] }) } })
    connect()
    await s.user.click(await screen.findByRole('button', { name: /^メンバー\s*\d+\s*人/ }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(/佐藤 三郎/)
    const key = 'POST /api/workspaces/3/conversations/13/members'
    return {
      s, key: { X: key, Y: key },
      ask: async (w) => { await s.user.click(within(innermostRow(w === 'X' ? '鈴木 次郎' : '佐藤 三郎', /招待/)).getByRole('button')) },
      text: { X: '鈴木 次郎（@jiro）さん を招待できませんでした。', Y: '佐藤 三郎（@saburo）さん を招待できませんでした。' }, place: { X: '#secret に ', Y: '#secret に ' }, ok: noContent,
    }
  }],
  L6: ['リアクション', async () => {
    const users = [{ id: 1, display_name: '山田 太郎' }]
    const reactions = [{ emoji: '👍', count: 1, mine: true, users }, { emoji: '🎉', count: 1, mine: true, users }]
    const s = open('/w/3/c/8', { prepare: (mw) => { Object.assign((mw.w.msgs[8] ?? []).find((m) => m.id === 5) as object, { reactions }) } })
    connect()
    const key = 'POST /api/workspaces/3/conversations/8/messages/5/reactions/remove'
    return {
      s, key: { X: key, Y: key },
      ask: async (w) => { await s.user.click(within(await rowWith('リアクション付き')).getByRole('button', { name: w === 'X' ? '👍 1 人' : '🎉 1 人' })) },
      text: { X: '👍 を外せませんでした。', Y: '🎉 を外せませんでした。' }, place: { X: '#random の ', Y: '#random の ' },
      ok: () => json(200, { message: { ...(s.mw.w.msgs[8] ?? []).find((m) => m.id === 5), change_seq: 1, parent_id: null, reply_count: 0, last_reply_at: null, attachments: [], mentions: [], mentions_channel: false, reply_mentions_me: false, reactions }, changed: true }),
    }
  }],
  L3: ['退出させる', async () => {
    const s = settingsWorld()
    const sel = { X: 'li[data-member-id="2"]', Y: 'li[data-member-id="5"]' }
    return {
      s, key: { X: 'POST /api/workspaces/3/members/2/kick', Y: 'POST /api/workspaces/3/members/5/kick' },
      ask: (w) => askRow(s, sel[w], '退出させる', '退出させる'), peek: () => peekRow(s, sel.Y, '退出させる', 'やめる'), again: backTo('/w/3/settings'),
      text: { X: '鈴木 次郎（@jiro）さん を退出させられませんでした。', Y: '佐藤 三郎（@saburo）さん を退出させられませんでした。' }, place: { X: '『開発チーム』から ', Y: '『開発チーム』から ' }, ok: () => json(200, {}),
    }
  }],
  L4: ['ワークスペースをやめる', async () => {
    const s = open('/me')
    connect()
    const sel = { X: 'li[data-workspace-id="4"]', Y: 'li[data-workspace-id="3"]' }
    await rowsOf(sel.X)
    return {
      s, key: { X: 'POST /api/workspaces/4/leave', Y: 'POST /api/workspaces/3/leave' },
      ask: (w) => askRow(s, sel[w], 'やめる', 'やめる'), peek: () => peekRow(s, sel.Y, 'やめる', 'キャンセル'), again: backTo('/me'),
      text: { X: '『デザイン』をやめられませんでした。', Y: '『開発チーム』をやめられませんでした。' }, place: { X: '', Y: '' }, ok: () => json(200, {}),
    }
  }],
  L7: ['DM の窓', async () => {
    const s = open(E0)
    connect()
    await openDmDialog(s)
    const key = 'POST /api/workspaces/3/dms'
    return {
      s, key: { X: key, Y: key },
      ask: async (w) => { await s.user.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: w === 'X' ? /鈴木 次郎/ : /佐藤 三郎/ })) },
      again: async () => { await s.user.keyboard('{Escape}'); await openDmDialog(s) },
      text: { X: '鈴木 次郎（@jiro）さんとの DM を始められませんでした。', Y: '佐藤 三郎（@saburo）さんとの DM を始められませんでした。' }, place: { X: '', Y: '' }, ok: () => json(200, { conversation_id: 21 }),
    }
  }],
}
const GROUPS = { R1: ['L1', 'L2', 'L5', 'L6'], R2: ['L3', 'L4', 'L7'] } as const

// 頼んで、すぐには返さない。返事は resolve で出す。
async function send(t: Two, who: 'X' | 'Y') {
  const p = pending()
  t.s.on(t.key[who], p.handler)
  const before = t.s.calls.length
  await t.ask(who)
  await waitFor(() => expect(t.s.calls.slice(before)).toContain(t.key[who]))
  return async (res: Response) => { await act(async () => { p.resolve(res) }); await wait() }
}
const ng = (reason: string) => failWith(reason)
const [x1, y1] = [REASON_A, REASON_B]

describe('表 3：2 つの相手を続けて頼む', () => {
  for (const [r, places] of Object.entries(GROUPS) as ['R1' | 'R2', readonly string[]][])
    for (const id of places) {
      const [name, make] = TWOS[id] as [string, () => Promise<Two>]
      const cell = (o: string, label: string, body: (t: Two) => Promise<void>) => it(`${name}：${label} /${o}/${r} (${id})`, async () => body(await make()), 25000)
      const X = (t: Two) => t.text.X + x1
      const Y = (t: Two) => t.text.Y + y1
      // 場所に出る文（texts）が、画面の中にあるか。リアクションだけは、いつも枠（L-203 の K23）。
      const at = (t: Two, texts: string[]) => (FRAME_IDS.includes(id) ? shows([], texts.map((m) => t.place.X + m)) : shows(texts, []))
      cell('O1', 'X 失敗 → Y 失敗：X・Y の順に 2 つ', async (t) => {
        await (await send(t, 'X'))(ng(x1))
        await (await send(t, 'Y'))(ng(y1))
        await at(t, [X(t), Y(t)])
      })
      cell('O2', 'Y 失敗 → X 失敗：Y・X の順に 2 つ', async (t) => {
        const x = await send(t, 'X')
        await t.again?.()
        const y = await send(t, 'Y')
        await y(ng(y1))
        await x(ng(x1))
        await at(t, [Y(t), X(t)])
      })
      cell('O3', 'X 失敗 → Y できた：X だけ残る', async (t) => {
        await (await send(t, 'X'))(ng(x1))
        await (await send(t, 'Y'))(t.ok())
        // DM は、できると画面が移るので、枠に残る（表 3 の O9 と同じ）。
        await (id === 'L7' ? shows([], [X(t)]) : at(t, [X(t)]))
      })
      cell('O4', 'Y できた → X 失敗：X だけ出る', async (t) => {
        const x = await send(t, 'X')
        await t.again?.()
        await (await send(t, 'Y'))(t.ok())
        await x(ng(x1))
        await (id === 'L7' ? shows([], [X(t)]) : at(t, [X(t)]))
      })
      if (id !== 'L5' && id !== 'L6' && id !== 'L7')
        cell('O5', 'X 失敗 → Y の確かめを開いて「やめる」：X が残る', async (t) => {
          await (await send(t, 'X'))(ng(x1))
          await t.peek?.()
          await shows([X(t)], [])
        })
      cell('O6', 'X 失敗 → Y を頼む（返事の前）：X が残る', async (t) => {
        await (await send(t, 'X'))(ng(x1))
        await send(t, 'Y')
        await at(t, [X(t)])
      })
      cell('O7', '2 つ出ていて X を「閉じる」：Y だけ残る', async (t) => {
        await (await send(t, 'X'))(ng(x1))
        await (await send(t, 'Y'))(ng(y1))
        await at(t, [X(t), Y(t)])
        const first = document.querySelector<HTMLElement>('[role="alert"].away-notice, .away-notice') as HTMLElement
        await t.s.user.click(within(first).getByRole('button', { name: '閉じる' }))
        await at(t, [Y(t)])
      })
      cell('O8', '2 つ出ていて X を頼み直して失敗：Y・X の順に 2 つ', async (t) => {
        await (await send(t, 'X'))(ng(x1))
        await (await send(t, 'Y'))(ng(y1))
        const x = await send(t, 'X')
        await at(t, [Y(t)])
        await x(ng('三度目の理由。'))
        await at(t, [Y(t), `${t.text.X}三度目の理由。`])
      })
    }

  it('退出させるに失敗 → 別の人に譲れて、画面が替わる：X は枠に移る /O9/R2 (L3)', async () => {
    const t = await (TWOS.L3 as [string, () => Promise<Two>])[1]()
    await (await send(t, 'X'))(ng(x1))
    t.s.on('POST /api/workspaces/3/owner', () => { t.s.mw.owner = false; return json(200, {}) })
    await askRow(t.s, 'li[data-member-id="5"]', 'オーナーを譲る', '譲る')
    await shows([], [t.place.X + t.text.X + x1])
  }, 25000)

  const O10: [string, string, (t: Two) => Response | Promise<Response>, string, boolean?][] = [
    ['L1', 'R1', async (t) => { t.s.mw.owner = false; return json(404, { code: 'not_found', message: '見つかりません。' }) }, '見つかりません。'],
    ['L2', 'R1', async (t) => { t.s.mw.owner = false; t.s.on('GET /api/workspaces/3/invites', () => json(404, { code: 'not_found', message: '' })); return json(404, { code: 'not_found', message: '見つかりません。' }) }, '見つかりません。'],
    ['L5', 'R1', async () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました。' }), 'このチャンネルは削除されました。'],
    ['L6', 'R1', async (t) => { t.s.mw.deleteChannel(8); return json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました。' }) }, 'このチャンネルは削除されました。'],
    ['L3', 'R2', async (t) => { t.s.mw.owner = false; return json(403, { code: 'not_owner', message: 'オーナーではありません。' }) }, 'オーナーではありません。'],
    ['L4', 'R2', async () => json(409, { code: 'owner_cannot_leave', message: '先に、オーナーを譲ってください。' }), '先に、オーナーを譲ってください。', true],
    ['L7', 'R2', async (t) => { t.s.mw.kick(3); return json(404, { code: 'kicked', message: 'このワークスペースから退出になりました。' }) }, 'このワークスペースから退出になりました。'],
  ]
  for (const [id, r, res, reason, stays] of O10)
    it(`${TWOS[id]?.[0]}：X 失敗 → Y の断りで窓・画面が替わる：${stays === true ? '替わらず、場所に 2 つ' : '2 つが枠に出る'} /O10/${r} (${id})`, async () => {
      const t = await (TWOS[id] as [string, () => Promise<Two>])[1]()
      await (await send(t, 'X'))(ng(x1))
      const y = await send(t, 'Y')
      await y(await res(t))
      const both = [t.text.X + x1, t.text.Y + reason]
      await (stays === true ? shows(both, []) : shows([], [t.place.X + both[0], t.place.Y + both[1]]))
    }, 25000)
})

// ---- 部品 × 観点・決めごと（表の外の、画面での確かめ） ----

describe('画面での決めごと', () => {
  it('参加する：「見つかりません」で断られた時も、枠に出す（T14・問 8）', async () => {
    const r = await opOf('チャンネルに入る').make()
    await r.start()
    await r.leave()
    await act(async () => { r.p.resolve(json(404, { code: 'not_found', message: '見つかりません。' })) })
    await expectTexts(['#lounge に入れませんでした。見つかりません。'])
  }, 20000)
  for (const [name, res, reason] of [
    ['届かない', () => { throw new TypeError('Failed to fetch') }, '通信を確かめて、もう一度試してください。'],
    // サーバーの本物の文（server.go）。「サーバーでエラーが起きました」は出さず、決めた言い方にそろえる。
    ['サーバーの中の失敗', () => json(500, { code: 'internal', message: 'サーバーでエラーが起きました。少ししてから、もう一度試してください' }), '少ししてから、もう一度試してください。'],
    ['理由の文が空の失敗', () => json(500, { code: 'other', message: '' }), '少ししてから、もう一度試してください。'],
  ] as const)
    it(`理由の文：${name}（画面の中と枠で同じ。T6・Z8）`, async () => {
      const r = await opOf('チャンネルから抜ける').make()
      r.s.on(r.key, res as never)
      await r.start()
      await shows([`#random から抜けられませんでした。${reason}`], [])
      await pushTo(E0)
      await shows([], [`#random から抜けられませんでした。${reason}`])
      // 場所がまた見えたら、枠から元の場所へ戻る（表 1 の A4/V5）。
      await pushTo('/w/3/c/8')
      await shows([`#random から抜けられませんでした。${reason}`], [])
    }, 20000)
  it('招待リンクの行にも「…（終わりの 4 文字）」を出す（問 1 イ・Q-843）', async () => {
    settingsWorld({ 'GET /api/workspaces/3/invites': () => json(200, { invites: [inviteRow] }) })
    expect((await rowsOf('li[data-invite-id="1"]')).textContent).toContain(`…${TOKEN.slice(-4)}`)
  }, 20000)
  it('「無効にする」の確かめを開くと、「作りました。」は消え、作れなかった理由は残る（決 5③）', async () => {
    const s = settingsWorld({ 'GET /api/workspaces/3/invites': () => json(200, { invites: [inviteRow] }) })
    await rowsOf('li[data-invite-id="1"]')
    s.on('POST /api/workspaces/3/invites', () => failWith(REASON_A))
    await s.user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    const text = `招待リンクを作れませんでした。${REASON_A}`
    await shows([text], [])
    await s.user.click(within(await rowsOf('li[data-invite-id="1"]')).getByRole('button', { name: '無効にする' }))
    await shows([text], [])
  }, 20000)
  it('リアクション：親の並びが本流とスレッドの両方に見えていても、枠に 1 つだけ出し、「閉じる」で消える（T9・M11・L-203 の K23）', async () => {
    const parent = { ...extraMsg(), reactions: [{ emoji: '👍', count: 1, mine: true, users: [{ id: 1, display_name: '山田 太郎' }] }] } as never
    const s = open({ pathname: '/w/3/c/8', search: '?thread=2' }, { prepare: (mw) => { mw.w.msgs[8] = [parent]; if (mw.w.thread !== null) mw.w.thread.parent = parent } })
    await waitFor(() => expect(screen.getAllByRole('button', { name: '👍 1 人' })).toHaveLength(2))
    s.on('POST /api/workspaces/3/conversations/8/messages/2/reactions/remove', () => failWith(REASON_A))
    await s.user.click(screen.getAllByRole('button', { name: '👍 1 人' })[0] as HTMLElement)
    const text = `👍 を外せませんでした。${REASON_A}`
    await shows([], [`#random の ${text}`])
    await s.user.click(within(document.querySelector('.away-notices') as HTMLElement).getByRole('button', { name: '閉じる' }))
    await shows([], [])
  }, 20000)
  // 空の箱が 1 つでも行に残ると、会話の位置のしくみ（keepView）が行の中の要素を数えまちがえ、読んでいた所が動く（hideMatrix の 12 本）。
  it('リアクション：リアクションも失敗もない行には、並びの箱も失敗の並びも、要素を残さない', async () => {
    open('/w/3/c/8')
    const row = await rowWith('リアクション付き')
    const list = row.closest('.ws-messages') as HTMLElement
    expect(list.querySelectorAll('[data-msg-id]').length).toBeGreaterThan(1)
    expect(list.querySelectorAll('.reactions-box')).toHaveLength(1)
    expect(row.querySelectorAll('.reactions-box')).toHaveLength(1)
    expect(list.querySelectorAll('.reactions-box:empty, .failure-list')).toHaveLength(0)
  })
  it('リアクション：最後の 1 つが消えて並びの箱がなくなっても、枠の失敗の文は作り直されず、「閉じる」のフォーカスも残る（T7・T9）', async () => {
    const s = open('/w/3/c/8')
    s.on('POST /api/workspaces/3/conversations/8/messages/5/reactions/remove', () => failWith(REASON_A))
    await connect()
    const row = await rowWith('リアクション付き')
    await s.user.click(within(row).getByRole('button', { name: '👍 1 人' }))
    await shows([], [`#random の 👍 を外せませんでした。${REASON_A}`])
    const frame = document.querySelector('.away-notices') as HTMLElement
    const text = frame.querySelector('[role="alert"]')
    expect(text).not.toBeNull()
    const close = within(frame).getByRole('button', { name: '閉じる' })
    close.focus()
    const msg = { ...(s.mw.w.msgs[8] ?? []).find((m) => m.id === 5), reactions: [], change_seq: 1, parent_id: null, reply_count: 0, last_reply_at: null, attachments: [], mentions: [], mentions_channel: false, reply_mentions_me: false }
    for (const u of [0, 1]) s.on(`GET /api/workspaces/3/conversations/8/messages?changed_after=${u}`, () => json(200, { messages: [msg], has_more: false, last_change: 1, last_seq: 5 }))
    act(() => push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 1 }))
    await waitFor(() => expect(row.querySelector('.reactions-box')).toBeNull())
    expect(frame.querySelector('[role="alert"]')).toBe(text)
    expect(close).toHaveFocus()
    await shows([], [`#random の 👍 を外せませんでした。${REASON_A}`])
  })
  it('リアクション：並びのない行で付けられなくても、行に箱を作らず、枠に出す（表 1 の A3・Z1・L-203 の K23）', async () => {
    const r = await opOf('リアクション（付ける）').make()
    r.s.on(r.key, () => failWith(REASON_A))
    await r.start()
    await shows([], [`#random の 😀 を付けられませんでした。${REASON_A}`])
    expect((await rowWith('自分の本文')).querySelectorAll('[data-failure], .reactions-box')).toHaveLength(0)
  }, 20000)
})
const extraMsg = () => ({ id: 2, seq: 2, user: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }, body: '親の文', created_at: new Date(2026, 11, 9).toISOString(), edited_at: null, change_seq: 0, deleted: false, reply_count: 2, last_reply_at: new Date().toISOString() })

// ---- 「閉じる」のあとのフォーカス：FailureList を使う場所ごとに 1 本（決 3・表 6 の F1） ----

const found = (el: Element | null | undefined): HTMLElement => {
  if (!(el instanceof HTMLElement)) throw new Error('行き先がない')
  return el
}
const byId = (id: string) => () => found(document.getElementById(id))
const button = (name: string) => () => screen.getByRole('button', { name })
// id は「ファイル:match の書き方」。下の機械の検査が、ソースの <FailureList・<FailureTray と突き合わせる。
type CloseRow = [site: string, name: string, make: () => Promise<Spot>, to: () => HTMLElement, toName: string]
const CLOSES: CloseRow[] = [
  ['channels/ChannelSettings.tsx:{`delete-channel:${workspaceId}:`}', 'チャンネルの削除', op('チャンネルの削除', '', ''), byId('channels-heading'), '「チャンネル」の見出し'],
  ['channels/ChannelSettings.tsx:{`create-channel:${workspaceId}:`}', 'チャンネルを作る', op('チャンネルを作る', '', ''), button('作る'), '「作る」'],
  ['channels/MembersDialog.tsx:{`invite-channel:${conversationId}:`}', 'チャンネルに招待', op('チャンネルに招待', '', ''), byId('members-dialog-heading'), '窓の見出し'],
  ['components/LogoutButton.tsx:"logout"', 'ログアウト', logoutSpot, button('ログアウト'), '「ログアウト」'],
  ['dms/MemberCard.tsx:{`start-dm:${workspaceId}:${person.id}`}', '名前の札', cardSpot, button('メッセージを送る'), '「メッセージを送る」'],
  ['dms/StartDmDialog.tsx:{`start-dm:${workspaceId}:`}', 'DM の窓', op('DM を始める', '', ''), byId('start-dm-heading'), '窓の見出し'],
  ['members/MemberSection.tsx:{[`kick:${workspaceId}:`, `transfer:${workspaceId}:`]}', '退出させる', op('退出させる', '', ''), byId('members-heading'), '「メンバー」の見出し'],
  ['messages/MessagePane.tsx:{`delete:${conversationId}:${deleteTarget}`}', 'メッセージの削除', op('メッセージの削除', '', ''), () => within(screen.getByRole('alertdialog')).getByRole('button', { name: '削除する' }), '窓の「削除する」'],
  ['messages/MessagePane.tsx:{`join-channel:${conversationId}`}', 'チャンネルに入る', op('チャンネルに入る', '', ''), button('参加する'), '「参加する」'],
  ['pages/InvitePage.tsx:{`join:${token}`}', '招待から参加', op('招待から参加', '', ''), button('参加する'), '「参加する」'],
  ['pages/MePage.tsx:"leave-workspace:"', 'ワークスペースをやめる', op('ワークスペースをやめる', '', ''), () => screen.getByRole('heading', { name: 'ワークスペースをやめる' }), '「ワークスペースをやめる」の見出し'],
  ['pages/NewWorkspacePage.tsx:"create-workspace:"', 'ワークスペースを作る', op('ワークスペースを作る', '', ''), button('作る'), '「作る」'],
  ['pages/ProfileSection.tsx:{AVATAR_FAILURE_KEYS}', 'プロフィール画像', avatarSpot, button('画像を選ぶ'), '「画像を選ぶ」'],
  ['pages/WorkspacePage.tsx:{`leave:${conversation.id}`}', 'チャンネルから抜ける', op('チャンネルから抜ける', '', ''), () => screen.getByRole('heading', { level: 2, name: /random/ }), '会話の見出し'],
  ['pages/WorkspaceSettingsPage.tsx:{`invite-revoke:${workspaceId}:`}', 'リンクを無効に', op('招待リンクを無効にする', '', ''), byId('invite-heading'), '「招待リンク」の見出し'],
  ['pages/WorkspaceSettingsPage.tsx:{`invite-create:${workspaceId}`}', 'リンクを作る', op('招待リンクを作る', '', ''), byId('invite-heading'), '「招待リンク」の見出し'],
]

describe('「閉じる」のあとのフォーカスは、決まりの行き先（body に落ちない）', () => {
  for (const [, name, make, to, toName] of CLOSES)
    for (const how of ['ふつうの押し', '先に blur が起きる押し（Safari 風）'] as const)
      it(`${name}：${how} → ${toName}`, async () => {
        const x = await make()
        await x.fail()
        const box = await rowsOf('.failure-list .away-notice, .dialog-tray .away-notice')
        await wait()
        const close = within(box).getByRole('button', { name: '閉じる' })
        if (how === 'ふつうの押し') await x.s.user.click(close)
        else {
          act(() => (document.activeElement as HTMLElement).blur())
          fireEvent.click(close)
        }
        await wait()
        expect(document.querySelector('.failure-list, .dialog-tray .away-notice')).toBeNull()
        expect(document.activeElement).not.toBe(document.body)
        expect(document.activeElement).toBe(to())
      }, 20000)

  it('FailureList・FailureTray（窓の下の置き場）を使う所は、全部この一覧にある（増えたら、ここに行き先のテストを足す）', () => {
    const files = import.meta.glob<string>(['./**/*.tsx', '!./**/*.test.tsx', '!./test/**'], { query: '?raw', import: 'default', eager: true })
    const used = Object.entries(files).flatMap(([file, source]) =>
      Array.from(source.matchAll(/<Failure(?:List|Tray)\b[\s\S]*?\bmatch=("[^"]*"|\{(?:[^{}]|\{[^{}]*\})*\})/g), (m) => `${file.slice(2)}:${m[1]}`),
    )
    const tags = Object.values(files).reduce((n, source) => n + (source.match(/<Failure(?:List|Tray)\b/g)?.length ?? 0), 0)
    // match を読み取れない書き方が増えても、数で気づく。
    expect(used).toHaveLength(tags)
    expect(used.sort()).toEqual(CLOSES.map(([site]) => site).sort())
  })
})
