import { describe, expect, it } from 'vitest'
import { seeded } from '../test/seeded.ts'
import { NoticePast, NoticeStore, type AwayOp } from './store.ts'

// 知らせの置き場に、出来事を混ぜた順で届ける（L-203 の段 5 の I）。毎回、手本（1 つの鍵の文はいつも 1 つ以下、の決まりをそのまま書いたもの）と比べる。
// 守ること：新しい失敗は、閉じる・頼み直し・あとの成功・drop・もっと新しい結果のほかでは消えない（I1・I2）／同じ鍵の失敗と知らせは並ばない（I16・I17）／
// 引き受け手があれば枠に出ず、なければ必ず枠に出る／古い結果が、新しい結果を消さない・並ばない。

const KEYS = ['a', 'b:1', 'b:2'] as const
const WANTS = ['', 'x'] as const
const PATTERNS = ['a', 'b:', 'b:1'] as const
const matches = (pattern: string, key: string) => (pattern.endsWith(':') ? key.startsWith(pattern) : key === pattern)

type Shown = { info: boolean; start: number; want: string; text: string; earlier: boolean }
class Model {
  shown = new Map<string, Shown>()
  // 枠での並び（出た順。同じ鍵の差しかえでは動かない）。
  latest = new Map<string, number>()
  wins: { key: string; want: string; start: number; at: number }[] = []
  claims: string[] = []

  show(op: AwayOp, info: boolean, text: string) {
    const beaten = !info && this.wins.some((w) => w.key === op.key && w.start > op.start)
    if (beaten || op.start < (this.latest.get(op.key) ?? 0)) return
    this.latest.set(op.key, op.start)
    const earlier = !info && this.wins.some((w) => w.key === op.key && w.want === op.want && w.start < op.start && w.at > op.start)
    this.shown.set(op.key, { info, start: op.start, want: op.want, text, earlier })
  }
  win(op: AwayOp, at: number) {
    this.wins.push({ key: op.key, want: op.want, start: op.start, at })
    const now = this.shown.get(op.key)
    if (now === undefined) return
    if (now.start < op.start) this.shown.delete(op.key)
    else if (!now.info && now.start > op.start && now.want === op.want && at > now.start) now.earlier = true
  }
  remove(test: (key: string, s: Shown) => boolean) {
    for (const [key, s] of this.shown) if (test(key, s)) this.shown.delete(key)
  }
  frame() {
    return [...this.shown].filter(([key, s]) => s.info || !this.claims.some((p) => matches(p, key))).map(([key, s]) => [key, s.info, s.text, s.earlier])
  }
}

function play(seed: number) {
  const r = seeded(seed)
  // ログインが切れて同じ人が入り直すと、置き場は替わり、覚え（past）は続く（Q-1107）。前に頼んだ分も、いまの置き場に入る。
  const past = new NoticePast()
  let store = new NoticeStore(past)
  store.goLive()
  const first = store
  const model = new Model()
  const ops: AwayOp[] = []
  // 1 回の頼みの返事は、失敗か成功の 1 つだけ。
  const answered = new Set<AwayOp>()
  const log: string[] = []
  const unclaim: (() => void)[] = []
  let clock = 0
  let away = false
  for (let i = 0; i < 30; i++) {
    const op = ops.length > 0 ? r.pick(ops) : null
    const what = r.pick(['begin', 'begin', 'begin', 'keep', 'fail', 'fail', 'fail', 'done', 'tell', 'tell', 'close', 'drop', 'dropInfo', 'revise', 'claim', 'unclaim', 'relogin', 'expire'] as const)
    const name = `${what}${op === null ? '' : ` ${op.key}#${op.start}`}`
    log.push(name)
    if (what === 'begin' || what === 'keep') {
      const key = r.pick(KEYS)
      ops.push(store.begin(key, r.pick(WANTS), what === 'keep'))
      clock += 1
      model.remove((k, s) => k === key && (what === 'begin' || s.info))
      log[log.length - 1] = `${what} ${key}#${clock}`
    } else if (what === 'expire') {
      // ログインの画面になる。出ていた文は捨て、このあと届いた分をためる（Q-1110）。画面の場所も、全部なくなる。
      store.leave()
      away = true
      while (unclaim.length > 0) unclaim.pop()?.()
      model.claims = []
      model.shown.clear()
      log[log.length - 1] = '切れる'
    } else if (what === 'relogin') {
      // 切れてから入り直したなら、切れていた間に届いた分だけを引き取る。間に別の人が入っていたら捨てる。
      const returned = r.pick([true, true, false])
      if (!away) store.leave()
      store = new NoticeStore(past)
      store.goLive(returned)
      expect(first.live).toBe(store)
      if (!away || !returned) model.shown.clear()
      away = false
      model.claims = []
      unclaim.length = 0
      log[log.length - 1] = returned ? '入り直す' : '別の人のあとに入り直す'
    } else if (what === 'claim') {
      const pattern = r.pick(PATTERNS)
      unclaim.push(store.claim([pattern]))
      model.claims.push(pattern)
    } else if (what === 'unclaim') {
      unclaim.shift()?.()
      model.claims.shift()
    } else if (what === 'close') {
      const one = store.frame().notices[0]
      if (one !== undefined) {
        store.close(one.id)
        model.shown.delete(one.op.key)
      }
    } else if (what === 'drop' || what === 'dropInfo') {
      const pattern = r.pick(PATTERNS)
      store[what](pattern)
      model.remove((k, s) => matches(pattern, k) && (what === 'drop' || s.info))
    } else if (op === null || ((what === 'fail' || what === 'done') && answered.has(op))) {
      log.pop()
      continue
    } else if (what === 'fail') {
      answered.add(op)
      store.fail(op, { place: '', head: '', reason: `失敗${i}`, tail: '' })
      model.show(op, false, `失敗${i}`)
    } else if (what === 'tell') {
      store.tell(op, `知らせ${i}`)
      model.show(op, true, `知らせ${i}`)
    } else if (what === 'done') {
      answered.add(op)
      store.done(op)
      clock += 1
      model.win(op, clock)
    } else {
      store.revise(op, `直した${i}`)
      const now = model.shown.get(op.key)
      if (now !== undefined && !now.info && now.start === op.start) now.text = `直した${i}`
    }
    const where = `種 ${seed}：${log.join(' → ')}`
    const frame = store.frame().notices
    expect(frame.map((n) => [n.op.key, n.info, n.head + n.reason, n.earlierDone]), where).toEqual(model.frame())
    expect(store.failures(KEYS).map((n) => n.op.key), where).toEqual([...model.shown].filter(([, s]) => !s.info).map(([key]) => key))
    expect(new Set(frame.map((n) => n.op.key)).size, where).toBe(frame.length)
  }
}

