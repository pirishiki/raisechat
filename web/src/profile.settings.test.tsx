import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { freezeWhen, freezing } from './test/frozenOpen.ts'
import { hangUntilAbort, networkDown, server500, settle } from './test/editWorld.tsx'
import { browserBack, currentLocation, renderApp } from './test/helpers.tsx'
import {
  T,
  clearEmojiButton,
  emojiButton,
  heading,
  isInert,
  makeProfileWorld,
  nameBox,
  pickThumbs,
  profile,
  replaceName,
  replaceStatus,
  saveButton,
  sample,
  sampleImg,
  section,
  srcInfo,
  statusBox,
  waitLoaded,
} from './test/profileWorld.tsx'

// 「かたまり 15：プロフィール」の画面のテスト（その 1：自分の設定 S-08 のプロフィールのまとまり）。
// 根拠は設計書（features.md の F-03・C-09・C-11、screen-design.md の「2. 見た目の決まり」・S-08、requirements.md の Q-199〜Q-210）と、
// 呼び出しの形（api15.md）だけ。作った側のプログラムは見ていない。
//
// 場面 × 状態 × 結果（1 マス 1 テスト。大事な順）：
//   [開く]   S01 読み込み中／S02 読めない（届かない・サーバーの中の失敗）＋もう一度試す・ほかのまとまりは使える／S03 今の値が欄に入る／S04 ユーザー ID は文字
//   [保存]   S05 何も変えていない→押せない／S06 変えた欄だけ送る（表示名・文・絵文字・複数）／S07 変えて戻す→また押せない
//            S08 2 回押し→1 回だけ／S09 保存できた→文・欄が返事の値に／S10 断り→欄の下・フォーカス・入力が残る
//            S11 届かない・サーバーの中の失敗・20 秒→文は「保存する」の上・フォーカスは残る／S12 人が変わった（C-11）
//   [ステータス] S13 絵文字を選ぶ・外す／S14 文だけ・絵文字だけ・両方空
//   [離れる] S15 保存しないで移る→確かめ／S16 beforeunload／S17 変えていなければ確かめない
//   [読み上げ] S18 保存しました・押せない理由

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

async function openMe(opts: Parameters<typeof makeProfileWorld>[0] = {}) {
  const s = makeProfileWorld(opts)
  renderApp('/me')
  await waitLoaded()
  return s
}

// 止めておいて、あとで通す（通したあとは、偽物のサーバーの決まりの答えに任せる）。
function gate() {
  let open: () => void = () => {}
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return {
    handler: async () => {
      await wait
      return undefined
    },
    open: () => open(),
  }
}

const SAVE = 'POST /api/me/profile'
const GET_ME_PROFILE = 'GET /api/me/profile'

// 「保存する」を、入力ごと押す。
async function save(user: ReturnType<typeof userEvent.setup>) {
  await user.click(saveButton())
}

// ======================================================================
// 開く
// ======================================================================

