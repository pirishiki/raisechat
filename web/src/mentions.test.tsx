import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, pending } from './test/helpers.tsx'
import {
  ch,
  channelNav,
  composer,
  connect,
  dmItem,
  dmNav,
  findRowWith,
  installWatch,
  jiro,
  ken,
  makeWorld,
  me,
  mk,
  mu,
  openApp,
  openConversation,
  push,
  railNav,
  removeWatch,
  reply,
  rowWith,
  saburo,
  settle,
  suggestList,
  suggestTexts,
  uc,
  uws,
  watch,
  type Person,
} from './test/mentionWorld.tsx'
import { findThreadColumn, replyRows, threadColumn } from './test/threadWorld.tsx'

// 「かたまり 13：メンションと通知」のうち、メンションの画面のテスト（候補・確かめ・見え方・数・送る中身・編集）。
// ブラウザの通知は notify.test.tsx、小さい関数は lib/mentions.test.ts。
// 根拠は設計書（features.md の F-18・F-42・2.1、screen-design.md の S-05、requirements.md の Q-165〜Q-175・A-10）と、
// サーバーの返事の形（依頼書）だけ。画面のコードの作りには合わせていない。
//
// 場面の表（場面 N は scenes13.md の番号）と、このファイルのテストの対応。
//   1〜7   候補        A1〜A7（出る・探す・@channel・キー・決める・Esc・変換中・返信と編集の欄・出ない）
//   53・54・57・58     候補の読み直し・記号の表示名・読み上げ・押して決める
//   8〜12・36・51・61  見え方 B1〜B8
//   9・52・59          薄いオレンジ B9〜B12
//   13〜16・50         数 C1〜C7（一覧の @数・ワークスペースの印・タブのタイトル・読むと消える・DM は二重にしない）
//   送る中身 17・19・47・48・65・69・28・29（画面の側）  S1〜S7
//   62〜68             @channel の確かめ V1〜V9

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
})

