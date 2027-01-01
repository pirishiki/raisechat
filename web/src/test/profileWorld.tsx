/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。部品の入れ替えの警告は、ここでは関係ない。
import { act, screen, waitFor, within } from '@testing-library/react'
import type userEvent from '@testing-library/user-event'
import { expect, vi } from 'vitest'
import { FakeXHR, installBrowserStubs, isInert } from './attachWorld.tsx'
import { makeWorld, type WMsg } from './editWorld.tsx'
import { json } from './helpers.tsx'

// 「かたまり 15：プロフィール」の画面のテストが使う、偽物のサーバーと、画面を触る手伝い。
// 根拠は設計書（features.md の F-03・2.1・C-11、screen-design.md の「2. 見た目の決まり」・S-05・S-08、
// requirements.md の Q-199〜Q-210）と、呼び出しの形（api15.md）だけ。作った側のプログラムは見ていない。
//
// 偽物のサーバーが決まりどおりにすること：
//   - プロフィールは人ごとに持ち、保存が通るたびに版の番号（version）が 1 進む。値が変わらない保存でも進む（L-245 の K2）。
//   - 保存は、画面が見ている版（base_version）を必ず付ける（なければ 400）。版がちがう時は、送った欄が今と全部同じなら
//     何も変えずに成功、ちがえば 409 profile_stale と今のプロフィール（K1・K2）。
//   - 締め（/api/me/profile/settle）は、版が同じ＝版を進めて not_saved／値が全部同じ＝saved／ほか＝unknown（K4）。
//   - 保存は、送られた欄だけを変える。表示名・ステータスの文は前後の空白を取って返す。
//   - アバターのアップロードは、1 人がいくつも持てる。新しいアップロードが終わっても、前のものは使える（Q-908）。
//     保存で使うと、その番号と、それより小さい番号の使えるものが消える（Q-909）。
//   - 使えなくなったアップロードで保存すると 409 avatar_upload_unavailable（ほかの欄も変えない）。
//     いまのアバターになっている番号なら、同じ保存の 2 回目として、何も変えずに成功する。
//   - メッセージの返事に入っている表示名は、変えない（仮の名前。名簿が優先されることを確かめるため）。
//   - 知らせ（profile）は、テストが push() で「サーバー役」として送る。

export type Profile = {
  id: number
  login_id: string
  display_name: string
  avatar_url: string | null
  status_emoji: string
  status_text: string
  version: number
}

export function profile(id: number, loginId: string, name: string, over: Partial<Profile> = {}): Profile {
  return { id, login_id: loginId, display_name: name, avatar_url: null, status_emoji: '', status_text: '', version: 1, ...over }
}

export const taroP = profile(1, 'taro', '山田 太郎')
export const jiroP = profile(2, 'jiro', '鈴木 次郎')
export const saburoP = profile(5, 'saburo', '佐藤 三郎')
// 表示名が、jiro と同じ人（Q-204）。
export const jiro2P = profile(8, 'suzuki2', '鈴木 次郎')

export const T = {
  LOADING: '読み込んでいます…',
  LOAD_FAILED: 'サーバーに届きません。通信を確かめて、もう一度試してください。',
  RETRY: 'もう一度試す',
  NO_CHANGE: '変えたところはありません。',
  SAVING: '保存しています…',
  SAVED: 'プロフィールを保存しました。',
  SAVE_NETWORK: 'プロフィールを保存できませんでした。通信を確かめて、もう一度押してください。',
  SAVE_SERVER: 'プロフィールを保存できませんでした。少ししてから、もう一度押してください。',
  NAME_EMPTY: '表示名を入れてください',
  NAME_LONG: '表示名は 30 文字までにしてください',
  STATUS_LONG_FOR_FIELDS: 'ステータスは 50 文字までにしてください',
  UPLOADING: 'アップロードしています…',
  UPLOAD_CANCEL: 'アップロードをやめる',
  PICKED: '画像を選びました。保存すると使われます。',
  WAIT_SAVE: 'アップロードが終わると保存できます。',
  UP_NETWORK: 'アップロードできませんでした。通信を確かめて、もう一度試してください。',
  UP_SERVER: 'アップロードできませんでした。少ししてから、もう一度試してください。',
  UNSUPPORTED: 'この種類の画像は使えません（JPEG・PNG・WebP）。',
  TOO_LARGE: '画像が大きすぎます（5MB まで）。',
  TOO_MANY_PIXELS: '画像が大きすぎます（全体で 5,000 万ピクセルまで）。',
  UNAVAILABLE: '選んだ画像が使えなくなりました。もう一度選んでください。',
  HINT: 'JPEG・PNG・WebP、5MB まで。真ん中を正方形に切って使います。',
  LEAVE_CONFIRM: '保存していない変更があります。移ると消えます。',
  USER_CHANGED: 'ログインしている人が変わっています。画面が切り替わらないときは、読み込み直してください。',
}

