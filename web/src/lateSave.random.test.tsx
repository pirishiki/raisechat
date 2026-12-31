import { act, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { profileSave } from './lib/profileSave.ts'
import { FakeWebSocket } from './test/fakeWebSocket.ts'
import { currentLocation } from './test/helpers.tsx'
import {
  DRAFT, N, O, json, OUT, X, asksBeforeUnload, back, comeBack, endLateSave, enter, expire, failed500, flush, frame, goButton, goTo, kept, leave, lockName, look, many,
  nameBox, online, open, otherPerson, pageHide, pageShow, pass, pickButton, pickDone, picture, press, pressLogout, pressSave, reread, startLateSave, type, typeStatus, withAvatar,
  type Reply, type World,
} from './test/lateSaveWorld.tsx'

// 結果の分からない保存（docs/matrix-late-profile-save.md）の、順番を混ぜるテスト（段 5 の終わり。残11）と、置き場の残り（表カ）。
//
// 保存・締め・打つ・読み直し・ほかのタブの保存・移る・開く・読み込み直し・ログイン切れ・止まっていた保存があとから着く、を
// 種から作った順で混ぜ、1 つ起きるたびに見る。ページがしまわれて戻る・画像を外す・ログアウトも混ぜる。
//   I1・I3 「保存できませんでした」と出たあとに着いた古い保存は、何も変えない。「保存しました」と出た物は、その値がサーバーに入っていた
//   I2     別の保存で版が進んだあとに着いた古い保存は、何も変えない
//   I4     送っていない欄は変わらない
//   I5     打った字と選んだ画像は、黙って消えない
//   I7     「まだ確かめられません」は、確かめている間だけ出ている。最後に全部つなぐと、必ず結果が出る
//   G1     飛んでいる頼みは、いつも 1 本まで。上の枠の知らせも 1 つまで
// たくさん流すとき：LATE_RANDOM_SEEDS=300 npx vitest run src/lateSave.random.test.tsx

const env = process.env
const SEEDS = Number(env.LATE_RANDOM_SEEDS ?? '24')
const FIRST = Number(env.LATE_RANDOM_FIRST ?? '1')
const STEPS = 24
// 見たい順番（打つ → 保存 → 届かない → 「入っていない」→ あとから着く）が起きやすいように、くじの数を増やす。
const OFTEN: Record<string, number> = { 名前を打つ: 4, 保存する: 8, 保存が届かない: 10, 締めに答える: 8, 止まっていた保存が着く: 9 }

beforeEach(startLateSave)
afterEach(endLateSave)

function numbers(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const statusInput = () => document.querySelector<HTMLInputElement>('input[placeholder="例：会議中"]')
const removeButton = () => screen.queryByRole('button', { name: '画像を外す' })
const onForm = () => currentLocation() === '/me' && screen.queryByRole('button', { name: /^(保存する|保存しています…)$/ }) !== null
type Body = Record<string, unknown>
// サーバーをわざと壊す：save＝古い版の保存も通す、settle＝「入っていない」と答えても版を進めない。
type Broken = 'save' | 'settle' | null

async function play(seed: number, broken: Broken): Promise<void> {
  const random = numbers(seed)
  const pick = <V,>(list: readonly V[]): V => list[Math.floor(random() * list.length)] as V
  // 3 回に 1 回は、画像のある人（「画像を外す」が混ざる）。
  const o: World = await open(seed % 3 === 0 ? { me: withAvatar() } : {})
  const log: string[] = []
  // 画面に返事が届かず、サーバーにあとから着くかもしれない保存。
  const late: Body[] = []
  // 「保存できませんでした」と出たので、もう何も変えてはいけない保存。
  let dead: Body[] = []
  const sentAll: Body[] = []
  // サーバーの値の移り変わり。
  const names = new Set<string>([O])
  // いちばん新しい保存を送ってから、サーバーに入った名前。
  let namesSent = new Set<string>()
  // 選んだ画像と、選んでから保存された画像。
  let picked: number | null = null
  let pickedSaved = false
  let savedShown = false
  const texts = new Set<string>([''])
  let typedName: string | null = null
  let typedText: string | null = null
  // その字を打ってから、サーバーに入った値。打つ前に入った値は数えない（一度入った字を、もう一度打つことがあるため）。
  let namesSince = new Set<string>()
  const drafted = () => JSON.parse(sessionStorage.getItem(DRAFT) ?? '{}') as { displayName?: string; statusText?: string }
  let made = 0

  const server = () => o.s.profileOf(1)
  const note = () => { names.add(server().display_name); namesSince.add(server().display_name); namesSent.add(server().display_name); texts.add(server().status_text); pickedSaved ||= picked !== null && o.s.savedUploadId === picked }
  const arrive = (body: Body) => {
    const before = { ...server() }
    // 画像のアドレスは、保存のたびに版が変わるので、あるかないかだけを比べる。
    const pictureOf = (p: { avatar_url: string | null }) => p.avatar_url !== null
    o.s.applySave(broken === 'save' ? { ...body, base_version: before.version } : body)
    const now = server()
    // 版の合わない保存が効くと、版が進む。
    if (body.base_version !== before.version) expect([now.version, now.display_name, now.status_text], 'I2').toEqual([before.version, before.display_name, before.status_text])
    if (dead.includes(body)) {
      expect([now.display_name, now.status_text, pictureOf(now)], 'I1：「保存できませんでした」のあとに着いた保存が効いた').toEqual([before.display_name, before.status_text, pictureOf(before)])
    }
    if (!('display_name' in body)) expect(now.display_name, 'I4').toBe(before.display_name)
    if (!('status_text' in body)) expect(now.status_text, 'I4').toBe(before.status_text)
    if (!('avatar' in body)) expect(pictureOf(now), 'I4').toBe(pictureOf(before))
    note()
  }
  // 頼みがなくなった（切れた・ページと一緒に消えた）物を、あとから着く側に入れる。
  const track = async (run: () => Promise<unknown>) => {
    const before = o.saves.map((w) => w.body)
    await run()
    const now = new Set(o.saves.map((w) => w.body))
    for (const body of before) if (!now.has(body)) late.push(body)
    for (const body of now) if (!sentAll.includes(body)) { sentAll.push(body); namesSent = new Set([server().display_name]) }
  }
  const failTexts: string[] = [X.SAVE_NETWORK, X.SAVE_SERVER, X.SHORT, X.SHORT_NETWORK]
  const check = () => {
    note()
    expect(o.saves.length + o.settles.length, 'G1').toBeLessThanOrEqual(1)
    const told = frame()
    expect(told.length, '上の枠は 1 つまで').toBeLessThanOrEqual(1)
    let failed = told.some((t) => t.startsWith(X.F_FAILED))
    if (onForm()) {
      const { 文, 赤 } = look()
      expect(文.filter((t) => t === X.CHECKING).length, 'I7').toBeLessThanOrEqual(1)
      if (文.includes(X.CHECKING)) expect(profileSave.current().stage, 'I7').toBe('checking')
      // 出た時に、送った値がサーバーの値になっている（そのあと、ほかのタブが変えるのはよい）。
      if (文.includes(X.SAVED) && !savedShown) {
        const last = sentAll.at(-1) ?? {}
        if ('display_name' in last) expect(server().display_name, 'I3').toBe(last.display_name)
        if ('status_text' in last) expect(server().status_text, 'I3').toBe(last.status_text)
      }
      savedShown = 文.includes(X.SAVED)
      // 選んだ画像は、保存されるか、「使えなくなりました」と出るまで、見本に残る。
      if (picked !== null && picture() !== picked) {
        if (!pickedSaved) expect(赤.join(), 'I5 画像').toContain(X.UNAVAILABLE)
        picked = null
      }
      failed ||= 赤.some((t) => failTexts.includes(t))
      // 打った字が替わってよいのは、その字がサーバーに入ったことがある（＝もう変えた欄でない）時だけ。
      if (typedName !== null && nameBox().value !== typedName) expect([...namesSince], 'I5 表示名').toContain(typedName)
      if (typedText !== null && statusInput()?.value !== typedText) expect([...texts], 'I5 ステータス').toContain(typedText)
    } else {
      savedShown = false
      picked = null
      // 画面を離れたら、打った字は、窓で確かめてから捨てる（表ウ）。ここでは見ない。
      // ログインが切れた時だけは、覚えておいて、同じ人が戻ったら元に戻す（Q-320）。
      const kept = currentLocation().startsWith('/login') ? drafted() : {}
      if (kept.displayName !== typedName) typedName = null
      if (kept.statusText !== typedText) typedText = null
    }
    if (failed) dead = [...sentAll]
  }

  const settleReal = async () => {
    const before = server().version
    await o.reply('settle', 'real')
    if (broken === 'settle' && server().version === before + 1) server().version = before
  }
  const steps: Record<string, { can: () => boolean; run: () => Promise<unknown> }> = {
    名前を打つ: { can: onForm, run: async () => {
      const old = [O, ...sentAll.flatMap((b) => (typeof b.display_name === 'string' ? [b.display_name] : []))]
      const name = made > 0 && random() < 0.35 ? pick(old) : `名前${++made}`
      const pending = profileSave.current().sent
      await type(name)
      // 変えた欄になっていない（今の値と同じ）なら、あとで替わってよい。
      typedName = pending?.displayName === undefined && drafted().displayName !== name ? null : name
      // 結果を待っている字と同じなら、送ってから入った値も数える（入っていれば、あとで替わってよい）。
      namesSince = pending?.displayName === name ? new Set(namesSent) : new Set([server().display_name])
    } },
    ステータスを打つ: { can: onForm, run: async () => { typedText = `文${++made}`; await typeStatus(typedText) } },
    画像を外す: { can: () => onForm() && removeButton() !== null, run: async () => { const old = picture(); await press(removeButton()); if (picture() !== old) picked = null } },
    画像を選ぶ: { can: () => onForm() && pickButton().getAttribute('aria-disabled') !== 'true', run: async () => { picked = null; pickedSaved = false; picked = await pickDone(o) } },
    しまわれて戻る: { can: () => true, run: async () => { await pageHide(true); await pageShow() } },
    保存する: { can: onForm, run: pressSave },
    '保存する（もう一度）': { can: onForm, run: pressSave },
    保存に答える: { can: () => o.saves.length > 0, run: () => o.reply('save', 'real') },
    保存が届かない: { can: () => o.saves.length > 0, run: async () => { if (random() < 0.4) arrive((o.saves[0] as { body: Body }).body); await o.reply('save', pick<Reply>(['lost', failed500()])) } },
    締めに答える: { can: () => o.settles.length > 0, run: settleReal },
    締めが届かない: { can: () => o.settles.length > 0, run: () => o.reply('settle', pick<Reply>(['lost', 'applied-lost', many(), json(400, { code: 'bad_request', message: 'x' })])) },
    止まっていた保存が着く: { can: () => late.length > 0, run: async () => arrive(pick(late)) },
    ほかのタブが名前を保存: { can: () => true, run: async () => { o.s.changeExt(1, { display_name: `ほか${++made}` }); note() } },
    ほかのタブがステータスを保存: { can: () => true, run: async () => { o.s.changeExt(1, { status_text: `ほか${++made}` }); note() } },
    知らせで読み直す: { can: () => o.s.w.me !== null, run: reread },
    つながった: { can: () => true, run: online },
    タブに戻った: { can: () => o.s.w.me !== null, run: back },
    '2 秒たつ': { can: () => true, run: () => pass(2_000) },
    '30 秒たつ': { can: () => true, run: async () => { await pass(30_000); await flush() } },
    移る: { can: () => o.s.w.me !== null && currentLocation() === '/me', run: async () => { await goTo(OUT); if (goButton() !== null) await press(goButton()) } },
    開く: { can: () => o.s.w.me !== null && currentLocation() !== '/me', run: () => goTo('/me') },
    読み込み直す: { can: () => o.s.w.me !== null, run: async () => {
      // 変えた欄があれば、ブラウザーの確かめが出る。それでも読み込み直したら、打った字は消えてよい。
      if (asksBeforeUnload()) { typedName = null; typedText = null; picked = null }
      const to = currentLocation()
      await o.leavePage()
      await o.show(to)
    } },
    ログインが切れる: { can: () => o.s.w.me !== null && !currentLocation().startsWith('/login'), run: () => expire(o) },
    ログインし直す: { can: () => o.s.w.me === null, run: () => comeBack(o) },
  }
  const one = async (name: string) => {
    log.push(name)
    await track((steps[name] as { run: () => Promise<unknown> }).run)
    check()
  }
  try {
    // 奇数の種は、保存の返事がなくなった所から混ぜ始める（ここまで進む種が少なく、見張りが弱くなるため）。
    if (seed % 2 === 1) for (const name of ['名前を打つ', '保存する', '保存が届かない']) await one(name)
    for (let i = 0; i < STEPS; i += 1) {
      await one(pick(Object.keys(steps).filter((name) => steps[name]?.can()).flatMap((name) => Array<string>(OFTEN[name] ?? 1).fill(name))))
    }
    // 8 回に 1 回くらいは、自分でログアウトして終わる：確かめ中の物も下書きも捨て、同じ人が戻っても何も出ない。
    if (random() < 0.125 && onForm()) {
      log.push('ログアウトして、同じ人が戻る')
      await (await pressLogout(o)).ok()
      expect([kept(), sessionStorage.getItem(DRAFT)], 'ログアウト').toEqual([null, null])
      const sent = o.saveCount() + o.settleCount()
      await comeBack(o)
      await pass(60_000)
      expect([o.saveCount() + o.settleCount(), kept(), frame()], 'ログアウト').toEqual([sent, null, []])
      return
    }
    // 4 回に 1 回は、別の人がログインして終わる（I6）：前の人の 1 件は捨て、新しい人は何も変わらない。
    if (random() < 0.25) {
      log.push('別の人がログイン')
      const before = { ...o.s.profileOf(2) }
      const flying = [...o.saves, ...o.settles]
      await otherPerson(o)
      const sent = o.saveCount() + o.settleCount()
      for (const one of flying) one.done(undefined)
      await flush()
      await pass(60_000)
      expect([o.s.profileOf(2), o.saveCount() + o.settleCount(), kept(), frame()], 'I6').toEqual([before, sent, null, []])
      return
    }
    // 最後に、全部つなぐ：結果が必ず出て、「まだ確かめられません」が消える。
    log.push('全部つなぐ')
    if (o.s.w.me === null) await one('ログインし直す')
    for (let i = 0; i < 12 && !['none', 'done'].includes(profileSave.current().stage); i += 1) {
      if (o.saves.length > 0) await one('保存に答える')
      else if (o.settles.length > 0) await one('締めに答える')
      else await one('30 秒たつ')
    }
    expect(['none', 'done'], 'I7：結果が出ない').toContain(profileSave.current().stage)
    if (onForm()) expect(look().文, 'I7').not.toContain(X.CHECKING)
    // 止まっていた物が、全部着く。
    for (const body of [...late]) arrive(body)
  } catch (error) {
    throw new Error(`種 ${seed}：${log.join(' → ')}\n${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

describe('順番を混ぜる（残11）', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))('種 %i', (seed) => play(seed, null), 60_000)

  // この見張りが効いているか：サーバーの決まりを壊すと、どれかの種で必ず落ちる。
  it.each(['save', 'settle'] as const)('サーバーを壊すと落ちる：%s', async (broken) => {
    let found = 0
    for (let seed = 1; seed <= 20; seed += 1) {
      startLateSave()
      // 1 本の中で世界を作り直すので、setup.ts の分も、毎回入れ直す。
      FakeWebSocket.instances = []
      vi.stubGlobal('WebSocket', FakeWebSocket)
      try {
        await play(seed, broken)
      } catch (error) {
        // ほかの決まりで落ちたのは、数えない。
        if (/I1：|I2/.test(String(error))) found += 1
      }
      endLateSave()
    }
    // 20 の種のうち、いくつも見つける（1 つだけなら、見張りとして弱い）。
    expect(found).toBeGreaterThanOrEqual(3)
  }, 120_000)
})

describe('表カ 置き場の残り', () => {
  it('w4/c7 タブに覚えられない時も、確かめが終わるまで、離れる前にブラウザーの確かめを出す', async () => {
    const real = Storage.prototype.setItem
    Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      if (key.startsWith('raisechat:profile-save:')) throw new DOMException('いっぱい', 'QuotaExceededError')
      real.call(this, key, value)
    }
    try {
      const o = await open()
      await enter('P3', o)
      await type(O)
      expect([kept(), asksBeforeUnload()]).toEqual([null, true])
      await pass(2_000)
      await o.reply('settle', 'real')
    } finally {
      Storage.prototype.setItem = real
    }
  })
  it('残9 覚えられた時は、変えた欄がなければ、確かめを出さない', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    await goTo('/me')
    expect([look().文, kept() !== null, asksBeforeUnload()]).toEqual([[X.CHECKING], true, false])
  })
  it('残20/q15 複製したタブ：聞かず、自分の覚えを消し、もう 1 つのタブに出ると知らせる', async () => {
    const o = await open()
    await enter('P3', o)
    const name = lockName()
    await o.leavePage()
    o.locks?.holdByOtherTab(name)
    const before = o.settleCount()
    await o.show(OUT)
    await pass(1_999)
    expect([frame(), kept() !== null]).toEqual([[], true])
    await pass(1)
    await flush()
    expect([frame(), kept(), o.settleCount()]).toEqual([[X.F_ELSEWHERE], null, before])
    await pass(60_000)
    expect(o.settleCount()).toBe(before)
  })
  it('w7/c1 「閉じる」を続けて 2 回押しても 1 回と同じ', async () => {
    const o = await open()
    await enter('P3', o, { applied: true })
    await leave()
    await pass(2_000)
    await o.reply('settle', 'real')
    expect(frame()).toEqual([X.F_SAVED])
    const button = document.querySelector<HTMLElement>('.away-notice button')
    act(() => { button?.click(); button?.click() })
    await flush()
    expect([frame(), kept()]).toEqual([[], null])
  })
  it('w3/c1 続けて 2 回押しても、保存は 1 件だけ', async () => {
    const o = await open()
    await type(N)
    await pressSave()
    await pressSave()
    expect([o.saves.length, o.saveCount()]).toEqual([1, 1])
  })
})