afterEach(() => {
  removeWatch()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// 入力欄の文を、まるごと入れ替える（候補を出したくない・記号の多い文のときに使う）。
function setBody(box: HTMLElement, text: string) {
  fireEvent.change(box, { target: { value: text } })
}

// 候補が出るのを待って、行の文を返す。
async function waitSuggest(min = 1): Promise<string[]> {
  await waitFor(() => expect(suggestTexts().length).toBeGreaterThanOrEqual(min))
  return suggestTexts()
}

// 選んでいる行（aria-selected）の文。
function selectedText(): string {
  const box = suggestList()
  if (box === null) {
    throw new Error('候補が出ていない')
  }
  return within(box).getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.textContent ?? ''
}

// 本流の行を、メンションの宛先つきで出す世界。
function worldWith(msgs: ReturnType<typeof mk>[], opts: Parameters<typeof makeWorld>[0] = {}) {
  return makeWorld({ msgs: { 7: msgs }, ...opts })
}

function isOrange(row: HTMLElement): boolean {
  return row.matches('.msg-mention-me') || row.querySelector('.msg-mention-me') !== null
}

// ======================================================================
// A. 書く（@ の候補）
// ======================================================================

describe('@ の候補（F-18「@ユーザー名」・S-05「@ の候補」）', () => {
  it('A1 場面 1：「@」を打つと入力欄のすぐ上に、会話に入っている今のメンバー（自分も）の候補が出る', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()

    await user.type(composer(), '@')
    const rows = await waitSuggest(4)

    expect(rows.some((t) => t.includes('山田 太郎') && t.includes('@taro'))).toBe(true)
    expect(rows.some((t) => t.includes('鈴木 次郎') && t.includes('@jiro'))).toBe(true)
    expect(rows.some((t) => t.includes('佐藤 三郎') && t.includes('@saburo'))).toBe(true)
    // 一覧は、入力欄より前（上）にある。
    const list = suggestList() as HTMLElement
    expect(list.compareDocumentPosition(composer()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('A1b 場面 1：ユーザー ID で探せる（@sab → 佐藤 三郎だけ）', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), '@sab')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    expect(suggestTexts()[0]).toContain('佐藤 三郎')
  })

  it('A1c 場面 1：表示名でも探せる（表示名が英字の人は、@suz で Suzuki Ken が出る。大文字小文字は区別しない）', async () => {
    const user = userEvent.setup()
    makeWorld({ members: [me, jiro, ken] })
    await openConversation()
    await user.type(composer(), '@SUZ')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    expect(suggestTexts()[0]).toContain('Suzuki Ken')
    expect(suggestTexts()[0]).toContain('@kk_01')
  })

  it('A1d 場面 1：日本語の表示名でも探せる（S-05「表示名とユーザー ID の両方で探せる」）。@鈴 で 鈴木 次郎', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), '@鈴')
    await waitFor(() => expect(suggestTexts().some((t) => t.includes('鈴木 次郎'))).toBe(true))
  })

  it('A2 場面 2：チャンネルの本流の入力欄では、先頭が @channel（「チャンネルの全員」と添える）', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), '@')
    const rows = await waitSuggest(4)
    expect(rows[0]).toContain('@channel')
    expect(rows[0]).toContain('チャンネルの全員')
  })

  it('A2b 場面 2：DM の入力欄では @channel は出ない。候補は自分と相手だけ', async () => {
    const user = userEvent.setup()
    makeWorld({ dms: [dmItem(20, jiro)] })
    await openConversation('/w/3/c/20')
    await user.type(composer(), '@')
    const rows = await waitSuggest(2)
    await settle(30)
    expect(rows.some((t) => t.includes('@channel'))).toBe(false)
    expect(suggestTexts()).toHaveLength(2)
    expect(suggestTexts().some((t) => t.includes('鈴木 次郎'))).toBe(true)
  })

  it('A2c 場面 2：スレッドの返信の入力欄では @channel は出ない（人の候補は出る）', async () => {
    const user = userEvent.setup()
    makeWorld({ msgs: { 7: [mk(1, jiro, { body: '親の文' })] } })
    await openConversation('/w/3/c/7?thread=1')
    await findThreadColumn()
    await user.type(await within(threadColumn()).findByRole('textbox', { name: '返信' }), '@')
    const rows = await waitSuggest(3)
    expect(rows.some((t) => t.includes('@channel'))).toBe(false)
    expect(rows.some((t) => t.includes('鈴木 次郎'))).toBe(true)
  })

  it('A3 場面 3：上下のキーで選べる。Enter で決めると、本文に「@ユーザーID 」（後ろに空白）が入る', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), '@')
    await waitSuggest(4)

    const first = selectedText()
    await user.keyboard('{ArrowDown}')
    const second = selectedText()
    expect(second).not.toBe(first)
    await user.keyboard('{ArrowUp}')
    expect(selectedText()).toBe(first)
    // 一番上から ↑ で、一番下へ回る。
    await user.keyboard('{ArrowUp}')
    expect(selectedText()).not.toBe(first)
    await user.keyboard('{ArrowDown}')

    // いま選んでいる行（1 番目）を決める。人の行なら、本文は「@ID 」になる（@channel の行なら「@channel 」）。
    const id = /@(\w+)(?:チャンネルの全員)?$/.exec(first)?.[1]
    await user.keyboard('{Enter}')
    expect(composer().value).toBe(`@${id} `)
    expect(suggestList()).toBeNull()
  })

  it('A3b 場面 3：文の途中の @ も決められ、前の文は残る。Tab でも決める', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), 'お願い @jir')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    await user.keyboard('{Tab}')
    expect(composer().value).toBe('お願い @jiro ')
  })

  it('A3c 場面 3：@channel を選ぶと「@channel 」が入る', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), '@chan')
    await waitFor(() => expect(suggestTexts()[0]).toContain('@channel'))
    await user.keyboard('{Enter}')
    expect(composer().value).toBe('@channel ')
  })

  it('A4 場面 4：候補が出ている間の Enter は送信にならない。決めたあとの Enter が送信', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await openConversation()
    await user.type(composer(), '@jir')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))

    await user.keyboard('{Enter}')
    await settle(30)
    expect(w.posts()).toHaveLength(0)
    expect(composer().value).toBe('@jiro ')

    await user.keyboard('{Enter}')
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(w.posts()[0]?.body.trim()).toBe('@jiro')
    expect(w.posts()[0]?.mentions).toEqual(['jiro'])
  })

  it('A4b 場面 4：Esc で候補だけが閉じ、書いた文は残る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await openConversation()
    await user.type(composer(), 'こんにちは @jir')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    await user.keyboard('{Escape}')
    expect(suggestList()).toBeNull()
    expect(composer().value).toBe('こんにちは @jir')
    expect(w.posts()).toHaveLength(0)
  })

  it('A5 場面 5：日本語の変換中の Enter では決めない（候補は開いたまま・文も変わらない）', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), '@jir')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))

    // 変換中（isComposing）と、古いブラウザの変換中の印（keyCode 229）の両方。
    fireEvent.keyDown(composer(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(composer(), { key: 'Enter', keyCode: 229 })
    expect(composer().value).toBe('@jir')
    expect(suggestTexts()).toHaveLength(1)
  })

  it('A6 場面 6：スレッドの返信の入力欄でも、Enter で決められる', async () => {
    const user = userEvent.setup()
    makeWorld({ msgs: { 7: [mk(1, jiro, { body: '親の文' })] } })
    await openConversation('/w/3/c/7?thread=1')
    await findThreadColumn()
    const box = await within(threadColumn()).findByRole('textbox', { name: '返信' })
    await user.type(box, 'どうぞ @sab')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    await user.keyboard('{Enter}')
    expect((box as HTMLTextAreaElement).value).toBe('どうぞ @saburo ')
  })

  it('A6b 場面 6：編集の欄でも候補が出る。Esc は、候補が開いていれば候補だけ閉じ、編集はやめない（もう一度 Esc でやめる）', async () => {
    const user = userEvent.setup()
    makeWorld({ msgs: { 7: [mk(1, me, { body: '自分の文' })] } })
    await openConversation()
    const row = await findRowWith('自分の文')
    await user.hover(row)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    const box = (await within(row).findByRole('textbox')) as HTMLTextAreaElement

    await user.clear(box)
    await user.type(box, '@jir')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    await user.keyboard('{Escape}')
    expect(suggestList()).toBeNull()
    // 編集の欄はそのまま（文も残る）。
    expect(within(rowWith('@jir')).getByRole('textbox')).toBe(box)
    expect(box.value).toBe('@jir')

    await user.keyboard('{Escape}')
    await waitFor(() => expect(within(rowWith('自分の文')).queryByRole('textbox')).toBeNull())
  })

  it('A7 場面 7：当てはまる人がいなければ候補は出ない。「@」はただの文字として残る', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), '@zzzz')
    await settle(60)
    expect(suggestList()).toBeNull()
    expect(composer().value).toBe('@zzzz')
  })

  it('A8 場面 39：相手がいなくなった DM の候補は、自分だけ', async () => {
    const user = userEvent.setup()
    makeWorld({ dms: [dmItem(20, jiro, false)] })
    await openApp('/w/3/c/20')
    await screen.findByRole('navigation', { name: 'ダイレクトメッセージ' })
    // 相手がいない DM は送れないので、入力欄がないことがある。あれば候補を見る。
    const box = screen.queryByRole('textbox', { name: 'メッセージ' })
    if (box !== null) {
      await user.type(box, '@')
      await settle(60)
      expect(suggestTexts().every((t) => !t.includes('鈴木 次郎'))).toBe(true)
    }
  })

  it('A53 場面 53：候補を開くたびに、会話のメンバーを読み直す（変わっていれば新しい顔ぶれで出す）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ members: [me, jiro] })
    await openConversation()
    const MEMBERS = /^GET \/api\/workspaces\/3\/conversations\/7\/members$/

    await user.type(composer(), '@')
    await waitSuggest(3)
    expect(suggestTexts().some((t) => t.includes('佐藤 三郎'))).toBe(false)
    const first = w.count(MEMBERS)

    // 閉じて、メンバーが増えたあとで、もう一度開く。
    await user.keyboard('{Escape}')
    await user.clear(composer())
    w.members[7] = [me, jiro, saburo]
    await user.type(composer(), '@')
    await waitFor(() => expect(suggestTexts().some((t) => t.includes('佐藤 三郎'))).toBe(true))
    expect(w.count(MEMBERS)).toBeGreaterThan(first)
  })

  it('A54 場面 54：表示名に < や記号が入っていても、候補・本文にそのまま文字で出る（画面が壊れない）', async () => {
    const user = userEvent.setup()
    const odd: Person = { id: 9, login_id: 'odd_user', display_name: '<b>太郎</b> & "x"' }
    makeWorld({
      members: [me, odd],
      msgs: { 7: [mk(1, odd, { body: '@odd_user 見て', mentions: [mu(odd)] })] },
    })
    await openConversation()
    const row = await findRowWith('見て')
    expect(within(row).getByText('@<b>太郎</b> & "x"')).toBeInTheDocument()
    expect(row.querySelector('b')).toBeNull()

    await user.type(composer(), '@odd')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    const option = within(suggestList() as HTMLElement).getByRole('option')
    expect(option.textContent).toContain('<b>太郎</b> & "x"')
    expect(option.querySelector('b')).toBeNull()
  })

  it('A57 場面 57：フォーカスは入力欄のまま、選んでいる候補を読み上げる（aria-activedescendant・aria-expanded）', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    const box = composer()
    expect(box.getAttribute('aria-expanded')).not.toBe('true')

    await user.type(box, '@')
    await waitSuggest(4)
    expect(box.getAttribute('aria-expanded')).toBe('true')
    expect(box).toHaveFocus()
    const list = suggestList() as HTMLElement
    expect(box.getAttribute('aria-controls')).toBe(list.id)
    const active = () => document.getElementById(box.getAttribute('aria-activedescendant') ?? '')
    expect(active()?.getAttribute('aria-selected')).toBe('true')
    const before = active()?.id
    await user.keyboard('{ArrowDown}')
    expect(active()?.id).not.toBe(before)
    expect(active()?.getAttribute('aria-selected')).toBe('true')
    expect(box).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(box.getAttribute('aria-expanded')).not.toBe('true')
  })

  it('A58 場面 58：押しても決められる（スマホの幅では Enter が改行のため）。押してもフォーカスは入力欄に残る', async () => {
    const user = userEvent.setup()
    makeWorld()
    await openConversation()
    await user.type(composer(), '@sab')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    await user.click(within(suggestList() as HTMLElement).getByRole('option'))
    expect(composer().value).toBe('@saburo ')
    expect(composer()).toHaveFocus()
    expect(suggestList()).toBeNull()
  })
})

