import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { UNREACHABLE_MESSAGE } from './lib/messages.ts'
import { closeButtons, failWith, inviteRow, noticeTexts, OWNER, open, REASON_A, REASON_B, rowWith, SETTINGS_HANDLERS, TOKEN } from './test/awayOps.tsx'
import { json, pending, returnToTab } from './test/helpers.tsx'
import { AFTER, BEFORE, humanScroll, frame, J, LATEST_URL, mainButton, makeJumpWorld, openAt, settleFor, setupJumpSuite, waitMainRow } from './test/jumpWorld.tsx'
import { connect, jiro, pushTo, setupMobileSuite } from './test/mobileWorld.tsx'
import { addMeetings, convSelect, expectStatus, makeSearchWorld, openSearch, RANDOM, S, SEARCH_URL, searchButton, searchPath, setupSearchSuite, timeout503, waitCards, wordsBox } from './test/searchWorld.tsx'

// 読む操作・コピー・端末の覚えの失敗も、画面の中に足さず、上の枠だけに出す（L-203 の K24・？7・？8。表⑭の行ごとに 6 マス）。
// 書く操作の行は framePlace.matrix.test.tsx。

// 1 つの行。送る物がある行は hold で返事を待たせ、押した時に消えるのを見る。すぐ決まる行（通知）は、待てないので null。
type Spot = {
  text: (reason: string) => string
  // 失敗させる（reason は、サーバーの理由がある行だけが使う）。
  fail: () => Promise<void>
  // もう一度押す所（失敗のあとも、ここにある）。
  again: () => HTMLElement
  hold: () => { ng: () => Promise<void>; ok: () => Promise<void> } | null
  ng: () => void
  ok: () => void
  // 成功したあとに、待つこと。
  settled: () => Promise<unknown>
  leave: () => Promise<void>
  // 別の会話へ移ると消える（どの文のことか、文から分からないため）。
  gone?: boolean
  other: () => void
}

const frames = (expected: string[]) => waitFor(() => expect(noticeTexts()).toEqual(expected))
// 読み込めなかった画面の理由（K24 の対象外）は数えない。
const inScreen = () => [...document.querySelectorAll('.failure-list, .field-error, .alert-box, [role="alert"]')].filter((el) => el.closest('.away-notices') === null && !['', UNREACHABLE_MESSAGE].includes((el.textContent ?? '').trim()))

function rows(name: string, make: () => Promise<Spot>) {
  const failed = async () => {
    const r = await make()
    await r.fail()
    await frames([r.text(REASON_A)])
    return r
  }
  const press = (r: Spot) => userEvent.click(r.again())
  describe(`表⑭：${name}`, () => {
    it('[出る所] 上の枠だけに出て、画面の中に文を足さない', async () => {
      await failed()
      expect(inScreen()).toEqual([])
    })
    it('[閉じる] 枠から消え、フォーカスはどこにもない所へ落ちない。押す所は残る', async () => {
      const r = await failed()
      await userEvent.click(closeButtons()[0] as HTMLElement)
      await frames([])
      expect(document.activeElement).not.toBe(document.body)
      expect(r.again()).toBeInTheDocument()
    })
    it('[頼み直し] 押した時に前の文が消え、次の失敗が 1 つだけ出る', async () => {
      const r = await failed()
      const held = r.hold()
      if (held === null) {
        r.ng()
        await press(r)
      } else {
        await press(r)
        await frames([])
        await held.ng()
      }
      await frames([r.text(REASON_B)])
      expect(inScreen()).toEqual([])
    })
    it('[成功] 頼み直しができたら、文は残らない', async () => {
      const r = await failed()
      r.ok()
      await press(r)
      await r.settled()
      await frames([])
      expect(inScreen()).toEqual([])
    })
    it('[離れる] ほかの画面へ移った時', async () => {
      const r = await failed()
      await r.leave()
      await settleFor(40)
      await frames(r.gone === true ? [] : [r.text(REASON_A)])
    })
    it('[人が替わる] 別の人の画面には出さない', async () => {
      const r = await failed()
      r.other()
      await returnToTab()
      await frames([])
      // 新しい人の画面が出るまで待つ（作り直しの途中で終えると、フォーカスの見張りが迷子と数える）。
      await settleFor(200)
    })
  })
}

type Fakes = { when: (pattern: RegExp, handler: ReturnType<typeof pending>['handler'], times?: number) => void }
const asJiro = (w: Fakes) => () => w.when(/^GET \/api\/me$/, () => json(200, { user: jiro }))
// 1 回だけ断る・1 回だけ返事を待たせる。
const refuseOnce = (w: Fakes, url: RegExp, reason: string) => w.when(url, () => failWith(reason), 1)
function holdOnce(w: Fakes, url: RegExp) {
  const p = pending()
  w.when(url, p.handler, 1)
  return { ng: () => act(async () => { p.resolve(failWith(REASON_B)) }), ok: async () => {} }
}

