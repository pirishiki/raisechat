import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeXHR } from './test/attachWorld.tsx'
import { currentLocation, json, renderApp, returnToTab } from './test/helpers.tsx'
import {
  T,
  chooseFile,
  connect,
  imageFile,
  makeProfileWorld,
  nameBox,
  pick,
  pickButton,
  profile,
  push,
  removeImageButton,
  sampleImg,
  saveButton,
  section,
  settle,
  waitLoaded,
} from './test/profileWorld.tsx'

// 保存前のプロフィール画像（docs/matrix-avatar-keep.md）の、画面の表：
//   表ア 見本と送り（保存していない時）・表イ 「消して」を頼む・頼まない・表ク 保存の返事。
// 前の画像はサーバーが勝手に消さず、画面が手放した時だけ「消して」と頼む（Q-908）。
// 起きないマスは、入口のボタンがない・押しても何もしないことを見る（a3・a4・a5・a6・b2 の行）。返事の行（a12〜a18）で、
// 待っている返事がない列は、起こしようがないので書かない（表の N6・N7・N8・N10・N20）。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeXHR.instances = []
})

const NAME = '山田 太郎'
const withAvatar = () => profile(1, 'taro', NAME, { avatar_url: '/api/users/1/avatar?v=1' })
const tick = () => act(() => settle(30))
const change = (value: string) => act(() => void fireEvent.change(nameBox(), { target: { value } }))
const press = (el: HTMLElement | null) => {
  expect(el).not.toBeNull()
  fireEvent.click(el as HTMLElement)
}
const retryButton = () => within(section()).queryByRole('button', { name: 'もう一度' })
const has = (text: string) => (section().textContent ?? '').includes(text)
const refuse = async () => {
  act(() => chooseFile(imageFile('big.png', 'image/png', 6 * 1024 * 1024)))
  await tick()
}
const hide = async (persisted: boolean) => {
  await act(async () => {
    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }))
    await settle(20)
  })
}

type World = ReturnType<typeof makeProfileWorld>

// 「消して」・確かめ・保存の返事を、手で返す。
function hold(s: World, call: string) {
  const waiting: ((r: Response) => void)[] = []
  s.w.on(call, () => new Promise<Response>((resolve) => waiting.push(resolve)))
  return {
    waiting,
    reply: (r: Response) =>
      act(async () => {
        for (const w of waiting.splice(0)) {
          w(r)
        }
        await settle(30)
      }),
  }
}
const gone = () => json(404, { code: 'not_found', message: '見つかりません' })
const present = () => new Response('image-bytes', { status: 200, headers: { 'Content-Type': 'image/png' } })

// 画面の今の様子。画像：元＝保存ずみ、外＝なし、数＝保存前のアップロードの番号。
type Look = { 画像: '元' | '外' | number; 送り中: boolean; 選びました: boolean; 文: string[]; もう一度: boolean; 消して: number[] }
const NOTICES = [T.TOO_LARGE, T.UP_SERVER, T.UP_NETWORK, T.UNAVAILABLE]
function look(s: World): Look {
  const src = sampleImg()?.getAttribute('src')
  const id = /avatar-uploads\/(\d+)/.exec(src ?? '')
  return {
    画像: src === undefined || src === null ? '外' : id === null ? '元' : Number(id[1]),
    送り中: pickButton().textContent === T.UPLOAD_CANCEL,
    選びました: has(T.PICKED),
    文: NOTICES.filter(has),
    もう一度: retryButton() !== null,
    消して: [...s.uploadDeletes],
  }
}

// ---- 表ア

const BASES = ['元のまま', '外す下書き', 'P'] as const
type Phase = '' | '送り中' | '失敗' | '確かめ待ち' | '失敗・確かめ待ち'
type Col = { name: string; base: (typeof BASES)[number]; phase: Phase }
const COLS: Col[] = (
  [
    ['c1', 0, ''],
    ['c2', 1, ''],
    ['c3', 2, ''],
    ['c4', 0, '送り中'],
    ['c5', 1, '送り中'],
    ['c6', 2, '送り中'],
    ['c7', 0, '失敗'],
    ['c8', 1, '失敗'],
    ['c9', 2, '失敗'],
    ['c10', 2, '確かめ待ち'],
    ['c11', 2, '失敗・確かめ待ち'],
  ] as const
).map(([no, b, phase]) => ({ name: `${no} ${BASES[b]}${phase === '' ? '' : `・${phase}`}`, base: BASES[b], phase }))

async function enter(col: Col) {
  const s = makeProfileWorld({ me: withAvatar() })
  renderApp('/me')
  await waitLoaded()
  let pid = 0
  if (col.base === '外す下書き') {
    press(removeImageButton())
  } else if (col.base === 'P') {
    pid = s.finishUpload(await pick(s))
    await tick()
  }
  const check = col.phase.includes('確かめ待ち') ? hold(s, `GET /api/me/avatar-uploads/${pid}`) : null
  let x: FakeXHR | null = null
  if (col.phase !== '') {
    x = await pick(s, imageFile('b.png', 'image/png'))
    if (col.phase === '確かめ待ち') {
      press(pickButton()) // 「アップロードをやめる」
    } else if (col.phase !== '送り中') {
      s.failUpload(x, 500, 'internal', 'x')
    }
    await tick()
  }
  const failed = col.phase.startsWith('失敗')
  const before = look(s)
  expect(before).toEqual({
    画像: col.base === '元のまま' ? '元' : col.base === '外す下書き' ? '外' : pid,
    送り中: col.phase === '送り中',
    選びました: col.base === 'P' && col.phase === '',
    文: failed ? [T.UP_SERVER] : [],
    もう一度: failed,
    消して: [],
  } satisfies Look)
  return { s, pid, x, check, before, failed, sending: col.phase === '送り中' }
}
type Now = Awaited<ReturnType<typeof enter>>