// ======================================================================
// B. 見え方
// ======================================================================

describe('本文のメンションの見え方（F-18「見え方」・S-05）', () => {
  it('B1 場面 8：本文の @ユーザーID は、色つきの @表示名（span.mention）で出る。@channel も同じ', async () => {
    makeWorld({
      msgs: {
        7: [
          mk(1, jiro, { body: '@taro お願いします', mentions: [mu(me)] }),
          mk(2, jiro, { body: '全員 @channel 集合', mentions_channel: true }),
        ],
      },
    })
    await openConversation()
    const one = await findRowWith('お願いします')
    const mention = one.querySelector('.mention')
    expect(mention?.textContent).toBe('@山田 太郎')
    // 本文に「@taro」の文字は残らない（表示名に置きかわる）。
    expect(one.textContent).not.toContain('@taro')

    const all = rowWith('集合')
    expect(all.querySelector('.mention')?.textContent).toBe('@channel')
  })

  it('B2 場面 9：自分宛て（@channel も含む）のメンションがあるメッセージは薄いオレンジ。そうでないものは違う', async () => {
    makeWorld({
      msgs: {
        7: [
          mk(1, jiro, { body: '自分宛て @taro', mentions: [mu(me)] }),
          mk(2, jiro, { body: '全員宛て @channel', mentions_channel: true }),
          mk(3, jiro, { body: '佐藤さん宛て @saburo', mentions: [mu(saburo)] }),
          mk(4, jiro, { body: 'ふつうの文' }),
        ],
      },
    })
    await openConversation()
    await findRowWith('ふつうの文')
    expect(isOrange(rowWith('自分宛て'))).toBe(true)
    expect(isOrange(rowWith('全員宛て'))).toBe(true)
    expect(isOrange(rowWith('佐藤さん宛て'))).toBe(false)
    expect(isOrange(rowWith('ふつうの文'))).toBe(false)
  })

  it('B2b 場面 17：自分で自分を @ したメッセージは、薄いオレンジにしない', async () => {
    makeWorld({
      msgs: { 7: [mk(1, me, { body: '自分メモ @taro', mentions: [mu(me)] }), mk(2, me, { body: '自分の全員宛て @channel', mentions_channel: true })] },
    })
    await openConversation()
    await findRowWith('自分メモ')
    expect(isOrange(rowWith('自分メモ'))).toBe(false)
    expect(isOrange(rowWith('自分の全員宛て'))).toBe(false)
  })

  it('B3 場面 10：会話に入っていない人・いない ID への @ は、ただの文字（色なし）で出る', async () => {
    makeWorld({ msgs: { 7: [mk(1, jiro, { body: 'いない @ghost_x さん', mentions: [] })] } })
    await openConversation()
    const row = await findRowWith('いない')
    expect(row.querySelector('.mention')).toBeNull()
    expect(row.textContent).toContain('@ghost_x')
  })

  it('B4 場面 11：DM の中の @channel は、ただの文字で出る（色も薄いオレンジもない）', async () => {
    makeWorld({
      dms: [dmItem(20, jiro)],
      msgs: { 20: [mk(1, jiro, { body: '皆さん @channel どうも', mentions_channel: false })] },
    })
    await openConversation('/w/3/c/20')
    const row = await findRowWith('どうも')
    expect(row.querySelector('.mention')).toBeNull()
    expect(row.textContent).toContain('@channel')
    expect(isOrange(row)).toBe(false)
  })

  it('B5 場面 12：メールアドレス（a@raise.com）の @ はメンションにしない', async () => {
    const raise: Person = { id: 11, login_id: 'raise', display_name: '雷 守' }
    makeWorld({ msgs: { 7: [mk(1, jiro, { body: '連絡は a@raise.com まで', mentions: [mu(raise)] })] } })
    await openConversation()
    const row = await findRowWith('連絡は')
    expect(row.querySelector('.mention')).toBeNull()
    expect(row.textContent).toContain('a@raise.com')
  })

  it('B6 場面 36・51：やめた・抜けた人（active が false）への @ は、ただの文字に戻る', async () => {
    makeWorld({ msgs: { 7: [mk(1, jiro, { body: 'もういない @saburo さん', mentions: [mu(saburo, false)] })] } })
    await openConversation()
    const row = await findRowWith('もういない')
    expect(row.querySelector('.mention')).toBeNull()
    expect(row.textContent).toContain('@saburo')
  })

  it('B7 場面 48：コードの中・リンクの文字・URL の中の @ は、メンションにしない（サーバーが宛先としていても色を付けない）', async () => {
    makeWorld({
      msgs: {
        7: [
          mk(1, jiro, {
            body: 'コード `@saburo` と https://x.com/@saburo と [@saburo](https://y.example.com) です',
            mentions: [mu(saburo)],
          }),
        ],
      },
    })
    await openConversation()
    const row = await findRowWith('コード')
    expect(row.querySelector('.mention')).toBeNull()
    expect(row.textContent).toContain('@saburo')
  })

  it('B8 場面 61：スレッドの返信の中の @channel は、ただの文字（色なし・薄いオレンジなし）', async () => {
    makeWorld({
      msgs: {
        7: [mk(1, saburo, { body: '親の文' }), reply(1001, 1, jiro, { body: '返信です @channel 見て', mentions_channel: false })],
      },
    })
    await openConversation('/w/3/c/7?thread=1')
    await findThreadColumn()
    await waitFor(() => expect(replyRows()).toHaveLength(1))
    const r = replyRows()[0] as HTMLElement
    expect(r.querySelector('.mention')).toBeNull()
    expect(r.textContent).toContain('@channel')
    expect(isOrange(r)).toBe(false)
  })

  it('B9 場面 59：返信に自分宛てのメンションがあるスレッドの親は薄いオレンジ。返信が消えたら外れる', async () => {
    const w = worldWith([mk(1, saburo, { body: '親Ａ', reply_mentions_me: true, change_seq: 0 }), mk(2, saburo, { body: '親Ｂ' })])
    await openConversation()
    await findRowWith('親Ｂ')
    expect(isOrange(rowWith('親Ａ'))).toBe(true)
    expect(isOrange(rowWith('親Ｂ'))).toBe(false)

    await connect()
    await settle(60)
    // 返信が消えた（または編集で @ が消えた）：サーバーの返す印が false になり、変わった知らせが届く。
    const parent = (w.msgs[7] ?? [])[0]
    if (parent !== undefined) {
      parent.reply_mentions_me = false
      parent.change_seq = 1
    }
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
    await waitFor(() => expect(isOrange(rowWith('親Ａ'))).toBe(false))
  })

  it('B10 場面 59：スレッドの列の親も、返信にメンションがあれば薄いオレンジ', async () => {
    makeWorld({ msgs: { 7: [mk(1, saburo, { body: '親の文', reply_mentions_me: true }), reply(1001, 1, jiro, { body: '返信 @taro', mentions: [mu(me)] })] } })
    await openConversation('/w/3/c/7?thread=1')
    const col = await findThreadColumn()
    await waitFor(() => expect(replyRows()).toHaveLength(1))
    expect(col.querySelector('.msg-mention-me')).not.toBeNull()
  })

  it('B11 場面 9・52：入っていないパブリックチャンネルをのぞいているときは、@channel でも薄いオレンジにしない', async () => {
    makeWorld({ msgs: { 10: [mk(1, jiro, { body: 'のぞき見の文 @channel', mentions_channel: true })] } })
    await openConversation('/w/3/c/10').catch(() => undefined)
    const row = await findRowWith('のぞき見の文')
    expect(isOrange(row)).toBe(false)
  })
})