describe('会話の列の読み足し', () => {
  setupJumpSuite()
  const make = (path: string, url: RegExp, button: string, head: string, settled: () => Promise<unknown>, again = J.RETRY) => async (): Promise<Spot> => {
    const w = makeJumpWorld({ count: 300 })
    await openAt(path)
    await waitMainRow(path.includes('at=') ? 150 : 300)
    return {
      text: (r) => `#general の${head}${r}`,
      fail: async () => {
        refuseOnce(w, url, REASON_A)
        await userEvent.click(mainButton(button))
      },
      again: () => mainButton(again),
      hold: () => holdOnce(w, url),
      ng: () => refuseOnce(w, url, REASON_B),
      ok: () => {},
      settled,
      leave: () => pushTo('/me'),
      other: asJiro(w),
    }
  }
  rows('古い分', make('/w/3/c/7', BEFORE, J.OLDER, '古いメッセージを読み込めませんでした。', () => waitMainRow(210)))
  rows('新しい分', make('/w/3/c/7?at=150', AFTER, J.NEWER, '新しいメッセージを読み込めませんでした。', () => waitMainRow(200)))
  rows('最新へ', make('/w/3/c/7?at=150', LATEST_URL, J.LATEST, '最新のメッセージを読み込めませんでした。', () => waitMainRow(300), J.LATEST))

  it('古い分をスクロールで読んで失敗しても、同じ文が 1 つだけ出て、スクロールでは読み直さない', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7')
    await waitMainRow(300)
    refuseOnce(w, BEFORE, REASON_A)
    humanScroll(frame(), 4500)
    await frames([`#general の古いメッセージを読み込めませんでした。${REASON_A}`])
    const n = w.count(BEFORE)
    humanScroll(frame(), 4490)
    await settleFor(60)
    expect(w.count(BEFORE)).toBe(n)
    expect(noticeTexts()).toHaveLength(1)
  })

  it('新しい分の失敗のあと「最新のメッセージへ」ができたら、当てはまらなくなった文は消える', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    refuseOnce(w, AFTER, REASON_A)
    await userEvent.click(mainButton(J.NEWER))
    await frames([`#general の新しいメッセージを読み込めませんでした。${REASON_A}`])
    await userEvent.click(mainButton(J.LATEST))
    await waitMainRow(300)
    await frames([])
  })
})

describe('検索', () => {
  setupSearchSuite()
  const make = async (): Promise<Spot> => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    refuseOnce(w, SEARCH_URL, REASON_A)
    return {
      text: (r) => `「会議」を検索できませんでした。${r}`,
      fail: async () => {
        await openSearch(searchPath({ q: '会議' }))
        await expectStatus('検索できませんでした')
      },
      again: () => screen.getByRole('button', { name: S.RETRY }),
      hold: () => holdOnce(w, SEARCH_URL),
      ng: () => refuseOnce(w, SEARCH_URL, REASON_B),
      ok: () => {},
      settled: () => waitCards(2),
      leave: () => pushTo('/me'),
      other: asJiro(w),
    }
  }
  rows('検索', make)
  rows('検索「さらに 20 件」', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 25)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    return {
      text: (r) => `「会議」の続きを読み込めませんでした。${r}`,
      fail: async () => {
        refuseOnce(w, SEARCH_URL, REASON_A)
        await userEvent.click(screen.getByRole('button', { name: S.MORE }))
      },
      again: () => screen.getByRole('button', { name: S.RETRY }),
      hold: () => holdOnce(w, SEARCH_URL),
      ng: () => refuseOnce(w, SEARCH_URL, REASON_B),
      ok: () => {},
      settled: () => waitCards(25),
      leave: () => pushTo('/me'),
      other: asJiro(w),
    }
  })

  it('「閉じる」を押しても、状態の行の短い文は残る（？8）', async () => {
    const r = await make()
    await r.fail()
    await frames([r.text(REASON_A)])
    await userEvent.click(closeButtons()[0] as HTMLElement)
    await frames([])
    await expectStatus('検索できませんでした')
  })

  it('時間切れ：理由は枠。「もう一度試す」は出さず、状態の行は短い文', async () => {
    const w = makeSearchWorld()
    w.when(SEARCH_URL, timeout503)
    await openSearch(searchPath({ q: '会議' }))
    await frames([`「会議」を検索できませんでした。${S.TIMEOUT}`])
    await expectStatus('検索できませんでした')
    expect(screen.queryByRole('button', { name: S.RETRY })).toBeNull()
  })

  it('別の言葉で探したら、前の言葉の失敗は消える', async () => {
    const r = await make()
    await r.fail()
    await userEvent.clear(wordsBox())
    await userEvent.type(wordsBox(), '資料')
    await frames([r.text(REASON_A)])
    await userEvent.click(searchButton())
    await frames([])
  })

  it('長い言葉は、初めの 30 文字までを文に入れる', async () => {
    const w = makeSearchWorld()
    refuseOnce(w, SEARCH_URL, REASON_A)
    await openSearch(searchPath({ q: '😀'.repeat(31) }))
    await frames([`「${'😀'.repeat(30)}…」を検索できませんでした。${REASON_A}`])
  })

  it('絞り込みの会話で探せない断りは枠に出て、会話を選び直したら消える（0.5 秒より後）', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    w.when(SEARCH_URL, () => json(404, { code: 'not_found', message: '見つかりません' }), 1)
    await openSearch(searchPath({ q: '会議', conversation: RANDOM }))
    await frames([`「会議」を検索できませんでした。この会話では探せません。削除されたか、読めなくなった可能性があります。`])
    await expectStatus('検索できませんでした')
    expect(convSelect()).toHaveAttribute('aria-invalid', 'true')
    expect(inScreen()).toEqual([])
    await settleFor(520)
    await userEvent.selectOptions(convSelect(), '')
    await frames([])
    expect(convSelect()).not.toHaveAttribute('aria-invalid')
  })
})