const each = (name: string, cols: Col[], f: (o: Now, col: Col) => Promise<void>) =>
  it.each(cols)(`${name}／$name`, async (col) => f(await enter(col), col))
const inPhase = (...phases: Phase[]) => COLS.filter((c) => phases.includes(c.phase))
const checks = (s: World) => s.w.calls.filter((c) => c.method === 'GET' && c.path.includes('/avatar-uploads/')).length

describe('表ア 見本と送り（保存していない時）', () => {
  each('a1 選ぶ（通る画像）', COLS, async ({ s, x, before, sending }) => {
    const next = await pick(s, imageFile('c.png', 'image/png'))
    expect(look(s)).toEqual({ ...before, 送り中: true, 選びました: false, 文: [], もう一度: false })
    expect(next.file.name).toBe('c.png')
    if (sending) {
      expect(x?.aborted).toBe(true)
    }
  })

  each('a2 選ぶ（画面が断る）', COLS, async ({ s, x, before, check }) => {
    await refuse()
    expect(look(s)).toEqual({ ...before, 選びました: false, 文: [T.TOO_LARGE, ...before.文] })
    if (before.送り中) {
      expect(x?.aborted).toBe(false)
    }
    if (check !== null) {
      await check.reply(gone()) // 断っても、確かめは続いている
      expect(look(s)).toMatchObject({ 画像: '元', 文: [T.TOO_LARGE, T.UNAVAILABLE] })
    }
  })

  each('a3 やめる', inPhase('送り中'), async ({ s, x, before, pid }) => {
    press(pickButton())
    await tick()
    expect(look(s)).toEqual({ ...before, 送り中: false })
    expect(x?.aborted).toBe(true)
    expect(checks(s)).toBe(pid === 0 ? 0 : 1) // 保存前の画像 P が見本の時だけ、まだあるかを確かめる
  })

  each('a4 もう一度', inPhase('失敗', '失敗・確かめ待ち'), async ({ s, x, before }) => {
    const n = s.xhrs().length
    press(retryButton())
    await tick()
    expect(look(s)).toEqual({ ...before, 送り中: true, 文: [], もう一度: false })
    expect(s.xhrs()).toHaveLength(n + 1)
    expect(s.xhrs()[n]?.file).toBe(x?.file)
  })

  each('a5 画像を外す', COLS, async ({ s, before, pid, check, sending }) => {
    if (sending || before.画像 === '外') {
      expect(removeImageButton()).toBeNull() // 送っている間と、絵がない時は、ボタンがない
      return
    }
    press(removeImageButton())
    await tick()
    const after: Look = { ...before, 画像: '外', 選びました: false, 消して: pid === 0 ? [] : [pid] }
    expect(look(s)).toEqual(after)
    await check?.reply(gone()) // 外したあとに着いた確かめの返事は、使わない
    expect(look(s)).toEqual(after)
  })

  each('a6 保存する', COLS, async ({ s, before, pid, sending }) => {
    await change('新しい名前')
    press(saveButton())
    await tick()
    if (sending) {
      expect(s.saves).toHaveLength(0)
      expect(has(T.WAIT_SAVE)).toBe(true)
      return
    }
    const avatar = before.画像 === '元' ? {} : { avatar: before.画像 === '外' ? { remove: true } : { upload_id: pid } }
    expect(s.saves).toEqual([{ display_name: '新しい名前', ...avatar }])
    // 画像の下の失敗の文と「もう一度」は、保存では消えない（Q-993）。保存した P を消す頼みも出ない。
    expect(look(s)).toEqual({ ...before, 画像: before.画像 === '外' ? '外' : '元', 選びました: false })
    expect(has(T.SAVED)).toBe(true)
  })

  each('a6 保存する → 500 → 遅れた確かめの「ない」：使う', inPhase('確かめ待ち', '失敗・確かめ待ち'), async ({ s, check, failed }) => {
    s.w.on('POST /api/me/profile', () => json(500, { code: 'internal', message: 'x' }))
    press(saveButton())
    await tick()
    expect(has(T.SAVE_SERVER)).toBe(true)
    await check?.reply(gone())
    expect(look(s)).toEqual({ 画像: '元', 送り中: false, 選びました: false, 文: [T.UNAVAILABLE], もう一度: failed, 消して: [] })
  })

  each('a7 移る →「移る」', COLS, async ({ s, x, before, pid, sending }) => {
    press(screen.getByRole('link', { name: '戻る' }))
    if (before.画像 !== '元' || sending) {
      press(await screen.findByRole('button', { name: '移る' }))
      await waitFor(() => expect(screen.queryByRole('heading', { name: 'プロフィール' })).toBeNull(), { timeout: 3000 }).catch(async () => {
        // 確かめが出てから 0.5 秒の間の押しは効かない（U-05 ②）。押し直す。
        await act(() => settle(550))
        press(screen.getByRole('button', { name: '移る' }))
      })
    }
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'プロフィール' })).toBeNull())
    await tick()
    expect(s.uploadDeletes).toEqual(pid === 0 ? [] : [pid])
    if (sending) {
      expect(x?.aborted).toBe(true)
    }
    // 閉じていない失敗の文は、移った先の枠に「どこの」付きで出る（Q-993）。
    const frame = screen.queryByRole('region', { name: '離れたあとの知らせ' })?.textContent ?? ''
    expect(frame.includes(`プロフィール画像：${T.UP_SERVER}`)).toBe(before.文.length > 0)
  })

  each('a8 移る →「残る」', COLS, async ({ s, before }) => {
    await change('新しい名前')
    press(screen.getByRole('link', { name: '戻る' }))
    press(await screen.findByRole('button', { name: '残る' }))
    await tick()
    expect(look(s)).toEqual(before)
    expect(nameBox().value).toBe('新しい名前')
  })

  each('a9 閉じる・読み込み直す', COLS, async ({ s, pid }) => {
    const sent = vi.spyOn(globalThis, 'fetch')
    await hide(false)
    expect(s.uploadDeletes).toEqual(pid === 0 ? [] : [pid])
    // ページが消えても送る形（ふつうの形だと、閉じた時に取りやめになって届かない）。
    expect(sent.mock.calls.filter(([url]) => String(url).endsWith('/delete')).map(([, init]) => init?.keepalive)).toEqual(pid === 0 ? [] : [true])
  })

  each('a10 しまわれる → 戻る', COLS, async ({ s, before, pid, check }) => {
    await hide(true)
    expect(look(s)).toEqual(before)
    if (pid !== 0 && !before.送り中) {
      press(saveButton()) // 戻っても、P で保存できる
      await check?.reply(present())
      await tick()
      expect(s.saves).toEqual([{ avatar: { upload_id: pid } }])
    }
  })

  each('a10 しまわれる → 戻る（送りが続いていれば、返事を使う）', inPhase('送り中'), async ({ s, x, before, pid }) => {
    await hide(true)
    const bid = s.finishUpload(x as FakeXHR)
    await tick()
    expect(look(s)).toEqual({ ...before, 画像: bid, 送り中: false, 選びました: true, 消して: pid === 0 ? [] : [pid] })
  })
  each('a10 しまわれる → 戻る（送りが切れていれば、「届かない」）', inPhase('送り中'), async ({ s, x, before }) => {
    await hide(true)
    await act(async () => (x?.emit('error'), settle(30)))
    expect(look(s)).toEqual({ ...before, 送り中: false, 文: [T.UP_NETWORK], もう一度: true })
  })

  each('a12 返事：201', inPhase('送り中'), async ({ s, x, before, pid }) => {
    await refuse() // 断りの文が出ていれば、並んで残る
    const bid = s.finishUpload(x as FakeXHR)
    await tick()
    const after: Look = { ...before, 画像: bid, 送り中: false, 選びました: true, 文: [T.TOO_LARGE], 消して: pid === 0 ? [] : [pid] }
    expect(look(s)).toEqual(after)
    press(saveButton())
    await tick()
    expect(s.saves).toEqual([{ avatar: { upload_id: bid } }])
  })

  each('a13 返事：送り直せない断り', inPhase('送り中'), async ({ s, x, before, pid }) => {
    s.failUpload(x as FakeXHR, 413, 'avatar_too_large', T.TOO_LARGE)
    await tick()
    expect(look(s)).toEqual({ ...before, 送り中: false, 文: [T.TOO_LARGE] })
    expect(checks(s)).toBe(pid === 0 ? 0 : 1)
  })

  each('a13 返事：409（受け取っている間に、行が消えた）。送り直せない断りと同じ', inPhase('送り中'), async ({ s, x, before, pid }) => {
    s.failUpload(x as FakeXHR, 409, 'avatar_upload_unavailable', T.UNAVAILABLE)
    await tick()
    expect(look(s)).toEqual({ ...before, 送り中: false, 文: [T.UNAVAILABLE] })
    expect(checks(s)).toBe(pid === 0 ? 0 : 1)
  })

  // 4 つ目の送りの、サーバーの断り（httpapi/user_slots.go の msgTooManyUploads）。
  const MANY = '同時に送っているファイルが多すぎます。少し待ってから、もう一度試してください。'
  const BUSY = '混み合っています。少し待ってから、もう一度選んでください。'
  for (const [status, code, message, shown] of [
    [500, 'internal', 'x', T.UP_SERVER],
    [503, 'avatar_upload_busy', BUSY, T.UP_SERVER],
    [429, 'too_many_uploads', MANY, MANY],
  ] as const) {
    each(`a14 返事：${status}`, inPhase('送り中'), async ({ s, x, before, pid }) => {
      s.failUpload(x as FakeXHR, status, code, message)
      await tick()
      expect(look(s)).toEqual({ ...before, 送り中: false, 文: NOTICES.filter((n) => n === shown), もう一度: true })
      expect(has(shown)).toBe(true)
      expect(checks(s)).toBe(pid === 0 ? 0 : 1)
    })
  }

  each('a15 返事が届かない', inPhase('送り中'), async ({ s, x, before, pid }) => {
    await act(async () => {
      x?.emit('error')
      await settle(30)
    })
    expect(look(s)).toEqual({ ...before, 送り中: false, 文: [T.UP_NETWORK], もう一度: true })
    expect(checks(s)).toBe(pid === 0 ? 0 : 1)
  })

  const checking = inPhase('確かめ待ち', '失敗・確かめ待ち')
  each('a16 確かめ：ある', checking, async ({ s, before, check }) => {
    await check?.reply(present())
    expect(look(s)).toEqual(before)
  })
  each('a17 確かめ：ない', checking, async ({ s, before, check, failed, pid }) => {
    await check?.reply(gone())
    expect(look(s)).toEqual({ ...before, 画像: '元', 文: [T.UNAVAILABLE], もう一度: failed })
    // 番号も忘れる：このあと閉じても、頼まない。
    await hide(false)
    expect(s.uploadDeletes).not.toContain(pid)
  })
  each('a18 確かめ：分からない', checking, async ({ s, before, check }) => {
    await check?.reply(json(500, { code: 'internal', message: 'x' }))
    expect(look(s)).toEqual(before)
  })

  each('a19 ほかのタブが画像を替えた知らせ', COLS, async ({ s, before }) => {
    s.changeExt(1, { avatar_url: '/api/users/1/avatar?v=2', status_text: '会議中' })
    await connect()
    push({ type: 'profile', user_id: 1 })
    await tick()
    await tick()
    expect(look(s)).toEqual(before)
    if (before.画像 === '元') {
      expect(sampleImg()?.getAttribute('src')).toContain('v=2')
    }
    expect(within(section()).getByLabelText('ステータスの文')).toHaveValue('会議中') // 読み直しは起きている
  })

  each('a20 見本の絵を読めない', COLS.filter((c) => c.base !== '外す下書き'), async ({ s, pid, sending }) => {
    act(() => void fireEvent.error(sampleImg() as HTMLImageElement))
    expect(sampleImg()).toBeNull() // 頭文字の丸
    if (pid !== 0 && !sending) {
      press(saveButton()) // 番号は残っているので、保存できる
      await tick()
      expect(s.saves).toEqual([{ avatar: { upload_id: pid } }])
    } else if (pid !== 0) {
      await hide(false) // 送っている途中も、番号は残っている
      expect(s.uploadDeletes).toEqual([pid])
    }
  })

  each('a21 捨てた送りの返事が、あとから着く：使わない', COLS, async ({ s, before, sending }) => {
    const old = sending ? (s.xhrs().at(-1) as FakeXHR) : await pick(s, imageFile('old.png', 'image/png'))
    press(pickButton()) // 「アップロードをやめる」
    await tick()
    const stopped = look(s)
    expect(stopped.画像).toBe(before.画像)
    s.finishUpload(old)
    await tick()
    expect(look(s)).toEqual(stopped)
    // 選び直しで捨てた時も同じ。
    const next = await pick(s, imageFile('next.png', 'image/png'))
    await pick(s, imageFile('last.png', 'image/png'))
    const replaced = look(s)
    s.finishUpload(next)
    await tick()
    expect(look(s)).toEqual(replaced)
    expect(replaced).toMatchObject({ 画像: before.画像, 送り中: true, 消して: [] })
  })

  each('a22 前の確かめの返事が、次を送っている間・次ができたあとに着く', checking, async ({ s, check, pid }) => {
    const x = await pick(s, imageFile('c.png', 'image/png'))
    const waiting = check?.waiting.splice(0) ?? []
    const late = (r: Response) => act(async () => (waiting.shift()?.(r), settle(30)))
    await late(gone())
    expect(look(s)).toEqual({ 画像: pid, 送り中: true, 選びました: false, 文: [], もう一度: false, 消して: [] })
    const cid = s.finishUpload(x)
    await tick()
    expect(look(s)).toEqual({ 画像: cid, 送り中: false, 選びました: true, 文: [], もう一度: false, 消して: [pid] })
  })

  // 指摘：見本の写しは描き直しのあとで変わるので、番号で見ないと、使える画像に「使えなくなりました」と出て、番号も忘れる。
  each('a22 前の確かめの「ない」が、次の成功と続けて着く（描き直しをはさまない）', checking, async ({ s, check, pid }) => {
    const x = await pick(s, imageFile('c.png', 'image/png'))
    expect(check?.waiting).toHaveLength(1)
    let cid = 0
    await act(async () => {
      cid = s.finishUpload(x)
      for (const w of check?.waiting.splice(0) ?? []) {
        w(gone())
      }
      await settle(30)
    })
    expect(look(s)).toEqual({ 画像: cid, 送り中: false, 選びました: true, 文: [], もう一度: false, 消して: [pid] })
    await hide(false)
    expect(s.uploadDeletes).toEqual([pid, cid]) // 番号も覚えている
  })

  // 「もう一度」がない時は、その箱ごと置かない（空の箱が残ると、間があいて「保存する」の場所が動く）。確かめの入れ物だけは、いつもある。
  each('空の箱を残さない', COLS, async () => {
    const empty = () => [...section().querySelectorAll('div')].filter((d) => d.childNodes.length === 0 && d.className !== 'leave-confirm-host').map((d) => d.className)
    expect(empty()).toEqual([])
    await refuse()
    expect(empty()).toEqual([])
  })

  it.each([['c9 失敗の文あり', false, true], ['c10 確かめ待ち', true, false], ['c11 失敗の文あり・確かめ待ち', true, true]] as const)('画像のない人が P を外す／%s：文は残り、変えた欄なしに戻り、P を消すよう頼む', async (_name, wait, failed) => {
    const s = makeProfileWorld({ me: profile(1, 'taro', NAME) })
    renderApp('/me')
    await waitLoaded()
    const pid = s.finishUpload(await pick(s))
    await tick()
    const check = wait ? hold(s, `GET /api/me/avatar-uploads/${pid}`) : null
    const b = await pick(s, imageFile('b.png', 'image/png'))
    if (failed) {
      s.failUpload(b, 500, 'internal', 'x')
    } else {
      press(pickButton()) // 「アップロードをやめる」
    }
    await tick()
    expect(check?.waiting.length ?? 1).toBe(1)
    press(removeImageButton())
    await tick()
    await check?.reply(gone())
    expect(look(s)).toEqual({ 画像: '外', 送り中: false, 選びました: false, 文: failed ? [T.UP_SERVER] : [], もう一度: failed, 消して: [pid] })
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
  })

  it('画像のない人が P を外す：元のまま（変えた欄なし）に戻り、P を消すよう頼む', async () => {
    const s = makeProfileWorld({ me: profile(1, 'taro', NAME) })
    renderApp('/me')
    await waitLoaded()
    const pid = s.finishUpload(await pick(s))
    await tick()
    press(removeImageButton())
    await tick()
    expect(look(s)).toEqual({ 画像: '外', 送り中: false, 選びました: false, 文: [], もう一度: false, 消して: [pid] })
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
  })
})

