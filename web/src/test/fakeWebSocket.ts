// テストで使う、偽物の WebSocket（つなぎっぱなしの通信）。
// 本物のサーバーにはつながない。テストが「サーバー役」になって、つながった・知らせが届いた・切れた、を起こす。
//
// setup.ts が、テストごとに、ブラウザの WebSocket をこれに置き換える。
// 何もしなければ、「つないでいる途中」のまま動かない（知らせは 1 つも届かない）。

type CloseLike = { code: number; reason: string; wasClean: boolean }

export class FakeWebSocket {
  // 作られた線を、作られた順に全部残す（つなぎ直しのたびに 1 つ増える）。
  static instances: FakeWebSocket[] = []

  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3

  readonly url: string
  readyState = 0
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: CloseLike) => void) | null = null
  onerror: ((event: Event) => void) | null = null

  // 画面が線に送ったもの（このアプリの画面は、何も送らない決まり）。
  sent: unknown[] = []
  // 画面のほうから閉じたか。
  closedByPage = false

  constructor(url: string | URL) {
    this.url = String(url)
    FakeWebSocket.instances.push(this)
  }

  send(data: unknown): void {
    this.sent.push(data)
  }

  // 画面のほうから閉じる。
  close(): void {
    if (this.readyState === 3) {
      return
    }
    this.readyState = 3
    this.closedByPage = true
  }

  // ---- ここから下は、テストが「サーバー役」として呼ぶ ----

  // つながった（まだ hello は送っていない）。
  // 閉じた線には、もう届かない。開き直したテストが、前の画面の線に hello を送って「つながった」つもりになるのを、ここで落とす。
  serverOpen(): void {
    if (this.readyState === FakeWebSocket.CLOSED) {
      throw new Error('閉じた線に、つながった合図を送った（開き直したあとは、新しい線ができるまで待つ）')
    }
    this.readyState = 1
    this.onopen?.(new Event('open'))
  }

  // 知らせを送る。文字ならそのまま、それ以外は JSON にして送る。
  serverSend(data: unknown): void {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) })
  }

  // つながって、hello を送る。
  serverHello(): void {
    this.serverOpen()
    this.serverSend({ type: 'hello' })
  }

  // サーバーのほうから閉じる・切れる。1006 は「急に切れた」。
  serverClose(code = 1006): void {
    this.readyState = 3
    this.onclose?.({ code, reason: '', wasClean: code !== 1006 })
  }
}

// 合図を送れる線（閉じていない線）があるか。開き直した時は、前の画面の閉じた線が残っているので、数では見分けられない。
export function lineAlive(): boolean {
  const socket = FakeWebSocket.instances.at(-1)
  return socket !== undefined && socket.readyState !== FakeWebSocket.CLOSED
}

// 一番新しく作られた線。まだ 1 つもなければ、テストを失敗させる。
export function lastSocket(): FakeWebSocket {
  const socket = FakeWebSocket.instances.at(-1)
  if (socket === undefined) {
    throw new Error('WebSocket が、まだ 1 つも作られていません')
  }
  return socket
}
