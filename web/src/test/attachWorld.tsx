/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。部品の入れ替えの警告は、ここでは関係ない。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { at, makeWorld, mk, type WMsg } from './editWorld.tsx'
import { json } from './helpers.tsx'

// 「かたまり 14：添付（画像・動画）」の画面のテストが使う、偽物のサーバーと、画面を触る手伝い。
// サーバーは、設計書（features.md の F-16・F-13・F-11、screen-design.md の「メッセージの添付」「画像を大きく見る」、
// requirements.md の Q-178〜Q-191）のとおりに動く。作った側のプログラムは見ていない。
//
// 偽物にするもの：
//   - XMLHttpRequest（アップロード。進み具合のため fetch ではない）。jsdom の XHR は使えないので、
//     テストが「サーバー役」になって、進み具合・成功・失敗・やめた、を自分で起こす。
//   - fetch（editWorld.tsx の偽物サーバーの前に立ち、添付の呼び出しと、添付つきの送信・編集だけを引き受ける。
//     ほかは editWorld.tsx の偽物に任せる）。
//   - URL.createObjectURL・IntersectionObserver（jsdom にないので、見本と「画面に入った画像だけ読む」のために置く）。
//   - 動画の縦横を測る video 要素（テストが loadedmetadata を起こす）。

// ---- 添付の形（サーバーの返事の形） ----

export type Att = {
  id: number
  kind: 'image' | 'video'
  content_type: string
  size_bytes: number
  file_name: string
  width: number | null
  height: number | null
}

export type AMsg = WMsg & { attachments: Att[]; sent_attachment_ids?: number[] }

export function att(id: number, name: string, opts: Partial<Att> = {}): Att {
  const video = /\.(mp4|webm)$/i.test(name)
  return {
    id,
    kind: video ? 'video' : 'image',
    content_type: video ? 'video/mp4' : 'image/png',
    size_bytes: 1234,
    file_name: name,
    width: 640,
    height: 360,
    ...opts,
  }
}

// 添付つきのメッセージ（本文は「本文（seq）」、書いた人は太郎）。
export function amk(seq: number, atts: Att[], opts: Partial<WMsg> = {}): AMsg {
  return { ...mk(seq, opts), attachments: atts }
}

// 名前と種類と（あれば）大きさを持つファイル。size を決めたときは、中身は小さいまま、大きさだけをその値に見せる
// （10MB・100MB の境目を、メモリーを使わずに確かめるため）。
export function file(name: string, type: string, size?: number): File {
  const f = new File([new Uint8Array(8)], name, { type })
  if (size !== undefined) {
    Object.defineProperty(f, 'size', { value: size })
  }
  return f
}

export const MB = 1_048_576

// ---- 偽物の XMLHttpRequest ----

type Listener = (event: unknown) => void

class EventSource0 {
  private listeners: Record<string, Listener[]> = {}
  addEventListener(type: string, listener: Listener) {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener]
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((l) => l !== listener)
  }
  // on〇〇 の形の受け取りと、addEventListener の受け取りの、両方に届ける。
  emit(type: string, extra: Record<string, unknown> = {}) {
    const event = Object.assign(new Event(type), extra)
    const handler = (this as unknown as Record<string, unknown>)['on' + type]
    if (typeof handler === 'function') {
      ;(handler as Listener).call(this, event)
    }
    for (const l of this.listeners[type] ?? []) {
      l.call(this, event)
    }
  }
}

export class FakeXHR extends EventSource0 {
  static instances: FakeXHR[] = []
  readonly UNSENT = 0
  readonly OPENED = 1
  readonly HEADERS_RECEIVED = 2
  readonly LOADING = 3
  readonly DONE = 4

  upload = new EventSource0()
  readyState = 0
  status = 0
  statusText = ''
  responseText = ''
  response: unknown = null
  responseType = ''
  timeout = 0
  withCredentials = false

  method = ''
  url = ''
  headers: Record<string, string> = {}
  body: unknown = null
  sent = false
  done = false
  aborted = false