describe('コピーと、端末の覚え', () => {
  setupMobileSuite()
  // 返事を待たせられる、偽物のクリップボード。
  function clipboard() {
    const now = { write: () => Promise.reject(new Error('x')) as Promise<void> }
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => now.write() }, configurable: true })
    return {
      ng: () => void (now.write = () => Promise.reject(new Error('x'))),
      ok: () => void (now.write = () => Promise.resolve()),
      hold: () => {
        let reject = (_e: Error) => {}
        now.write = () => new Promise<void>((_, no) => { reject = no })
        return { ng: () => act(async () => { reject(new Error('x')) }), ok: async () => {} }
      },
    }
  }
  const second = { ...inviteRow, id: 2, token: TOKEN.slice(0, -4) + 'zzz9' }

  rows('招待リンクのコピー', async () => {
    const s = open('/w/3/settings', { world: OWNER, handlers: { ...SETTINGS_HANDLERS(), 'GET /api/workspaces/3/invites': () => json(200, { invites: [inviteRow, second] }) } })
    const clip = clipboard()
    const again = () => screen.getAllByRole('button', { name: 'コピー' })[1] as HTMLElement
    await screen.findAllByRole('button', { name: 'コピー' })
    // 2 つ目のリンクだと、文から分かる（残15）。
    return {
      text: () => '『開発チーム』の招待リンク（…zzz9）をコピーできませんでした。リンクを選んで、コピーしてください。',
      fail: async () => { clip.ng(); await userEvent.click(again()) },
      again, hold: clip.hold, ng: clip.ng, ok: clip.ok,
      settled: () => screen.findByText('コピーしました'),
      leave: () => pushTo('/me'),
      other: () => s.on('GET /api/me', () => json(200, { user: jiro })),
    }
  })

  rows('本文をコピー', async () => {
    const s = open('/w/3/c/8')
    await connect()
    const clip = clipboard()
    const row = await rowWith('自分の本文')
    await s.user.hover(row)
    const again = () => within(row).getByRole('button', { name: '本文をコピー' })
    return {
      text: () => '本文をコピーできませんでした。本文の文字を選んで、コピーしてください。',
      fail: async () => { clip.ng(); await userEvent.click(again()) },
      again, hold: clip.hold, ng: clip.ng, ok: clip.ok,
      settled: () => screen.findByText('本文をコピーしました。'),
      leave: () => pushTo('/w/3/c/7'),
      gone: true,
      other: () => s.on('GET /api/me', () => json(200, { user: jiro })),
    }
  })

  rows('通知を覚えられない', async () => {
    vi.stubGlobal('Notification', Object.assign(class {}, { permission: 'granted', requestPermission: async () => 'granted' }))
    const s = open('/me')
    const original = Storage.prototype.setItem
    const ng = () =>
      void vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
        if (key.startsWith('raisechat.notify')) throw new DOMException('x', 'QuotaExceededError')
        return original.call(this, key, value)
      })
    const again = () => screen.getByRole('button', { name: '通知をオンにする' })
    await screen.findByRole('button', { name: '通知をオンにする' })
    return {
      text: () => 'ブラウザの通知の設定を覚えられませんでした。ブラウザの設定で、このサイトのデータの保存を許可してください。',
      fail: async () => { ng(); await userEvent.click(again()) },
      again, hold: () => null, ng, ok: () => void vi.restoreAllMocks(),
      settled: () => screen.findByRole('button', { name: '通知をオフにする' }),
      leave: () => pushTo('/w/3/c/8'),
      other: () => s.on('GET /api/me', () => json(200, { user: jiro })),
    }
  })
})
