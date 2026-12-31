// S-08 自分の設定の「プロフィール」のまとまり（機能定義書の F-03、画面設計書の S-08。Q-199〜Q-211）。
//
// 欄は「サーバーの値（base）」と「この画面で変えている値（下書き）」を別に持つ。
//   - 変えた欄＝下書きが base と違う欄。「保存する」は、変えた欄だけを送る（Q-200）。
//   - ほかのタブで変わった（知らせ profile）ら、base を新しくし、この画面でまだ変えていない欄だけ新しい値にする。
//   - 保存できたら base を返事の値にし、送った欄は返事の値（前後の空白を取ったあと）に直す。
//     ただし、返事を待つ間にまた書き換えた欄は、書き換えたほうを残す（黙って消さない）。
//   - 保存そのもの（送る・送り直す・返事が来なかった時に確かめる・離れたあとの知らせ）は、置き場（lib/profileSave.ts）が持つ。
//     ここは、置き場の様子を映し、出た結果を欄に当てるだけ（L-245）。
// アバターの下書きは「そのまま」「アップロードしたもの（保存前）」「外す」の 3 つ。
// 保存前のアップロードは、サーバーが勝手に消さない（Q-908）。この画面が手放した時（次の画像ができた・「画像を外す」・
// 保存しないで離れる）に、その番号だけを消すよう頼む。

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { User } from '../api/auth.ts'
import { useAuth } from '../auth/context.ts'
import { isAbortError, type ApiError } from '../api/client.ts'
import {
  checkAvatarUpload,
  deleteAvatarUpload,
  deleteAvatarUploadOnUnload,
  getMyProfile,
  uploadAvatar,
  type AvatarUploadHandle,
  type Profile,
  type ProfileChanges,
} from '../api/profiles.ts'
import { Avatar } from '../components/Avatar.tsx'
import { ConfirmBox, type ConfirmCloseReason } from '../components/ConfirmBox.tsx'
import { EmojiPicker } from '../emoji/EmojiPicker.tsx'
import { noteEmojiUsed, type EmojiStamp } from '../lib/emojiMemory.ts'
import { refocusAfterOutsidePress, type PickerCloseReason } from '../emoji/pickerClose.ts'
import { actionErrorMessage } from '../lib/actionError.ts'
import { loadFailureMessage, loadFailureOf, type LoadFailure } from '../lib/messages.ts'
import { useRoster } from '../lib/roster.tsx'
import { rereadOutcome, type ReadOutcome } from '../lib/spreadReader.ts'
import { useSpreadReader } from '../lib/useSpreadReader.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { useFilePicker } from '../lib/useFilePicker.ts'
import { useLeaveGuard } from '../lib/useLeaveGuard.ts'
import { isReconnect } from '../realtime/connection.ts'
import { useRealtime } from '../realtime/context.ts'
import { FailureList } from '../awayNotice/FailureList.tsx'
import { AVATAR_FAILURE_KEYS, useAvatarFailures } from '../awayNotice/useAvatarFailures.ts'
import { clearProfileDraft, readProfileDraft, writeProfileDraft, type ProfileDraftFields } from '../lib/profileDraft.ts'
import { profileSave, type SaveOutcome, type SaveView } from '../lib/profileSave.ts'

// 画面に出す文（機能定義書の F-03・画面設計書の S-08 と一字一句同じ。Q-76）。
const TEXT = {
  hint: 'JPEG・PNG・WebP、5MB まで。真ん中を正方形に切って使います。',
  idFixed: 'ユーザー ID は変えられません。',
  noChange: '変えたところはありません。',
  waitUpload: 'アップロードが終わると保存できます。',
  waitSave: '保存が終わると、画像を変えられます。',
  uploading: 'アップロードしています…',
  picked: '画像を選びました。保存すると使われます。',
  saving: '保存しています…',
  saved: '保存しました。',
  saveNetwork: '保存できませんでした。通信を確かめて、もう一度押してください。',
  saveServer: '保存できませんでした。少ししてから、もう一度押してください。',
  upNetwork: 'アップロードできませんでした。通信を確かめて、もう一度試してください。',
  upServer: 'アップロードできませんでした。少ししてから、もう一度試してください。',
  unsupported: 'この種類の画像は使えません（JPEG・PNG・WebP）。',
  tooLarge: '画像が大きすぎます（5MB まで）。',
  unavailable: '選んだ画像が使えなくなりました。もう一度選んでください。',
  leaveConfirm: '保存していない変更があります。移ると消えます。',
  // 返事の来なかった保存を確かめている間（L-245。Q-998・Q-1000・Q-1003）。
  checking: '保存できたか、まだ確かめられません。通信がつながったら確かめます。',
  waitCheck: '前の保存を確かめています。',
  waitLogout: 'ログアウトの返事を待っています。',
  unknown: '保存できたか分かりません。今の内容を確かめてください。',
  leaveChecking: '前の保存を確かめている途中です。移ると、保存できていなかった変更は消えます。',
} as const

// 保存の失敗の文。long は、変えた欄がある（「保存する」が押せる）時。short は、変えた欄がない時：
// 押せないのに「もう一度」と言わない（Q-928）。どちらを出すかは、描くたびに決める（打ち直すと替わる）。
type SaveFailure = { long: string; short: string }
const SAVE_FAILED = {
  network: { long: TEXT.saveNetwork, short: '保存できませんでした。通信を確かめてください。' },
  server: { long: TEXT.saveServer, short: '保存できませんでした。' },
  // 前に選んだ画像が使えなくなったが、見本はもう別の画像（か、次の画像を送っている途中）。
  oldImage: {
    long: '保存できませんでした。前に選んだ画像が使えなくなりました。画像を確かめて、もう一度保存してください。',
    short: '保存できませんでした。前に選んだ画像が使えなくなりました。',
  },
} satisfies Record<string, SaveFailure>
const SAVE_NOT_DONE: SaveFailure = { long: '保存できませんでした。', short: '保存できませんでした。' }
const SAVE_UNKNOWN: SaveFailure = { long: TEXT.unknown, short: TEXT.unknown }
const SAVE_TOO_MANY_SHORT = '保存できませんでした。短い時間に操作が多すぎます。'

// 5MB（5,242,880 バイト）まで（F-03「アバター画像」）。
const MAX_AVATAR_BYTES = 5 * 1024 * 1024
const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const AVATAR_EXTENSIONS = /\.(jpe?g|png|webp)$/i

// 画面が先に確かめる（種類の名前と大きさだけ。縦横はサーバーだけが確かめる）。通れば null、だめなら断りの文。
function checkAvatarFile(file: File): string | null {
  // 種類の名前がない（OS が付けなかった）ときは、名前の最後で見る。中身はサーバーが確かめる。
  const typeOk = file.type === '' ? AVATAR_EXTENSIONS.test(file.name) : AVATAR_TYPES.includes(file.type)
  if (!typeOk) {
    return TEXT.unsupported
  }
  if (file.size > MAX_AVATAR_BYTES) {
    return TEXT.tooLarge
  }
  return null
}

// もう一度送っても通らない、サーバーの断り（種類・大きさ・縦横）。「もう一度」を出さない。
const FINAL_UPLOAD_CODES = new Set(['avatar_unsupported', 'avatar_too_large', 'avatar_too_many_pixels'])