  open(method: string, url: string | URL) {
    this.method = method
    this.url = String(url)
    this.readyState = 1
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value
  }
  getResponseHeader(): string | null {
    return null
  }
  getAllResponseHeaders(): string {
    return ''
  }
  overrideMimeType() {}
  send(body?: unknown) {
    this.body = body ?? null
    this.sent = true
    FakeXHR.instances.push(this)
    this.emit('loadstart')
  }
  abort() {
    if (!this.sent || this.done) {
      return
    }
    this.aborted = true
    this.done = true
    this.readyState = 0
    this.upload.emit('abort')
    this.emit('abort')
    this.emit('loadend')
  }

  // ---- ここから下は、テストが「サーバー役」として呼ぶ ----

  // 送るファイルの名前（?name=）。
  get fileName(): string {
    return new URL(this.url, 'http://localhost').searchParams.get('name') ?? ''
  }
  get params(): URLSearchParams {
    return new URL(this.url, 'http://localhost').searchParams
  }
  get file(): File {
    return this.body as File
  }

  progress(loaded: number, total: number) {
    act(() => {
      this.upload.emit('progress', { lengthComputable: true, loaded, total })
    })
  }
  respond(status: number, body: unknown) {
    act(() => {
      this.status = status
      this.responseText = JSON.stringify(body)
      this.response = this.responseType === 'json' ? body : this.responseText
      this.readyState = 4
      this.done = true
      this.upload.emit('load')
      this.emit('readystatechange')
      this.emit('load')
      this.emit('loadend')
    })
  }
  // 届かない（通信が切れた）。
  networkError() {
    act(() => {
      this.done = true
      this.readyState = 4
      this.upload.emit('error')
      this.emit('error')
      this.emit('loadend')
    })
  }
  // XHR の時間切れの合図（画面が timeout を使っているときのため）。
  timedOut() {
    act(() => {
      this.done = true
      this.readyState = 4
      this.upload.emit('timeout')
      this.emit('timeout')
      this.emit('loadend')
    })
  }
}

// ブラウザ側の偽物（XMLHttpRequest・見本の絵の場所・画面に入った画像の見張り・動画の縦横を測る video の記録）を置く。
// 偽物のサーバー（fetch）は含まない（スレッドの偽物のサーバーと組み合わせるときにも使えるように分けてある）。
export function installBrowserStubs() {
  FakeXHR.instances = []
  vi.stubGlobal('XMLHttpRequest', FakeXHR)

  // 見本の絵のための場所（jsdom にない）。
  let blobCount = 0
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: () => `blob:fake-${++blobCount}`,
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => {} })

  // 「画面に入ってきた画像だけを読む」の見張り役。作った瞬間から、全部が画面に入っているものとして知らせる。
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private readonly cb: (entries: unknown[], observer: unknown) => void
      constructor(cb: (entries: unknown[], observer: unknown) => void) {
        this.cb = cb
      }
      observe(target: Element) {
        queueMicrotask(() => {
          this.cb([{ isIntersecting: true, intersectionRatio: 1, target }], this)
        })
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return []
      }
    },
  )

  // 作られた video 要素を覚える（動画の縦横を測るために画面が作るもの）。
  const videos: HTMLVideoElement[] = []
  const measured = new Set<HTMLVideoElement>()
  const realCreate = Document.prototype.createElement
  vi.spyOn(Document.prototype, 'createElement').mockImplementation(function (this: Document, ...args: Parameters<Document['createElement']>) {
    const el = realCreate.apply(this, args) as HTMLElement
    if (String(args[0]).toLowerCase() === 'video') {
      videos.push(el as HTMLVideoElement)
    }
    return el
  } as typeof document.createElement)

  return { videos, measured }
}

// ---- 偽物のサーバーと画面の外の道具 ----

type Hook = (body: Record<string, unknown>, signal?: AbortSignal | null) => Response | undefined | Promise<Response | undefined>

type ServerAtt = Att & { conversation_id: number; owner: number; message_id: number | null; expired: boolean }

export type AttachWorld = ReturnType<typeof makeAttachWorld>