// 上の知らせの枠に出る文（L-203 の段 16）。画像の知らせには「どこの」、欄の断りには何ができなかったかが、前に付く。
export const AV = (text: string) => `プロフィール画像：${text}`
export const SV = (...reasons: string[]) => `プロフィールを保存できませんでした。${reasons.length === 1 ? reasons[0] : reasons.map((r) => `${r}。`).join('')}`
const noticeItems = () => [...(screen.queryByRole('region', { name: '離れたあとの知らせ' })?.querySelectorAll<HTMLElement>('.away-notice') ?? [])]
const textOfItem = (e: Element) => (e.textContent ?? '').replace('閉じる', '').trim()
// 画像の知らせ（「どこの」を外した文）と、その「閉じる」。並びは、枠のまま。
const avatarItems = () => noticeItems().filter((e) => textOfItem(e).startsWith(AV('')))
export const avatarNotices = () => avatarItems().map((e) => textOfItem(e).slice(AV('').length))
export const avatarCloses = () => avatarItems().map((e) => within(e).getByRole('button', { name: '閉じる' }))
// 保存の失敗の文（なければ null）。
export const saveFailure = () => noticeItems().filter((e) => e.classList.contains('alert-box')).map(textOfItem).find((t) => t.startsWith('プロフィールを')) ?? null
// プロフィールのまとまりと、上の枠の、どちらかにあるか。
export const hasText = (text: string) => [section(), ...noticeItems()].some((e) => (e.textContent ?? '').includes(text))

export const MB5 = 5 * 1024 * 1024

// 文字の見た目の数（C-09）。
export function graphemes(s: string): number {
  return Array.from(new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(s)).length
}

type Upload = { owner: number; ready: boolean }

type Dm = { id: number; partner: { id: number; login_id: string; display_name: string; active: boolean } }

export type ProfileWorld = ReturnType<typeof makeProfileWorld>

