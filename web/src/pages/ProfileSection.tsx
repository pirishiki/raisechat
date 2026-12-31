// S-08 自分の設定の「プロフィール」のまとまり（機能定義書の F-03、画面設計書の S-08。Q-199〜Q-211）。
//
// 欄は「サーバーの値（base）」と「この画面で変えている値（下書き）」を別に持つ。
//   - 変えた欄＝下書きが base と違う欄。「保存する」は、変えた欄だけを送る（Q-200）。
//   - ほかのタブで変わった（知らせ profile）ら、base を新しくし、この画面でまだ変えていない欄だけ新しい値にする。
//   - 保存できたら base を返事の値にし、送った欄は返事の値（前後の空白を取ったあと）に直す。
//     ただし、返事を待つ間にまた書き換えた欄は、書き換えたほうを残す（黙って消さない）。
// アバターの下書きは「そのまま」「アップロードしたもの（保存前）」「外す」の 3 つ。
// 保存前のアップロードは、サーバーが勝手に消さない（Q-908）。この画面が手放した時（次の画像ができた・「画像を外す」・
// 保存しないで離れる）に、その番号だけを消すよう頼む。

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { User } from '../api/auth.ts'
import { isAbortError, type ApiError } from '../api/client.ts'
import {
  checkAvatarUpload,
  deleteAvatarUpload,
  deleteAvatarUploadOnUnload,
  getMyProfile,
  saveProfile,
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
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { clearProfileDraft, readProfileDraft, writeProfileDraft, type ProfileDraftFields } from '../lib/profileDraft.ts'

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

type Draft = { name: string; emoji: string; text: string; avatar: AvatarDraft }

type FieldErrors = { display_name?: string; status_emoji?: string; status_text?: string }

// アップロードの様子。failed の retry は「もう一度」で送り直すファイル（null なら「もう一度」を出さない）。失敗の文は、置き場が持つ。
type UploadState =
  | { status: 'idle' }
  | { status: 'uploading'; progress: number }
  | { status: 'failed'; retry: File | null }

type LoadState = { status: 'loading' } | { status: 'error'; failure: LoadFailure } | { status: 'ready' }

// 覚えていた欄を、読んだ値の上に当てる（覚えていなければ、そのまま）。
function withRememberedFields(d: Draft, r: ProfileDraftFields | null): Draft {
  if (r === null) {
    return d
  }
  return { ...d, name: r.displayName ?? d.name, emoji: r.statusEmoji ?? d.emoji, text: r.statusText ?? d.text }
}

function draftOf(p: Profile): Draft {
  return { name: p.displayName, emoji: p.statusEmoji, text: p.statusText, avatar: { kind: 'keep' } }
}

// 変えた欄があるか。
function changedFields(base: Profile, d: Draft): ProfileChanges {
  const c: ProfileChanges = {}
  if (d.name !== base.displayName) {
    c.displayName = d.name
  }
  if (d.emoji !== base.statusEmoji) {
    c.statusEmoji = d.emoji
  }
  if (d.text !== base.statusText) {
    c.statusText = d.text
  }
  if (d.avatar.kind === 'upload') {
    c.avatar = { uploadId: d.avatar.id }
  } else if (d.avatar.kind === 'remove' && base.avatarUrl !== null) {
    c.avatar = { remove: true }
  }
  return c
}

// rebaseDraft は、サーバーの新しい値（next）を、入力中の下書き（d）に当てる（Q-200・Q-208）。
// 欄ごとに：
//   - 送った欄（sentDraft があり、送ったときから書き換えていない）→ next の値に直す
//   - 変えていない欄（今の base（cur）と同じ）→ next の値に替える（ほかのタブの変更を取りこむ）
//   - それ以外（入力中に書き換えた）→ 入力を残す
//   - 保存の返事を待つ間の読み直し（sent だけがある）で、送った欄 → 触らない。返事が届いた時に決める
//     （元の値へ打ち直した欄を「変えていない」と見て、送った値で黙って上書きしないため。Q-679）
// 送らなかった欄を古いまま残すと、次の保存で、ほかのタブの変更を黙って消すため。
function rebaseDraft(d: Draft, cur: Profile, next: Profile, sentDraft: Draft | null, sent: ProfileChanges | null): Draft {
  const pick = (mine: string, curVal: string, nextVal: string, wasSent: boolean, sentVal: string | undefined) => {
    if (wasSent) {
      // 送った欄は、送ったときのままなら返事の値。返事を待つ間に書き換えた（前の値に打ち直した、もふくむ）なら、
      // 入力を残す（前の値に戻したのを「変えていない」と見て、送った値で上書きしない）。
      // 返事の前の読み直しでは sentVal がないので、いつも入力を残す。
      return mine === sentVal ? nextVal : mine
    }
    return mine === curVal ? nextVal : mine
  }
  return {
    name: pick(d.name, cur.displayName, next.displayName, sent?.displayName !== undefined, sentDraft?.name),
    emoji: pick(d.emoji, cur.statusEmoji, next.statusEmoji, sent?.statusEmoji !== undefined, sentDraft?.emoji),
    text: pick(d.text, cur.statusText, next.statusText, sent?.statusText !== undefined, sentDraft?.text),
    avatar: sentDraft !== null && sameAvatar(d.avatar, sentDraft.avatar) ? { kind: 'keep' } : d.avatar,
  }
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
  // 返事を待つ間に画面が消えたときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」）。
  const beginAway = useAwayOperation()
  // 画像の下の文（画面の断り・送りの失敗・「使えなくなりました」）の出し先。
  const avatarFailures = useAvatarFailures()
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [base, setBase] = useState<Profile | null>(null)
  const [draft, setDraft] = useState<Draft>({ name: '', emoji: '', text: '', avatar: { kind: 'keep' } })
  const [upload, setUpload] = useState<UploadState>({ status: 'idle' })
  // 「画像を選びました。保存すると使われます。」を出しているか。
  const [picked, setPicked] = useState(false)
  const [saving, setSaving] = useState(false)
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
  // 返事を待っている保存で送った欄（待っていなければ null）。
  const sendingRef = useRef<ProfileChanges | null>(null)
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
        const p = res.data
        roster?.apply(p)
        const cur = baseRef.current
        if (cur === null) {
          // 初めて読めた。ログインが切れて移る前に変えていた欄があれば、戻す（同じ人がログインし直した。Q-320）。
          baseRef.current = p
          setBase(p)
          setDraft(withRememberedFields(draftOf(p), readProfileDraft(user.id)))
          // 読めなかった画面が、つなぎ直して自分で開いたとき：「もう一度試す」は消えるので、フォーカスを見出しへ移す。
          if (retryButtonRef.current !== null && document.activeElement === retryButtonRef.current) {
            headingRef.current?.focus()
          }
          setLoad({ status: 'ready' })
          return 'ok'
        }
        // 読み直した。変えていない欄だけ替える。行き違いで届いた古い返事では書き換えない（Q-208）。
        if (p.version > cur.version) {
          const sending = sendingRef.current
          setDraft((d) => rebaseDraft(d, cur, p, null, sending))
          // 写しもすぐ書き換える（次の読み直し・保存の返事が、描き直しの前に届いても、新しい base と比べるため）。
          baseRef.current = p
          setBase(p)
        }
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
  // 変えた欄がある（アップロードの途中も、選んだ画像を捨てることになるので、変えたものとして扱う）。
  const dirty = Object.keys(changes).length > 0 || uploading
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
    const sending = sendingRef.current?.avatar
    if (id !== null && !(sending !== undefined && 'uploadId' in sending && sending.uploadId === id)) {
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
    setDraft((d) => ({ ...d, ...next }))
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
    if (savingRef.current) {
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
    if (savingRef.current) {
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
    edit({ avatar: base !== null && base.avatarUrl !== null ? { kind: 'remove' } : { kind: 'keep' } })
  }

  // ---- 保存 ----
  async function save() {
    if (savingRef.current || base === null || uploading || !dirty) {
      return
    }
    const sent = changedFields(base, draft)
    const sentDraft = draft
    savingRef.current = true
    sendingRef.current = sent
    // 移り終わる前に保存した：保存が済むまで待つ。
    reconsider()
    // 人が「保存する」を選んだ：確かめに答えたのと同じなので、全部保存できたら、そのまま移る。
    askShownRef.current = false
    avatarFailedRef.current = false
    setSaving(true)
    setSaveError(null)
    setSaved(false)
    const awayOp = beginAway('profile-save', '', true)
    let res
    try {
      res = await saveProfile(sent)
    } catch {
      res = { ok: false as const, error: { kind: 'network' as const } }
    }
    sendingRef.current = null
    if (res.ok) {
      awayOp.done()
    }
    if (!aliveRef.current) {
      // 画面が消えた（ログイン切れ・別の人。アプリの中の移動は、保存が終わるまで待つ）あとに届いた返事（4.8 操作の表）。
      if (res.ok) {
        // 保存できた：名簿の自分の名前だけ直す。
        roster?.apply(res.data)
        // タブに覚えた変えた欄が、送ったものと同じなら消す（保存済みの値を、次に「保存していない」として戻さない）。
        // 送ったあとにさらに変えた欄があれば（保存していない変更）、残す。
        const remembered = readProfileDraft(user.id)
        if (
          remembered !== null &&
          remembered.displayName === sent.displayName &&
          remembered.statusEmoji === sent.statusEmoji &&
          remembered.statusText === sent.statusText
        ) {
          clearProfileDraft(user.id)
        }
      } else {
        // 保存できなかった：共通の枠に出す（ログイン切れ・別の人は、確かめ直しのあとで枠が決める）。
        // 入力の断り（validation）の理由も、サーバーの文で出す。
        awayOp.fail('プロフィールを保存できませんでした。', res.error)
      }
      return
    }
    saveFailedRef.current = !res.ok
    setSaving(false)
    if (res.ok) {
      const p = res.data
      roster?.apply(p)
      // 返事を待つ間に、ほかのタブの保存のあとの値（版が大きい）を読み直していたら、そちらを正にする（Q-208）。
      // 古い返事で base を戻すと、フォームがサーバーとちがう値のまま「変えていない」扱いになるため。
      const cur = baseRef.current ?? p
      const next = p.version >= cur.version ? p : cur
      // 送った欄は返事（か、もっと新しい値）に直す。送らなかった欄も、変えていなければ新しい値に替える。
      // 返事を待つ間に書き換えた欄は、書き換えたほうを残す（rebaseDraft）。
      setDraft((d) => rebaseDraft(d, cur, next, sentDraft, sent))
      baseRef.current = next
      setBase(next)
      if (sentDraft.avatar.kind === 'upload' && draftUploadIdRef.current === sentDraft.avatar.id) {
        // そのアップロードはアバターになった（消すよう頼まない）。
        draftUploadIdRef.current = null
      }
      setFieldErrors({})
      // 返事を待つ間に別の画像を選んでいたら（番号が残っている）、「画像を選びました」は残す：まだ保存していない。
      if (draftUploadIdRef.current === null) {
        setPicked(false)
      }
      setSaved(true)
      return
    }
    const err = res.error
    if (err.kind === 'http' && err.code === 'validation' && err.fields !== undefined) {
      // 応答を待つ間に書き換えた欄には、前の値の理由を付けない（今の値の間違いではない。Q-548）。理由は、まとめて上に出す。
      const now = draftRef.current
      const under = (reason: string | undefined, unchanged: boolean) => (unchanged ? reason : undefined)
      const f: FieldErrors = {
        display_name: under(err.fields.display_name, now.name === sentDraft.name),
        status_emoji: under(err.fields.status_emoji, now.emoji === sentDraft.emoji),
        status_text: under(err.fields.status_text, now.text === sentDraft.text),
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
      const sentId = sentDraft.avatar.kind === 'upload' ? sentDraft.avatar.id : null
      if (draftUploadIdRef.current !== sentId || uploadRef.current !== null) {
        // 待つ間に次の画像を選んだ（できた・まだ送っている）。断られたのは前の画像なので、いまの見本・番号・フォーカスは
        // 触らず、保存できなかったことを「保存する」の近くに出す。見本でなく番号で見るのは、見本は描き直しのあとで変わるため。
        setFieldErrors({})
        setSaveError(SAVE_FAILED.oldImage)
        return
      }
      // 見本を保存前のアバターに戻し、見本の下に文。ほかの欄の入力は残す（保存全体が断られた）。
      draftUploadIdRef.current = null
      setPicked(false)
      setDraft((d) => (sameAvatar(d.avatar, sentDraft.avatar) ? { ...d, avatar: { kind: 'keep' } } : d))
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
  const saveBlocked = saving || uploading || !dirty
  const saveReasonId = `${ids}-save-reason`
  const avatarWaitId = `${ids}-avatar-wait`
  const saveReason = uploading ? TEXT.waitUpload : !dirty && !saving ? TEXT.noChange : null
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
              aria-disabled={saving || undefined}
              aria-describedby={saving ? avatarWaitId : undefined}
            >
              {uploading ? 'アップロードをやめる' : '画像を選ぶ'}
            </button>
            {hasImage && !uploading && (
              <button
                type="button"
                className="secondary"
                onClick={removeImage}
                aria-disabled={saving || undefined}
                aria-describedby={saving ? avatarWaitId : undefined}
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
          {saving && (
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
            aria-disabled={saving || undefined}
            aria-describedby={saving ? avatarWaitId : undefined}
            onClick={() => {
              if (upload.status === 'failed' && upload.retry !== null && !savingRef.current) {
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
          question={TEXT.leaveConfirm}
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
        {saved ? TEXT.saved : ''}
      </p>
      <div>
        <button
          type="button"
          className="primary"
          aria-disabled={saveBlocked}
          aria-describedby={saveReason !== null ? saveReasonId : undefined}
          onClick={() => void save()}
        >
          {saving ? TEXT.saving : '保存する'}
        </button>
        {saveReason !== null && (
          // 「変えたところはありません。」は読み上げだけ（見た目は押せない形で分かる）。アップロード中の文は見せる（F-03）。
          <p id={saveReasonId} className={uploading ? 'sub' : 'visually-hidden'}>
            {saveReason}
          </p>
        )}
      </div>
    </section>
  )
}
