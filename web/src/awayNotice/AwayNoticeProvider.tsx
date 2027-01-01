import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useAuth } from '../auth/context.ts'
import { closeAttachTold, parseAttachTold, readAttachTold } from '../lib/attachTold.ts'
import { EDIT_GONE_EVENT, type EditGoneDetail } from '../lib/messageDrafts.ts'
import { isPointerClick } from '../lib/pointerClick.ts'
import { profileSave } from '../lib/profileSave.ts'
import { generation, logoutCount } from '../lib/tabGuard.ts'
import { focusIsNowhere, focusScreenTop } from '../lib/screenTop.ts'
import { subscribeTab } from '../lib/tabStore.ts'
import { AwayNoticeContext } from './context.ts'
import { FailureText } from './FailureText.tsx'
import { noteFrameBox } from './frameBox.ts'
import { NoticePast, NoticeStore, type Notice } from './store.ts'
import { useFrameFocus } from './useFrameFocus.ts'
import { useFrameWatch } from './useFrameWatch.ts'
import { useFrameWheel } from './useFrameWheel.ts'
import { useNoticeFocus } from './useNoticeFocus.ts'
import { useNoticeGuard } from './useNoticeGuard.ts'

// 失敗の置き場を持つ入れ物。アプリ全体で 1 つ（ログイン前の画面どうしを移っても消えないように、行き先の表の外に置く）。
// 「誰のための置き場か」（owner）が替わったら、置き場ごと作り直す（画面設計書 4.8 の「共通の枠の表」）：
//   - 自分でログアウト・ログイン切れ（→ ログインしていない）・別の人に替わった・ログインできた（ログイン前の枠）
//   - 読み込みからやり直した（ほかのタブで一度ログアウトして、同じ人がまたログインしていた）
// 自分のプロフィールを変えただけ（人の番号は同じ）では替わらない。
// 出ていた文は戻さないが、ログインが切れて同じ人が入り直した時は、切れる前に頼んだ分の結果を、新しい置き場に出す。
// 入り直したあとに届いた分も（Q-1107）、ログインの画面にいる間に届いた分も（Q-1110）。間に別の人が入ったら、その人が出るまでに届いた分は出さない。
// ログアウトを挟んだら（このタブ・ほかのタブ。ログアウトの印が変わる）、前に頼んだ分は出さない（Q-67）。
export function AwayNoticeProvider({ children }: { children: ReactNode }) {
  const { state } = useAuth()
  const [held, setHeld] = useState<{ owner: string; store: NoticeStore; past: NoticePast | null }>(() => ({ owner: 'loading', store: new NoticeStore(), past: null }))
  // 人ごと・ログアウトの回数ごとの覚え。引けば同じ物が返るだけなので、描く途中で作ってもよい。
  const [pasts] = useState(() => new Map<string, NoticePast>())
  const pastOf = (userId: number): NoticePast => {
    const key = `${userId}:${generation(userId)}:${logoutCount(userId)}`
    const past = pasts.get(key) ?? new NoticePast()
    pasts.set(key, past)
    return past
  }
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
    const past = state.status === 'authenticated' ? pastOf(state.user.id) : null
    current = { owner, store: new NoticeStore(past ?? undefined), past }
    setHeld(current)
  }
  // 画面に出してから、結果の入れ先を替える（描きかけで捨てられた置き場へは入れない）。
  // 最後に画面を使っていた人の覚え（lastPast）と同じなら、同じ人が続けて入り直した（ログアウトを挟むと、覚えは別になる）。
  const { store, past } = current
  const lastPast = useRef<NoticePast | null>(null)
  useLayoutEffect(() => {
    store.goLive(past !== null && past === lastPast.current)
    if (past !== null) {
      lastPast.current = past
    }
    return () => store.leave()
  }, [store, past])

  // 覚えてある編集の文がなくなったら、その編集の失敗の知らせは、もう当てはまらない（どの道でなくなっても、ここで消す）。
  useEffect(() => {
    const onEditGone = (event: Event) => {
      const { userId, key } = (event as CustomEvent<EditGoneDetail>).detail
      // ログインの画面にいる間になくなった時も、たまっている分から消す（入り直した時に、もうない編集の失敗を出さない）。
      for (const [of, { live }] of pasts) {
        if (of.startsWith(`${userId}:`)) {
          live?.drop(key)
        }
      }
    }
    window.addEventListener(EDIT_GONE_EVENT, onEditGone)
    return () => window.removeEventListener(EDIT_GONE_EVENT, onEditGone)
  }, [pasts])

  return <AwayNoticeContext.Provider value={current.store}>{children}</AwayNoticeContext.Provider>
}

