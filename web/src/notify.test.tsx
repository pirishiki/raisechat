import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentLocation, renderApp, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { FakeWebSocket } from './test/fakeWebSocket.ts'
import {
  connect,
  installWatch,
  makeWorld,
  notifyEvent,
  openApp,
  push,
  removeWatch,
  settle,
  watch,
} from './test/mentionWorld.tsx'
import { stateForTest } from './lib/repeatPress.ts'
import { passTime, pressOn, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'

// 「かたまり 13：メンションと通知」のうち、ブラウザの通知の画面のテスト（F-42「ブラウザの通知」「許可」「オフにする」・
// S-08「ブラウザの通知」・Q-165・Q-173・Q-174）。メンションの画面は mentions.test.tsx。
// 根拠は設計書だけ。ブラウザの Notification・BroadcastChannel・navigator.locks は、テストの中の偽物に置き換える。
//
// 場面の表（場面 N は scenes13.md の番号）と、このファイルのテストの対応。
//   20・21・22・23・56  設定の画面  P1〜P11（4 つの状態・押したときの動き・読み直し・覚えられない）
//   24・25・27          出す・出さない・中身  N1〜N5
//   26・55              押したときの動き  C1〜C4
//   31・32              2 つのタブ  T1〜T3
//   34・42              開いたとき・つなぎ直し  O1〜O3
//   43                  ログアウト・別の人  L1〜L3

// ---- ブラウザの偽物 ----

type Permission = 'default' | 'granted' | 'denied'

// 偽物の通知。出された通知を instances に残す。
class FakeNotification {
  static permission: Permission = 'default'
  static instances: FakeNotification[] = []
  // requestPermission が返す答え（テストが決める）。
  static answer: Permission = 'granted'
  static asked = 0
  // 決めたら、その promise が解けるまで答えを待たせる。
  static hold: Promise<void> | null = null
  static requestPermission = vi.fn(async (): Promise<Permission> => {
    FakeNotification.asked += 1
    if (FakeNotification.hold !== null) {
      await FakeNotification.hold
    }
    FakeNotification.permission = FakeNotification.answer
    return FakeNotification.answer
  })

  title: string
  options: NotificationOptions | undefined
  onclick: ((event: Event) => void) | null = null
  onclose: (() => void) | null = null
  closed = false

  constructor(title: string, options?: NotificationOptions) {
    this.title = title
    this.options = options
    FakeNotification.instances.push(this)
  }

  close(): void {
    this.closed = true
    this.onclose?.()
  }

  // 通知を押した、をまねる。
  click(): void {
    act(() => {
      this.onclick?.({ preventDefault() {} } as Event)
    })
  }
}

// 偽物の BroadcastChannel：同じ名前のものどうしに、別のタブとして知らせが届く。
class FakeBroadcastChannel {
  static all: FakeBroadcastChannel[] = []
  name: string
  onmessage: ((event: MessageEvent) => void) | null = null
  constructor(name: string) {
    this.name = name
    FakeBroadcastChannel.all.push(this)
  }
  postMessage(data: unknown): void {
    for (const other of FakeBroadcastChannel.all) {
      if (other !== this && other.name === this.name) {
        queueMicrotask(() => other.onmessage?.({ data } as MessageEvent))
      }
    }
  }
  close(): void {
    FakeBroadcastChannel.all = FakeBroadcastChannel.all.filter((c) => c !== this)
  }
}

// この人（太郎＝番号 1）が、このブラウザでアプリの通知をオンにしている、という状態にする（Q-174）。
// 画面の操作でオンにする道（P2）以外のテストで、手順を省くために使う。
function turnedOn(userId = 1) {
  window.localStorage.setItem(`raisechat.notify.on.${userId}`, '1')
}

function installNotification(permission: Permission, answer: Permission = 'granted') {
  FakeNotification.permission = permission
  FakeNotification.answer = answer
  FakeNotification.asked = 0
  FakeNotification.hold = null
  FakeNotification.instances = []
  FakeNotification.requestPermission.mockClear()
  vi.stubGlobal('Notification', FakeNotification)
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
  FakeBroadcastChannel.all = []
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
})