export function makeProfileWorld(
  opts: { messages?: WMsg[]; me?: Profile; people?: Profile[]; isOwner?: boolean; dms?: Dm[]; cid?: number } = {},
) {
  const me0 = opts.me ?? taroP
  const w = makeWorld({
    messages: opts.messages,
    isOwner: opts.isOwner,
    cid: opts.cid,
    me: { id: me0.id, login_id: me0.login_id, display_name: me0.display_name },
  })
  const inner = globalThis.fetch
  installBrowserStubs()

  const profiles = new Map<number, Profile>()
  for (const p of [me0, ...(opts.people ?? [jiroP])]) {
    profiles.set(p.id, { ...p })
  }

  const server = {
    w,
    profiles,
    myId: me0.id,
    // 通った保存（JSON のまま。版だけは saveVersions に取り分ける）・名簿の読み直しの番号（呼ばれた順）・自分のプロフィールを読んだ回数。
    saves: [] as Record<string, unknown>[],
    // 通った保存の版（saves と同じ順）。
    saveVersions: [] as number[],
    // 受けた締め（JSON のまま）。
    settles: [] as Record<string, unknown>[],
    reads: [] as number[][],
    meReads: 0,
    // 受けた呼び出しの「誰のつもりか」のヘッダー（保存・アップロードの取り消し）。
    saveUsers: [] as (string | null)[],
    uploads: new Map<number, Upload>(),
    nextUploadId: 7,
    // 画面が「消して」と頼んできたアップロードの番号。
    uploadDeletes: [] as number[],
    // いまのアバターになっているアップロードの番号（なければ null）。
    savedUploadId: null as number | null,
    // true の間、保存の呼び出しは「人が変わっている」と断る（C-11）。
    forceUserChanged: false,
    xhrs: () => FakeXHR.instances,

    profileOf(id: number): Profile {
      const p = profiles.get(id)
      if (p === undefined) {
        throw new Error(`プロフィール ${id} がない`)
      }
      return p
    },
    // 別のタブ・別の人が変えた（版が 1 進む）。知らせはテストが push する。
    changeExt(id: number, patch: Partial<Omit<Profile, 'id' | 'version'>>): Profile {
      const p = server.profileOf(id)
      Object.assign(p, patch, { version: p.version + 1 })
      if (id === server.myId && w.me !== null && patch.display_name !== undefined) {
        w.me = { ...w.me, display_name: patch.display_name }
      }
      return { ...p }
    },
    // アップロードを成功させる（ファイルの中身は見ない）。前の保存前のアバターには触らない（Q-908）。
    finishUpload(x: FakeXHR): number {
      const id = server.nextUploadId++
      server.uploads.set(id, { owner: server.myId, ready: true })
      x.respond(201, { id, preview_url: `/api/me/avatar-uploads/${id}` })
      return id
    },
    // アップロードが断られた・失敗した。
    failUpload(x: FakeXHR, status: number, code: string, message: string) {
      x.respond(status, { code, message })
    },
    // 24 時間の片づけなどで使えなくなった。
    expireUpload(id: number) {
      const u = server.uploads.get(id)
      if (u !== undefined) {
        u.ready = false
      }
    },
    lastSave: () => server.saves.at(-1),
    // サーバーの中だけで保存・締めを行う（返事が画面に届かなかった形や、止まっていた頼みがあとから着いた形を作る）。
    applySave: (body: Record<string, unknown>, user: number = me0.id): Response => save(body, String(user)),
    applySettle: (body: Record<string, unknown>, user: number = me0.id): Response => settle(body, String(user)),
    readsOf: (id: number) => server.reads.filter((r) => r.includes(id)).length,
  }

  function publicOf(p: Profile): Profile {
    return { ...p }
  }

  function memberJson(p: Profile) {
    return { id: p.id, login_id: p.login_id, display_name: p.display_name }
  }

  // 送られた欄が、今の値と全部同じか（サーバーの saved.has と同じ）。
  function hasAll(cur: Profile, body: Record<string, unknown>): boolean {
    const a = body.avatar as { upload_id?: number; remove?: boolean } | undefined
    return (
      (!('display_name' in body) || String(body.display_name).trim() === cur.display_name) &&
      (!('status_text' in body) || String(body.status_text).trim() === cur.status_text) &&
      (!('status_emoji' in body) || String(body.status_emoji) === cur.status_emoji) &&
      (a === undefined || (a.remove === true ? cur.avatar_url === null : cur.avatar_url !== null && a.upload_id === server.savedUploadId))
    )
  }

  const badVersion = (body: Record<string, unknown>) =>
    !Number.isSafeInteger(body.base_version) || (body.base_version as number) <= 0

  function settle(body: Record<string, unknown>, userHeader: string | null): Response {
    if (server.forceUserChanged || (userHeader !== null && userHeader !== String(server.myId))) {
      return json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。画面を確かめ直します' })
    }
    if (badVersion(body)) {
      return json(400, { code: 'bad_request', message: '入力が正しくありません' })
    }
    const cur = server.profileOf(server.myId)
    server.settles.push(body)
    if (body.base_version === cur.version) {
      cur.version += 1
      return json(200, { answer: 'not_saved', profile: publicOf(cur) })
    }
    return json(200, { answer: hasAll(cur, body) ? 'saved' : 'unknown', profile: publicOf(cur) })
  }

  function save(body: Record<string, unknown>, userHeader: string | null): Response {
    server.saveUsers.push(userHeader)
    if (server.forceUserChanged || (userHeader !== null && userHeader !== String(server.myId))) {
      return json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。画面を確かめ直します' })
    }
    const keys = ['display_name', 'status_emoji', 'status_text', 'avatar']
    if (!keys.some((k) => k in body) || badVersion(body)) {
      return json(400, { code: 'bad_request', message: '入力が正しくありません' })
    }
    const cur = server.profileOf(server.myId)
    const fields: Record<string, string> = {}
    let name = cur.display_name
    if ('display_name' in body) {
      name = String(body.display_name).trim()
      if (name === '') {
        fields.display_name = T.NAME_EMPTY
      } else if (graphemes(name) > 30) {
        fields.display_name = T.NAME_LONG
      }
    }
    let text = cur.status_text
    if ('status_text' in body) {
      text = String(body.status_text).trim()
      if (graphemes(text) > 50) {
        fields.status_text = T.STATUS_LONG_FOR_FIELDS
      }
    }
    if (Object.keys(fields).length > 0) {
      return json(400, { code: 'validation', message: '入力を確かめてください', fields })
    }
    if (body.base_version !== cur.version) {
      return hasAll(cur, body)
        ? json(200, publicOf(cur))
        : json(409, { code: 'profile_stale', message: 'プロフィールが、ほかの画面で変わっています。', profile: publicOf(cur) })
    }
    let avatar = cur.avatar_url
    let avatarChanged = false
    let savedUploadId = server.savedUploadId
    const a = body.avatar as { upload_id?: number; remove?: boolean } | undefined
    if (a !== undefined) {
      if (a.remove === true) {
        avatarChanged = avatar !== null
        avatar = null
        savedUploadId = null
      } else if (typeof a.upload_id === 'number' && a.upload_id !== server.savedUploadId) {
        const u = server.uploads.get(a.upload_id)
        if (u === undefined || !u.ready || u.owner !== server.myId) {
          return json(409, { code: 'avatar_upload_unavailable', message: T.UNAVAILABLE })
        }
        for (const [id, other] of server.uploads) {
          if (other.owner === server.myId && id <= a.upload_id) {
            other.ready = false
          }
        }
        savedUploadId = a.upload_id
        avatarChanged = true
      }
    }
    const emoji = 'status_emoji' in body ? String(body.status_emoji) : cur.status_emoji
    const changed = name !== cur.display_name || text !== cur.status_text || emoji !== cur.status_emoji || avatarChanged
    const { base_version: version, ...sent } = body
    server.saves.push(sent)
    server.saveVersions.push(version as number)
    server.savedUploadId = savedUploadId
    if (!changed) {
      cur.version += 1
    } else {
      cur.display_name = name
      cur.status_text = text
      cur.status_emoji = emoji
      cur.version += 1
      if (avatarChanged && savedUploadId !== null) {
        avatar = `/api/users/${cur.id}/avatar?v=${cur.version}`
      }
      cur.avatar_url = avatar === null ? null : `/api/users/${cur.id}/avatar?v=${cur.version}`
      if (w.me !== null) {
        w.me = { ...w.me, display_name: name }
      }
    }
    return json(200, publicOf(cur))
  }

  const fetchProfile = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const [path = '', queryText = ''] = url.split('?')
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined

    const own =
      path === '/api/me/profile' ||
      path === '/api/me/profile/settle' ||
      path === '/api/users/profiles' ||
      /^\/api\/me\/avatar-uploads\/\d+(\/delete)?$/.test(path) ||
      /^\/api\/workspaces\/3\/conversations\/\d+\/members$/.test(path) ||
      path === '/api/workspaces/3/members' ||
      path === '/api/unread' ||
      /^\/api\/workspaces\/\d+\/conversations\/\d+\/read$/.test(path)
    if (own) {
      w.calls.push({ method, url, path, body })
      const hit = w.overrides[`${method} ${url}`] ?? w.overrides[`${method} ${path}`]
      if (hit !== undefined) {
        const answer = await hit(body, init?.signal)
        if (answer !== undefined) {
          return answer
        }
      }
      if (w.me === null) {
        return json(401, { code: 'unauthenticated', message: 'ログインしてください' })
      }
      if (method === 'GET' && path === '/api/me/profile') {
        server.meReads += 1
        return json(200, publicOf(server.profileOf(server.myId)))
      }
      if (method === 'POST' && path === '/api/me/profile') {
        return save(body ?? {}, headers.get('X-RaiseChat-User'))
      }
      if (method === 'POST' && path === '/api/me/profile/settle') {
        return settle(body ?? {}, headers.get('X-RaiseChat-User'))
      }
      if (method === 'GET' && path === '/api/users/profiles') {
        const raw = new URLSearchParams(queryText).get('ids') ?? ''
        const ids = raw === '' ? [] : raw.split(',').map(Number)
        if (ids.length === 0 || ids.length > 100 || ids.some((n) => !Number.isInteger(n))) {
          return json(400, { code: 'bad_request', message: '入力が正しくありません' })
        }
        server.reads.push(ids)
        return json(200, { profiles: [...new Set(ids)].flatMap((id) => (profiles.has(id) ? [publicOf(server.profileOf(id))] : [])) })
      }
      const sample = /^\/api\/me\/avatar-uploads\/(\d+)$/.exec(path)
      if (method === 'GET' && sample !== null) {
        const id = Number(sample[1])
        const u = server.uploads.get(id)
        return id === server.savedUploadId || (u !== undefined && u.ready && u.owner === server.myId)
          ? new Response('image-bytes', { status: 200, headers: { 'Content-Type': 'image/png' } })
          : json(404, { code: 'not_found', message: '見つかりません' })
      }
      const del = /^\/api\/me\/avatar-uploads\/(\d+)\/delete$/.exec(path)
      if (method === 'POST' && del !== null) {
        const id = Number(del[1])
        server.uploadDeletes.push(id)
        const u = server.uploads.get(id)
        if (u !== undefined && u.owner === server.myId) {
          u.ready = false
        }
        return new Response(null, { status: 204 })
      }
      if (method === 'GET' && /\/conversations\/\d+\/members$/.test(path)) {
        return json(200, { members: [...profiles.values()].map(memberJson), candidates: [] })
      }
      if (method === 'GET' && path === '/api/workspaces/3/members') {
        return json(200, { members: [...profiles.values()].map((p) => ({ ...memberJson(p), is_owner: p.id === server.myId })) })
      }
      if (method === 'GET' && path === '/api/unread') {
        return json(200, { workspaces: [] })
      }
      return new Response(null, { status: 204 })
    }
    // 左の列の DM の一覧を足す（editWorld の偽物は DM を持たないため）。
    if (method === 'GET' && path === '/api/workspaces/3' && opts.dms !== undefined) {
      const res = await inner(input, init)
      if (!res.ok) {
        return res
      }
      const data = (await res.json()) as Record<string, unknown>
      return json(200, {
        ...data,
        dms: opts.dms.map((d) => {
          const p = profiles.get(d.partner.id)
          return { id: d.id, partner: { ...d.partner, ...(p === undefined ? {} : { display_name: p.display_name }) } }
        }),
      })
    }
    return inner(input, init)
  })
  vi.stubGlobal('fetch', fetchProfile)

  return server
}