// ======================================================================
// C. 数（アプリの中の印）
// ======================================================================

describe('メンションの数（F-42「アプリの中」「数え方」「印とタイトル」・S-05）', () => {
  it('C1 場面 13：メンションされたチャンネルの右端に、オレンジの「@ 数字」。読み上げは「（未読あり・メンション 〇 件）」', async () => {
    watch.focus = false
    makeWorld({ channels: [ch(9, 'dev')], unread: [uws(3, uc('channel', 8, 2, 3))] })
    await openApp()
    const link = await within(channelNav()).findByRole('link', { name: /random（未読あり・メンション 3 件）$/ })
    expect(link.querySelector('.mention-count')?.textContent).toBe('@3')
    // メンションのないチャンネルには出ない。
    const dev = within(channelNav()).getByRole('link', { name: /dev/ })
    expect(dev.textContent).not.toContain('@')
  })

  it('C1b 場面 13：未読がなくメンションだけのときも出す。読み上げは「（メンション 〇 件）」', async () => {
    watch.focus = false
    makeWorld({ channels: [ch(9, 'dev')], unread: [uws(3, uc('channel', 9, 0, 4))] })
    await openApp()
    const link = await within(channelNav()).findByRole('link', { name: /dev（メンション 4 件）$/ })
    expect(link.querySelector('.mention-count')?.textContent).toBe('@4')
  })

  it('C1c 場面 13：99 はそのまま、100 以上は「@99+」と「（メンション 99 件以上）」「（未読あり・メンション 99 件以上）」', async () => {
    watch.focus = false
    makeWorld({
      channels: [ch(9, 'dev')],
      unread: [uws(3, uc('channel', 8, 2, 100), uc('channel', 9, 0, 99))],
    })
    await openApp()
    const random = await within(channelNav()).findByRole('link', { name: /random（未読あり・メンション 99 件以上）$/ })
    expect(random.querySelector('.mention-count')?.textContent).toBe('@99+')
    const dev = within(channelNav()).getByRole('link', { name: /dev（メンション 99 件）$/ })
    expect(dev.querySelector('.mention-count')?.textContent).toBe('@99')
  })

  it('C1d 場面 13：メンションが 100 以上で未読がないときは「（メンション 99 件以上）」', async () => {
    watch.focus = false
    makeWorld({ channels: [ch(9, 'dev')], unread: [uws(3, uc('channel', 9, 0, 150))] })
    await openApp()
    const dev = await within(channelNav()).findByRole('link', { name: /dev（メンション 99 件以上）$/ })
    expect(dev.querySelector('.mention-count')?.textContent).toBe('@99+')
  })

  it('C2 場面 14：ワークスペースの印の数字は「DM の未読＋チャンネルのメンション」の合計。読み上げは「（DM の未読とメンション 〇 件）」', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(4, uc('dm', 31, 2), uc('channel', 30, 0, 3))] })
    await openApp()
    const link = await within(railNav()).findByRole('link', { name: 'デザイン（DM の未読とメンション 5 件）' })
    expect(link.closest('li')?.querySelector('.ws-badge-mark')?.textContent).toBe('5')
  })

  it('C2b 場面 14：100 以上は「99+」と「（DM の未読とメンション 99 件以上）」。メンションだけでも数字になる（点ではない）', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(4, uc('dm', 31, 60), uc('channel', 30, 0, 50))] })
    await openApp()
    const link = await within(railNav()).findByRole('link', { name: 'デザイン（DM の未読とメンション 99 件以上）' })
    expect(link.closest('li')?.querySelector('.ws-badge-mark')?.textContent).toBe('99+')
  })

  it('C2c 場面 14：メンションだけのワークスペースの印は、点ではなく数字', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(4, uc('channel', 30, 0, 2))] })
    await openApp()
    const link = await within(railNav()).findByRole('link', { name: 'デザイン（DM の未読とメンション 2 件）' })
    const mark = link.closest('li')?.querySelector('.ws-badge-mark')
    expect(mark?.textContent).toBe('2')
    expect(mark).not.toHaveClass('ws-badge-dot')
  })

  it.each([
    ['C3 場面 15：全ワークスペースの「DM の未読＋メンション」の合計（ワークスペースをまたぐ 2 + 3）', [uws(3, uc('channel', 8, 0, 2)), uws(4, uc('dm', 31, 3))], '(5) RaiseChat'],
    ['C3b 場面 15：メンションだけでも数字が付く', [uws(3, uc('channel', 8, 0, 3))], '(3) RaiseChat'],
    ['C3c 場面 15：100 以上は「(99+)」', [uws(3, uc('channel', 8, 0, 60)), uws(4, uc('channel', 30, 0, 50))], '(99+) RaiseChat'],
  ])('%s', async (_name, unread, expected) => {
    watch.focus = false
    makeWorld({ channels: [ch(9, 'dev')], unread })
    await openApp()
    await waitFor(() => expect(document.title).toBe(expected))
  })

  it('C4 場面 16：その会話を読む（既読になる）と、@数が消え、タイトルも戻る', async () => {
    watch.focus = false
    const w = makeWorld({ unread: [uws(3, uc('channel', 8, 2, 3))] })
    await openApp()
    await within(channelNav()).findByRole('link', { name: /random（未読あり・メンション 3 件）$/ })
    await waitFor(() => expect(document.title).toBe('(3) RaiseChat'))
    await connect()
    await settle(60)

    // ほかのタブで読んだ（read の知らせ）：サーバーの数が 0 になる。
    w.unread = []
    push({ type: 'read', workspace_id: 3, conversation_id: 8, seq: 5 })
    await waitFor(() => expect(within(channelNav()).getByRole('link', { name: /random$/ })).toBeInTheDocument())
    expect(channelNav().querySelector('.mention-count')).toBeNull()
    await waitFor(() => expect(document.title).toBe('RaiseChat'))
  })

  it('C4b 場面 16：その会話を開いて見ている（既読を送る）と、読んだ数が消える', async () => {
    const w = makeWorld({
      channels: [ch(9, 'dev')],
      msgs: { 8: [mk(1, jiro, { body: '@taro 見て', mentions: [mu(me)] })] },
      unread: [uws(3, uc('channel', 8, 1, 1))],
    })
    // 既読を送ったあとの読み直しでは、数が 0 になる。
    w.on('POST /api/workspaces/3/conversations/8/read', () => {
      w.unread = []
      return new Response(null, { status: 204 })
    })
    await openApp('/w/3/c/8')
    await waitFor(() => expect(w.callsTo(/\/read$/).length).toBeGreaterThan(0))
    await waitFor(() => expect(channelNav().querySelector('.mention-count')).toBeNull())
  })

  // Q-176：DM のメンションの数は、サーバーが「未読の数に入らない分（関わっていないスレッドの返信）」だけを返す。
  // 画面は、それを DM の行の数字・ワークスペースの印・タブのタイトルに、そのまま足す（二重にはならない）。
  it('C5 場面 50・Q-176：DM の、未読に入らないメンション（関わっていない返信）は、DM の行・印・タイトルの数に足す。DM の行に @ は付かない', async () => {
    watch.focus = false
    makeWorld({
      dms: [dmItem(20, jiro)],
      unread: [uws(3, uc('dm', 20, 3, 2)), uws(4, uc('dm', 31, 2, 1))],
    })
    await openApp()
    // 印は、DM の未読 2 件＋未読に入らないメンション 1 件。
    await within(railNav()).findByRole('link', { name: 'デザイン（DM の未読とメンション 3 件）' })
    // タイトルは、全ワークスペースの合計（3+2 と 2+1）。
    await waitFor(() => expect(document.title).toBe('(8) RaiseChat'))
    const dmLink = await within(dmNav()).findByRole('link', { name: '鈴木 次郎（未読 5 件）' })
    expect(dmLink.textContent).not.toContain('@')
    expect(dmNav().querySelector('.mention-count')).toBeNull()
  })

  it('C5b Q-176：DM に未読がなく、関わっていない返信のメンションだけでも、DM の行に数字が出る（太字）', async () => {
    watch.focus = false
    makeWorld({ dms: [dmItem(20, jiro)], unread: [uws(3, uc('dm', 20, 0, 2))] })
    await openApp()
    const dmLink = await within(dmNav()).findByRole('link', { name: '鈴木 次郎（未読 2 件）' })
    expect(dmLink).toHaveClass('ws-unread')
    await waitFor(() => expect(document.title).toBe('(2) RaiseChat'))
  })
})