describe('開く（F-03「開いたとき」・S-08）', () => {
  it('[S01] 読み込み中は、プロフィールのまとまりの中に「読み込んでいます…」。ほかのまとまり（ログアウト）は使える', async () => {
    const s = makeProfileWorld()
    const hold = gate()
    s.w.on(GET_ME_PROFILE, hold.handler)
    renderApp('/me')
    expect(await screen.findByRole('heading', { name: 'プロフィール' })).toBeInTheDocument()
    expect(within(section()).getByText(T.LOADING)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'そのほか' })).toBeInTheDocument()
    hold.open()
    await waitLoaded()
    expect(nameBox()).toHaveValue('山田 太郎')
  })

  it.each([
    ['届かない', networkDown],
    ['サーバーの中の失敗', server500],
  ])('[S02] 読めない（%s）ときは、まとまりの中に文と「もう一度試す」。ほかのまとまりは使え、押すと読み直す', async (_name, failing) => {
    const user = userEvent.setup()
    const s = makeProfileWorld()
    s.w.on(GET_ME_PROFILE, failing)
    renderApp('/me')
    await screen.findByRole('heading', { name: 'プロフィール' })
    expect(await within(section()).findByText(T.LOAD_FAILED)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeInTheDocument()
    expect(within(section()).queryByRole('textbox', { name: '表示名' })).not.toBeInTheDocument()
    delete s.w.overrides[GET_ME_PROFILE]
    await user.click(within(section()).getByRole('button', { name: T.RETRY }))
    await waitLoaded()
    expect(nameBox()).toHaveValue('山田 太郎')
    expect(within(section()).queryByText(T.LOAD_FAILED)).not.toBeInTheDocument()
  })

  it('[S03] 今の値が欄に入る：表示名・ステータスの文・絵文字・アバターの見本（画像の場所に &user=自分の番号。C-11）', async () => {
    await openMe({ me: profile(1, 'taro', '山田 太郎', { status_emoji: '🍜', status_text: '昼ごはん', avatar_url: '/api/users/1/avatar?v=3', version: 3 }) })
    expect(nameBox()).toHaveValue('山田 太郎')
    expect(statusBox()).toHaveValue('昼ごはん')
    expect(emojiButton()).toHaveAccessibleName('ステータスの絵文字：🍜')
    expect(clearEmojiButton()).toBeInTheDocument()
    const img = sampleImg()
    expect(img).not.toBeNull()
    const { path, params } = srcInfo(img as HTMLImageElement)
    expect(path).toBe('/api/users/1/avatar')
    expect(params.get('v')).toBe('3')
    expect(params.get('user')).toBe('1')
    // プロフィールの欄では「アバター（〇〇）」と読み上げる。
    expect(sample('山田 太郎')).toBeInTheDocument()
  })

  it('[S03b] ステータスがないときは、絵文字のボタンは「絵文字を選ぶ」で「絵文字を外す」は出ない。文の欄は空で、薄い字の「例：会議中」', async () => {
    await openMe()
    expect(emojiButton()).toHaveAccessibleName('絵文字を選ぶ')
    expect(clearEmojiButton()).not.toBeInTheDocument()
    expect(statusBox()).toHaveValue('')
  })

  it('[S04] ユーザー ID は「@〇〇」の文字で出し、入力欄にしない。「ユーザー ID は変えられません。」と、アバターの注意書きも出る', async () => {
    await openMe()
    expect(within(section()).getByText('@taro')).toBeInTheDocument()
    expect(within(section()).getByText('ユーザー ID は変えられません。')).toBeInTheDocument()
    expect(within(section()).getByText(T.HINT)).toBeInTheDocument()
    expect(within(section()).queryByRole('textbox', { name: /ユーザー ID/ })).not.toBeInTheDocument()
    expect(within(section()).queryByDisplayValue('taro')).not.toBeInTheDocument()
    // 欄の数：表示名とステータスの文の 2 つだけ。
    expect(within(section()).getAllByRole('textbox')).toHaveLength(2)
  })
})

// ======================================================================
// 保存（変えた欄だけ）
// ======================================================================

describe('保存（F-03「保存」・Q-200）', () => {
  it('[S05] 何も変えていないと「保存する」は押せない（aria-disabled）。理由は「変えたところはありません。」。押しても送らない', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    expect(isInert(saveButton())).toBe(true)
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
    expect(saveButton()).not.toBeDisabled()
    expect(saveButton()).toHaveAccessibleDescription(T.NO_CHANGE)
    await save(user)
    await settle()
    expect(s.saves).toHaveLength(0)
    expect(s.w.count(/^POST \/api\/me\/profile/)).toBe(0)
  })

  it('[S06a] 表示名だけ変えたら、display_name だけを送る（ほかの欄は送らない）', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: profile(1, 'taro', '山田 太郎', { status_emoji: '🍜', status_text: '昼ごはん' }) })
    await replaceName(user, '山田 次郎')
    expect(isInert(saveButton())).toBe(false)
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(1))
    expect(s.saves[0]).toEqual({ display_name: '山田 次郎' })
  })

  it('[S06b] ステータスの文だけ変えたら、status_text だけを送る', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: profile(1, 'taro', '山田 太郎', { status_emoji: '🍜', status_text: '昼ごはん' }) })
    await replaceStatus(user, '会議中')
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(1))
    expect(s.saves[0]).toEqual({ status_text: '会議中' })
  })

  it('[S06c] 絵文字だけ変えたら、status_emoji だけを送る', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: profile(1, 'taro', '山田 太郎', { status_text: '昼ごはん' }) })
    await pickThumbs(user)
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(1))
    expect(s.saves[0]).toEqual({ status_emoji: '👍' })
  })

  it('[S06d] いくつか変えたら、変えた欄だけを 1 回で送る', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: profile(1, 'taro', '山田 太郎', { status_text: '昼ごはん' }) })
    await replaceName(user, '山田 次郎')
    await pickThumbs(user)
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(1))
    expect(s.saves[0]).toEqual({ display_name: '山田 次郎', status_emoji: '👍' })
  })

  it('[S07] 変えてから元の値に戻したら、変えた欄ではなくなる（「保存する」はまた押せない・送らない）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '別の名前')
    expect(isInert(saveButton())).toBe(false)
    await replaceName(user, '山田 太郎')
    expect(isInert(saveButton())).toBe(true)
    await save(user)
    await settle()
    expect(s.saves).toHaveLength(0)
  })

  it('[S07b] 前後に空白を付けただけの変更でも、送ったものはそのまま（空白を取るのはサーバー）。返事の値で欄が直る', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '  新しい名前  ')
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(1))
    await waitFor(() => expect(nameBox()).toHaveValue('新しい名前'))
  })
})