// ---- 画面を触る手伝い（S-08 のプロフィール） ----

export type User = ReturnType<typeof userEvent.setup>

export const heading = () => screen.getByRole('heading', { name: 'プロフィール' })
// プロフィールのまとまり（見出しのある section）。
export function section(): HTMLElement {
  const s = heading().closest('section')
  if (s === null) {
    throw new Error('プロフィールのまとまり（section）がない')
  }
  return s
}
export const nameBox = () => within(section()).getByRole('textbox', { name: '表示名' }) as HTMLInputElement
// 設計書にある「空のとき薄い字で「例：会議中」」で探す。
export const statusBox = () => within(section()).getByPlaceholderText('例：会議中') as HTMLInputElement
export const saveButton = () => within(section()).getByRole('button', { name: /^保存(する|しています…)$/ })
export const emojiButton = () => within(section()).getByRole('button', { name: /^(絵文字を選ぶ|ステータスの絵文字：.*)$/ })
export const clearEmojiButton = () => within(section()).queryByRole('button', { name: '絵文字を外す' })
export const pickButton = () => within(section()).getByRole('button', { name: /^(画像を選ぶ|アップロードをやめる)$/ })
export const removeImageButton = () => within(section()).queryByRole('button', { name: '画像を外す' })
export { isInert }