// ======================================================================
// 送る中身（画面が見つけたメンションの一覧）
// ======================================================================

describe('送るときの宛先の一覧（F-18「誰宛てかを決める」・Q-168）', () => {
  it('S1 場面 19・47：同じ人を 2 回書いても 1 人。送るたびに、そのときの本文から作る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await openConversation()
    setBody(composer(), '@jiro 見て @jiro さん @saburo')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(w.posts()[0]?.mentions).toEqual(['jiro', 'saburo'])
    expect(w.posts()[0]?.mention_channel).toBe(false)
  })

  it('S1b 場面 19：英大文字で書いても小文字の ID にそろえる', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await openConversation()
    setBody(composer(), '@Jiro 見て')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(w.posts()[0]?.mentions).toEqual(['jiro'])
  })

  it('S2 場面 48：コード・URL・リンクの文字の中の @ は、宛先の一覧に入れない', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await openConversation()
    setBody(composer(), 'コード `@jiro` と https://x.com/@saburo と [@jiro](https://y.example.com) と a@raise.com')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(w.posts()[0]?.mentions).toEqual([])
    expect(w.posts()[0]?.mention_channel).toBe(false)
  })

  it('S3 場面 47：送れなかったメッセージの「もう一度送る」でも、本文から作った一覧を付けて送る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    w.onPost = () => json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' })
    await openConversation()
    setBody(composer(), '@jiro お願い')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('button', { name: 'もう一度送る' })
    expect(w.posts()[0]?.mentions).toEqual(['jiro'])

    w.onPost = null
    await user.click(screen.getByRole('button', { name: 'もう一度送る' }))
    await waitFor(() => expect(w.posts()).toHaveLength(2))
    expect(w.posts()[1]?.body).toBe('@jiro お願い')
    expect(w.posts()[1]?.mentions).toEqual(['jiro'])
  })

  it('S4 場面 65・69：5 人以下のチャンネルは確かめずに送る。入っていない人への @ は、招待を聞かずにただ送る', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ memberCount: 5 })
    await openConversation()
    setBody(composer(), '@channel と @ghost_x さん')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(screen.queryByRole('group', { name: '全員への通知の確かめ' })).toBeNull()
    expect(screen.queryByText(/招待/)).toBeNull()
    expect(w.posts()[0]?.mention_channel).toBe(true)
  })

  it('S5 場面 28・29：編集で保存するときも、保存する本文から宛先の一覧を作って送る（足したら入り、消したら空）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ msgs: { 7: [mk(1, me, { body: '元の文 @jiro', mentions: [mu(jiro)] })] } })
    await openConversation()
    let row = await findRowWith('元の文')
    await user.hover(row)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    let box = within(row).getByRole('textbox')
    setBody(box, '元の文 @jiro @saburo')
    await user.click(within(row).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(w.edits()).toHaveLength(1))
    expect(w.edits()[0]?.mentions).toEqual(['jiro', 'saburo'])

    // もう一度編集して、@ を全部消す。
    row = await findRowWith('元の文')
    await user.hover(row)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    box = within(row).getByRole('textbox')
    setBody(box, '元の文')
    await user.click(within(row).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(w.edits()).toHaveLength(2))
    expect(w.edits()[1]?.mentions).toEqual([])
  })

  it('S6 場面 61：スレッドの返信を送るときの宛先も、本文から作る（返信先の番号つき）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ msgs: { 7: [mk(1, jiro, { body: '親の文' })] } })
    await openConversation('/w/3/c/7?thread=1')
    await findThreadColumn()
    const box = await within(threadColumn()).findByRole('textbox', { name: '返信' })
    setBody(box, '了解 @jiro')
    await user.click(within(threadColumn()).getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(w.posts()[0]?.parent_id).toBe(1)
    expect(w.posts()[0]?.mentions).toEqual(['jiro'])
  })
})