export function makeAttachWorld(opts: Parameters<typeof makeWorld>[0] = {}) {
  const w = makeWorld(opts)
  const inner = globalThis.fetch
  const { videos, measured } = installBrowserStubs()

  const server = {
    w,
    atts: new Map<number, ServerAtt>(),
    nextId: 100,
    // 画面が消すと言ってきた添付の番号（POST /api/attachments/{番号}/delete）。
    deletes: [] as number[],
    // true の間、「消す」の呼び出しは、届かない（通信が切れた）。
    failDeletes: false,
    // アップロードが届かなかったあとの聞き直し（中身が空の POST …/attachments。Q-195）の記録と、その答え。
    // 答えを決めないときは、ログインしていなければ 401、していれば中身の断り（空なので 422）。
    probes: [] as { path: string; user: string | null }[],
    onProbe: null as null | (() => Response),
    // アップロードの取り消し（POST /api/attachment-uploads/{合言葉}/cancel）の記録。
    cancels: [] as { key: string; user: string | null }[],
    // true の間、取り消しは届かない（通信が切れた）。
    failCancels: false,
    // 取り消しの答えを、テストが決めたいとき（断る・届いた瞬間にほかのことを起こす）。undefined を返すと 204。
    onCancel: null as null | ((key: string) => Response | undefined),
    // 見る呼び出し（GET /api/attachments/{番号}）の記録。
    gets: [] as { url: string; range: string | null }[],
    // 添付を見る呼び出しへの答え。決めないときは「最初の 1 バイト」を返す。
    onGet: ((_id: number, _url: string) => new Response('x', { status: 206 })) as (id: number, url: string) => Response,
    // 添付つきの送信・編集の記録。
    sends: [] as { body: Record<string, unknown> }[],
    edits: [] as { id: number; body: Record<string, unknown> }[],
    // 送信・編集の返事を、テストが決めたいとき（待たせる・失敗させる）。undefined を返すと、決まりの答えに任せる。
    sendHook: null as null | Hook,
    editHook: null as null | Hook,

    // 画面が始めたアップロード（始めた順）。
    xhrs: () => FakeXHR.instances,

    // アップロードを成功させる：サーバーが、ファイルの中身から作った添付として返す。
    finish(x: FakeXHR, over: Partial<Att> = {}): Att {
      const f = x.file
      const video = f.type.startsWith('video/')
      const w0 = x.params.get('width')
      const h0 = x.params.get('height')
      const a: Att = {
        id: server.nextId++,
        kind: video ? 'video' : 'image',
        content_type: f.type,
        size_bytes: f.size,
        file_name: x.fileName,
        width: video ? (w0 === null ? null : Number(w0)) : 640,
        height: video ? (h0 === null ? null : Number(h0)) : 480,
        ...over,
      }
      server.atts.set(a.id, { ...a, conversation_id: w.cid, owner: w.me?.id ?? 0, message_id: null, expired: false })
      x.respond(201, { attachment: a })
      return a
    },
    // 24 時間の片づけなどで、使えなくなった。
    expire(id: number) {
      const a = server.atts.get(id)
      if (a !== undefined) {
        a.expired = true
      }
    },
    // 別のタブ・別の人が、メッセージの添付を直した（本文の版も進める）。
    changeAttachmentsExt(mid: number, next: Att[]): number {
      const m = w.find(mid) as AMsg | undefined
      if (m === undefined) {
        throw new Error(`メッセージ ${mid} がない`)
      }
      w.lastChange += 1
      m.attachments = next
      m.change_seq = w.lastChange
      m.edited_at = w.now()
      return w.lastChange
    },
    // 見たときの答えを、番号ごとに決める。
    getAnswers: {} as Record<number, Response>,

    // ---- 動画の縦横を測る ----
    // 画面が作った video 要素のうち、まだ測っていないもの（見本のための blob の動画）に、縦横を教えて loadedmetadata を起こす。
    measureVideos(width: number, height: number) {
      const todo = videos.filter((v) => !measured.has(v) && (v.getAttribute('src') ?? v.src).startsWith('blob:'))
      act(() => {
        for (const v of todo) {
          measured.add(v)
          Object.defineProperty(v, 'videoWidth', { configurable: true, value: width })
          Object.defineProperty(v, 'videoHeight', { configurable: true, value: height })
          fireEvent(v, new Event('loadedmetadata'))
        }
      })
      return todo.length
    },
    // 測れなかった（そのブラウザで読めない形式など）。
    failMeasuring() {
      const todo = videos.filter((v) => !measured.has(v) && (v.getAttribute('src') ?? v.src).startsWith('blob:'))
      act(() => {
        for (const v of todo) {
          measured.add(v)
          fireEvent.error(v)
        }
      })
      return todo.length
    },
    pendingVideos: () => videos.filter((v) => !measured.has(v) && (v.getAttribute('src') ?? v.src).startsWith('blob:')).length,
  }

  // 使えなくなった添付の番号（自分のもの・この会話のもの・まだ付いていない・終わっている・消えていない、のどれかが欠けたもの）。
  function unusable(ids: number[], allowOn: number[] = []): number[] {
    return ids.filter((id) => {
      if (allowOn.includes(id)) {
        return false
      }
      const a = server.atts.get(id)
      return a === undefined || a.expired || a.message_id !== null || a.owner !== (w.me?.id ?? 0) || a.conversation_id !== w.cid
    })
  }
  function pub(a: ServerAtt): Att {
    return { id: a.id, kind: a.kind, content_type: a.content_type, size_bytes: a.size_bytes, file_name: a.file_name, width: a.width, height: a.height }
  }
  function outMsg(m: AMsg) {
    return { ...m, user: { ...m.user }, attachments: m.attachments.map((a) => ({ ...a })) }
  }
  const unavailable = (ids: number[]) =>
    json(409, { code: 'attachment_unavailable', message: '使えなくなった添付があります', attachment_ids: ids })

  const fetchWithAttachments = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const path = url.split('?')[0] ?? ''
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
    const headers = new Headers(init?.headers)

    // 添付を消す。
    const del = /^\/api\/attachments\/(\d+)\/delete$/.exec(path)
    if (method === 'POST' && del !== null) {
      const id = Number(del[1])
      w.calls.push({ method, url, path, body })
      server.deletes.push(id)
      if (server.failDeletes) {
        throw new TypeError('Failed to fetch')
      }
      server.atts.delete(id)
      return new Response(null, { status: 204 })
    }
    // アップロードの取り消し。
    const cancel = /^\/api\/attachment-uploads\/([^/]+)\/cancel$/.exec(path)
    if (method === 'POST' && cancel !== null) {
      w.calls.push({ method, url, path, body })
      const cancelKey = decodeURIComponent(cancel[1] ?? '')
      server.cancels.push({ key: cancelKey, user: headers.get('X-RaiseChat-User') })
      if (server.failCancels) {
        throw new TypeError('Failed to fetch')
      }
      const answer = server.onCancel?.(cancelKey)
      if (answer !== undefined) {
        return answer
      }
      return new Response(null, { status: 204 })
    }
    // アップロードの聞き直し（中身が空）。
    if (method === 'POST' && /^\/api\/workspaces\/\d+\/conversations\/\d+\/attachments$/.test(path)) {
      w.calls.push({ method, url, path, body })
      server.probes.push({ path, user: headers.get('X-RaiseChat-User') })
      if (server.onProbe !== null) {
        return server.onProbe()
      }
      if (w.me === null) {
        return json(401, { code: 'unauthenticated', message: 'ログインしてください' })
      }
      return json(422, { code: 'attachment_unsupported', message: 'この種類のファイルは添付できません' })
    }
    // 添付を見る（画面は、読めなかったとき・「保存」を押したときに、最初の 1 バイトだけを読み直して理由を聞く）。
    const get = /^\/api\/attachments\/(\d+)$/.exec(path)
    if (method === 'GET' && get !== null) {
      const id = Number(get[1])
      w.calls.push({ method, url, path, body })
      server.gets.push({ url, range: headers.get('range') })
      const fixed = server.getAnswers[id]
      if (fixed !== undefined) {
        return fixed.clone()
      }
      if (w.me === null) {
        return json(401, { code: 'unauthenticated', message: 'ログインが切れています' })
      }
      return server.onGet(id, url)
    }
    // 添付つきの送信。
    if (method === 'POST' && /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages$/.test(path) && body !== undefined && 'attachment_ids' in body) {
      w.calls.push({ method, url, path, body })
      server.sends.push({ body })
      const hooked = await server.sendHook?.(body, init?.signal)
      if (hooked !== undefined) {
        return hooked
      }
      const ids = body.attachment_ids as number[]
      const text = String(body.body ?? '').trim()
      const key = String(body.client_key)
      const same = w.msgs.find((m) => m.client_key === key) as AMsg | undefined
      if (same !== undefined) {
        const before = same.sent_attachment_ids ?? []
        if (before.length === ids.length && before.every((id, i) => id === ids[i])) {
          return json(200, { message: outMsg(same) })
        }
        return json(409, { code: 'client_key_mismatch', message: '送れませんでした。もう一度送ってください。' })
      }
      const bad = unusable(ids)
      if (bad.length > 0) {
        return unavailable(bad)
      }
      if (text === '' && ids.length === 0) {
        return json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージを入力してください' } })
      }
      const seq = Math.max(0, ...w.msgs.map((m) => m.seq)) + 1
      const m: AMsg = {
        ...mk(seq, { body: text, client_key: key, time: at(seq * 10) }),
        attachments: ids.map((id) => pub(server.atts.get(id) as ServerAtt)),
        sent_attachment_ids: ids,
      }
      for (const id of ids) {
        ;(server.atts.get(id) as ServerAtt).message_id = m.id
      }
      w.msgs.push(m)
      return json(201, { message: outMsg(m) })
    }
    // 添付の組を変える編集。
    const edit = /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages\/(\d+)\/edit$/.exec(path)
    if (method === 'POST' && edit !== null && body !== undefined && 'attachment_ids' in body) {
      w.calls.push({ method, url, path, body })
      const mid = Number(edit[2])
      server.edits.push({ id: mid, body })
      const hooked = await server.editHook?.(body, init?.signal)
      if (hooked !== undefined) {
        return hooked
      }
      const m = w.find(mid) as AMsg | undefined
      if (m === undefined) {
        return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
      }
      if (m.deleted) {
        return json(409, { code: 'message_deleted', message: 'このメッセージは削除されました' })
      }
      if (m.user.id !== w.me?.id) {
        return json(403, { code: 'not_allowed', message: 'このメッセージは直せません。' })
      }
      const ids = body.attachment_ids as number[]
      const text = String(body.body ?? '').trim()
      const current = m.attachments.map((a) => a.id)
      // 確かめる順は、本物のサーバー（message/edit.go の EditWithAttachments）と同じ：
      // 空 → 今と同じなら何もしない → 版の食いちがい（Q-94）→ 使えない添付（claimAttachments）。
      if (text === '' && ids.length === 0) {
        return json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージを入力してください' } })
      }
      const same = text === m.body && ids.length === current.length && ids.every((id) => current.includes(id))
      if (same) {
        return json(200, { message: outMsg(m), changed: false })
      }
      if (body.base !== m.change_seq) {
        return json(409, { code: 'edit_conflict', message: 'ほかの画面で直されています', current: outMsg(m) })
      }
      const bad = unusable(ids, current)
      if (bad.length > 0) {
        return unavailable(bad)
      }
      const added = ids.filter((id) => !current.includes(id))
      for (const id of added) {
        ;(server.atts.get(id) as ServerAtt).message_id = m.id
      }
      const next = ids.map((id) => {
        const old = m.attachments.find((a) => a.id === id)
        return old ?? pub(server.atts.get(id) as ServerAtt)
      })
      m.attachments = next
      m.body = text
      w.lastChange += 1
      m.edited_at = w.now()
      m.change_seq = w.lastChange
      return json(200, { message: outMsg(m), changed: true })
    }
    return inner(input, init)
  })
  vi.stubGlobal('fetch', fetchWithAttachments)

  return server
}

