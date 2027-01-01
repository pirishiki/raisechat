import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useAuth } from '../auth/context.ts'
import { closeAttachTold, parseAttachTold, readAttachTold } from '../lib/attachTold.ts'
import { EDIT_GONE_EVENT, type EditGoneDetail } from '../lib/messageDrafts.ts'
import { profileSave } from '../lib/profileSave.ts'
import { focusIsNowhere, focusScreenTop } from '../lib/screenTop.ts'
import { subscribeTab } from '../lib/tabStore.ts'
import { AwayNoticeContext } from './context.ts'
import { FailureText } from './FailureText.tsx'
import { NoticeStore, type Notice } from './store.ts'
import { useNoticeFocus } from './useNoticeFocus.ts'

// 失敗の置き場を持つ入れ物。アプリ全体で 1 つ（ログイン前の画面どうしを移っても消えないように、行き先の表の外に置く）。
// 「誰のための置き場か」（owner）が替わったら、置き場ごと作り直す（画面設計書 4.8 の「共通の枠の表」）：
//   - 自分でログアウト・ログイン切れ（→ ログインしていない）・別の人に替わった・ログインできた（ログイン前の枠）
//   - 読み込みからやり直した（ほかのタブで一度ログアウトして、同じ人がまたログインしていた）
// 自分のプロフィールを変えただけ（人の番号は同じ）では替わらない。
export function AwayNoticeProvider({ children }: { children: ReactNode }) {
  const { state } = useAuth()
  const [held, setHeld] = useState(() => ({ owner: 'loading', store: new NoticeStore() }))
  // サーバーに聞けなかった（error）ときは、誰の置き場かを変えない（中身も捨てない）。
  const owner =
    state.status === 'authenticated'
      ? `user:${state.user.id}`
      : state.status === 'anonymous'
        ? 'anonymous'
        : state.status === 'loading'
          ? 'loading'
          : held.owner
  // 描く途中で替わりに気づいたら、その場で直す（子が古い置き場のまま描かれないように。React の「前の描画の情報を持つ」形）。
  let current = held
  if (held.owner !== owner) {
    current = { owner, store: new NoticeStore() }
    setHeld(current)
  }

  // 覚えてある編集の文がなくなったら、その編集の失敗の知らせは、もう当てはまらない（どの道でなくなっても、ここで消す）。
  useEffect(() => {
    const onEditGone = (event: Event) => {
      const { userId, key } = (event as CustomEvent<EditGoneDetail>).detail
      if (current.owner === `user:${userId}`) {
        current.store.drop(key)
      }
    }
    window.addEventListener(EDIT_GONE_EVENT, onEditGone)
    return () => window.removeEventListener(EDIT_GONE_EVENT, onEditGone)
  }, [current])

  return <AwayNoticeContext.Provider value={current.store}>{children}</AwayNoticeContext.Provider>
}

const EMPTY = new NoticeStore()

// 枠そのもの。どの画面にも 1 つだけ置く（接続の帯の下、画面の中身の上）。
// 出すのは、画面の中に見えている場所がない失敗と、失敗でない知らせ。0 件なら何も出さない。
// userId は、ログインしている人の画面だけが渡す（その人の「添付していません」を出す。ログイン前の画面には出さない）。
export function AwayNoticeFrame({ userId = null }: { userId?: number | null }) {
  const store = useContext(AwayNoticeContext) ?? EMPTY
  const { notices: stored, stray } = useSyncExternalStore(store.subscribe, store.frame)
  // 離れたあとに分かったプロフィールの保存の結果。ここの置き場には移さず、持ち主（lib/profileSave.ts）の物を見て描く：
  // ここの置き場は、読み込み直しや「誰のためか」が替わると作り直されるので、渡すと結果が消える（L-245 の G8）。
  const saveNotice = useSyncExternalStore(profileSave.subscribe, profileSave.notice)
  // 「添付していません」も、同じ理由でここの置き場に移さず、タブの覚え（lib/attachTold.ts）をそのまま映す。
  const toldText = useSyncExternalStore(subscribeTab, () => readAttachTold(userId))
  const notices = useMemo((): readonly Notice[] => {
    const rest = { place: '', tail: null, earlierDone: false }
    const told = parseAttachTold(toldText).map(
      ({ name, n, files, place }): Notice => ({
        ...rest,
        id: name,
        op: { key: 'attach-told', want: '', start: n },
        head: `選んだファイル（${files.join('、')}）は、${place} のメッセージの編集に間に合わなかったため、添付していません。`,
        reason: '付けるときは、編集の欄で、もう一度選んでください。',
        info: true,
      }),
    )
    if (saveNotice === null) {
      return [...stored, ...told]
    }
    const { id, seq, head, reason, info } = saveNotice
    return [...stored, { ...rest, id, op: { key: 'profile-save', want: '', start: seq }, head, reason, info }, ...told]
  }, [stored, saveNotice, toldText])
  const frameRef = useRef<HTMLElement>(null)
  // 「閉じる」にフォーカスがある間に、文が消えた（閉じた・できた）・場所へ戻った時は、今出ている画面の見出しへ（画面設計書 4.8）。
  const { onInside, onPress, onBlur } = useNoticeFocus(frameRef, () => focusScreenTop())
  // 画面の中の文が、フォーカスを持ったまま場所ごとなくなった。場所の側の決まりが動いたあとでも行き場がなければ、見出しへ（表 6 の C3）。
  const strayRef = useRef(stray)
  useLayoutEffect(() => {
    if (strayRef.current !== stray) {
      strayRef.current = stray
      if (focusIsNowhere()) {
        focusScreenTop()
      }
    }
  }, [stray])
  // 新しい知らせが足されたら、枠の中だけを、その知らせまで動かす（フォーカスは動かさない）。文の差しかえ・閉じるでは動かさない。
  // いつもいちばん下まで、にしないのは、「添付していません」が残っている間に届いた失敗は、その上に足されるため。
  const idsRef = useRef(notices.map((n) => n.id))
  useLayoutEffect(() => {
    const frame = frameRef.current
    const ids = notices.map((n) => n.id)
    const at = ids.findLastIndex((id) => !idsRef.current.includes(id))
    idsRef.current = ids
    if (frame === null || at < 0) {
      return
    }
    const rows = frame.querySelectorAll<HTMLElement>(':scope > .away-notice')
    frame.scrollTop = at === ids.length - 1 ? frame.scrollHeight : rows[at].offsetTop - rows[0].offsetTop
  }, [notices])
  if (notices.length === 0) {
    return null
  }
  return (
    <section ref={frameRef} className="away-notices" aria-label="離れたあとの知らせ" onBlur={onBlur}>
      {notices.map((notice) => (
        <FailureText
          key={notice.id}
          notice={notice}
          inFrame
          onInside={onInside}
          onClose={() => {
            onPress(notice)
            if (notice.id === saveNotice?.id) {
              profileSave.closeNotice()
            } else if (notice.op.key === 'attach-told') {
              closeAttachTold(notice.id)
            } else {
              store.close(notice.id)
            }
          }}
        />
      ))}
    </section>
  )
}