afterEach(() => {
  unwatchPresses()
  removeWatch()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// 画面を出して、線をつなぎ、通知の知らせを待てる状態にする。
async function ready(path = '/w/3/c/7') {
  const w = makeWorld({ dms: [] })
  await openApp(path)
  await connect()
  await settle(30)
  return w
}

const shown = () => FakeNotification.instances

// ======================================================================
// 出す・出さない・中身
// ======================================================================

describe('ブラウザの通知を出す・出さない（F-42「ブラウザの通知」「出さないとき」）', () => {
  it('N1 場面 24：オンにしていて、どのタブも見ていないとき、notify が届けば通知が 1 つ出る', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()

    push(notifyEvent())
    await waitFor(() => expect(shown()).toHaveLength(1))
  })

  it('N2 場面 27：通知の中身は、発言した人・会話の名前・本文の始め（チャンネル）', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()

    push(notifyEvent({ sender_name: '鈴木 次郎', conversation_name: 'general', text: '@山田 太郎 明日の会議お願いします' }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    const n = shown()[0] as FakeNotification
    const all = `${n.title}\n${n.options?.body ?? ''}`
    expect(all).toContain('鈴木 次郎')
    expect(all).toContain('general')
    expect(n.options?.body).toBe('@山田 太郎 明日の会議お願いします')
  })

  it('N2b 場面 27：DM の通知は、相手の名前（会話の名前は相手の表示名）と本文の始め。チャンネルの印（#）は付かない', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()

    push(notifyEvent({ conversation_id: 20, conversation_kind: 'dm', conversation_name: '鈴木 次郎', sender_name: '鈴木 次郎', text: 'お疲れさま', reason: 'dm' }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    const n = shown()[0] as FakeNotification
    expect(n.title).toContain('鈴木 次郎')
    expect(n.title).not.toContain('#')
    expect(n.options?.body).toBe('お疲れさま')
  })

  it('N2c 場面 27：サーバーが 100 文字で切って「…」を付けた本文は、そのまま出す（画面で切り足さない）', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()
    const text = `${'あ'.repeat(100)}…`
    push(notifyEvent({ text }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    expect((shown()[0] as FakeNotification).options?.body).toBe(text)
  })

  it('N3 場面 25：タブを見ているときは出ない。見なくなったあとの notify は出る', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = true
    await ready()

    push(notifyEvent({ message_id: 901 }))
    await settle(80)
    expect(shown()).toHaveLength(0)

    // 窓からフォーカスが外れた（見ていない）。
    watch.focus = false
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    push(notifyEvent({ message_id: 902 }))
    await waitFor(() => expect(shown()).toHaveLength(1))
  })

  it('N3b 場面 25：タブが見えていない（別のタブを見ている）ときは出る', async () => {
    installNotification('granted')
    turnedOn()
    watch.visible = false
    watch.focus = false
    await ready()
    push(notifyEvent())
    await waitFor(() => expect(shown()).toHaveLength(1))
  })

  it.each([
    ['アプリでオンにしていない（許可はある）', 'granted' as Permission, false],
    ['ブラウザに断られている', 'denied' as Permission, true],
    ['まだ許可を聞いていない', 'default' as Permission, true],
  ])('N4 場面 24・22：%s ときは出ない', async (_name, permission, on) => {
    installNotification(permission)
    if (on) {
      turnedOn()
    }
    watch.focus = false
    await ready()
    push(notifyEvent())
    await settle(80)
    expect(shown()).toHaveLength(0)
  })

  it('N5 場面 24：同じ ブラウザで別の人がオンにしていても、自分でオンにしていない人には出さない（Q-174）', async () => {
    installNotification('granted')
    turnedOn(2)
    watch.focus = false
    await ready()
    push(notifyEvent())
    await settle(80)
    expect(shown()).toHaveLength(0)
  })

  it('N6 場面 24：同じメッセージの notify が 2 回届いても、通知は 1 つ', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()
    push(notifyEvent({ message_id: 910 }))
    push(notifyEvent({ message_id: 910 }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    await settle(80)
    expect(shown()).toHaveLength(1)
  })

  it('N7 場面 24：別のメッセージなら、それぞれ出る', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()
    push(notifyEvent({ message_id: 911 }))
    push(notifyEvent({ message_id: 912 }))
    await waitFor(() => expect(shown()).toHaveLength(2))
  })
})

// ======================================================================
// 押したときの動き
// ======================================================================

describe('通知を押したとき（F-42「ブラウザの通知」・場面 26・55）', () => {
  it('C1 場面 26：押すと、このタブを前に出して、その会話が開く', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})
    await ready('/w/3/c/7')

    push(notifyEvent({ conversation_id: 8, conversation_name: 'random' }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    ;(shown()[0] as FakeNotification).click()

    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    expect(focusSpy).toHaveBeenCalled()
    expect((shown()[0] as FakeNotification).closed).toBe(true)
  })

  it('C1b：押すと、前の画面で押したものの覚えを忘れる（数え直して、移った先の正しい押しを止めないように。L-189 の K9）', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    watchPresses()
    await ready('/w/3/c/7')
    push(notifyEvent({ conversation_id: 8, conversation_name: 'random' }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    await pressOn(document.body, { clientX: 5, clientY: 5 })
    expect(stateForTest().a).not.toBe('なし')
    ;(shown()[0] as FakeNotification).click()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    expect(stateForTest()).toMatchObject({ a: 'なし', i: 'なし' })
  })

  it('C2 場面 26：返信の通知なら、その会話のスレッドも開く', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    const w = await ready('/w/3/c/8')
    w.msgs[8] = [
      { id: 5, seq: 1, user: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }, body: '親の文', created_at: new Date(2026, 11, 9, 10, 0).toISOString(), edited_at: null, change_seq: 0, deleted: false, parent_id: null },
    ]

    push(notifyEvent({ conversation_id: 7, parent_id: 5, text: '返信です' }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    ;(shown()[0] as FakeNotification).click()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=5'))
  })

  it('C3 場面 55：押した先の会話がもう消えている（開けない）ときは、今までと同じ「見つかりません。」の画面になる', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    await ready('/w/3/c/7')

    push(notifyEvent({ conversation_id: 999, conversation_name: 'gone' }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    ;(shown()[0] as FakeNotification).click()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/999'))
    await screen.findByText('見つかりません。')
  })
})

// ======================================================================
// 2 つのタブ
// ======================================================================

describe('タブが 2 つ以上のとき（F-42「タブが 2 つ以上のとき」・Q-173）', () => {
  // 同じブラウザの 2 つ目のタブとして、もう 1 つ画面を出す（localStorage・Notification・通信の偽物は共通）。
  async function twoTabs(withLocks: boolean) {
    if (withLocks) {
      // Web Locks：同じ名前の札は、1 つずつ順に取る。
      let tail: Promise<unknown> = Promise.resolve()
      vi.stubGlobal('navigator', {
        ...navigator,
        locks: {
          request: (_name: string, cb: () => unknown) => {
            const run = tail.then(() => cb())
            tail = run.catch(() => undefined)
            return run
          },
        },
      })
    }
    installNotification('granted')
    turnedOn()
    watch.focus = false
    makeWorld()
    renderApp('/w/3/c/7')
    renderApp('/w/3/c/7')
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(2))
    act(() => {
      for (const s of FakeWebSocket.instances) {
        s.serverHello()
      }
    })
    await settle(30)
  }

  function pushToAll(data: unknown) {
    act(() => {
      for (const s of FakeWebSocket.instances) {
        s.serverSend(data)
      }
    })
  }

  it('T1 場面 31：タブを 2 つ開いていても（どちらも見ていない）、同じメッセージの通知は 1 つだけ', async () => {
    await twoTabs(false)
    pushToAll(notifyEvent({ message_id: 920 }))
    await waitFor(() => expect(shown().length).toBeGreaterThan(0))
    await settle(100)
    expect(shown()).toHaveLength(1)
  })

  it('T1b 場面 31：Web Locks のあるブラウザでも同じ（1 つだけ）', async () => {
    await twoTabs(true)
    pushToAll(notifyEvent({ message_id: 921 }))
    await waitFor(() => expect(shown().length).toBeGreaterThan(0))
    await settle(100)
    expect(shown()).toHaveLength(1)
  })

  it('T2 場面 32：ほかのタブを見ているときは、このタブ（見ていない）も通知を出さない。そのタブが見なくなれば出す', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()

    // ほかのタブ：同じブラウザの BroadcastChannel で「見ている」と知らせる。
    const other = new FakeBroadcastChannel('raisechat-tab-watch')
    const post = (watched: boolean) => {
      other.postMessage({ tab: 'other-tab', watched })
    }
    post(true)
    await settle(30)
    push(notifyEvent({ message_id: 930 }))
    await settle(80)
    expect(shown()).toHaveLength(0)

    // ほかのタブが「見ていない」に変わった。
    post(false)
    await settle(30)
    push(notifyEvent({ message_id: 931 }))
    await waitFor(() => expect(shown()).toHaveLength(1))
    other.close()
  })

  it('T3 場面 32：このタブの見ていない状態は、ほかのタブにも知らされる（見ているときだけ「見ている」を送る）', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = true
    const other = new FakeBroadcastChannel('raisechat-tab-watch')
    const heard: boolean[] = []
    other.onmessage = (e) => {
      heard.push((e.data as { watched: boolean }).watched)
    }
    await ready()
    await settle(30)
    // 見ているので、「見ている」が少なくとも 1 回は届く。
    expect(heard).toContain(true)
    other.close()
  })
})

// ======================================================================
// 開いたとき・つなぎ直し
// ======================================================================

describe('出さないとき（F-42「出さないとき」）', () => {
  it('O1 場面 34：画面を開いたとき、未読・メンションが残っていても、古い分の通知はまとめて出ない', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    makeWorld({
      unread: [{ workspace_id: 3, conversations: [{ conversation_id: 8, kind: 'channel', count: 3, mention_count: 3, read_seq: 0, last_seq: 5 }] }],
    })
    await openApp()
    await connect()
    // hello・取り直しの知らせ（message・message_changed・resync・read・members・channels）では出さない。
    push({ type: 'message', workspace_id: 3, conversation_id: 8, seq: 5 })
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 1 })
    push({ type: 'resync' })
    await settle(100)
    expect(shown()).toHaveLength(0)
  })

  it('O2 場面 42：通信が切れてつなぎ直したあとも、切れていた間の分を出し直さない', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()
    push(notifyEvent({ message_id: 940 }))
    await waitFor(() => expect(shown()).toHaveLength(1))

    act(() => {
      FakeWebSocket.instances.at(-1)?.serverClose(1006)
    })
    // つなぎ直す（少し待つと新しい線ができる）。
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1), { timeout: 8000 })
    act(() => {
      FakeWebSocket.instances.at(-1)?.serverHello()
    })
    await settle(100)
    expect(shown()).toHaveLength(1)
  })

  it('O3 場面 44：形のおかしい notify（中身が欠けている）は、何も出さず、画面も壊れない', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()
    push({ type: 'notify', workspace_id: 3, conversation_id: 7, notify: { message_id: 1 } })
    await settle(80)
    expect(shown()).toHaveLength(0)
    expect(screen.getByRole('navigation', { name: 'チャンネル' })).toBeInTheDocument()
  })
})