// ---- 表イ・表ク（保存の返事を待っている間と、そのあと）

const SHORT = {
  NETWORK: '保存できませんでした。通信を確かめてください。',
  SERVER: '保存できませんでした。',
  MANY: '保存できませんでした。短い時間に操作が多すぎます。',
  OLD: '保存できませんでした。前に選んだ画像が使えなくなりました。',
}
const OLD_LONG = '保存できませんでした。前に選んだ画像が使えなくなりました。画像を確かめて、もう一度保存してください。'
const saveAlert = () => section().querySelector('p.alert-box')?.textContent ?? null

// 保存を頼んで、返事を待っている所まで進める。send：P＝画像を送る、name＝名前だけ、remove＝外す。
// then：待つ間に、開いていた窓から選んだ B（送り中・できた）。
async function saving(send: 'P' | 'name' | 'remove', b: 'なし' | '送り中' | 'できた', prepare?: (s: World) => Promise<void>, me = withAvatar()) {
  const s = makeProfileWorld({ me })
  renderApp('/me')
  await waitLoaded()
  let pid = 0
  if (send === 'P') {
    pid = s.finishUpload(await pick(s))
    await tick()
  } else if (send === 'remove') {
    press(removeImageButton())
  } else {
    await change('新しい名前')
  }
  await prepare?.(s)
  const answer = hold(s, 'POST /api/me/profile')
  press(saveButton())
  await waitFor(() => expect(answer.waiting).toHaveLength(1))
  let x: FakeXHR | null = null
  let bid = 0
  if (b !== 'なし') {
    x = await pick(s, imageFile('b.png', 'image/png'))
    if (b === 'できた') {
      bid = s.finishUpload(x)
      await tick()
    }
  }
  return { s, pid, bid, x, answer }
}
const saved = (over: Parameters<typeof profile>[3] = {}, name = NAME) =>
  json(200, profile(1, 'taro', name, { avatar_url: '/api/users/1/avatar?v=2', version: 2, ...over }))