const EMPTY = new NoticeStore()

// 枠そのもの。どの画面にも 1 つだけ置く（接続の帯の下に、画面の中身へ重ねる。枠の出入りで、下の物は動かない。Q-896）。
// pinned：画面に固定する（ログイン前の画面。画面全体が縦に送れるため）。
// 出すのは、画面の中に見えている場所がない失敗と、失敗でない知らせ。0 件なら何も出さない。
// userId は、ログインしている人の画面だけが渡す（その人の「添付していません」を出す。ログイン前の画面には出さない）。
export function AwayNoticeFrame({ pinned = false, userId = null }: { pinned?: boolean; userId?: number | null }) {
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
        // 鍵は 1 件ごとに分ける：「閉じる」の 0.5 秒の待ちは鍵で数えるので、同じだと、2 件並んだ時にいつまでも閉じられない。
        op: { key: `attach-told:${name}`, want: '', start: n },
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
  const shown = notices.length > 0
  const guard = useNoticeGuard(store, notices, frameRef)
  const focus = useFrameFocus(frameRef, shown, () => {
    const newest = notices.at(-1)
    if (newest !== undefined) {
      guard.holdKeys(newest.op.key)
    }
  })
  // 「閉じる」にフォーカスがある間に、文が消えた（閉じた・できた）・場所へ戻った時は、枠に隠れる前にフォーカスのあった物へ戻す。
  // なければ、今出ている画面の見出しへ（画面設計書 4.8。行き先を決めるのは useFrameFocus の 1 か所だけ）。
  const { onInside, onPress, onBlur } = useNoticeFocus(frameRef, focus.onLost)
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
  // 上で枠の中を送ったあとの場所をはかる（この順番で書く）。
  useFrameWatch(frameRef, shown, (moved) => {
    // キーで移った先・飛んだ先が枠の下にならないように、枠の高さを CSS へ渡す（index.css の scroll-padding-top）。
    if (frameRef.current === null) {
      document.documentElement.style.removeProperty('--notice-cover')
    } else {
      document.documentElement.style.setProperty('--notice-cover', `${frameRef.current.offsetHeight}px`)
    }
    // 会話の列へ：一番新しいメッセージが枠に隠れた・見えたかを確かめてもらう（既読。Q-1031）。
    noteFrameBox(frameRef.current)
    const added = guard.measure(moved)
    if (moved) {
      focus.check(added)
    }
  })
  // 知らせを残したまま画面ごと移って、枠の部品が消えた時（useEffect だと、移った先の枠が入れた値のあとに動いて、消してしまう）。
  useLayoutEffect(
    () => () => {
      document.documentElement.style.removeProperty('--notice-cover')
      noteFrameBox(null)
    },
    [],
  )
  useFrameWheel(frameRef, shown)
  if (!shown) {
    return null
  }
  const passing = notices.some((n) => guard.waiting.get(n.op.key)?.includes('away-notice-fresh') === true)
  return (
    <div className={`away-notices-spot${pinned ? ' away-notices-pinned' : ''}`}>
    <section ref={frameRef} className={`away-notices${passing ? ' away-notices-passing' : ''}`} aria-label="離れたあとの知らせ" onBlur={onBlur}>
      {notices.map((notice) => (
        <FailureText
          key={notice.id}
          notice={notice}
          inFrame
          waiting={guard.waiting.get(notice.op.key)}
          onInside={onInside}
          onClose={(event) => {
            // 出た・動いた・フォーカスを移した直後の 0.5 秒は受けない（その間、「閉じる」は薄い）。
            if (!guard.accepts(notice.op.key, isPointerClick(event.nativeEvent))) {
              return
            }
            onPress(notice)
            if (notice.id === saveNotice?.id) {
              profileSave.closeNotice()
            } else if (notice.op.key.startsWith('attach-told:')) {
              closeAttachTold(notice.id)
            } else {
              store.close(notice.id)
            }
          }}
        />
      ))}
    </section>
    </div>
  )
}