// ---- 画面を触る手伝い ----

// 画面の一部（編集の行・スレッドの列など）か、画面全体。
export type Scope = HTMLElement | Document

export function fileInput(scope: ParentNode = document): HTMLInputElement {
  const el = scope.querySelector('input[type="file"]')
  if (el === null) {
    throw new Error('ファイルを選ぶ入力（input type=file）がない')
  }
  return el as HTMLInputElement
}

// 「ファイルを添付」で選んだことにする。
export function selectFiles(files: File[], scope: ParentNode = document) {
  fireEvent.change(fileInput(scope), { target: { files } })
}

export function tray(scope: Scope = document): HTMLElement {
  return within(scope as HTMLElement).getByLabelText('添付')
}

export function queryTray(scope: Scope = document): HTMLElement | null {
  return within(scope as HTMLElement).queryByLabelText('添付')
}

// 見本 1 つ分の入れ物（「〇〇 を外す」のボタンを持つ、いちばん近い行）。
export function previewOf(name: string, scope: Scope = document): HTMLElement {
  const remove = within(scope as HTMLElement).getByRole('button', { name: `${name} を外す` })
  const item = remove.closest('li, [role="listitem"]')
  if (item === null) {
    throw new Error(`「${name}」の見本の入れ物（li）がない`)
  }
  return item as HTMLElement
}

