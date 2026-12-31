import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeXHR } from './test/attachWorld.tsx'
import { closeBrowserApp, installBrowser, openBrowserApp, quiet, resetBrowser } from './test/browserHistory.tsx'
import { json } from './test/helpers.tsx'
import {
  T,
  chooseFile,
  connect,
  imageFile,
  makeProfileWorld,
  nameBox,
  pickButton,
  profile,
  push,
  removeImageButton,
  sampleImg,
  saveButton,
  section,
  waitLoaded,
} from './test/profileWorld.tsx'

// 保存前のプロフィール画像（docs/matrix-avatar-keep.md）の、順番を混ぜるテスト（段 5）。
// 選ぶ・やめる・外す・打つ・保存・返事・ほかのタブ・移る確かめを、種から作った順で混ぜ、1 つ起こすたびに、守る決まりを見る。
//   I1  見本に出ている保存前の画像を、画面が「消して」と頼まない
//   I7  保存の返事を待っている間に、その保存で送った画像を「消して」と頼まない
//   I10 サーバーで使える画像を「使えなくなりました」と言わない
//   I12 「変えたところはありません。」と「もう一度押してください／保存してください」が、一緒に出ない
//   I13 画像の失敗の文は、人が次に送る・やめる・閉じる・送りが成功する、のほかでは消えない。
//       保存を待つ間に出た時は、見ないうちに移らない。保存前の画像が残るのに「画像を選びました」が保存で消えない
//   I14 移る確かめを出したあとは、「移る」か、保存で全部できた時のほかは、移らない
//   K1  画面が手放した画像は、必ず「消して」と頼む（保存で送った画像をのぞく）
// たくさん流すとき：AVATAR_RANDOM_SEEDS=300 node node_modules/vitest/vitest.mjs run src/profile.avatar.random.test.tsx

const env = process.env
const SEEDS = Number(env.AVATAR_RANDOM_SEEDS ?? '24')
const FIRST = Number(env.AVATAR_RANDOM_FIRST ?? '1')
const STEPS = 12

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  closeBrowserApp()
  resetBrowser()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeXHR.instances = []
})