// ======================================================================
// 保存している間・保存できた
// ======================================================================

describe('保存の返事を待つ間・保存できたあと（F-03「2 回押し」）', () => {
  it('[S08] 押すと「保存しています…」（押せない見た目・フォーカスは残る）。待つ間に何回押しても、送るのは 1 回', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    const hold = gate()
    s.w.on(SAVE, hold.handler)
    await replaceName(user, '新しい名前')
    await save(user)
    const busy = within(section()).getByRole('button', { name: T.SAVING })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    expect(busy).not.toBeDisabled()
    expect(busy).toHaveFocus()
    await user.click(busy)
    await user.click(busy)
    fireEvent.click(busy)
    await settle()
    expect(s.w.count(/^POST \/api\/me\/profile/)).toBe(1)
    hold.open()
    await within(section()).findByText(T.SAVED)
    expect(s.saves).toHaveLength(1)
  })

  it('[S09] 保存できたら「保存しました。」。欄は返事の値に直り、「保存する」はまた押せない。次にどこかの欄を変えたら「保存しました。」は消える', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '  太郎２  ')
    await replaceStatus(user, '  会議中  ')
    await save(user)
    expect(await within(section()).findByText(T.SAVED)).toBeInTheDocument()
    expect(nameBox()).toHaveValue('太郎２')
    expect(statusBox()).toHaveValue('会議中')
    expect(isInert(saveButton())).toBe(true)
    expect(s.profileOf(1).display_name).toBe('太郎２')
    await user.type(nameBox(), 'x')
    expect(within(section()).queryByText(T.SAVED)).not.toBeInTheDocument()
  })

  it('[S09b] 保存できたあと、変えていない欄は次の保存で送らない（送るのは、そのあと変えた欄だけ）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '太郎２')
    await save(user)
    await within(section()).findByText(T.SAVED)
    await replaceStatus(user, '会議中')
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(2))
    expect(s.saves[1]).toEqual({ status_text: '会議中' })
  })
})

// ======================================================================
// 断られたとき
// ======================================================================