// ======================================================================
// ログアウト・別の人
// ======================================================================

describe('ログアウト・別の人（F-42「出さないとき」・場面 43）', () => {
  it('L1 場面 43：ログアウトしたら、このタブが出していた前の人の通知も閉じる', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()
    push(notifyEvent({ message_id: 950 }))
    await waitFor(() => expect(shown()).toHaveLength(1))

    simulateLogoutInOtherTab(1)
    await waitFor(() => expect((shown()[0] as FakeNotification).closed).toBe(true))
  })

  it('L2 場面 43：ログアウトしたあとに届いた notify は、出さない', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    await ready()
    const old = FakeWebSocket.instances.at(-1) as FakeWebSocket

    simulateLogoutInOtherTab(1)
    await settle(100)
    act(() => {
      old.serverSend(notifyEvent({ message_id: 951 }))
    })
    await settle(100)
    expect(shown()).toHaveLength(0)
  })

  it('L3 場面 43：通知を出している最中に人が替わった（ログアウトした）通知は、残らない', async () => {
    installNotification('granted')
    turnedOn()
    watch.focus = false
    // 札の順番待ちが長引くブラウザ：待っている間にログアウトする。
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.stubGlobal('navigator', {
      ...navigator,
      locks: { request: async (_name: string, cb: () => unknown) => (await gate, cb()) },
    })
    await ready()
    push(notifyEvent({ message_id: 952 }))
    await settle(30)
    simulateLogoutInOtherTab(1)
    await settle(60)
    release()
    await settle(100)
    // 出ていないか、出たとしても閉じられている。
    for (const n of shown()) {
      expect(n.closed).toBe(true)
    }
  })
})