// アバターの見本（プロフィールの欄では「アバター（〇〇）」と読み上げる）。
export function sample(name: string): HTMLElement {
  return within(section()).getByRole('img', { name: `アバター（${name}）` })
}

// 見本が画像（img）のときの、その img。頭文字の丸なら null。
export function sampleImg(): HTMLImageElement | null {
  return section().querySelector('img')
}

// 画面を開いて、プロフィールが入るまで待つ。
export async function waitLoaded() {
  await screen.findByRole('heading', { name: 'プロフィール' })
  await waitFor(() => expect(within(section()).queryByText(T.LOADING)).not.toBeInTheDocument())
}

export function fileInputOfProfile(): HTMLInputElement {
  const el = section().querySelector('input[type="file"]')
  if (el === null) {
    throw new Error('ファイルを選ぶ入力（input type=file）がない')
  }
  return el as HTMLInputElement
}

export function imageFile(name: string, type: string, size?: number): File {
  const f = new File([new Uint8Array(8)], name, { type })
  if (size !== undefined) {
    Object.defineProperty(f, 'size', { value: size })
  }
  return f
}

export function chooseFile(f: File) {
  // ファイルを選んだことにする。
  const input = fileInputOfProfile()
  Object.defineProperty(input, 'files', { configurable: true, value: [f] })
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

// 画像を選んで、アップロードが始まるのを待つ。始まったアップロードを返す。
export async function pick(s: ProfileWorld, f = imageFile('a.png', 'image/png')): Promise<FakeXHR> {
  const before = s.xhrs().length
  act(() => {
    chooseFile(f)
  })
  await waitFor(() => expect(s.xhrs().length).toBe(before + 1))
  return s.xhrs()[before] as FakeXHR
}

export async function replaceName(user: User, text: string) {
  await user.clear(nameBox())
  if (text !== '') {
    await user.type(nameBox(), text)
  }
}

export async function replaceStatus(user: User, text: string) {
  await user.clear(statusBox())
  if (text !== '') {
    await user.type(statusBox(), text)
  }
}

// 絵文字を選ぶ部品から、名前で 1 つ選ぶ（reactions.test.tsx の pickByName と同じ道具）。
export async function pickEmoji(user: User, keyword: string, name: string) {
  await user.click(emojiButton())
  const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
  await within(dialog).findByRole('group', { name: 'スマイリーと感情' })
  await user.type(within(dialog).getByLabelText('絵文字を探す'), keyword)
  await user.click(await within(dialog).findByRole('button', { name }))
}

// 「いいね」→ 👍 を選ぶ。
export async function pickThumbs(user: User) {
  await pickEmoji(user, 'いいね', 'サムズアップ')
}

// 見本の img の場所（?user= の値と、パス）。
export function srcInfo(img: HTMLImageElement): { path: string; params: URLSearchParams } {
  const u = new URL(img.getAttribute('src') ?? '', 'http://localhost')
  return { path: u.pathname, params: u.searchParams }
}

// 頭文字の丸の色の印。インラインの background-color（なければ data-avatar-color）を読む。
export function circleColor(el: HTMLElement): string {
  return el.style.backgroundColor !== '' ? el.style.backgroundColor : (el.getAttribute('data-avatar-color') ?? '')
}

// ---- 線（WebSocket） ----

export { connect, push, settle } from './editWorld.tsx'