type AvatarDraft = { kind: 'keep' } | { kind: 'upload'; id: number; previewUrl: string } | { kind: 'remove' }

type DraftField = 'name' | 'emoji' | 'text' | 'avatar'

// typed：保存の結果を待つ間に、人が、送った値とちがう値にした欄。元の値と同じでも「変えた欄」に数える：
// 保存が入っていれば、元の値はもう「変えていない値」ではないため（G10。数えないと、打ち直した字が黙って消える）。
type Draft = { name: string; emoji: string; text: string; avatar: AvatarDraft; typed: ReadonlySet<DraftField> }

const NONE_TYPED: ReadonlySet<DraftField> = new Set()

type FieldErrors = { display_name?: string; status_emoji?: string; status_text?: string }

// アップロードの様子。failed の retry は「もう一度」で送り直すファイル（null なら「もう一度」を出さない）。失敗の文は、置き場が持つ。
type UploadState =
  | { status: 'idle' }
  | { status: 'uploading'; progress: number }
  | { status: 'failed'; retry: File | null }

type LoadState = { status: 'loading' } | { status: 'error'; failure: LoadFailure } | { status: 'ready' }

// 送った値とちがう欄（送っていない欄は、いつも入れない）。keys は、見る欄。
function typedAfter(d: Draft, sent: ProfileChanges | null, keys: readonly DraftField[]): Draft {
  if (sent === null) {
    return d
  }
  const typed = new Set(d.typed)
  const note = (key: DraftField, wasSent: boolean, same: boolean) => {
    if (wasSent && keys.includes(key)) {
      if (same) {
        typed.delete(key)
      } else {
        typed.add(key)
      }
    }
  }
  note('name', sent.displayName !== undefined, d.name === sent.displayName)
  note('emoji', sent.statusEmoji !== undefined, d.emoji === sent.statusEmoji)
  note('text', sent.statusText !== undefined, d.text === sent.statusText)
  note('avatar', sent.avatar !== undefined, isSentAvatar(d.avatar, sent))
  return { ...d, typed }
}

// 覚えていた欄を、読んだ値の上に当てる（覚えていなければ、そのまま）。sent は、結果を待っている保存で送った欄。
function withRememberedFields(d: Draft, r: ProfileDraftFields | null, sent: ProfileChanges | null): Draft {
  if (r === null) {
    return d
  }
  const keys: DraftField[] = []
  if (r.displayName !== undefined) {
    keys.push('name')
  }
  if (r.statusEmoji !== undefined) {
    keys.push('emoji')
  }
  if (r.statusText !== undefined) {
    keys.push('text')
  }
  return typedAfter({ ...d, name: r.displayName ?? d.name, emoji: r.statusEmoji ?? d.emoji, text: r.statusText ?? d.text }, sent, keys)
}

function draftOf(p: Profile): Draft {
  return { name: p.displayName, emoji: p.statusEmoji, text: p.statusText, avatar: { kind: 'keep' }, typed: NONE_TYPED }
}

// 変えた欄があるか。
function changedFields(base: Profile, d: Draft): ProfileChanges {
  const c: ProfileChanges = {}
  if (d.name !== base.displayName || d.typed.has('name')) {
    c.displayName = d.name
  }
  if (d.emoji !== base.statusEmoji || d.typed.has('emoji')) {
    c.statusEmoji = d.emoji
  }
  if (d.text !== base.statusText || d.typed.has('text')) {
    c.statusText = d.text
  }
  if (d.avatar.kind === 'upload') {
    c.avatar = { uploadId: d.avatar.id }
  } else if (d.avatar.kind === 'remove' && (base.avatarUrl !== null || d.typed.has('avatar'))) {
    c.avatar = { remove: true }
  }
  return c
}

// rebaseDraft は、サーバーの新しい値（next）を、入力中の下書き（d）に当てる（Q-200・Q-208）。
// sent は、結果を待っている保存（か、いま結果が出た保存）で送った欄。own は、この画面が送ったか。how は、何が起きたか：
//   read：読み直した（結果はまだ）／saved：入っていた／kept：入っていない・断られた／unknown：聞いても分からない
// 欄ごとに：
//   - 送ったあとで、人が別の値にした欄（typed）→ 入力を残す
//   - 送った欄：入っていた → next の値。ほかは、送った画面なら、欄にある字は送った字なので残す
//     （読み直しで決めない。決めるのは返事だけ。Q-679・G11）
//   - 変えていない欄（今の base（cur）と同じ）→ next の値に替える（ほかのタブの変更を取りこむ）
//   - それ以外（入力中に書き換えた）→ 入力を残す
// 送らなかった欄を古いまま残すと、次の保存で、ほかのタブの変更を黙って消すため。
// keepTyped：待つ間の印（typed）を残すか。サーバーの今の値が分かるまでは残す（消すと、元の値へ打ち直した字が、次の読み直しで黙って替わる）。
type Rebase = { sent: ProfileChanges | null; own: boolean; how: 'read' | 'saved' | 'kept' | 'unknown'; keepTyped: boolean }
function rebaseDraft(d: Draft, cur: Profile, next: Profile, { sent, own, how, keepTyped }: Rebase): Draft {
  const pick = (key: DraftField, mine: string, curVal: string, nextVal: string, sentVal: string | undefined) => {
    if (d.typed.has(key)) {
      return mine
    }
    if (sentVal !== undefined) {
      if (how === 'saved') {
        return nextVal
      }
      if (own) {
        return mine
      }
    }
    return mine === curVal ? nextVal : mine
  }
  let avatar = d.avatar
  if (how !== 'read') {
    const usedNow = how === 'saved' && sent !== null && isSentAvatar(avatar, sent)
    // 分からない時は、「外す」だけ取り消す：ほかの画面で付けた新しい画像を、見ないまま消さないため（Q-1000）。
    const undoRemove = avatar.kind === 'remove' && (next.avatarUrl === null || (how === 'unknown' && sent?.avatar !== undefined))
    if (usedNow || undoRemove) {
      avatar = { kind: 'keep' }
    }
  }
  return {
    name: pick('name', d.name, cur.displayName, next.displayName, sent?.displayName),
    emoji: pick('emoji', d.emoji, cur.statusEmoji, next.statusEmoji, sent?.statusEmoji),
    text: pick('text', d.text, cur.statusText, next.statusText, sent?.statusText),
    avatar,
    typed: keepTyped ? d.typed : NONE_TYPED,
  }
}

// 画像の下書きが、送った物のままか。
function isSentAvatar(a: AvatarDraft, sent: ProfileChanges): boolean {
  if (sent.avatar === undefined) {
    return false
  }
  return 'remove' in sent.avatar ? a.kind === 'remove' : a.kind === 'upload' && a.id === sent.avatar.uploadId
}

function sameAvatar(a: AvatarDraft, b: AvatarDraft): boolean {
  if (a.kind !== b.kind) {
    return false
  }
  return a.kind !== 'upload' || (b.kind === 'upload' && a.id === b.id)
}