// その添付の理由の行（見本の並びの上。うまくいっていれば null）。見本（か、断られた行）の「×」から、同じ印でたどる。
export function reasonRowOf(name: string, scope: Scope = document): HTMLElement | null {
  const id = previewOf(name, scope).dataset.upload
  return [...document.querySelectorAll<HTMLElement>('.attach-reason')].find((r) => r.dataset.upload === id) ?? null
}

export function queryPreview(name: string, scope: Scope = document): HTMLElement | null {
  const remove = within(scope as HTMLElement).queryByRole('button', { name: `${name} を外す` })
  return remove === null ? null : (remove.closest('li, [role="listitem"]') as HTMLElement | null)
}

export function removeButton(name: string, scope: Scope = document): HTMLElement {
  return within(scope as HTMLElement).getByRole('button', { name: `${name} を外す` })
}

export function previewNames(scope: Scope = document): string[] {
  return within(scope as HTMLElement)
    .queryAllByRole('button', { name: /^.+ を外す$/ })
    .map((b) => (b.getAttribute('aria-label') ?? '').replace(/ を外す$/, ''))
}

export function sendButton(): HTMLElement {
  return screen.getByRole('button', { name: '送信' })
}

export function isInert(el: HTMLElement): boolean {
  return el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
}

export function uploadCount(): number {
  return FakeXHR.instances.length
}