const refused409 = () => json(409, { code: 'avatar_upload_unavailable', message: T.UNAVAILABLE })
const failed500 = () => json(500, { code: 'internal', message: 'x' })
// 保存の返事を待っている間に、画面が消える（ログイン切れ。アプリの中の移動は、保存が終わるまで待つので、ここには来ない）。
async function vanish(o: { s: World }) {
  o.s.w.me = null
  await returnToTab()
  await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
}

describe('表イ 「消して」を頼む・頼まない', () => {
  it('b1/v5 P を保存中に B ができた：P は頼まない（保存と先着の争いにしない）', async () => {
    const o = await saving('P', 'できた')
    expect(o.s.uploadDeletes).toEqual([])
    await o.answer.reply(saved())
    expect(o.s.uploadDeletes).toEqual([])
  })
  it('b1/v6 P を保存中に B、続けて C ができた：B だけ頼む', async () => {
    const o = await saving('P', 'できた')
    o.s.finishUpload(await pick(o.s))
    await tick()
    expect(o.s.uploadDeletes).toEqual([o.bid])
  })
  it('b1/v7 名前を保存中に B ができた：頼む物はない', async () => {
    const o = await saving('name', 'できた')
    expect(o.s.uploadDeletes).toEqual([])
  })
  it('b1/v8 名前を保存中に B、続けて C ができた：前の B を頼む', async () => {
    const o = await saving('name', 'できた')
    o.s.finishUpload(await pick(o.s))
    await tick()
    expect(o.s.uploadDeletes).toEqual([o.bid])
  })
  it('b1/v11・v12 保存をあきらめたあとに B、続けて C ができた：P・B の順に頼む', async () => {
    const o = await saving('P', 'なし')
    await o.answer.reply(failed500())
    const bid = o.s.finishUpload(await pick(o.s))
    await tick()
    expect(o.s.uploadDeletes).toEqual([o.pid])
    o.s.finishUpload(await pick(o.s))
    await tick()
    expect(o.s.uploadDeletes).toEqual([o.pid, bid])
  })
  it.each(['P', 'name'] as const)('b2/v5・v7 %s を保存中：「画像を外す」は効かない', async (send) => {
    const o = await saving(send, 'なし')
    press(removeImageButton())
    await tick()
    expect(o.s.uploadDeletes).toEqual([])
    expect(look(o.s).画像).toBe(send === 'P' ? o.pid : '元')
  })
  it('b2/v11 保存をあきらめたあとに外す：P を頼む', async () => {
    const o = await saving('P', 'なし')
    await o.answer.reply(failed500())
    press(removeImageButton())
    expect(o.s.uploadDeletes).toEqual([o.pid])
  })

  const cases = [
    ['v5 P を送って待つ', 'P', 'なし', 'しない'],
    ['v6 P を送って待つ・もう B', 'P', 'できた', 'B'],
    ['v7 名前だけで待つ', 'name', 'なし', 'しない'],
    ['v8 名前だけで待つ・B あり', 'name', 'できた', 'B'],
  ] as const
  it.each(cases)('b3 画面が消える／%s', async (_name, send, b, want) => {
    const o = await saving(send, b)
    cleanup()
    await act(() => settle(20))
    expect(o.s.uploadDeletes).toEqual(want === 'B' ? [o.bid] : [])
  })
  it.each(cases)('b4 本当に閉じる／%s', async (_name, send, b, want) => {
    const o = await saving(send, b)
    await hide(false)
    expect(o.s.uploadDeletes).toEqual(want === 'B' ? [o.bid] : [])
  })
  it.each(cases)('b5 しまわれるだけ／%s', async (_name, send, b) => {
    const o = await saving(send, b)
    await hide(true)
    expect(o.s.uploadDeletes).toEqual([])
    if (b === 'できた') {
      await hide(false) // 番号は覚えたまま。本当に閉じれば頼む
      expect(o.s.uploadDeletes).toEqual([o.bid])
    }
  })
  // 保存をあきらめたあと（500）。v10＝覚えている番号なし、v11＝送った P のまま、v12＝あとから選んだ B。
  const after = [
    ['v10 番号なし', 'なし'],
    ['v11 送った P', 'P'],
    ['v12 ちがう番号 B', 'B'],
  ] as const
  const giveUp = async (now: (typeof after)[number][1]) => {
    const o = await saving(now === 'なし' ? 'name' : 'P', now === 'B' ? 'できた' : 'なし')
    await o.answer.reply(failed500())
    return { o, want: now === 'なし' ? [] : [now === 'P' ? o.pid : o.bid] }
  }
  it.each(after)('保存をあきらめたあと b2 画像を外す／%s', async (_name, now) => {
    const { o, want } = await giveUp(now)
    press(removeImageButton())
    await tick()
    expect(o.s.uploadDeletes).toEqual(want)
  })
  it.each(after)('保存をあきらめたあと b3 画面が消える／%s', async (_name, now) => {
    const { o, want } = await giveUp(now)
    cleanup()
    await act(() => settle(20))
    expect(o.s.uploadDeletes).toEqual(want)
  })
  it.each(after)('保存をあきらめたあと b5 しまわれる → b4 本当に閉じる／%s', async (_name, now) => {
    const { o, want } = await giveUp(now)
    await hide(true)
    expect(o.s.uploadDeletes).toEqual([])
    await hide(false)
    expect(o.s.uploadDeletes).toEqual(want)
  })
  it('b1/v10 番号なしで保存をあきらめたあとに B ができた：頼む物はない', async () => {
    const { o } = await giveUp('なし')
    o.s.finishUpload(await pick(o.s))
    await tick()
    expect(o.s.uploadDeletes).toEqual([])
  })
  it('b5/v5 P を保存中にしまわれて戻る → 500 → 閉じる：番号は覚えたままなので、頼む', async () => {
    const o = await saving('P', 'なし')
    await hide(true)
    await o.answer.reply(failed500())
    await hide(false)
    expect(o.s.uploadDeletes).toEqual([o.pid])
  })
  it('b3・b4・b5/v11 保存をあきらめたあと：しまわれるだけなら頼まず、閉じれば頼む', async () => {
    const o = await saving('P', 'なし')
    await o.answer.reply(failed500())
    await hide(true)
    expect(o.s.uploadDeletes).toEqual([])
    await hide(false)
    expect(o.s.uploadDeletes).toEqual([o.pid])
  })
})