describe('断られたとき（F-03「断られたとき」・S-08）', () => {
  it('[S10a] 表示名が空：欄の下に赤い文「表示名を入れてください」。フォーカスは表示名の欄へ。入力（ほかの欄）は残る', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '   ')
    await replaceStatus(user, '会議中')
    await save(user)
    const msg = await within(section()).findByText(T.NAME_EMPTY)
    expect(msg).toBeInTheDocument()
    await waitFor(() => expect(nameBox()).toHaveFocus())
    expect(statusBox()).toHaveValue('会議中')
    expect(nameBox()).toHaveValue('   ')
    expect(s.profileOf(1).display_name).toBe('山田 太郎')
    // 欄の下に出す（欄と同じ入れ物の中で、欄より後ろ）。
    expect(nameBox().compareDocumentPosition(msg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('[S10b] 表示名もステータスの文も断られたら、全部の理由を出し、フォーカスは最初の断り（表示名）へ', async () => {
    const user = userEvent.setup()
    await openMe()
    await replaceName(user, 'あ'.repeat(31))
    await replaceStatus(user, 'い'.repeat(51))
    await save(user)
    expect(await within(section()).findByText(T.NAME_LONG)).toBeInTheDocument()
    expect(within(section()).getByText(T.STATUS_LONG_FOR_FIELDS)).toBeInTheDocument()
    await waitFor(() => expect(nameBox()).toHaveFocus())
    expect(statusBox()).toHaveValue('い'.repeat(51))
  })

  it('[S10c] ステータスの文だけが断られたら、フォーカスはステータスの文の欄へ。直して押し直すと断りは消える', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceStatus(user, 'い'.repeat(51))
    await save(user)
    expect(await within(section()).findByText(T.STATUS_LONG_FOR_FIELDS)).toBeInTheDocument()
    await waitFor(() => expect(statusBox()).toHaveFocus())
    await replaceStatus(user, 'ふつう')
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(1))
    await waitFor(() => expect(within(section()).queryByText(T.STATUS_LONG_FOR_FIELDS)).not.toBeInTheDocument())
  })

  it('[S11a] 届かないときは、「保存する」の上に「保存できませんでした。通信を確かめて、もう一度押してください。」。フォーカスは「保存する」に残り、入力も残る。押し直せる', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    s.w.on(SAVE, networkDown)
    await replaceName(user, '新しい名前')
    await save(user)
    const msg = await within(section()).findByText(T.SAVE_NETWORK)
    expect(saveButton()).toHaveFocus()
    expect(msg.compareDocumentPosition(saveButton()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(nameBox()).toHaveValue('新しい名前')
    expect(isInert(saveButton())).toBe(false)
    delete s.w.overrides[SAVE]
    await save(user)
    expect(await within(section()).findByText(T.SAVED)).toBeInTheDocument()
    expect(within(section()).queryByText(T.SAVE_NETWORK)).not.toBeInTheDocument()
  })

  it('[S11b] サーバーの中の失敗は「保存できませんでした。少ししてから、もう一度押してください。」。入力は残る', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    s.w.on(SAVE, server500)
    await replaceName(user, '新しい名前')
    await save(user)
    expect(await within(section()).findByText(T.SAVE_SERVER)).toBeInTheDocument()
    expect(saveButton()).toHaveFocus()
    expect(nameBox()).toHaveValue('新しい名前')
  })

  it('[S11c] 20 秒たっても返事がなければ、届かなかったものとして扱う（押せないまま止まらない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = await openMe()
    // 保存を送った瞬間（偽のサーバーが頼みを受けた瞬間＝製品が 20 秒の待ちを置いた瞬間）に印をつけ、20 秒のちょうど前後で見る
    // （画面設計書 5・L-73・Q-563。20 秒の待ちはどの頼みも置くので、長さでは見分けず、この頼みで見分ける）。
    s.w.on(SAVE, freezing(hangUntilAbort))
    fireEvent.change(nameBox(), { target: { value: '新しい名前' } })
    const clock = await freezeWhen(async () => {
      fireEvent.click(saveButton())
      await within(section()).findByRole('button', { name: T.SAVING })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
    })
    expect(within(section()).getByRole('button', { name: T.SAVING })).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 20 秒ちょうどで、もう届かなかった形になっている（時計を戻す前に見る）。
    expect(within(section()).getByText(T.SAVE_NETWORK)).toBeInTheDocument()
    clock.resume()
    expect(saveButton()).toBeInTheDocument()
    expect(isInert(saveButton())).toBe(false)
    expect(nameBox()).toHaveValue('新しい名前')
  })

  it('[S12a] 保存にも「この画面は誰のつもりか」（X-RaiseChat-User）を付けて送る（C-11）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '新しい名前')
    await save(user)
    await waitFor(() => expect(s.saveUsers).toEqual(['1']))
  })

  it('[S12b] 人が変わっていた（409 user_changed）：何も変わらず、ログインの状態を確かめ直す。確かめられなかったときは文を出し、入力は残す', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceName(user, '新しい名前')
    s.forceUserChanged = true
    const before = s.w.count(/^GET \/api\/me$/)
    s.w.on('GET /api/me', networkDown)
    await save(user)
    await waitFor(() => expect(s.w.count(/^GET \/api\/me$/)).toBeGreaterThan(before))
    expect(await screen.findByText(T.USER_CHANGED)).toBeInTheDocument()
    expect(nameBox()).toHaveValue('新しい名前')
    expect(s.saves).toHaveLength(0)
    expect(s.profileOf(1).display_name).toBe('山田 太郎')
  })
})