// unsavedRef：保存していない変更があるかを、「戻る」に知らせる（MePage）。askBackRef：確かめを出し直す関数を、「戻る」に渡す。
export function ProfileSection({
  user,
  unsavedRef,
  askBackRef,
}: {
  user: User
  unsavedRef?: { current: boolean }
  askBackRef?: { current: () => void }
}) {
  const roster = useRoster()
  const { subscribe } = useRealtime()
  const aliveRef = useAliveRef()
  const { loggingOutUserId } = useAuth()
  const loggingOut = loggingOutUserId === user.id
  // 画像の下の文（画面の断り・送りの失敗・「使えなくなりました」）の出し先。
  const avatarFailures = useAvatarFailures()
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [base, setBase] = useState<Profile | null>(null)
  const [draft, setDraft] = useState<Draft>({ name: '', emoji: '', text: '', avatar: { kind: 'keep' }, typed: NONE_TYPED })
  const [upload, setUpload] = useState<UploadState>({ status: 'idle' })
  // 「画像を選びました。保存すると使われます。」を出しているか。
  const [picked, setPicked] = useState(false)
  // 保存の様子（置き場の写し）。mine は、この画面が送った保存か。
  // 置き場をじかに読まず、結果を当てるのと同じ所で写す：別々に描き直すと、「保存中でない・まだ変えた欄がある」に一瞬見えて、
  // 待たせてある移動の確かめが開いてしまう。
  const [save, setSave] = useState<{ stage: SaveView['stage']; mine: boolean }>({ stage: 'none', mine: false })
  // この画面が送った保存の、はじめの答え（締めの答えもふくむ）を待っている。
  const saving = save.mine && save.stage === 'sending'
  // 保存が飛んでいる・はじめの締めを待っている（開き直した画面でも）。この間は、画像を変えられない（返事で見本が決まるため）。
  const sending = save.stage === 'sending'
  const checking = save.stage === 'checking'
  const [saved, setSaved] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [saveError, setSaveError] = useState<SaveFailure | null>(null)
  // 絵文字を選ぶ部品を開いたボタン（開いていなければ null）。
  const [pickerAnchor, setPickerAnchor] = useState<HTMLElement | null>(null)

  // 返事が届いたときに今の値を読むための写し（返事を待つ間に書き換えた欄を、黙って消さないため）。
  const baseRef = useRef<Profile | null>(null)
  const draftRef = useRef(draft)
  useLayoutEffect(() => {
    baseRef.current = base
    draftRef.current = draft
  })
  // 2 回押しを止める（画面の書き換えを待たずに止める）。
  const savingRef = useRef(false)
  // この画面が送った保存の印（置き場の id）。
  const ownIdRef = useRef<string | null>(null)
  // 「分からない」で終わり、サーバーの今の値もまだ読めていない。読めるまで、待つ間の印（typed）を残す。
  const needReadRef = useRef(false)
  // 結果を待っている（まだ欄に当てていない）保存で送った欄。なければ null。
  const pendingSent = () => profileSave.current().sent
  const isOwn = (id: string | null) => id !== null && ownIdRef.current === id && !profileSave.isAway(id)
  // 進んでいるアップロード（やめる・画面を離れるときに止める）。
  const uploadRef = useRef<AvatarUploadHandle | null>(null)
  // 保存前のアップロードの番号（離れるときに消すよう頼む）。保存した・外した・頼んだら null。
  const draftUploadIdRef = useRef<number | null>(null)

  const nameRef = useRef<HTMLInputElement | null>(null)
  const textRef = useRef<HTMLInputElement | null>(null)
  const emojiRef = useRef<HTMLButtonElement | null>(null)
  const picker = useFilePicker()
  const fileButtonRef = useRef<HTMLButtonElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const ids = useId()

  // ---- 読む ----
  // いつ読むか・1 本ずつ読む・聞き直す・片づけは、共通の部品（lib/spreadReader.ts）が持つ。ここは、1 回の読みと当て方だけ。
  const retryButtonRef = useRef<HTMLButtonElement | null>(null)
  // サーバーの今の値を、欄に当てる（保存の結果はまだ）。
  const mergeRead = (p: Profile) => {
    const cur = baseRef.current
    if (cur === null) {
      return
    }
    const sent = pendingSent()
    // 待っている保存がなく、今の値が分かった：待つ間の印は、もう要らない（版が同じでも外す）。
    const keepTyped = sent !== null
    const typedDone = needReadRef.current && !keepTyped
    if (p.version <= cur.version) {
      if (typedDone && p.version === cur.version) {
        needReadRef.current = false
        setDraft((d) => ({ ...d, typed: NONE_TYPED }))
      }
      return
    }
    if (typedDone) {
      needReadRef.current = false
    }
    const rebase: Rebase = { sent, own: isOwn(profileSave.current().id), how: 'read', keepTyped }
    setDraft((d) => rebaseDraft(d, cur, p, rebase))
    // 写しもすぐ書き換える（次の読み直し・保存の返事が、描き直しの前に届いても、新しい base と比べるため）。
    baseRef.current = p
    setBase(p)
  }
  const read = (signal: AbortSignal): Promise<ReadOutcome> => {
    // 読めなかった。前に読めた値があれば、それを出したまま、ほかの画面と同じに読めるまで聞き直す（回数の上限はない。Q-587。
    // やめると、サーバーが直っても次の知らせまで古い値が残るため）。聞き直すのは、届かない・サーバーの中の失敗だけ。
    // まだ読めていない画面には「もう一度試す」が出ているので、自分からは聞き直さない。
    const failed = (failure: LoadFailure, err: ApiError): ReadOutcome => {
      const loaded = baseRef.current !== null
      if (!loaded) {
        setLoad({ status: 'error', failure })
      }
      return rereadOutcome(loaded, err)
    }
    return getMyProfile(signal)
      .then((res): ReadOutcome => {
        if (signal.aborted) {
          return 'stop'
        }
        if (!res.ok) {
          return failed(loadFailureOf(res.error.kind === 'http' ? res.error.code : undefined), res.error)
        }
        // 読んでいる間に保存の結果が出て、そちらのほうが新しければ、そちらを使う（古い返事で、保存できた値を隠さない）。
        const settled = profileSave.outcomeFor(profileSave.current().id)?.outcome
        const known = settled !== undefined && 'profile' in settled ? settled.profile : null
        const p = known !== null && known.version > res.data.version ? known : res.data
        roster?.apply(p)
        const cur = baseRef.current
        if (cur === null) {
          // 初めて読めた。ログインが切れて移る前に変えていた欄があれば、戻す（同じ人がログインし直した。Q-320）。
          baseRef.current = p
          setBase(p)
          setDraft(withRememberedFields(draftOf(p), readProfileDraft(user.id), pendingSent()))
          // 読めなかった画面が、つなぎ直して自分で開いたとき：「もう一度試す」は消えるので、フォーカスを見出しへ移す。
          if (retryButtonRef.current !== null && document.activeElement === retryButtonRef.current) {
            headingRef.current?.focus()
          }
          setLoad({ status: 'ready' })
          return 'ok'
        }
        // 読み直した。変えていない欄だけ替える。行き違いで届いた古い返事では書き換えない（Q-208）。
        mergeRead(p)
        return 'ok'
      })
      .catch((err: unknown): ReadOutcome => (signal.aborted || isAbortError(err) ? 'stop' : failed('network', { kind: 'network' })))
  }
  const reader = useSpreadReader({ part: 'myProfile', read })
  useEffect(() => {
    void reader.now()
  }, [reader])

  // ほかのタブで変わった（自分の profile の知らせ）・つなぎ直した（resync）：読み直して、変えていない欄だけ替える。
  // resync は全員に同時に来るのでずらす。自分の profile は自分のタブにだけ来るので、待たずに読む（Q-582）。
  // ただし読んでいる途中なら、その読みはやめず、終わってからもう 1 回読む（Q-583）。つなぎ直した時だけは、前の読みを捨てて読み直す（Q-654）。
  useEffect(
    () =>
      subscribe((event) => {
        const own = event.type === 'profile' && event.userId === user.id
        if (!own && event.type !== 'resync') {
          return
        }
        if (own && !reader.busy) {
          void reader.now()
        } else {
          reader.soon(isReconnect(event))
        }
      }),
    [subscribe, user.id, reader],
  )

  const changes = base === null ? {} : changedFields(base, draft)
  const uploading = upload.status === 'uploading'
  // 前の保存の結果が出るまでは、次の保存を始めない（Q-1003）。鍵を待つ間もふくむ。
  const saveWaits = sending || checking || save.stage === 'locking'
  // 変えた欄がある（アップロードの途中も、選んだ画像を捨てることになるので、変えたものとして扱う）。
  const dirty = Object.keys(changes).length > 0 || uploading
  const saveBlocked = saveWaits || loggingOut || uploading || !dirty
  const dirtyRef = useRef(dirty)
  // 変えた欄（画像のほか）を、変えた欄がある間はタブに覚える。なくなったら消す（Q-320。lib/profileDraft.ts）。
  // 読み終わる前（base がない）は、覚えたものを読む前なので、触らない。
  const rememberKey = base === null ? null : JSON.stringify({ n: changes.displayName, e: changes.statusEmoji, t: changes.statusText })
  useEffect(() => {
    if (rememberKey === null) {
      return
    }
    const c = JSON.parse(rememberKey) as { n?: string; e?: string; t?: string }
    if (c.n === undefined && c.e === undefined && c.t === undefined) {
      clearProfileDraft(user.id)
      return
    }
    writeProfileDraft(user.id, { displayName: c.n, statusEmoji: c.e, statusText: c.t })
  }, [rememberKey, user.id])
  useLayoutEffect(() => {
    dirtyRef.current = dirty
    // 保存が終わった印は、変えた欄の写しと同時に直す。返事が届いた時にすぐ消すと、描き直すまでの間は「変えた欄なし・保存中でもない」に
    // 見え、待つ間に元の値へ打ち直した欄が、確かめなしに消える（Q-679）。
    if (!saving) {
      savingRef.current = false
    }
    if (unsavedRef !== undefined) {
      unsavedRef.current = dirty || saving
    }
  })

  // ---- 離れる ----
  // 手放した保存前のアップロードを、消すよう頼む。
  // ただし、いま返事を待っている保存で送った画像は、頼まない：保存と先着の争いになり、「保存する」を押したのに断られる
  // （保存されなかった時に残る分は、次の保存か 24 時間の片づけが消す）。
  const releaseUpload = useCallback((id: number | null, ask: (id: number) => void = deleteAvatarUpload) => {
    const now = profileSave.current()
    const flying = now.inFlight ? now.sent?.avatar : undefined
    if (id !== null && !(flying !== undefined && 'uploadId' in flying && flying.uploadId === id)) {
      ask(id)
    }
  }, [])
  // 保存前のアップロードを捨てる（アップロードの途中ならやめ、できていたら消すよう頼む）。
  const discardUpload = useCallback(() => {
    uploadRef.current?.abort()
    uploadRef.current = null
    const id = draftUploadIdRef.current
    draftUploadIdRef.current = null
    releaseUpload(id)
  }, [releaseUpload])

  // 画面が消えた：この画面が送った保存の結果は、上の枠に出す。
  useEffect(
    () => () => {
      if (ownIdRef.current !== null) {
        profileSave.leave(ownIdRef.current)
      }
    },
    [],
  )
  // 画面が消える（ほかの画面へ移った・ログアウトした）：途中のアップロードをやめ、保存前のものを消すよう頼む。
  useEffect(() => () => discardUpload(), [discardUpload])
  // タブを閉じる・読み込み直す：変えた欄があればブラウザの確かめ。閉じたら保存前のものを消すよう頼む。
  useEffect(() => {
    function onBeforeUnload(e: BeforeUnloadEvent) {
      if (dirtyRef.current || savingRef.current) {
        e.preventDefault()
        // 古いブラウザは returnValue で確かめを出す。
        e.returnValue = ''
      }
    }
    function onPageHide(event: PageTransitionEvent) {
      // タブを閉じる・読み込み直す：変えた欄は捨てる決まり（ブラウザの確かめで「離れる」を選んだ）。覚えたものも消す。
      // ただし、ブラウザの一時保存（bfcache）に入るだけのとき（persisted）は、戻ってくると同じ画面が続くので、覚えは残す
      // （戻ったあとにログインが切れても、変えた欄を戻せるように。Q-320）。
      // 保存前の画像も同じ：戻ってきた画面の見本がなくならないよう、入るだけのときは頼まない。
      if (!event.persisted) {
        clearProfileDraft(user.id)
        releaseUpload(draftUploadIdRef.current, deleteAvatarUploadOnUnload)
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [user.id, releaseUpload])

  // アプリの中の移動（「戻る」「設定へ」などのリンク・ブラウザの「戻る」・プログラムからの移動）は、
  // 変えた欄があれば、移る前に止めて確かめる（F-03「アプリの中の移動」・Q-226）。
  // 移ろうとしたときにフォーカスがあったもの（押したリンク）を覚え、「残る」でそこへ戻す。止める・移るは lib/useLeaveGuard.ts。
  // 保存の応答を待つ間は、変えた欄がなくても止める：送った欄を元の値へ打ち直していると「変えた欄なし」に見えるが、
  // 保存が済むと、打ち直した値が「変えた欄」になる（止めないと、打ち直した値が黙って捨てられる）。
  const mustAsk = useCallback(() => dirtyRef.current || savingRef.current, [])
  const { stage: leaveStage, proceed: leaveNow, stay, reconsider, isGoing, askBack } = useLeaveGuard(mustAsk)
  useLayoutEffect(() => {
    if (askBackRef !== undefined) {
      askBackRef.current = askBack
    }
  }, [askBackRef, askBack])
  // 「移る」で移り終わった時だけ、タブに覚えた欄を消す（Q-320）。押した時に消すと、移れなかった時に、入力の控えがなくなる。
  useEffect(
    () => () => {
      if (isGoing()) {
        clearProfileDraft(user.id)
      }
    },
    [user.id, isGoing],
  )
  // 保存の返事を待っている間は、確かめを出さずに保存が終わるのを待つ（下の効果で、終わったら決める）。
  // 保存中に「移る」で保存前の画像を消すと、保存と消すのが先着の争いになり、「移ると消えます」なのに保存されることがあるため。
  // 変えた欄がないときも出さない（下の効果が、移るか残るかをすぐ決める。一瞬だけ出すと、フォーカスが窓へ移ってから行き場をなくす）。
  const leaving = leaveStage !== null && !saving && dirty
  // 最後の保存が失敗したか。止めている移動の保存が終わったときに 1 回だけ見る。
  const saveFailedRef = useRef(false)
  // 止めた移動の確かめを、実際に画面に出したか（止めた移動がなくなる・保存を始める、で消す）。
  // 出したあとは、打ち直しなどで変えた欄がなくなっても、人が「移る」を押さずに移らない（Q-982）。
  const askShownRef = useRef(false)
  // 保存の返事を待つ間に、画像の失敗の知らせが出たか。見ないうちに移らない（Q-983）。saveFailedRef と同じく、1 回だけ見る。
  const avatarFailedRef = useRef(false)
  // 確かめの中にフォーカスがあるか。変えた欄がなくなると確かめは先に消えるので、消える前に覚えておく。
  const focusInConfirmRef = useRef(false)
  useLayoutEffect(() => {
    if (leaveStage === null) {
      askShownRef.current = false
    } else if (leaving) {
      askShownRef.current = true
    }
  })
  // 移ろうとして押したものへ戻す（画面に残っていれば）。ブラウザの「戻る」などで、押したものがないときは見出しへ。
  const focusBack = useCallback((target: HTMLElement | null) => {
    if (target !== null && target.isConnected && target !== document.body) {
      target.focus()
    } else {
      headingRef.current?.focus()
    }
  }, [])
  useEffect(() => {
    if (saving) {
      return
    }
    const failed = saveFailedRef.current
    saveFailedRef.current = false
    const avatarFailed = avatarFailedRef.current
    avatarFailedRef.current = false
    if (leaveStage !== 'asked' || dirty) {
      return
    }
    if (failed || avatarFailed || askShownRef.current) {
      // 変えた欄はないが、そのまま移ると困る：失敗の理由（保存・画像）を見ないうちに移る／確かめに答える前に移る。
      // この画面に残る（もう一度押せば、確かめなしで移れる）。止めた移動は必ず捨てる：残すと、次に 1 字打った時に、
      // 古い確かめが急に出てフォーカスを奪う。
      const inConfirm = focusInConfirmRef.current
      focusInConfirmRef.current = false
      const target = stay()
      // 確かめと一緒に行き場をなくしたフォーカスだけを戻す。欄を打っている人のフォーカスは動かさない。
      if (inConfirm) {
        focusBack(target)
      }
      return
    }
    // 保存が終わって、もう変えた欄がない（全部保存できた）：確かめずにそのまま移る。
    leaveNow()
  }, [leaveStage, saving, dirty, leaveNow, stay, focusBack])

  // 確かめを閉じる（「残る」・Esc）。止めた移動を取りやめ、押したものへフォーカスを戻す。
  // 画面ごと移った（'move'）ときは、もう止めた移動が済んでいて、確かめは画面から消える。何もしない。
  function onLeaveClose(reason: ConfirmCloseReason) {
    if (reason === 'move') {
      return
    }
    focusBack(stay())
  }

  // ---- 欄を変える ----
  // どこかの欄を変えたら、「保存しました。」は消す（S-08）。
  function edit(next: Partial<Draft>) {
    // 移り終わる前にまた変えた分は、もう一度確かめる。
    reconsider()
    setSaved(false)
    const sent = pendingSent()
    setDraft((d) => typedAfter({ ...d, ...next }, sent, Object.keys(next) as DraftField[]))
  }

  function closePicker(emoji: string | null, reason: PickerCloseReason, stamp: EmojiStamp | null = null) {
    setPickerAnchor(null)
    if (emoji !== null) {
      edit({ emoji })
      if (stamp !== null) {
        // 欄に入った所で数える（保存の前。ほかの入力欄と同じ。F-17）。
        noteEmojiUsed(stamp, emoji)
      }
      setFieldErrors((f) => ({ ...f, status_emoji: undefined }))
    }
    if (emoji !== null || reason === 'esc') {
      emojiRef.current?.focus()
    } else if (reason === 'outside') {
      refocusAfterOutsidePress(() => emojiRef.current?.focus({ preventScroll: true }))
    }
  }

  // ---- アバター ----
  // 画像の失敗の知らせを出したら、保存の返事を待っている間かを覚える（返事のあと、見ないうちに移らないため）。
  function noteAvatarFailure() {
    if (savingRef.current) {
      avatarFailedRef.current = true
    }
  }

  // 新しいアップロードをやめた・失敗したあとで、見本の「前に選んだ保存前の画像」がまだあるかを確かめる（Q-286）。
  // ほかのタブで、あとから選んだ画像を保存した・24 時間たったときは、もうない（Q-909）。
  // ないと分かったら、見本を保存済みの画像に戻して「選び直してください」と出す（保存のときに断られる前に知らせる）。
  function recheckPreviousUpload() {
    const prev = draftRef.current.avatar
    if (prev.kind !== 'upload') {
      return
    }
    void checkAvatarUpload(prev.id).then((state) => {
      // 分からないときは何もしない（保存のときに断られて戻る。Q-232）。
      if (state !== 'gone' || !aliveRef.current) {
        return
      }
      // 確かめている間に、選び直した（次のアップロード）・保存を始めた・外した・別の画像になったら、そちらに任せる。
      if (uploadRef.current !== null || savingRef.current || !sameAvatar(draftRef.current.avatar, prev)) {
        return
      }
      // 結果を待っている保存で送った画像：アバターになったので、もうないのかもしれない。結果が出た時に決める。
      const sent = pendingSent()
      if (sent !== null && isSentAvatar(prev, sent)) {
        return
      }
      // 次のアップロードの成功と、この返事が続けて着くと、見本の写し（draftRef）はまだ前の画像のまま（描き直しのあとで
      // 変わる）。覚えている番号は、その場で変わるので、番号でも見る：見ないと、使える新しい画像の番号を忘れてしまう。
      if (draftUploadIdRef.current !== prev.id) {
        return
      }
      draftUploadIdRef.current = null
      setPicked(false)
      setDraft((d) => (sameAvatar(d.avatar, prev) ? { ...d, avatar: { kind: 'keep' } } : d))
      // 送りの失敗の文が出ていれば、これに替わる（同じ鍵。前の画像が消えたほうが大事なので。「もう一度」は残る）。
      avatarFailures.unavailable(TEXT.unavailable)
    })
  }

  // 画像を変えられない間か（保存の返事・はじめの確かめを待っている。開き直した画面でも）。描き直しを待たずに見る。
  function imageLocked(): boolean {
    return savingRef.current || profileSave.current().stage === 'sending'
  }

  function startUpload(file: File) {
    // 移り終わる前に選んだ画像も、確かめなしに捨てない。
    reconsider()
    const send = avatarFailures.beginSend()
    setPicked(false)
    setSaved(false)
    uploadRef.current?.abort()
    const handle = uploadAvatar(file, (ratio) => {
      if (uploadRef.current === handle) {
        setUpload({ status: 'uploading', progress: ratio })
      }
    })
    uploadRef.current = handle
    setUpload({ status: 'uploading', progress: 0 })
    void handle.result.then((res) => {
      // やめた・次のアップロードに替わったものの返事は使わない。
      if (uploadRef.current !== handle || !aliveRef.current) {
        return
      }
      uploadRef.current = null
      if ('aborted' in res) {
        setUpload({ status: 'idle' })
        return
      }
      if (res.ok) {
        send.done()
        // 見本が新しい画像に替わるので、前の保存前のアップロードを手放す（F-03「画像を選び直したとき」・Q-908）。
        releaseUpload(draftUploadIdRef.current)
        draftUploadIdRef.current = res.data.id
        setUpload({ status: 'idle' })
        setDraft((d) => ({ ...d, avatar: { kind: 'upload', id: res.data.id, previewUrl: res.data.previewUrl } }))
        setPicked(true)
        return
      }
      const err = res.error
      const fail = (message: string, retry: File | null) => {
        send.fail(message, err)
        noteAvatarFailure()
        setUpload({ status: 'failed', retry })
      }
      if (err.kind === 'network') {
        fail(TEXT.upNetwork, file)
      } else if (err.status >= 500) {
        fail(TEXT.upServer, file)
      } else if (FINAL_UPLOAD_CODES.has(err.code)) {
        fail(err.message !== '' ? err.message : TEXT.unsupported, null)
      } else {
        // 短い時間に選びすぎた・同時に送りすぎた（429。機能定義書の 2.6）ときは、待てば通るので「もう一度」も出す。
        fail(actionErrorMessage(err, TEXT.upServer), err.status === 429 ? file : null)
      }
      // 見本が前の画像に戻ったので、まだ使えるかを確かめる。
      recheckPreviousUpload()
    })
  }

  function onFileChange(input: HTMLInputElement) {
    const file = input.files?.[0]
    // 同じファイルをもう一度選んでも、変わったと分かるよう空にする。
    input.value = ''
    if (file === undefined) {
      return
    }
    const problem = checkAvatarFile(file)
    if (problem !== null) {
      // 前の画像を送っている途中・送りの失敗は、そのまま（断ったのは、いま選んだ画像だけ。Q-996）。
      setPicked(false)
      avatarFailures.refuse(problem)
      noteAvatarFailure()
      return
    }
    startUpload(file)
  }

  function onPickButton() {
    if (imageLocked()) {
      // 保存の返事を待つ間は変えない（返事で見本が決まるため。理由はボタンの下に出す）。
      return
    }
    if (uploading) {
      // 「アップロードをやめる」：送るのをやめ、見本を前の画像のまま（下書きは替えていない）にする。
      uploadRef.current?.abort()
      uploadRef.current = null
      avatarFailures.cancelSend()
      setUpload({ status: 'idle' })
      // 見本が前の画像に戻ったので、まだ使えるかを確かめる（Q-286）。
      recheckPreviousUpload()
      return
    }
    // ファイルを選ぶ窓。開いている間の 2 回目の押しは何もしない（U-05 ②・Q-316）。
    picker.open()
  }

  function removeImage() {
    if (imageLocked()) {
      return
    }
    // 選んだばかりの保存前のアップロードは、もう使わないので消すよう頼む。
    const id = draftUploadIdRef.current
    draftUploadIdRef.current = null
    releaseUpload(id)
    // 押したボタンは次の描画で消えるので、消える前に、いつもある「画像を選ぶ」へフォーカスを移す。
    // 描画のあと（requestAnimationFrame）に移すと、その間フォーカスがどこにもなくなる（フォーカスの迷子）。
    fileButtonRef.current?.focus()
    setPicked(false)
    // 結果を待っている保存で画像を送っていれば、入っているかもしれないので、元の画像がなくても「外す」として持つ。
    const hasSaved = (base !== null && base.avatarUrl !== null) || pendingSent()?.avatar !== undefined
    edit({ avatar: hasSaved ? { kind: 'remove' } : { kind: 'keep' } })
  }

  // ---- 保存 ----
  function startSave() {
    if (saveBlocked || savingRef.current || base === null) {
      return
    }
    const id = profileSave.start(user.id, base.version, changes, (p) => roster?.apply(p))
    if (id === null) {
      return
    }
    ownIdRef.current = id
    savingRef.current = true
    // 移り終わる前に保存した：保存が済むまで待つ。
    reconsider()
    // 人が「保存する」を選んだ：確かめに答えたのと同じなので、全部保存できたら、そのまま移る。
    askShownRef.current = false
    avatarFailedRef.current = false
    setSaveError(null)
    setSaved(false)
    setSave({ stage: 'sending', mine: true })
  }

  // 置き場が変わった。様子を写し、出せる結果があれば欄に当てる。
  const onSaveChange = () => {
    const now = profileSave.current()
    if (now.latest !== null) {
      mergeRead(now.latest)
    }
    // 移っている途中の結果は、当てずに待つ：画面が消えれば上の枠に、移れずに残ればここに出す（G6）。
    const got = isGoing() ? null : profileSave.outcomeFor(now.id)
    const mine = isOwn(now.id)
    if (got !== null && now.sent !== null && baseRef.current !== null) {
      const { kind } = got.outcome
      // 今の値の付かない「分からない」（と、その値をまだ読めていない間の断り）：印を残し、すぐ読み直す。
      const noValue = !('profile' in got.outcome) || got.outcome.profile === null
      const keepTyped = noValue && (kind === 'unknown' || (kind === 'refused' && needReadRef.current))
      applyValues(got.outcome, { sent: now.sent, own: mine, how: kind === 'refused' || kind === 'notSaved' ? 'kept' : kind, keepTyped })
      needReadRef.current = keepTyped
      if (mine) {
        showOutcome(got.outcome, got.cause, now.sent)
        profileSave.take(got.id)
      } else if (got.replacesWait) {
        // 開き直したこの画面に、「まだ確かめられません」が出ていた。その文を、答えに替える（G7 ①）。
        setSaveError(SAVE_NOT_DONE)
        profileSave.take(got.id)
      } else {
        profileSave.markApplied(got.id)
      }
      if (keepTyped) {
        void reader.now()
      }
    }
    const after = profileSave.current()
    if (after.stage === 'done' && mine) {
      // 結果はあるが、まだ出せない（ログアウトの返事待ち・移っている途中）：前の様子のまま待つ。
      return
    }
    if (after.stage === 'checking' && mine && savingRef.current) {
      // 移る頼みを待たせていたら、移らずに、この文を見せる。
      saveFailedRef.current = true
    }
    setSave({ stage: after.stage, mine: mine && after.id !== null })
  }
  const onSaveChangeRef = useRef(onSaveChange)
  useLayoutEffect(() => {
    onSaveChangeRef.current = onSaveChange
  })
  const ready = load.status === 'ready'
  useLayoutEffect(() => {
    const run = () => onSaveChangeRef.current()
    const stop = profileSave.subscribe(run)
    run()
    return stop
    // 読めた時・移るのをやめた時にも見る（待たせてある結果があるかもしれない）。
  }, [ready, leaveStage])
  useLayoutEffect(() => (ready ? profileSave.ready() : undefined), [ready])
  useLayoutEffect(() => profileSave.attach(), [])

  // 結果の値を、欄に当てる。
  function applyValues(outcome: SaveOutcome, rebase: Rebase) {
    const cur = baseRef.current
    if (cur === null) {
      return
    }
    const p = 'profile' in outcome ? outcome.profile : null
    if (p !== null) {
      roster?.apply(p)
    }
    // 返事を待つ間に、ほかのタブの保存のあとの値（版が大きい）を読み直していたら、そちらを正にする（Q-208）。
    // 古い返事で base を戻すと、フォームがサーバーとちがう値のまま「変えていない」扱いになるため。
    const next = p !== null && p.version >= cur.version ? p : cur
    setDraft((d) => rebaseDraft(d, cur, next, rebase))
    baseRef.current = next
    setBase(next)
  }

  // この画面が送った保存の結果を、文と欄に出す。
  function showOutcome(outcome: SaveOutcome, cause: 'network' | 'server', sent: ProfileChanges) {
    if (savingRef.current) {
      saveFailedRef.current = outcome.kind !== 'saved'
    }
    const sentUpload = sent.avatar !== undefined && 'uploadId' in sent.avatar ? sent.avatar.uploadId : null
    if (outcome.kind === 'saved') {
      if (sentUpload !== null && draftUploadIdRef.current === sentUpload) {
        // そのアップロードはアバターになった（消すよう頼まない）。
        draftUploadIdRef.current = null
      }
      setFieldErrors({})
      setSaveError(null)
      // 返事を待つ間に別の画像を選んでいたら（番号が残っている）、「画像を選びました」は残す：まだ保存していない。
      if (draftUploadIdRef.current === null) {
        setPicked(false)
      }
      setSaved(true)
      return
    }
    if (outcome.kind !== 'refused') {
      setFieldErrors({})
      setSaveError(outcome.kind === 'unknown' ? SAVE_UNKNOWN : SAVE_FAILED[cause])
      return
    }
    const err = outcome.error ?? { kind: 'network' as const }
    if (err.kind === 'http' && err.code === 'validation' && err.fields !== undefined) {
      // 応答を待つ間に書き換えた欄には、前の値の理由を付けない（今の値の間違いではない。Q-548）。理由は、まとめて上に出す。
      const now = draftRef.current
      const under = (reason: string | undefined, unchanged: boolean) => (unchanged ? reason : undefined)
      const f: FieldErrors = {
        display_name: under(err.fields.display_name, now.name === sent.displayName),
        status_emoji: under(err.fields.status_emoji, now.emoji === sent.statusEmoji),
        status_text: under(err.fields.status_text, now.text === sent.statusText),
      }
      setFieldErrors(f)
      const others = [
        f.display_name === undefined ? err.fields.display_name : undefined,
        f.status_emoji === undefined ? err.fields.status_emoji : undefined,
        f.status_text === undefined ? err.fields.status_text : undefined,
      ].filter((reason) => reason !== undefined)
      if (others.length > 0) {
        const text = `保存できませんでした。書き換える前の値：${others.join(' ')}`
        setSaveError({ long: text, short: text })
      }
      // 最初の断りの欄へフォーカス（上から：表示名 → 絵文字 → 文）。
      if (f.display_name !== undefined) {
        nameRef.current?.focus()
      } else if (f.status_emoji !== undefined) {
        emojiRef.current?.focus()
      } else if (f.status_text !== undefined) {
        textRef.current?.focus()
      }
      if (others.length > 0 || Object.values(f).some((v) => v !== undefined)) {
        return
      }
    }
    if (err.kind === 'http' && err.code === 'avatar_upload_unavailable') {
      if (draftUploadIdRef.current !== sentUpload || uploadRef.current !== null) {
        // 待つ間に次の画像を選んだ（できた・まだ送っている）。断られたのは前の画像なので、いまの見本・番号・フォーカスは
        // 触らず、保存できなかったことを「保存する」の近くに出す。見本でなく番号で見るのは、見本は描き直しのあとで変わるため。
        setFieldErrors({})
        setSaveError(SAVE_FAILED.oldImage)
        return
      }
      // 見本を保存前のアバターに戻し、見本の下に文。ほかの欄の入力は残す（保存全体が断られた）。
      draftUploadIdRef.current = null
      setPicked(false)
      setDraft((d) => (isSentAvatar(d.avatar, sent) ? { ...d, avatar: { kind: 'keep' } } : d))
      avatarFailures.unavailable(TEXT.unavailable)
      // 断られた欄（アバター）へフォーカス（S-08「断られた最初の欄」。アバターは一番上の欄）。
      fileButtonRef.current?.focus()
      return
    }
    setFieldErrors({})
    if (err.kind === 'network') {
      setSaveError(SAVE_FAILED.network)
    } else if (err.status >= 500) {
      setSaveError(SAVE_FAILED.server)
    } else {
      const long = actionErrorMessage(err, TEXT.saveServer)
      const short = err.status === 429 ? SAVE_TOO_MANY_SHORT : long === TEXT.saveServer ? SAVE_FAILED.server.short : long
      setSaveError({ long, short })
    }
  }

  // ---- 見た目 ----
  const headingId = `${ids}-heading`
  if (load.status !== 'ready' || base === null) {
    return (
      <section className="settings-section" aria-labelledby={headingId}>
        {/* tabIndex -1：「もう一度試す」が消えたときのフォーカスの行き先（Tab では止まらない）。 */}
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>
          プロフィール
        </h2>
        {load.status === 'error' ? (
          <>
            <p role="alert" className="alert-box">
              {loadFailureMessage(load.failure)}
            </p>
            <button
              ref={retryButtonRef}
              type="button"
              className="secondary"
              onClick={() => {
                // 押したボタンは消えるので、フォーカスを見出しへ移す。
                headingRef.current?.focus()
                setLoad({ status: 'loading' })
                void reader.now()
              }}
            >
              もう一度試す
            </button>
          </>
        ) : (
          <p className="sub">読み込んでいます…</p>
        )}
      </section>
    )
  }

  const shownUrl = draft.avatar.kind === 'upload' ? draft.avatar.previewUrl : draft.avatar.kind === 'remove' ? null : base.avatarUrl
  const hasImage = shownUrl !== null
  const saveReasonId = `${ids}-save-reason`
  const avatarWaitId = `${ids}-avatar-wait`
  const saveReason = sending
    ? null
    : saveWaits
      ? TEXT.waitCheck
      : loggingOut
        ? TEXT.waitLogout
        : uploading
          ? TEXT.waitUpload
          : !dirty
            ? TEXT.noChange
            : null
  const nameErrorId = `${ids}-name-error`
  const textErrorId = `${ids}-text-error`
  const emojiErrorId = `${ids}-emoji-error`
  const statusLine = uploading ? TEXT.uploading : picked ? TEXT.picked : ''
  const percent = upload.status === 'uploading' ? Math.round(upload.progress * 100) : 0

  return (
    <section className="settings-section profile-section" aria-labelledby={headingId}>
      <h2 id={headingId} ref={headingRef} tabIndex={-1}>
        プロフィール
      </h2>

      {/* 1. アバター */}
      <div className="profile-avatar-row">
        <div className="profile-avatar-sample">
          {uploading && (
            <div
              className="attach-progress"
              role="progressbar"
              aria-label="アップロードの進み具合"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
            >
              <span style={{ width: `${percent}%` }} />
            </div>
          )}
          <Avatar
            userId={base.id}
            displayName={base.displayName}
            avatarUrl={base.avatarUrl}
            src={shownUrl}
            size={96}
            label={`アバター（${base.displayName}）`}
          />
        </div>
        <div className="profile-avatar-actions">
          <div className="invite-actions">
            <button
              type="button"
              className="secondary"
              ref={fileButtonRef}
              // 同じボタンのまま役が替わる。続けて押した 2 回目が、替わった役を動かさないための印（lib/repeatPress.ts。Q-815）。
              data-press={uploading ? 'stop' : 'pick'}
              onClick={onPickButton}
              aria-disabled={sending || undefined}
              aria-describedby={sending ? avatarWaitId : undefined}
            >
              {uploading ? 'アップロードをやめる' : '画像を選ぶ'}
            </button>
            {hasImage && !uploading && (
              <button
                type="button"
                className="secondary"
                onClick={removeImage}
                aria-disabled={sending || undefined}
                aria-describedby={sending ? avatarWaitId : undefined}
              >
                画像を外す
              </button>
            )}
          </div>
          <input
            ref={picker.inputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            hidden
            tabIndex={-1}
            onChange={(e) => onFileChange(e.currentTarget)}
          />
          {sending && (
            <p id={avatarWaitId} className="sub">
              {TEXT.waitSave}
            </p>
          )}
          <p className="sub">{TEXT.hint}</p>
        </div>
      </div>
      <p role="status" className="sub status-line">
        {statusLine}
      </p>
      <FailureList match={AVATAR_FAILURE_KEYS} focusAfter={() => fileButtonRef.current?.focus()} />
      {avatarFailures.sendShown && upload.status === 'failed' && upload.retry !== null && (
        <div>
          <button
            type="button"
            className="secondary"
            aria-disabled={sending || undefined}
            aria-describedby={sending ? avatarWaitId : undefined}
            onClick={() => {
              if (upload.status === 'failed' && upload.retry !== null && !imageLocked()) {
                // 「もう一度」は消えるので、フォーカスを「アップロードをやめる」（同じボタン）へ。
                fileButtonRef.current?.focus()
                startUpload(upload.retry)
              }
            }}
          >
            もう一度
          </button>
        </div>
      )}

      {/* 2. ユーザー ID（変えられない） */}
      <div className="field">
        <span className="field-label">ユーザー ID</span>
        <p className="profile-login-id">
          <span>@{base.loginId}</span> <span className="sub">{TEXT.idFixed}</span>
        </p>
      </div>

      {/* 3. 表示名 */}
      <div className="field">
        <label htmlFor={`${ids}-name`}>表示名</label>
        <input
          id={`${ids}-name`}
          ref={nameRef}
          type="text"
          value={draft.name}
          autoComplete="nickname"
          onChange={(e) => {
            edit({ name: e.target.value })
          }}
          aria-invalid={fieldErrors.display_name !== undefined}
          aria-describedby={fieldErrors.display_name !== undefined ? nameErrorId : undefined}
        />
        {fieldErrors.display_name !== undefined && (
          <p id={nameErrorId} className="field-error" role="alert">
            {fieldErrors.display_name}
          </p>
        )}
      </div>

      {/* 4. ステータス（絵文字と文） */}
      <div className="field">
        <span className="field-label" id={`${ids}-status-label`}>
          ステータス
        </span>
        <div className="profile-status-row">
          <button
            type="button"
            className="secondary profile-emoji-button"
            ref={emojiRef}
            aria-label={draft.emoji !== '' ? `ステータスの絵文字：${draft.emoji}` : undefined}
            aria-expanded={pickerAnchor !== null}
            aria-describedby={fieldErrors.status_emoji !== undefined ? emojiErrorId : undefined}
            onClick={(e) => setPickerAnchor(pickerAnchor === null ? e.currentTarget : null)}
          >
            {draft.emoji !== '' ? draft.emoji : '絵文字を選ぶ'}
          </button>
          {draft.emoji !== '' && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                edit({ emoji: '' })
                // ボタンが消えるので、絵文字のボタンへ。
                emojiRef.current?.focus()
              }}
            >
              絵文字を外す
            </button>
          )}
          <input
            ref={textRef}
            type="text"
            className="profile-status-text"
            value={draft.text}
            placeholder="例：会議中"
            aria-label="ステータスの文"
            onChange={(e) => edit({ text: e.target.value })}
            aria-invalid={fieldErrors.status_text !== undefined}
            aria-describedby={fieldErrors.status_text !== undefined ? textErrorId : undefined}
          />
        </div>
        {fieldErrors.status_emoji !== undefined && (
          <p id={emojiErrorId} className="field-error" role="alert">
            {fieldErrors.status_emoji}
          </p>
        )}
        {fieldErrors.status_text !== undefined && (
          <p id={textErrorId} className="field-error" role="alert">
            {fieldErrors.status_text}
          </p>
        )}
      </div>
      {pickerAnchor !== null && (
        <EmojiPicker
          userId={user.id}
          anchor={pickerAnchor}
          onPick={(emoji, stamp) => closePicker(emoji, 'esc', stamp)}
          onClose={(reason) => closePicker(null, reason)}
        />
      )}

      {/* 保存しないで離れるときの確かめ（「保存する」の上。S-08） */}
      <div
        className="leave-confirm-host"
        onFocus={() => {
          focusInConfirmRef.current = true
        }}
        onBlur={(e) => {
          // ほかの窓・タブへ移った時も blur が来る（移り先は空）。その時は document.activeElement が確かめの中のままなので、
          // 「中にいる」を保つ：その間に確かめが閉じた時、戻ってきた人のフォーカスを、行き場のないままにしない。
          const host = e.currentTarget
          if (!host.contains(e.relatedTarget) && !host.contains(document.activeElement)) {
            focusInConfirmRef.current = false
          }
        }}
      >
        <ConfirmBox
          open={leaving}
          question={checking ? TEXT.leaveChecking : TEXT.leaveConfirm}
          actLabel="移る"
          cancelLabel="残る"
          // 保存前のアップロード・途中のもの・タブに覚えた欄は、移り終わって画面が消える時に消す
          //（押した時に消すと、移れずに残った時に、画面の欄と食いちがう）。
          onAct={leaveNow}
          onClose={onLeaveClose}
          // 戻し先は onLeaveClose が、閉じる前にその場で移す（押したリンク、なければ見出し。どちらもいつも画面にある）。
          // ここは、それが済まなかったときの見出し。
          returnFocus={() => headingRef.current}
          // 同じ画面のまま移って閉じ、行き場がなくなったら「プロフィール」の見出しへ（Q-335）。
          onMoveFocusLost={() => headingRef.current?.focus()}
        />
      </div>

      {/* 5. 保存する */}
      {saveError !== null && (
        <p role="alert" className="alert-box">
          {Object.keys(changes).length > 0 ? saveError.long : saveError.short}
        </p>
      )}
      <p role="status" className="sub status-line">
        {checking ? TEXT.checking : saved ? TEXT.saved : ''}
      </p>
      <div>
        <button
          type="button"
          className="primary"
          aria-disabled={saveBlocked}
          aria-describedby={saveReason !== null ? saveReasonId : undefined}
          onClick={startSave}
        >
          {sending ? TEXT.saving : '保存する'}
        </button>
        {saveReason !== null && (
          // 「変えたところはありません。」は読み上げだけ（見た目は押せない形で分かる）。ほかの理由は見せる（F-03）。
          <p id={saveReasonId} className={saveReason === TEXT.noChange ? 'visually-hidden' : 'sub'}>
            {saveReason}
          </p>
        )}
      </div>
    </section>
  )
}