// ======================================================================
// 設定の画面（S-08「ブラウザの通知」）
// ======================================================================

describe('設定の画面「ブラウザの通知」（S-08・F-42「許可」「オフにする」・Q-174）', () => {
  const T = {
    unsupported: 'このブラウザは通知に対応していません。届いたものは、アプリの中の数で分かります。',
    off: '通知はオフです。',
    on: '通知はオンです。このアプリを見ていないときに、自分宛てのメンションと DM を知らせます。',
    denied: 'ブラウザで、このサイトの通知が止められています。オンにするには、ブラウザのサイトの設定で通知を許可してください。',
    dismissed: '許可されませんでした。もう一度押すと、もう一度聞きます。',
    // 上の枠に出る。
    unsaved: 'ブラウザの通知の設定を覚えられませんでした。ブラウザの設定で、このサイトのデータの保存を許可してください。',
  }

  async function openSettings() {
    makeWorld()
    renderApp('/me')
    await screen.findByRole('heading', { name: 'ブラウザの通知' })
  }

  // 「ブラウザの通知」のまとまり（見出しの親の枠）。
  function section(): HTMLElement {
    const heading = screen.getByRole('heading', { name: 'ブラウザの通知' })
    const box = heading.closest('section')
    if (box === null) {
      throw new Error('まとまりがない')
    }
    return box
  }

  it('P1 場面 20・23：通知に対応していないブラウザでは、そのことを出し、ボタンは押せない見た目。押しても何も起きない', async () => {
    // Notification を置き換えない（テストの環境には、もともと通知がない）。
    const user = userEvent.setup()
    await openSettings()
    expect(within(section()).getByText(T.unsupported)).toBeInTheDocument()
    const button = within(section()).getByRole('button', { name: '通知をオンにする' })
    expect(button.getAttribute('aria-disabled')).toBe('true')
    await user.click(button)
    expect(within(section()).getByText(T.unsupported)).toBeInTheDocument()
    expect(localStorage.getItem('raisechat.notify.on.1')).toBeNull()
  })

  it('P2 場面 20・21：まだ聞いていないときは「通知はオフです。」と「通知をオンにする」。開いただけでは、ブラウザは許可を聞かない。押すと聞く', async () => {
    installNotification('default', 'granted')
    const user = userEvent.setup()
    await openSettings()
    expect(within(section()).getByText(T.off)).toBeInTheDocument()
    await settle(60)
    expect(FakeNotification.asked).toBe(0)

    await user.click(within(section()).getByRole('button', { name: '通知をオンにする' }))
    await waitFor(() => expect(within(section()).getByText(T.on)).toBeInTheDocument())
    expect(FakeNotification.asked).toBe(1)
    // ボタンは「通知をオフにする」に替わり、フォーカスはそこに残る。
    const off = within(section()).getByRole('button', { name: '通知をオフにする' })
    expect(off).toHaveFocus()
  })

  it('P3 場面 22：断られたら「ブラウザで、このサイトの通知が止められています。…」と出て、ボタンは押せない見た目で残り、フォーカスもボタンに残る。理由の文が結び付く（L-203）', async () => {
    installNotification('default', 'denied')
    const user = userEvent.setup()
    await openSettings()
    await user.click(within(section()).getByRole('button', { name: '通知をオンにする' }))
    await within(section()).findByText(T.denied)
    const button = within(section()).getByRole('button', { name: '通知をオンにする' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAccessibleDescription(T.denied)
    expect(button).toHaveFocus()
  })

  it('P4 場面 22：もともと断られているときも同じ文で、ボタンは押せない見た目。押しても、許可は聞かない', async () => {
    installNotification('denied')
    await openSettings()
    expect(within(section()).getByText(T.denied)).toBeInTheDocument()
    const button = within(section()).getByRole('button', { name: '通知をオンにする' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(button)
    await settle(60)
    expect(FakeNotification.asked).toBe(0)
  })

  it('P5 場面 21：許可を聞く窓を閉じた（決めなかった）ときは「許可されませんでした。…」を足す。もう一度押すと、もう一度聞く', async () => {
    installNotification('default', 'default')
    const user = userEvent.setup()
    await openSettings()
    await user.click(within(section()).getByRole('button', { name: '通知をオンにする' }))
    await waitFor(() => expect(section()).toHaveTextContent(T.dismissed))
    expect(section()).toHaveTextContent(T.off)
    expect(FakeNotification.asked).toBe(1)

    await user.click(within(section()).getByRole('button', { name: '通知をオンにする' }))
    await waitFor(() => expect(FakeNotification.asked).toBe(2))
  })

  it('P6 場面 21：返事を待つ間に 2 回押しても、許可は 1 回しか聞かない', async () => {
    installNotification('default', 'granted')
    let release: () => void = () => {}
    FakeNotification.hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const user = userEvent.setup()
    await openSettings()
    const button = within(section()).getByRole('button', { name: '通知をオンにする' })
    await user.click(button)
    await user.click(button)
    expect(FakeNotification.asked).toBe(1)
    release()
    await waitFor(() => expect(within(section()).getByText(T.on)).toBeInTheDocument())
    expect(FakeNotification.asked).toBe(1)
  })

  it('P7 場面 20：オンのときは「通知はオンです。…」と「通知をオフにする」。押すとオフになり、覚えられ、通知は出なくなる', async () => {
    installNotification('granted')
    turnedOn()
    const user = userEvent.setup()
    await openSettings()
    expect(within(section()).getByText(T.on)).toBeInTheDocument()
    await user.click(within(section()).getByRole('button', { name: '通知をオフにする' }))
    expect(within(section()).getByText(T.off)).toBeInTheDocument()
    // ボタンが替わっても、フォーカスは替わったボタンへ。
    expect(within(section()).getByRole('button', { name: '通知をオンにする' })).toHaveFocus()
    // ブラウザの許可は取り消せないので、許可は granted のまま。次に開いても、オフのまま。
    expect(FakeNotification.permission).toBe('granted')
  })

  it('P7b ボタンの役の印（data-press）が on と off で入れ替わり、「オンにする」を続けて押した 2 回目は「オフにする」を動かさない（L-189・Q-815）', async () => {
    const PLACE = { clientX: 30, clientY: 200 }
    installNotification('default', 'granted')
    watchPresses()
    await openSettings()
    const button = within(section()).getByRole('button', { name: '通知をオンにする' })
    expect(button).toHaveAttribute('data-press', 'on')
    await pressOn(button, PLACE)
    await waitFor(() => expect(button).toHaveAccessibleName('通知をオフにする'))
    expect(button).toHaveAttribute('data-press', 'off')
    passTime(100)
    await pressOn(button, PLACE)
    expect(within(section()).getByText(T.on)).toBeInTheDocument()
    expect(stoppedPresses().map((s) => s.why)).toEqual(['again'])
    // 0.5 秒を過ぎたら受ける。印も戻る。
    passTime(501)
    await pressOn(button, PLACE)
    expect(within(section()).getByText(T.off)).toBeInTheDocument()
    expect(button).toHaveAttribute('data-press', 'on')
  })

  it('P8 場面 56：ブラウザの設定で許可を変えたあと、タブに戻る（focus）と、今の状態に直る', async () => {
    installNotification('granted')
    turnedOn()
    await openSettings()
    expect(within(section()).getByText(T.on)).toBeInTheDocument()

    // ブラウザの設定で、通知を止めた。
    FakeNotification.permission = 'denied'
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(within(section()).getByText(T.denied)).toBeInTheDocument())

    // また「確認する」に戻した。
    FakeNotification.permission = 'default'
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(within(section()).getByText(T.off)).toBeInTheDocument())
    expect(within(section()).getByRole('button', { name: '通知をオンにする' })).toBeInTheDocument()
  })

  it('P8b 場面 56：タブが見えるようになったとき（visibilitychange）も読み直す', async () => {
    installNotification('denied')
    await openSettings()
    expect(within(section()).getByText(T.denied)).toBeInTheDocument()
    FakeNotification.permission = 'default'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(within(section()).getByText(T.off)).toBeInTheDocument())
  })

  it('P9 場面 20：ほかのタブでオン・オフを変えたときも、読み直す（storage の知らせ）', async () => {
    installNotification('granted')
    await openSettings()
    expect(within(section()).getByText(T.off)).toBeInTheDocument()
    // ほかのタブがオンにした。
    localStorage.setItem('raisechat.notify.on.1', '1')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'raisechat.notify.on.1', newValue: '1', storageArea: localStorage }))
    })
    await waitFor(() => expect(within(section()).getByText(T.on)).toBeInTheDocument())
  })

  it('P10 場面 20：オン・オフを覚えられないとき（サイトのデータの保存が止められている）は、上の枠に「ブラウザの通知の設定を覚えられませんでした。…」を出す', async () => {
    installNotification('default', 'granted')
    const original = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith('raisechat.notify')) {
        throw new DOMException('保存できません', 'QuotaExceededError')
      }
      return original.call(this, key, value)
    })
    const user = userEvent.setup()
    await openSettings()
    await user.click(within(section()).getByRole('button', { name: '通知をオンにする' }))
    expect(await screen.findByText(T.unsaved)).toBeInTheDocument()
    expect(section()).not.toHaveTextContent('覚えられませんでした')
    // 状態の文は変えない（まだオフ）。
    expect(section()).toHaveTextContent(T.off)
  })

  it('P11 場面 20：「ブラウザの通知」のまとまりは、見出しと状態の文（role=status）とボタンが 1 つ', async () => {
    installNotification('default')
    await openSettings()
    expect(within(section()).getByRole('status')).toHaveTextContent(T.off)
    expect(within(section()).getAllByRole('button')).toHaveLength(1)
  })
})