// ======================================================================
// ステータス（絵文字と文）
// ======================================================================

describe('ステータス（F-03「ステータスの絵文字」「ステータスを消す」・Q-205）', () => {
  it('[S13a] 絵文字は、リアクションと同じ部品で選ぶ。選ぶと閉じて、ボタンが「ステータスの絵文字：👍」になり、フォーカスはそのボタンへ戻る。「絵文字を外す」が出る', async () => {
    const user = userEvent.setup()
    await openMe()
    await pickThumbs(user)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).not.toBeInTheDocument())
    expect(emojiButton()).toHaveAccessibleName('ステータスの絵文字：👍')
    expect(emojiButton()).toHaveFocus()
    expect(clearEmojiButton()).toBeInTheDocument()
  })

  it('[S13b] Esc で部品を閉じたとき、フォーカスは絵文字のボタンへ戻る（F-17 と同じ戻し方）', async () => {
    const user = userEvent.setup()
    await openMe()
    await user.click(emojiButton())
    await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).not.toBeInTheDocument())
    expect(emojiButton()).toHaveFocus()
    expect(emojiButton()).toHaveAccessibleName('絵文字を選ぶ')
  })

  it('[S13c] 「絵文字を外す」で、なしに戻る（ボタンは「絵文字を選ぶ」・「絵文字を外す」は消える）。保存すると status_emoji は ""', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: profile(1, 'taro', '山田 太郎', { status_emoji: '🍜', status_text: '昼ごはん' }) })
    await user.click(clearEmojiButton() as HTMLElement)
    expect(emojiButton()).toHaveAccessibleName('絵文字を選ぶ')
    expect(clearEmojiButton()).not.toBeInTheDocument()
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(1))
    expect(s.saves[0]).toEqual({ status_emoji: '' })
    expect(s.profileOf(1).status_text).toBe('昼ごはん')
  })

  it('[S14a] 文だけ（絵文字なし）でもよい', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await replaceStatus(user, '会議中')
    await save(user)
    await within(section()).findByText(T.SAVED)
    expect(s.profileOf(1)).toMatchObject({ status_emoji: '', status_text: '会議中' })
  })

  it('[S14b] 絵文字だけ（文なし）でもよい', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    await pickThumbs(user)
    await save(user)
    await within(section()).findByText(T.SAVED)
    expect(s.profileOf(1)).toMatchObject({ status_emoji: '👍', status_text: '' })
  })

  it('[S14c] 絵文字も文も空にして保存すると、ステータスはなしになる（両方を送る）。保存後、欄は両方空', async () => {
    const user = userEvent.setup()
    const s = await openMe({ me: profile(1, 'taro', '山田 太郎', { status_emoji: '🍜', status_text: '昼ごはん' }) })
    await user.click(clearEmojiButton() as HTMLElement)
    await replaceStatus(user, '')
    await save(user)
    await within(section()).findByText(T.SAVED)
    expect(s.saves[0]).toEqual({ status_emoji: '', status_text: '' })
    expect(statusBox()).toHaveValue('')
    expect(emojiButton()).toHaveAccessibleName('絵文字を選ぶ')
    expect(s.profileOf(1)).toMatchObject({ status_emoji: '', status_text: '' })
  })

  it('[S14d] ステータスの文の欄は、「例：会議中」を薄い字（placeholder）で出す', async () => {
    await openMe()
    expect(statusBox()).toHaveAttribute('placeholder', '例：会議中')
  })
})

// ======================================================================
// 保存しないで離れる
// ======================================================================