function numbers(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const OUT = '/w/3/c/7'
const NAME = '山田 太郎'
const wait = (ms = 40) => act(async () => { await new Promise((r) => setTimeout(r, ms)) })
const has = (text: string) => (section().textContent ?? '').includes(text)
const onPage = () => window.location.pathname === '/me'
const button = (name: string) => screen.queryByRole('button', { name })
const FAILURES = [T.TOO_LARGE, T.UP_SERVER, T.UP_NETWORK, T.UNAVAILABLE]
const AGAIN = ['もう一度押してください', 'もう一度保存してください']

// 見方が空回りしていないかの数（全部の種の合計）。
const looked = { 移った: 0, 確かめた: 0, 使えなくなった: 0, 待つ間の失敗: 0, 保存の断り: 0, 手放した: 0, 選びましたが残る: 0, 続けて着いた: 0 }

async function run(seed: number, log: string[]) {
  const rand = numbers(seed)
  const s = makeProfileWorld({ me: profile(1, 'taro', NAME, { avatar_url: '/api/users/1/avatar?v=1' }) })
  // 保存・確かめ・「消して」は手で返す。返す時に、偽物のサーバーが決まりどおりに決める（頼みが着いた順になる）。
  type Held = { go: (r?: Response) => void; id?: number; body?: { avatar?: { upload_id?: number } } }
  const saves: Held[] = []
  const checks: Held[] = []
  let lost = false // 保存はできたが、返事が届かない
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const isSave = String(input) === '/api/me/profile' && init?.method === 'POST'
    const isCheck = (init?.method ?? 'GET') === 'GET' && /avatar-uploads\/\d+/.test(String(input))
    if (isSave || isCheck) {
      const forced = await new Promise<Response | undefined>((go) =>
        (isSave ? saves : checks).push({ go, id: isCheck ? Number(String(input).split('/').at(-1)) : undefined, body: isSave ? (JSON.parse(String(init?.body)) as Held['body']) : undefined }),
      )
      if (forced !== undefined) return forced
    }
    const res = await inner(input, init)
    if (isSave && res.status === 409) looked.保存の断り += 1
    if (isSave && lost) {
      lost = false
      throw new TypeError('failed to fetch')
    }
    return res
  })
  const b = installBrowser(OUT)
  const router = openBrowserApp()
  await quiet(b)
  await act(async () => { await router.navigate('/me') })
  await waitLoaded()
  await quiet(b)

  const shownId = () => {
    const m = /avatar-uploads\/(\d+)/.exec(sampleImg()?.getAttribute('src') ?? '')
    return m === null ? null : Number(m[1])
  }
  const usable = (id: number) => s.uploads.get(id)?.ready === true || s.savedUploadId === id
  const sending = () => s.xhrs().find((x) => !x.aborted && !done.has(x)) ?? null
  const done = new Set<FakeXHR>()
  const failures = () => FAILURES.filter(has)
  const everSent = new Set<number>() // 保存で送ったことのある番号（頼まずに残してよい）
  const toldGone = new Set<number>() // 「使えなくなりました」などで、もうないと分かった番号

  let n = 0
  // 1 つの出来事。may は、いま起こせるか。weight は、選ばれやすさ（なければ 1。めったに重ならない場面を通すため）。clears は、それで消えてよい失敗の文。
  type Ev = { name: string; may: () => boolean; weight?: () => number; run: () => Promise<void>; clears?: string[]; leaves?: 'press' | 'save' | 'ask' }
  const tap = (el: HTMLElement | null) => async () => {
    fireEvent.click(el as HTMLElement)
    await wait()
  }
  const answer = (list: Held[], r?: () => Response) => async () => {
    act(() => (list.shift() as Held).go(r?.()))
    await wait()
  }
  const quota = () => json(429, { code: 'too_many_requests', message: '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。' })
  const events: Ev[] = [
    { name: '選ぶ', may: () => true, weight: () => (sending() === null && (saves.length > 0 || checks.length > 0) ? 6 : 2), clears: FAILURES, run: async () => { act(() => chooseFile(imageFile(`p${++n}.png`, 'image/png'))); await wait() } },
    { name: '選ぶ（断られる）', may: () => true, run: async () => { act(() => chooseFile(imageFile('big.png', 'image/png', 6 * 1024 * 1024))); await wait() } },
    { name: 'やめる', may: () => saves.length === 0 && pickButton().textContent === T.UPLOAD_CANCEL, weight: () => (shownId() !== null ? 3 : 1), clears: [T.UP_SERVER, T.UP_NETWORK, T.UNAVAILABLE], run: () => tap(pickButton())() },
    { name: 'もう一度', may: () => button('もう一度') !== null, clears: FAILURES, run: () => tap(button('もう一度'))() },
    { name: '外す', may: () => saves.length === 0 && removeImageButton() !== null, run: () => tap(removeImageButton())() },
    { name: '打つ', may: () => true, run: async () => { act(() => void fireEvent.change(nameBox(), { target: { value: `名前${++n}` } })); await wait() } },
    { name: '打ち直す', may: () => true, run: async () => { act(() => void fireEvent.change(nameBox(), { target: { value: s.profileOf(1).display_name } })); await wait() } },
    { name: '保存する', may: () => saves.length === 0, weight: () => (shownId() !== null && sending() === null ? 8 : 1), run: async () => {
      const uploading = sending() !== null
      await tap(saveButton())()
      const id = saves[0]?.body?.avatar?.upload_id
      if (id !== undefined) everSent.add(id)
      if (uploading) expect(saves, '送っている途中に保存した').toHaveLength(0)
    } },
    { name: '保存の返事', may: () => saves.length > 0, weight: () => (saves[0]?.body?.avatar?.upload_id !== undefined && !usable(saves[0].body.avatar.upload_id) ? 8 : 1), leaves: 'save', run: answer(saves) },
    { name: '保存の返事：500', may: () => saves.length > 0, run: answer(saves, () => json(500, { code: 'internal', message: 'x' })) },
    { name: '保存の返事：429', may: () => saves.length > 0, run: answer(saves, quota) },
    { name: '保存はできたが届かない', may: () => saves.length > 0, run: async () => { lost = true; await answer(saves)(); lost = false } },
    { name: '送りの返事：できた', may: () => sending() !== null, weight: () => 4, clears: [T.UP_SERVER, T.UP_NETWORK, T.UNAVAILABLE], run: async () => { const x = sending() as FakeXHR; done.add(x); s.finishUpload(x); await wait() } },
    { name: '送りの返事：500', may: () => sending() !== null, run: async () => { const x = sending() as FakeXHR; done.add(x); s.failUpload(x, 500, 'internal', 'x'); await wait() } },
    { name: '送りが届かない', may: () => sending() !== null, run: async () => { const x = sending() as FakeXHR; done.add(x); act(() => x.emit('error')); await wait() } },
    { name: '確かめの返事', may: () => checks.length > 0, weight: () => (shownId() !== null && !usable(shownId() as number) ? 8 : 1), run: answer(checks) },
    { name: '送りの返事と、前の画像の確かめの返事が、続けて着く', may: () => sending() !== null && checks.length > 0, weight: () => 15, clears: [T.UP_SERVER, T.UP_NETWORK, T.UNAVAILABLE], run: async () => {
      const x = sending() as FakeXHR
      done.add(x)
      let made = 0
      if (checks.some((c) => c.id === shownId())) looked.続けて着いた += 1 // 待っている確かめが、いまの見本の物の時だけ数える
      await act(async () => {
        made = s.finishUpload(x)
        for (const c of checks.splice(0)) c.go(json(404, { code: 'not_found', message: '見つかりません' }))
        await new Promise((r) => setTimeout(r, 40))
      })
      expect(shownId(), 'I10 使える新しい画像が、前の画像の確かめで消えた').toBe(made)
    } },
    { name: '確かめの返事：500', may: () => checks.length > 0, run: answer(checks, () => json(500, { code: 'internal', message: 'x' })) },
    { name: 'ほかのタブで、あとの画像を保存した', may: () => shownId() !== null, weight: () => (saves.length > 0 ? 4 : 1), run: async () => { s.expireUpload(shownId() as number); await wait() } },
    { name: 'ほかのタブで名前が変わった知らせ', may: () => true, run: async () => {
      s.changeExt(1, { display_name: `外の名前${++n}` })
      await connect()
      push({ type: 'profile', user_id: 1 })
      await wait(120)
    } },
    { name: 'しまわれて戻る', may: () => true, run: async () => { act(() => void window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }))); await wait() } },
    { name: '戻る', may: () => button('移る') === null, leaves: 'ask', run: async () => { act(() => window.history.back()); await quiet(b) } },
    { name: '残る', may: () => button('残る') !== null, run: async () => { await wait(520); await tap(button('残る'))() } },
    { name: '移る', may: () => button('移る') !== null, leaves: 'press', run: async () => { await wait(520); await tap(button('移る'))(); await quiet(b) } },
    { name: '知らせを閉じる', may: () => failures().length > 0, clears: FAILURES, run: async () => {
      const box = section().querySelector('.failure-list') as HTMLElement
      await tap(within(box).getAllByRole('button', { name: '閉じる' })[0] as HTMLElement)()
    } },
  ]

  let moving = false // 「戻る」を頼んで、まだ止まっている（保存を待っている）
  let asked = false // 確かめが出た
  let failedWhileSaving = false
  // 始めの形を 3 つに分ける：何もない／保存前の画像がある／それに、次の画像をやめて確かめ待ち（奥の場面まで、少ない手で届くように）。
  const start = ['', '選ぶ,送りの返事：できた', '選ぶ,送りの返事：できた,選ぶ,やめる'][seed % 3] as string
  for (const name of start.split(',').filter(Boolean)) {
    log.push(name)
    await (events.find((e) => e.name === name) as Ev).run()
  }
  for (let step = 0; step < STEPS; step += 1) {
    const able = events.filter((e) => e.may())
    const weights = able.map((e) => e.weight?.() ?? 1)
    let left = rand() * weights.reduce((a, c) => a + c, 0)
    const ev = able[weights.findIndex((c) => (left -= c) < 0)] as Ev
    const was = { id: shownId(), texts: failures(), picked: has(T.PICKED), saving: saves[0]?.body?.avatar?.upload_id, asks: s.uploadDeletes.length, dirty: !has(T.NO_CHANGE), pending: saves.length > 0 }
    log.push(ev.name)
    await ev.run()
    const asks = s.uploadDeletes.slice(was.asks)
    if (was.saving !== undefined) expect(asks, 'I7').not.toContain(was.saving)

    if (!onPage()) {
      // 移った。
      looked.移った += 1
      if (ev.leaves === undefined) throw new Error('I14 移る理由がないのに移った')
      if (ev.leaves === 'ask') expect(was.dirty || was.pending, 'I14 変えた欄があるのに、確かめずに移った').toBe(false)
      if (ev.leaves === 'save') {
        expect(moving, 'I14 頼んでいないのに移った').toBe(true)
        expect(failedWhileSaving, 'I13 保存を待つ間の失敗を、見ないうちに移った').toBe(false)
      }
      // 見本の番号＝覚えている番号：移ったら、保存していない見本だけを「消して」と頼む。
      const unsaved = was.id !== null && !(ev.leaves === 'save' && s.savedUploadId === was.id) ? [was.id] : []
      expect(asks, 'K1 移った時に頼む番号').toEqual(unsaved)
      // 閉じていない失敗の文は、移った先の枠に出る。
      const frame = screen.queryByRole('region', { name: '離れたあとの知らせ' })?.textContent ?? ''
      for (const text of was.texts) expect(frame, 'I13 移った先の枠').toContain(text)
      return
    }

    const id = shownId()
    const texts = failures()
    if (id !== null) expect(s.uploadDeletes, 'I1 見本に出ている画像').not.toContain(id)
    // 前の文が消えてよいのは、clears にある時と、同じ鍵の新しい文に替わった時だけ。
    const send = [T.UP_SERVER, T.UP_NETWORK, T.UNAVAILABLE]
    for (const text of was.texts) {
      const replaced = send.includes(text) && texts.some((t) => send.includes(t))
      if (!texts.includes(text) && !replaced && ev.clears?.includes(text) !== true) throw new Error(`I13 「${text}」が消えた`)
    }
    const goneNow = texts.includes(T.UNAVAILABLE) && !was.texts.includes(T.UNAVAILABLE)
    if (was.id !== null && id !== was.id) {
      if (goneNow) {
        looked.使えなくなった += 1
        expect(usable(was.id), 'I10 使える画像').toBe(false)
        toldGone.add(was.id)
      } else if (s.savedUploadId !== was.id || ev.leaves !== 'save') {
        looked.手放した += 1
        expect(everSent.has(was.id) || asks.includes(was.id), `K1 手放した ${was.id} を頼んでいない`).toBe(true)
      }
    } else if (goneNow) {
      throw new Error('I10 見本が替わらないのに「使えなくなりました」と出た')
    }
    if (has(T.NO_CHANGE)) for (const text of AGAIN) expect(has(text), `I12 ${text}`).toBe(false)
    if (was.picked && id !== null && id === was.id && ev.name.startsWith('保存')) {
      looked.選びましたが残る += 1
      expect(has(T.PICKED), 'I13 「画像を選びました」').toBe(true)
    }

    // 移る確かめの決まりに使う覚え。
    if (was.pending && texts.some((t) => !was.texts.includes(t))) {
      failedWhileSaving = true
      looked.待つ間の失敗 += 1
    }
    if (ev.name === '戻る') moving = true
    if (button('移る') !== null) {
      looked.確かめた += asked ? 0 : 1
      asked = true
    }
    if (saves.length === 0) {
      failedWhileSaving = false
      if (button('移る') === null) {
        // 保存も終わって確かめもない：止めた移動は、もうない。
        moving = false
        asked = false
      }
    }
  }

  // 終わり：タブを閉じると、見本の番号だけを頼む（保存の返事を待っている番号は頼まない）。
  const id = shownId()
  const before = s.uploadDeletes.length
  const pendingId = saves[0]?.body?.avatar?.upload_id
  await act(async () => { window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false })) })
  await wait()
  expect(s.uploadDeletes.slice(before), '閉じた時に頼む番号').toEqual(id === null || id === pendingId ? [] : [id])
}

describe('保存前のプロフィール画像：順番を混ぜる', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))('種 %i', { timeout: 60_000 }, async (seed) => {
    const log: string[] = []
    try {
      await run(seed, log)
    } catch (err) {
      throw new Error(`種 ${seed}：${log.join(' → ')}\n${err instanceof Error ? err.message.slice(0, 1200) : String(err)}`, { cause: err })
    }
  })

  // どれかの見方が 1 回も通っていなければ、その決まりは確かめていない（種を選んで流す時は見ない）。
  afterAll(() => {
    if (env.AVATAR_RANDOM_SEEDS === undefined && env.AVATAR_RANDOM_FIRST === undefined) {
      expect(Object.entries(looked).filter(([, count]) => count === 0)).toEqual([])
    } else {
      process.stderr.write(`見た回数：${JSON.stringify(looked)}\n`)
    }
  })
})