describe('知らせの置き場に、出来事を混ぜた順で届ける', () => {
  it.each([0, 1, 2, 3, 4])('種 %i00 から 100 通り、毎回手本と同じ', (group) => {
    for (let seed = group * 100; seed < group * 100 + 100; seed++) play(seed)
  })
})

describe('古い結果・消し方', () => {
  const words = (reason: string) => ({ place: '', head: '', reason, tail: '' })
  const texts = (store: NoticeStore) => store.frame().notices.map((n) => n.head + n.reason)

  it('先に頼んだ分の知らせが遅れて届いても、あとの知らせを置きかえない', () => {
    const store = new NoticeStore()
    const [first, second] = [store.begin('k', '', false), store.begin('k', '', false)]
    store.tell(second, '新しい')
    store.tell(first, '古い')
    expect(texts(store)).toEqual(['新しい'])
  })

  it('閉じたあとに、それより古い知らせが遅れて届いても、出さない', () => {
    const store = new NoticeStore()
    const [first, second] = [store.begin('k', '', false), store.begin('k', '', false)]
    store.fail(second, words('失敗'))
    store.close(store.frame().notices[0]?.id ?? '')
    store.tell(first, '古い')
    expect(texts(store)).toEqual([])
  })

  it('drop：「:」で終わる物は、それで始まる鍵を全部消す。ほかは、ちょうど同じ鍵だけ', () => {
    const store = new NoticeStore()
    for (const key of ['react:8:1', 'react:8:2', 'react:80:1', 'leave:8', 'leave:80']) store.fail(store.begin(key, '', false), words(key))
    store.drop('react:8:')
    store.drop('leave:8')
    expect(texts(store)).toEqual(['react:80:1', 'leave:80'])
  })

  it('dropInfo：知らせだけを消し、失敗の文は残す', () => {
    const store = new NoticeStore()
    store.tell(store.begin('p:1', '', false), '保存しました。')
    store.fail(store.begin('p:2', '', false), words('失敗'))
    store.dropInfo('p:')
    expect(texts(store)).toEqual(['失敗'])
  })

  it('untell：その頼みで出した知らせだけを消す。頼み直したあとの知らせ・失敗の文・ほかの鍵は残す', () => {
    const store = new NoticeStore()
    const first = store.begin('k', '', false)
    store.tell(first, '古い')
    const second = store.begin('k', '', false)
    store.tell(second, '新しい')
    store.tell(store.begin('other', '', false), 'ほか')
    store.untell(first)
    expect(texts(store)).toEqual(['新しい', 'ほか'])
    store.untell(second)
    expect(texts(store)).toEqual(['ほか'])
    const failed = store.begin('k', '', false)
    store.fail(failed, words('失敗'))
    store.untell(failed)
    expect(texts(store)).toEqual(['ほか', '失敗'])
  })

  it('dropAbout：その物のことを言う知らせだけを消す（ちょうど同じ物だけ）', () => {
    const store = new NoticeStore()
    store.tell(store.begin('a', '', false), '2 番', 'invite:2')
    store.tell(store.begin('b', '', false), '20 番', 'invite:20')
    store.tell(store.begin('c', '', false), '物なし')
    store.dropAbout('invite:2')
    expect(texts(store)).toEqual(['20 番', '物なし'])
  })
})