describe('保存しないで離れる（F-03「保存しないで離れるとき」・S-08）', () => {
  // メインの画面から自分の設定へ行く（アプリの中の移動なので、「戻る」は前の画面へ移る）。
  async function enterFromChat(user: ReturnType<typeof userEvent.setup>, opts: Parameters<typeof makeProfileWorld>[0] = {}) {
    const s = makeProfileWorld(opts)
    renderApp('/w/3/c/7')
    await user.click(await screen.findByRole('link', { name: '自分の設定（山田 太郎）' }))
    await waitLoaded()
    return s
  }
  const confirmText = () => screen.queryByText(T.LEAVE_CONFIRM)

  it('[S15a] 変えた欄があるまま「戻る」を押すと、移らずに確かめの枠（「保存していない変更があります。移ると消えます。」と「移る」「残る」。Q-225）。「保存する」の上に出て、フォーカスは確かめの文へ', async () => {
    const user = userEvent.setup()
    await enterFromChat(user)
    await replaceName(user, '新しい名前')
    await user.click(screen.getByRole('link', { name: '戻る' }))
    const text = await screen.findByText(T.LEAVE_CONFIRM)
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    expect(screen.getByRole('button', { name: '移る' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '残る' })).toBeInTheDocument()
    expect(text.compareDocumentPosition(saveButton()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const active = document.activeElement as HTMLElement
    expect(active === text || active.contains(text) || text.contains(active)).toBe(true)
    expect(active).not.toBe(document.body)
  })

  it('[S15b] 「残る」で確かめが閉じ、フォーカスは移ろうとして押したもの（「戻る」）へ戻る。入力は残る', async () => {
    const user = userEvent.setup()
    await enterFromChat(user)
    await replaceName(user, '新しい名前')
    const back = screen.getByRole('link', { name: '戻る' })
    await user.click(back)
    await screen.findByText(T.LEAVE_CONFIRM)
    await user.click(screen.getByRole('button', { name: '残る' }))
    await waitFor(() => expect(confirmText()).not.toBeInTheDocument())
    expect(screen.getByRole('link', { name: '戻る' })).toHaveFocus()
    expect(nameBox()).toHaveValue('新しい名前')
    await waitFor(() => expect(currentLocation()).toBe('/me'))
  })

  it('[S15c] Esc でも閉じ、フォーカスは「戻る」へ戻る', async () => {
    const user = userEvent.setup()
    await enterFromChat(user)
    await replaceName(user, '新しい名前')
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await screen.findByText(T.LEAVE_CONFIRM)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(confirmText()).not.toBeInTheDocument())
    expect(screen.getByRole('link', { name: '戻る' })).toHaveFocus()
    expect(nameBox()).toHaveValue('新しい名前')
  })

  it('[S15d] 「移る」で移り、変えた欄は捨てる（保存しない）。もう一度開くと、サーバーの値のまま', async () => {
    const user = userEvent.setup()
    const s = await enterFromChat(user)
    await replaceName(user, '新しい名前')
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await user.click(await screen.findByRole('button', { name: '移る' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(s.saves).toHaveLength(0)
    await user.click(await screen.findByRole('link', { name: '自分の設定（山田 太郎）' }))
    await waitLoaded()
    expect(nameBox()).toHaveValue('山田 太郎')
  })

  it('[S15g] ブラウザの「戻る」でも、変えた欄があれば止めて確かめる（Q-226）。「残る」で閉じると、入力は残り、フォーカスは戻るときにあったところ（表示名の欄）へ', async () => {
    const user = userEvent.setup()
    await enterFromChat(user)
    await replaceName(user, '新しい名前')
    await browserBack()
    expect(await screen.findByText(T.LEAVE_CONFIRM)).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    await user.click(screen.getByRole('button', { name: '残る' }))
    await waitFor(() => expect(confirmText()).not.toBeInTheDocument())
    expect(nameBox()).toHaveFocus()
    expect(nameBox()).toHaveValue('新しい名前')
    await waitFor(() => expect(currentLocation()).toBe('/me'))
  })

  it('[S15h] ブラウザの「戻る」で止めたあと「移る」なら、前の画面へ移る（変えた欄は捨てる）', async () => {
    const user = userEvent.setup()
    const s = await enterFromChat(user)
    await replaceName(user, '新しい名前')
    await browserBack()
    await user.click(await screen.findByRole('button', { name: '移る' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(s.saves).toHaveLength(0)
  })

  it('[S15f] 保存してから離れるなら、確かめない', async () => {
    const user = userEvent.setup()
    await enterFromChat(user)
    await replaceName(user, '新しい名前')
    await save(user)
    await within(section()).findByText(T.SAVED)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(confirmText()).not.toBeInTheDocument()
  })

  it('[S17] 何も変えていなければ、確かめずにそのまま移る', async () => {
    const user = userEvent.setup()
    await enterFromChat(user)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(confirmText()).not.toBeInTheDocument()
  })

  it('[S16a] 変えた欄があるときだけ、タブを閉じる・読み込み直すときに、ブラウザの確かめ（beforeunload）を出す', async () => {
    const user = userEvent.setup()
    await openMe()
    const clean = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)
    await replaceName(user, '新しい名前')
    const dirty = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirty)
    expect(dirty.defaultPrevented).toBe(true)
  })

  it('[S16b] 保存したあとは、beforeunload の確かめを出さない', async () => {
    const user = userEvent.setup()
    await openMe()
    await replaceName(user, '新しい名前')
    await save(user)
    await within(section()).findByText(T.SAVED)
    const e = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(e)
    expect(e.defaultPrevented).toBe(false)
  })
})

// ======================================================================
// 読み上げ・キーボード
// ======================================================================

describe('読み上げ・キーボード（F-03「読み上げ・キーボード」）', () => {
  it('[S18a] 「保存しました。」は読み上げで知らせる（status か alert か aria-live の中にある）', async () => {
    const user = userEvent.setup()
    await openMe()
    await replaceName(user, '新しい名前')
    await save(user)
    const msg = await within(section()).findByText(T.SAVED)
    expect(msg.closest('[role="status"], [role="alert"], [aria-live]')).not.toBeNull()
  })

  it('[S18b] 断りの文は、欄に結び付ける（読み上げで、欄の説明として読まれる）', async () => {
    const user = userEvent.setup()
    await openMe()
    await replaceName(user, '   ')
    await save(user)
    await within(section()).findByText(T.NAME_EMPTY)
    expect(nameBox()).toHaveAccessibleDescription(new RegExp(T.NAME_EMPTY))
  })

  it('[S18c] 表示名の欄・ステータスの欄・「保存する」は、キーボード（Tab）で順に移れる', async () => {
    const user = userEvent.setup()
    await openMe()
    await replaceName(user, '新しい名前')
    nameBox().focus()
    const order: HTMLElement[] = []
    for (let i = 0; i < 8; i++) {
      await user.tab()
      order.push(document.activeElement as HTMLElement)
    }
    expect(order).toContain(emojiButton())
    expect(order).toContain(statusBox())
    expect(order).toContain(saveButton())
    expect(order.indexOf(statusBox())).toBeLessThan(order.indexOf(saveButton()))
  })

  it('[S18d] ステータスの文は 50 文字・表示名は 30 文字まで入る（見た目の 1 文字で数える。絵文字も 1）', async () => {
    const user = userEvent.setup()
    const s = await openMe()
    // 長い絵文字の並びは、貼りつけで 1 回で入れる。1 文字ずつ打つと、キーを約 340 回打つことになり、
    // テストの時間の上限（5 秒）すれすれになって、PC が重いときに落ちていた（12-14）。数え方の確かめは変わらない。
    await user.clear(nameBox())
    await user.click(nameBox())
    await user.paste('👨‍👩‍👧'.repeat(30))
    await user.clear(statusBox())
    await user.click(statusBox())
    await user.paste('🍜'.repeat(50))
    expect(nameBox()).toHaveValue('👨‍👩‍👧'.repeat(30))
    expect(statusBox()).toHaveValue('🍜'.repeat(50))
    await save(user)
    await waitFor(() => expect(s.saves).toHaveLength(1))
    expect(within(section()).queryByText(T.NAME_LONG)).not.toBeInTheDocument()
    expect(await within(section()).findByText(T.SAVED)).toBeInTheDocument()
  })

  it('[S19] アバターの見本は、プロフィールの欄では「アバター（表示名）」と読み上げる。画像がない人（頭文字の丸）も同じ', async () => {
    await openMe()
    expect(sample('山田 太郎')).toBeInTheDocument()
    expect(heading()).toBeInTheDocument()
  })
})