// ======================================================================
// K. @channel の確かめ
// ======================================================================

describe('@channel の確かめ（A-10・Q-171・S-05「@channel の確かめ」）', () => {
  const GROUP = '全員への通知の確かめ'
  const CONFIRM_TEXT = '#general の 6 人全員に通知します。送りますか？'

  // 6 人のチャンネルで、@channel を含む文を書いて「送信」を押したところまで。
  async function askConfirm() {
    const user = userEvent.setup()
    const w = makeWorld({ memberCount: 6, channels: [ch(9, 'dev')] })
    await openConversation()
    setBody(composer(), 'みんな @channel 集合')
    await user.click(screen.getByRole('button', { name: '送信' }))
    const group = await screen.findByRole('group', { name: GROUP })
    return { user, w, group }
  }

  it('V1 場面 62：6 人以上のチャンネルの本流で @channel を含む文を送ると、確かめが出る。まだ送られず、「やめる」にフォーカス', async () => {
    const { w, group } = await askConfirm()
    expect(group).toHaveTextContent(CONFIRM_TEXT)
    expect(within(group).getByRole('button', { name: '送る' })).toBeInTheDocument()
    const cancel = within(group).getByRole('button', { name: 'やめる' })
    expect(cancel).toHaveFocus()
    // 入力欄のすぐ上（入力欄より前）に出る。
    expect(group.compareDocumentPosition(composer()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await settle(40)
    expect(w.posts()).toHaveLength(0)
  })

  it('V1b 場面 62：Enter で送るときも確かめが出る（まだ送られない）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ memberCount: 6 })
    await openConversation()
    setBody(composer(), '@channel 集合')
    composer().focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('group', { name: GROUP })
    expect(w.posts()).toHaveLength(0)
  })

  it('V2 場面 63：「送る」で 1 回だけ送る（2 回押しても 1 回）。送ったあと、入力欄にフォーカスが戻る', async () => {
    const { user, w, group } = await askConfirm()
    const send = within(group).getByRole('button', { name: '送る' })
    await user.click(send)
    fireEvent.click(send)
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    await settle(60)
    expect(w.posts()).toHaveLength(1)
    expect(w.posts()[0]?.mention_channel).toBe(true)
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
    expect(composer()).toHaveFocus()
  })

  it('V3 場面 64：「やめる」で閉じ、文は残って入力欄へ戻る。送られない', async () => {
    const { user, w, group } = await askConfirm()
    await user.click(within(group).getByRole('button', { name: 'やめる' }))
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
    expect(composer().value).toBe('みんな @channel 集合')
    expect(composer()).toHaveFocus()
    await settle(40)
    expect(w.posts()).toHaveLength(0)
  })

  it('V3b 場面 64：Esc でも同じ（閉じる・文は残る・入力欄へ戻る）', async () => {
    const { user, w } = await askConfirm()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('group', { name: GROUP })).toBeNull())
    expect(composer().value).toBe('みんな @channel 集合')
    expect(composer()).toHaveFocus()
    expect(w.posts()).toHaveLength(0)
  })

  it('V4 場面 66：確かめを出している間に、文から @channel を消すと、確かめは閉じる', async () => {
    const { w } = await askConfirm()
    // 文を直すときは、人はまず入力欄へ戻る（フォーカスが入力欄にある）。
    composer().focus()
    setBody(composer(), 'みんな 集合')
    await waitFor(() => expect(screen.queryByRole('group', { name: GROUP })).toBeNull())
    expect(w.posts()).toHaveLength(0)
  })

  it('V5 場面 67：確かめを出している間に別の会話へ移ったら閉じる（文は書きかけとして残る）', async () => {
    const { user, w } = await askConfirm()
    await user.click(within(channelNav()).getByRole('link', { name: /dev/ }))
    await waitFor(() => expect(screen.queryByRole('group', { name: GROUP })).toBeNull())
    expect(w.posts()).toHaveLength(0)
    // 戻ると、書きかけの文が残っている。
    await user.click(within(channelNav()).getByRole('link', { name: /general/ }))
    await waitFor(() => expect(composer().value).toBe('みんな @channel 集合'))
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
  })

  it('V6 場面 68：編集で @channel を新しく足して保存すると確かめる。「やめる」・Esc は確かめだけ閉じ、編集は続ける', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ memberCount: 6, msgs: { 7: [mk(1, me, { body: '集合です' })] } })
    await openConversation()
    const row = await findRowWith('集合です')
    await user.hover(row)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    const box = within(row).getByRole('textbox')
    setBody(box, '集合です @channel')
    await user.click(within(row).getByRole('button', { name: '保存' }))

    const group = await screen.findByRole('group', { name: GROUP })
    expect(group).toHaveTextContent(CONFIRM_TEXT)
    expect(within(group).getByRole('button', { name: 'やめる' })).toHaveFocus()
    expect(w.edits()).toHaveLength(0)

    // 「やめる」：確かめだけ閉じる。編集の欄は残る。
    await user.click(within(group).getByRole('button', { name: 'やめる' }))
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
    expect(within(row).getByRole('textbox')).toBeInTheDocument()
    expect((within(row).getByRole('textbox') as HTMLTextAreaElement).value).toBe('集合です @channel')

    // もう一度出して、Esc：やはり確かめだけ閉じる。
    await user.click(within(row).getByRole('button', { name: '保存' }))
    await screen.findByRole('group', { name: GROUP })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('group', { name: GROUP })).toBeNull())
    expect(within(row).getByRole('textbox')).toBeInTheDocument()

    // 「送る」で保存される。
    await user.click(within(row).getByRole('button', { name: '保存' }))
    const again = await screen.findByRole('group', { name: GROUP })
    await user.click(within(again).getByRole('button', { name: '送る' }))
    // 押した「送る」は確かめごと消える。フォーカスは編集の欄を通って（A-10「送る」で入力欄へ戻す）、
    // 保存で編集の欄が閉じたら、その行の「編集」へ（行き場をなくさない）。
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
    expect(within(row).getByRole('button', { name: '編集' })).toHaveFocus()
    await waitFor(() => expect(w.edits()).toHaveLength(1))
    expect(w.edits()[0]?.mention_channel).toBe(true)
  })

  it('V6b 場面 68：編集の確かめの「送る」のあと、保存の返事を待つ間と失敗のあとは、フォーカスは編集の欄（確かめごと消えた「送る」の行き場をなくさない）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ memberCount: 6, msgs: { 7: [mk(1, me, { body: '集合です' })] } })
    const waiting = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/1/edit', waiting.handler)
    await openConversation()
    const row = await findRowWith('集合です')
    await user.hover(row)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    setBody(within(row).getByRole('textbox'), '集合です @channel')
    await user.click(within(row).getByRole('button', { name: '保存' }))
    const group = await screen.findByRole('group', { name: GROUP })
    await user.click(within(group).getByRole('button', { name: '送る' }))

    // 返事を待つ間
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
    expect(within(row).getByRole('textbox')).toHaveFocus()

    // 失敗：編集の欄は残り、フォーカスもそのまま
    waiting.resolve(json(500, { code: 'internal', message: '' }))
    await waitFor(() => expect(within(row).getByRole('button', { name: '保存' })).not.toHaveAttribute('aria-disabled', 'true'))
    expect(within(row).getByRole('textbox')).toHaveFocus()
  })

  it('V7 場面 68：もとから @channel があったメッセージの編集では確かめない（保存しても通知は出ないため）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({
      memberCount: 6,
      msgs: { 7: [mk(1, me, { body: '集合 @channel', mentions_channel: true })] },
    })
    await openConversation()
    const row = await findRowWith('集合')
    await user.hover(row)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    setBody(within(row).getByRole('textbox'), '集合 @channel 明日')
    await user.click(within(row).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(w.edits()).toHaveLength(1))
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
  })

  it('V8 場面 61・2：スレッドの返信では @channel があっても確かめない（ただの文字のため）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ memberCount: 6, msgs: { 7: [mk(1, jiro, { body: '親の文' })] } })
    await openConversation('/w/3/c/7?thread=1')
    await findThreadColumn()
    const box = await within(threadColumn()).findByRole('textbox', { name: '返信' })
    setBody(box, '返信 @channel')
    await user.click(within(threadColumn()).getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
  })

  it('V9 場面 62：DM では @channel があっても確かめない', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dmItem(20, jiro)] })
    await openConversation('/w/3/c/20')
    setBody(composer(), '@channel やあ')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(screen.queryByRole('group', { name: GROUP })).toBeNull()
  })
})