// 偽物のサーバーが、会話 7 のメッセージの返事に添付を入れて返せるよう、世界を作って画面を出す手伝いは、各テストの open で行う。
export async function waitUploads(n: number) {
  await waitFor(() => expect(FakeXHR.instances.length).toBe(n))
}

// 読み込み中の img に、読めた・読めなかった、を起こす。
export function imgLoaded(img: Element) {
  act(() => {
    fireEvent.load(img)
  })
}
export function imgFailed(img: Element) {
  act(() => {
    fireEvent.error(img)
  })
}

export const T = {
  UNSUPPORTED: 'この種類のファイルは添付できません。',
  TOO_MANY: '添付は 1 つのメッセージに 10 個までです。',
  TOO_MANY_UNSENT: '送っていない添付が多すぎます（30 個まで）。送るか外してから、もう一度選んでください。',
  NETWORK: 'アップロードできませんでした。通信を確かめて、もう一度試してください。',
  SERVER: 'アップロードできませんでした。少ししてから、もう一度試してください。',
  WAIT_SEND: 'アップロードが終わると送信できます。',
  WAIT_SAVE: 'アップロードが終わると保存できます。',
  WAITING: '待っています',
  DROP_HERE: 'ここに落として添付',
  GONE: '使えなくなりました',
  GONE_NOTICE: '送れなかった添付があります。印の付いた添付を外して、もう一度選んでください。',
  UNREADABLE: '読み込めませんでした',
  SENDING: '送っています…',
  FAILED: '送れませんでした',
  tooBig: (name: string) => `${name} は大きすぎます（画像は 10MB、動画は 100MB まで）。`,
  tooLarge: (name: string) => `${name} は縦か横が大きすぎます（10,000 ピクセルまで）。`,
  halfway: (names: string) => `アップロードの途中だったファイルがあります：${names}。もう一度選んでください。`,
  files: (names: string) => `添付していたファイル：${names}`,
}