describe('表ク 保存の返事', () => {
  // 列 g2：前に B の送りが失敗していて、文と「もう一度」が出ている。
  const withFailure = async (s: World) => {
    s.failUpload(await pick(s, imageFile('b.png', 'image/png')), 500, 'internal', 'x')
    await tick()
  }

  describe('h1 200', () => {
    it('g1 送った P のまま：保存ずみの見本になり、「選びました」が消えて「保存しました。」', async () => {
      const o = await saving('P', 'なし')
      await o.answer.reply(saved())
      expect(look(o.s)).toEqual({ 画像: '元', 送り中: false, 選びました: false, 文: [], もう一度: false, 消して: [] })
      expect(has(T.SAVED)).toBe(true)
    })
    it('g2 失敗の文あり：文と「もう一度」は残る', async () => {
      const o = await saving('P', 'なし', withFailure)
      await o.answer.reply(saved())
      expect(look(o.s)).toEqual({ 画像: '元', 送り中: false, 選びました: false, 文: [T.UP_SERVER], もう一度: true, 消して: [] })
    })
    it('g3 B を送り中：送りは続き、できたら B が見本。P は頼まない', async () => {
      const o = await saving('P', '送り中')
      await o.answer.reply(saved())
      expect(look(o.s)).toMatchObject({ 画像: '元', 送り中: true })
      const bid = o.s.finishUpload(o.x as FakeXHR)
      await tick()
      expect(look(o.s)).toEqual({ 画像: bid, 送り中: false, 選びました: true, 文: [], もう一度: false, 消して: [] })
    })
    it.each([
      ['g4 送った P・もう B', 'P'],
      ['g7 名前だけ・待つ間に B', 'name'],
    ] as const)('%s：B は残り、「選びました」と「保存しました。」が両方出る', async (_name, send) => {
      const o = await saving(send, 'できた')
      await o.answer.reply(saved({}, send === 'name' ? '新しい名前' : NAME))
      expect(look(o.s)).toEqual({ 画像: o.bid, 送り中: false, 選びました: true, 文: [], もう一度: false, 消して: [] })
      expect(has(T.SAVED)).toBe(true)
      expect(saveButton()).toHaveAttribute('aria-disabled', 'false')
    })
    it('g5 名前だけ・g6 外す', async () => {
      const o = await saving('remove', 'なし')
      await o.answer.reply(saved({ avatar_url: null }))
      expect(look(o.s)).toEqual({ 画像: '外', 送り中: false, 選びました: false, 文: [], もう一度: false, 消して: [] })
      expect(has(T.SAVED)).toBe(true)
    })
  })

  describe('h2 409（画像が使えない）', () => {
    it('g1：元の見本に戻り「使えなくなりました」。フォーカスは「画像を選ぶ」。保存の失敗の文は出ない', async () => {
      const o = await saving('P', 'なし')
      await o.answer.reply(refused409())
      expect(look(o.s)).toEqual({ 画像: '元', 送り中: false, 選びました: false, 文: [T.UNAVAILABLE], もう一度: false, 消して: [] })
      expect(document.activeElement).toBe(pickButton())
      expect(saveAlert()).toBeNull()
    })
    it('g2：失敗の文がこの文に替わり、「もう一度」は残る', async () => {
      const o = await saving('P', 'なし', withFailure)
      await o.answer.reply(refused409())
      expect(look(o.s)).toEqual({ 画像: '元', 送り中: false, 選びました: false, 文: [T.UNAVAILABLE], もう一度: true, 消して: [] })
    })
    it('g2 失敗の文を閉じてあった：「使えなくなりました」と一緒に「もう一度」もまた出る', async () => {
      const o = await saving('P', 'なし', async (s) => {
        await withFailure(s)
        press(within(section()).getByRole('button', { name: '閉じる' }))
        await tick()
        expect(retryButton()).toBeNull()
      })
      await o.answer.reply(refused409())
      expect(look(o.s)).toMatchObject({ 画像: '元', 文: [T.UNAVAILABLE], もう一度: true })
    })
    it('g4 もう B・元の画像がない人：断られたあとに B を外すと、変えた欄がなくなり、T1 は短い形', async () => {
      const o = await saving('P', 'できた', undefined, profile(1, 'taro', NAME))
      await o.answer.reply(refused409())
      expect(saveAlert()).toBe(OLD_LONG)
      press(removeImageButton())
      await tick()
      expect(o.s.uploadDeletes).toEqual([o.bid])
      expect(saveAlert()).toBe(SHORT.OLD)
    })
    it('g3 B を送り中：見本・番号・フォーカスに触らず T1。B が失敗し、P が「ない」と分かれば、T1 は短い形', async () => {
      const o = await saving('P', '送り中')
      act(() => nameBox().focus())
      await o.answer.reply(refused409())
      expect(look(o.s)).toEqual({ 画像: o.pid, 送り中: true, 選びました: false, 文: [], もう一度: false, 消して: [] })
      expect(document.activeElement).toBe(nameBox())
      expect(saveAlert()).toBe(OLD_LONG)
      o.s.expireUpload(o.pid)
      o.s.failUpload(o.x as FakeXHR, 500, 'internal', 'x')
      await tick()
      expect(look(o.s)).toMatchObject({ 画像: '元', 文: [T.UNAVAILABLE], もう一度: true })
      expect(saveAlert()).toBe(SHORT.OLD)
    })
    it('g4 もう B：B の見本・番号・「選びました」に触らず T1。もう一度の保存で B', async () => {
      const o = await saving('P', 'できた')
      await o.answer.reply(refused409())
      expect(look(o.s)).toEqual({ 画像: o.bid, 送り中: false, 選びました: true, 文: [], もう一度: false, 消して: [] })
      expect(saveAlert()).toBe(OLD_LONG)
      delete o.s.w.overrides['POST /api/me/profile']
      press(saveButton())
      await tick()
      expect(o.s.saves).toEqual([{ avatar: { upload_id: o.bid } }])
      expect(saveAlert()).toBeNull()
    })
    it('g4 B の成功と 409 が、描き直しをはさまずに続けて着く：B に触らない', async () => {
      const o = await saving('P', '送り中')
      let bid = 0
      await act(async () => {
        bid = o.s.nextUploadId
        o.s.uploads.set(bid, { owner: 1, ready: true })
        o.s.nextUploadId += 1
        o.x?.respond(201, { id: bid, preview_url: `/api/me/avatar-uploads/${bid}` })
        for (const w of o.answer.waiting.splice(0)) {
          w(refused409())
        }
        await settle(30)
      })
      const l = look(o.s)
      expect(l.画像).toBe(bid)
      expect(l.文).toEqual([])
      expect(saveAlert()).toBe(OLD_LONG)
    })
  })

  const fields = () => json(400, { code: 'validation', message: '入力を確かめてください', fields: { display_name: T.NAME_LONG } })
  const many = () => json(429, { code: 'rate_limited', message: '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。' })
  const answers = [
    ['h3 400（欄の断り）', fields, T.NAME_LONG],
    ['h4 429', many, '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。'],
    ['h5 500', failed500, T.SAVE_SERVER],
  ] as const
  describe.each(answers)('%s', (_name, reply, text) => {
    it.each([false, true])('g1 P・g2 失敗の文あり（文がある＝%s）：見本と番号は残り、もう一度押せる', async (failedBefore) => {
      const o = await saving('P', 'なし', failedBefore ? withFailure : undefined)
      await o.answer.reply(reply())
      expect(look(o.s)).toMatchObject({ 画像: o.pid, 文: failedBefore ? [T.UP_SERVER] : [], もう一度: failedBefore, 消して: [] })
      expect(has(text)).toBe(true)
      expect(saveButton()).toHaveAttribute('aria-disabled', 'false')
    })
    it('g3 B を送り中：送りは続き、できたら P を頼む', async () => {
      const o = await saving('P', '送り中')
      await o.answer.reply(reply())
      expect(look(o.s)).toMatchObject({ 画像: o.pid, 送り中: true })
      const bid = o.s.finishUpload(o.x as FakeXHR)
      await tick()
      expect(look(o.s)).toMatchObject({ 画像: bid, 選びました: true, 消して: [o.pid] })
    })
    it.each(['P', 'name'] as const)('g4・g7 %s を送って、もう B：B は残る', async (send) => {
      const o = await saving(send, 'できた')
      await o.answer.reply(reply())
      expect(look(o.s)).toMatchObject({ 画像: o.bid, 選びました: true, 消して: [] })
      expect(has(text)).toBe(true)
    })
    it('g5 名前だけ・g6 外す：欄は残る', async () => {
      const o = await saving('remove', 'なし')
      await o.answer.reply(reply())
      expect(look(o.s).画像).toBe('外')
      expect(has(text)).toBe(true)
    })
  })

  // K14 の ④（Q-928）：「もう一度」は、変えた欄がある時だけ。打ち直すたびに、形が替わる。
  it.each([
    ['500', failed500, T.SAVE_SERVER, SHORT.SERVER],
    ['429', many, '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。', SHORT.MANY],
    ['届かない', null, T.SAVE_NETWORK, SHORT.NETWORK],
  ] as const)('保存の失敗の文の形（%s）：変えた欄がある時は長い形、元の値へ戻すと短い形', async (_name, reply, long, short) => {
    const s = makeProfileWorld({ me: withAvatar() })
    s.w.on('POST /api/me/profile', () => (reply === null ? Promise.reject(new TypeError('Failed to fetch')) : reply()))
    renderApp('/me')
    await waitLoaded()
    await change('新しい名前')
    press(saveButton())
    await tick()
    expect(saveAlert()).toBe(long)
    await change(NAME)
    expect(saveAlert()).toBe(short)
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
    // 画像を送っている途中は、変えた欄に数えない。できたら押せるので、長い形に戻る。
    const x = await pick(s)
    expect(saveAlert()).toBe(short)
    s.finishUpload(x)
    await tick()
    expect(saveAlert()).toBe(long)
  })

  it('h5/g1 実は保存できていて返事がない（500）：もう一度押せば「保存しました。」', async () => {
    const o = await saving('P', 'なし')
    o.s.savedUploadId = o.pid
    o.s.changeExt(1, { avatar_url: '/api/users/1/avatar?v=2' })
    o.s.expireUpload(o.pid) // 保存で行は消えている
    await o.answer.reply(failed500())
    expect(has(T.SAVE_SERVER)).toBe(true)
    delete o.s.w.overrides['POST /api/me/profile']
    press(saveButton())
    await tick()
    expect(o.s.saves).toEqual([{ avatar: { upload_id: o.pid } }])
    expect(has(T.SAVED)).toBe(true)
    expect(look(o.s)).toMatchObject({ 画像: '元', 文: [], 消して: [] })
  })
  it('保存の失敗の文は、もう一度の保存を始めると消える', async () => {
    const o = await saving('name', 'なし')
    await o.answer.reply(failed500())
    expect(saveAlert()).toBe(T.SAVE_SERVER)
    press(saveButton())
    await waitFor(() => expect(o.answer.waiting).toHaveLength(1))
    expect(saveAlert()).toBeNull()
  })
  it('保存の失敗の文は、ほかのタブが同じ値を保存した知らせで変えた欄がなくなると、短い形になる', async () => {
    const o = await saving('name', 'なし')
    await o.answer.reply(failed500())
    o.s.changeExt(1, { display_name: '新しい名前' })
    await connect()
    push({ type: 'profile', user_id: 1 })
    await waitFor(() => expect(saveAlert()).toBe(SHORT.SERVER))
  })
  it('保存の失敗の文は、元の画像がない人が画像を外して変えた欄がなくなると、短い形になる', async () => {
    const o = await saving('P', 'なし', undefined, profile(1, 'taro', NAME))
    await o.answer.reply(failed500())
    expect(saveAlert()).toBe(T.SAVE_SERVER)
    press(removeImageButton())
    await tick()
    expect(saveAlert()).toBe(SHORT.SERVER)
  })
  it('「もう一度」のない断りの文は、元の値へ戻しても同じ文', async () => {
    const REASON = '入力が正しくありません'
    const o = await saving('name', 'なし')
    await o.answer.reply(json(400, { code: 'bad_request', message: REASON }))
    const text = saveAlert()
    expect(text).not.toBeNull()
    await change(NAME)
    expect(saveAlert()).toBe(text)
  })
  it('返事と同時に画面が消える（描き直しの前）：保存できた P は頼まない', async () => {
    const o = await saving('P', 'なし')
    // 描き直しをはさまずに消すため、act の外で返し、返事を受けた直後に片づける。
    for (const w of o.answer.waiting.splice(0)) {
      w(saved())
    }
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve()
    }
    cleanup()
    await settle(30)
    expect(o.s.uploadDeletes).toEqual([])
  })

  // 画面が消えたあとに着いた返事：ログイン切れなので、離れたあとの枠にも出さない（枠の決まりは awayNotice.matrix の「プロフィールの保存」）。
  // 送った画像は、保存できたか分からない間に手放したので、頼まない（24 時間の片づけに任せる）。
  it.each([
    ['h2 409', refused409],
    ['h3 400', fields],
    ['h4 429', many],
    ['h5 500', failed500],
  ] as const)('g8 画面が消えた：P は頼まず、ログインの画面のまま／%s', async (_name, reply) => {
    const o = await saving('P', 'なし')
    await vanish(o)
    await o.answer.reply(reply())
    expect(o.s.uploadDeletes).toEqual([])
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    expect(screen.queryByRole('region', { name: '離れたあとの知らせ' })).toBeNull()
  })
  it('h1/g8 画面が消えたあとの 200：P は頼まず、枠にも何も出ない', async () => {
    const o = await saving('P', 'なし')
    await vanish(o)
    await o.answer.reply(saved())
    expect(o.s.uploadDeletes).toEqual([])
    expect(screen.queryByRole('region', { name: '離れたあとの知らせ' })).toBeNull()
  })

  it('h6 401／g2 失敗の文がある：ログインの画面へ。枠にも出ない', async () => {
    const o = await saving('P', 'なし', withFailure)
    o.s.w.me = null
    await o.answer.reply(json(401, { code: 'unauthenticated', message: 'ログインしてください' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    expect(screen.queryByRole('region', { name: '離れたあとの知らせ' })).toBeNull()
  })

  // h6：ログインの期限切れ（401）。画面ごと替わるので、欄はタブに覚え、画像は頼むが 401（24 時間の片づけが消す）。
  it.each([
    ['g1 P', 'P', 'なし'],
    ['g3 B を送り中', 'P', '送り中'],
    ['g4 もう B', 'P', 'できた'],
    ['g5 名前だけ', 'name', 'なし'],
    ['g6 外す', 'remove', 'なし'],
    ['g7 名前だけ・もう B', 'name', 'できた'],
  ] as const)('h6 401／%s：ログインの画面へ。名前は覚え、画像は覚えない', async (_name, send, b) => {
    const o = await saving(send, b)
    o.s.w.me = null
    await o.answer.reply(json(401, { code: 'unauthenticated', message: 'ログインしてください' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await tick()
    const kept = Object.entries({ ...sessionStorage }).filter(([key]) => key.includes('profile')).map(([, value]) => String(value)).join()
    expect(kept.includes('新しい名前')).toBe(send === 'name')
    expect(kept).not.toContain('avatar')
    if (b === '送り中') {
      expect(o.x?.aborted).toBe(true)
    }
    // 見本に P が残っていれば、画面が消える時に 1 回だけ頼む（ログイン切れなので 401 で、24 時間の片づけが消す）。
    expect(o.s.w.calls.filter((c) => c.path.endsWith(`/${o.pid}/delete`))).toHaveLength(send === 'P' && b !== 'できた' ? 1 : 0)
  })
})
