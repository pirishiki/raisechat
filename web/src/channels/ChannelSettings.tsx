import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { createChannel, deleteChannel } from '../api/channels.ts'
import type { Conversation } from '../api/workspaces.ts'
import { actionErrorMessage } from '../lib/actionError.ts'
import {
  clearChannelDraft,
  draftSignature,
  readChannelDraft,
  writeChannelDraft,
  type ChannelDraft,
} from '../lib/newChannelDraft.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayDone } from '../awayNotice/context.ts'
import { useAwayFailure } from '../awayNotice/useAwayFailure.ts'
import { ConfirmBox } from '../components/ConfirmBox.tsx'

// ワークスペースの設定（S-07）の、「チャンネル」と「チャンネルを作る」のまとまり（F-22・F-23・F-33）。
// チャンネルの一覧と数は、外側（設定の画面）が読んで渡す。ここは、出すことと、作る・削除する呼び出しだけを持つ。

// 残りがこの数以下になったら、数をオレンジの太字にする（Q-59）。
const NEAR_LIMIT = 10

// 「メインの画面の『+』から来た」ことを表す、URL の印（/w/3/settings#new-channel）。
export const NEW_CHANNEL_HASH = '#new-channel'

// 操作のあとに、フォーカス（キーボードで今いる場所）を移す先。
//   - delete：その行の「削除」ボタン（確かめを「やめる」で閉じたとき）
//   - heading：見出し「チャンネル」（行が一覧から消えたとき。消えた行のボタンには、戻れない）
type FocusTarget = { kind: 'delete'; id: number } | { kind: 'heading' }

// 「チャンネル」のまとまり：一覧と、削除（F-33）。
export function ChannelSection({
  workspaceId,
  channels,
  count,
  limit,
  onDeleted,
  onReload,
}: {
  workspaceId: number
  // 全員のチャンネルを先頭に、あとは名前の順（サーバーが並べたまま）。
  channels: Conversation[]
  // 今あるチャンネルの数と、上限（Q-59）。
  count: number
  limit: number
  // 削除できたときに呼ぶ（外側が、その行を一覧から外して、読み直す）。
  onDeleted: (conversationId: number) => void
  // 一覧が、今の様子と違うと分かったときに呼ぶ（外側が読み直す）。
  onReload: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  // うまくいった操作の知らせ（読み上げる道具に伝える）。
  const [notice, setNotice] = useState('')
  // 「削除しますか？」と確かめているチャンネルの番号。
  const [confirmId, setConfirmId] = useState<number | null>(null)
  // 削除の返事を待っているチャンネルの番号（表示用と、2 回押しを止める用）。
  const [deletingIds, setDeletingIds] = useState<number[]>([])
  const deletingRef = useRef(new Set<number>())

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったかを見る札と、そのときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」。Q-334）。
  const takeTicket = usePlaceTicket()
  const failAway = useAwayFailure()
  // 同じ鍵の操作が成功したら、枠の古い失敗の知らせを消す（Q-345 の 4）。
  const doneAway = useAwayDone()

  const sectionRef = useRef<HTMLElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const focusTargetRef = useRef<FocusTarget | null>(null)
  // フォーカスが最後にあった行の番号（行の外・どこにもないときは null）。
  const focusRowRef = useRef<number | null>(null)

  // 確かめを出している行が、今も一覧にあるか。なくなったら（ほかの人が削除した、など）、確かめも閉じる。
  const confirmVisible = confirmId !== null && channels.some((c) => c.id === confirmId)
  if (confirmId !== null && !confirmVisible) {
    setConfirmId(null)
  }

  // フォーカスを移す。画面を書き直すたびに動かし、移す先が決まっているときだけ移す
  // （ボタンを画面から消すと、キーボードのフォーカスがどこにもなくなる。消す前に、移す先を決めておく）。
  // 書き直した直後（useLayoutEffect）に動かす。あとで動かすと、行が消えてからの短い間、フォーカスが行き場をなくす
  // （読み上げの人には、その間は場所が分からない。メンバーの画面のテストが、全部を同時に動かして重いときに落ちて見つかった）。
  useLayoutEffect(() => {
    let target = focusTargetRef.current
    focusTargetRef.current = null
    // フォーカスがあった行が、押していないのに消えた（ほかの人が削除した）。
    // フォーカスがどこにもなくなっていたら、見出しへ移す。
    const focusRow = focusRowRef.current
    if (focusRow !== null && sectionRef.current?.querySelector(`li[data-channel-id="${focusRow}"]`) == null) {
      focusRowRef.current = null
      if (target === null && document.activeElement === document.body) {
        target = { kind: 'heading' }
      }
    }
    if (target === null) {
      return
    }
    if (target.kind === 'delete') {
      const button = sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-delete-id="${target.id}"]`)
      if (button) {
        button.focus()
        return
      }
      // その行が、もうない。見出しへ移す。
    }
    headingRef.current?.focus()
  })

  function openConfirm(id: number) {
    setError(null)
    setNotice('')
    setConfirmId(id)
  }

  // 確かめを閉じる（やめる・Esc・画面ごと移った）。返事待ちの間のやめる・Esc は、ConfirmBox が止める。
  function closeConfirm() {
    setConfirmId(null)
  }

  async function handleDelete(id: number) {
    if (deletingRef.current.has(id)) {
      return
    }
    deletingRef.current.add(id)
    setDeletingIds((prev) => [...prev, id])
    setError(null)
    setNotice('')
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 文の名前は、押したときの一覧の名前。
    const channelName = channels.find((c) => c.id === id)?.name ?? ''
    const awayKey = `delete-channel:${workspaceId}:${id}`
    const awayLead = `#${channelName} を削除できませんでした。`
    try {
      const result = await deleteChannel(workspaceId, id)
      if (result.ok) {
        // 削除できた（もう削除されていたときも、同じ成功が返る）。外側が、行を外して読み直す。
        // この部品がもう片づけられていても、外側には伝える（一覧に、消えたチャンネルを残さない）。
        onDeleted(id)
        doneAway(awayKey)
        if (away()) {
          // 離れたあと：画面もフォーカスも動かさない（一覧は上で直した。U-02）。
          return
        }
        // 行が消えるので、フォーカスを見出しへ移す。ただし、待っている間に、ほかの場所へ
        // 自分で移っていた人のフォーカスは、動かさない。
        const active = document.activeElement
        const row = sectionRef.current?.querySelector(`li[data-channel-id="${id}"]`)
        if (active === null || active === document.body || (row != null && row.contains(active))) {
          focusTargetRef.current = { kind: 'heading' }
        }
        setConfirmId((prev) => (prev === id ? null : prev))
        setNotice('チャンネルを削除しました。')
        return
      }
      const err = result.error
      if (err.kind === 'http' && err.code === 'not_found') {
        // もうオーナーでない・チャンネルがない。外側が読み直して、今の様子に合わせる
        // （オーナーでなくなっていたら、設定の画面ごと「見つかりません」になる）。
        onReload()
      }
      if (away()) {
        failAway(awayKey, awayLead, err)
      } else {
        setError(actionErrorMessage(err, '削除できませんでした。少ししてから、もう一度試してください。'))
      }
    } catch {
      if (away()) {
        failAway(awayKey, awayLead, null)
      } else {
        setError('削除できませんでした。少ししてから、もう一度試してください。')
      }
    } finally {
      deletingRef.current.delete(id)
      if (aliveRef.current) {
        setDeletingIds((prev) => prev.filter((x) => x !== id))
      }
    }
  }

  const remaining = limit - count

  return (
    <section
      ref={sectionRef}
      className="settings-section"
      aria-labelledby="channels-heading"
      // フォーカスが、どの行にあるかを覚える（その行が消えたときに、行き先を決めるため）。
      onFocus={(e) => {
        const row = e.target.closest('li[data-channel-id]')
        focusRowRef.current = row === null ? null : Number(row.getAttribute('data-channel-id'))
      }}
    >
      <div className="settings-heading-row">
        {/* tabIndex -1：Tab キーでは止まらないが、プログラムからフォーカスを移せる（行が消えたあとの行き先）。 */}
        <h2 id="channels-heading" ref={headingRef} tabIndex={-1}>
          チャンネル
        </h2>
        {/* 数は、いつも出す。残りが少ないときは、色だけに頼らず、太字にもする。上限のときは、文でも言う。 */}
        <p className={remaining <= NEAR_LIMIT ? 'limit-count limit-near' : 'limit-count sub'}>
          {count} / {limit} 個{remaining <= 0 && '（上限です）'}
        </p>
      </div>

      {error !== null && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}
      {/* 入れ物は、いつも画面に置いておく（知らせと一緒に足すと、読み上げる道具が読まないことがある）。 */}
      <p role="status" className="sub status-line">
        {notice}
      </p>

      <ul className="invite-list">
        {channels.map((c) => {
          const nameId = `channel-name-${c.id}`
          const deleting = deletingIds.includes(c.id)
          return (
            <li key={c.id} className="invite-row" data-channel-id={c.id}>
              <div className="channel-main">
                <span id={nameId} className="channel-name">
                  {c.isPrivate ? (
                    <span className="lock" role="img" aria-label="プライベート">
                      🔒
                    </span>
                  ) : (
                    '# '
                  )}
                  {c.name}
                </span>
                <span className="sub">
                  {c.isPrivate ? 'プライベート' : 'パブリック'}・{c.memberCount} 人
                  {c.isPrivate && !c.joined && '（あなたは入っていません）'}
                </span>
              </div>
              {c.isGeneral ? (
                <p className="sub">削除できません</p>
              ) : (
                <>
                  {confirmId !== c.id && (
                    <div className="invite-actions">
                      <button
                        type="button"
                        className="secondary"
                        aria-describedby={nameId}
                        data-delete-id={c.id}
                        onClick={() => openConfirm(c.id)}
                      >
                        削除
                      </button>
                    </div>
                  )}
                  {/* 確かめは、出さない間も置いておく（閉じたあとに「削除」へフォーカスを戻すため。ConfirmBox）。 */}
                  <ConfirmBox
                    open={confirmId === c.id}
                    question={`#${c.name} を削除しますか？ メッセージとファイルもすべて消え、元に戻せません`}
                    actLabel="削除する"
                    busyLabel="削除しています…"
                    busy={deleting}
                    onAct={() => void handleDelete(c.id)}
                    onClose={closeConfirm}
                    returnFocus={() =>
                      sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-delete-id="${c.id}"]`) ?? null
                    }
                    // 同じ画面のまま移って閉じ、行き場がなくなったら、開いたボタン（なければまとまりの見出し）へ（Q-335）。
                    onMoveFocusLost={() =>
                      (sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-delete-id="${c.id}"]`) ?? headingRef.current)?.focus()
                    }
                    actDescribedBy={nameId}
                    cancelDescribedBy={nameId}
                  />
                </>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// 「チャンネルを作る」のまとまり（F-22・F-23）。
// 名前・説明の決まりは、サーバーだけが確かめる（決まりを 2 か所に書くと、片方だけ直し忘れて食い違うため）。
export function NewChannelSection({
  userId,
  workspaceId,
  count,
  limit,
  stamp,
  onReload,
  onNotFound,
  liveDraftRef,
  restoreDraft,
}: {
  userId: number
  workspaceId: number
  count: number
  limit: number
  // 外側が、一覧と数を読めた回数。読めるたびに増える（下の「上限と言われた」を、新しい数で見直すため）。
  stamp: number
  onReload: () => void
  // もうオーナーでない・メンバーでないと分かったときに呼ぶ（設定の画面ごと「見つかりません」にする）。
  onNotFound: () => void
  // 入力の今の名前・説明を、外側へ写す入れ物。外側が画面ごと切り替えて、このまとまりが消えるとき
  // （オーナーでなくなった。Q-87）に、入れた文を残すために使う。タブの中に書けないとき（canRemember が false）は、
  // 入力はこの部品の中にしかないので、これがないと黙って消える。
  liveDraftRef?: RefObject<{ name: string; description: string; isPrivate: boolean } | null>
  // 開いたときに戻す入力（オーナーでなくなった画面から戻ったとき。Q-87）。タブの中に作りかけがあれば、そちらを使う。
  restoreDraft?: { name: string; description: string; isPrivate: boolean } | null
}) {
  const navigate = useNavigate()
  const location = useLocation()
  // 作りかけ（前に入れた内容と、送信の合言葉）。ログインし直して戻ってきたとき・読み込み直したときに、ここから戻す。
  // タブの中に何もなく、外側が戻す入力（restoreDraft）を持っているときは、それから戻す（タブの中に書けないブラウザで、
  // オーナーでなくなった画面から、譲り返されて戻ったとき。これがないと、入れた文が黙って消える）。
  const [initialDraft] = useState(() => {
    const stored = readChannelDraft(userId, workspaceId)
    const back = restoreDraft ?? null
    if (back !== null && stored.name === '' && stored.description === '' && (back.name !== '' || back.description !== '')) {
      return { ...stored, name: back.name, description: back.description, isPrivate: back.isPrivate }
    }
    return stored
  })
  const [name, setName] = useState(initialDraft.name)
  const [description, setDescription] = useState(initialDraft.description)
  const [isPrivate, setIsPrivate] = useState(initialDraft.isPrivate)
  // 入れた内容ごとの合言葉。同じ内容で送り直すときは、同じ合言葉を使う（C-04）。
  // 内容を変えたときは、別の送信として、別の合言葉にする（前の内容のまま作られてしまわないように）。
  const keysRef = useRef<Map<string, string>>(initialDraft.keys)
  const [nameError, setNameError] = useState<string | null>(null)
  const [descriptionError, setDescriptionError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う。
  const submittingRef = useRef(false)
  // 作りかけを、タブの中に覚えられるか。開いたときに 1 回書いてみて確かめ、そのあとも書くたびに見直す。
  const [canRemember, setCanRemember] = useState(() => writeChannelDraft(userId, workspaceId, initialDraft))

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったかを見る札と、そのときの失敗の出し先（画面設計書 4.8。Q-343）。
  const takeTicket = usePlaceTicket()
  const failAway = useAwayFailure()
  // 同じ鍵の操作が成功したら、枠の古い失敗の知らせを消す（Q-345 の 4）。
  const doneAway = useAwayDone()

  const sectionRef = useRef<HTMLElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const descriptionRef = useRef<HTMLInputElement>(null)

  // メインの画面の「+」から来たとき（#new-channel）は、このまとまりが見えるところまで送り、名前の入力にフォーカスを置く。
  const fromPlus = location.hash === NEW_CHANNEL_HASH
  useEffect(() => {
    if (!fromPlus) {
      return
    }
    const section = sectionRef.current
    // scrollIntoView のない環境（テストの道具）でも、止まらないようにする。
    if (section !== null && typeof section.scrollIntoView === 'function') {
      section.scrollIntoView()
    }
    nameRef.current?.focus()
  }, [fromPlus])

  // サーバーに「上限です」と断られた（古い画面で押した。ほかのタブで 100 個目を作っていた）。
  // 外側の数が古いままでも、すぐ上限の形にする。外側が読み直して、まだ作れる数だと分かったら、元に戻す。
  // 覚えるのは、断られたときの「読めた回数」と「数」。数が、そのときより減ったとき（この画面で削除した。
  // 読み直しが失敗していても、数は先に減る）も、元に戻す（止まったまま、押しても何も起きない、にしない）。
  const [limitHit, setLimitHit] = useState<{ stamp: number; count: number } | null>(null)
  const remaining = limit - count
  const atLimit = remaining <= 0 || (limitHit !== null && limitHit.stamp === stamp && count >= limitHit.count)

  function saveDraft(next: Omit<ChannelDraft, 'keys'>) {
    if (liveDraftRef) {
      liveDraftRef.current = { name: next.name, description: next.description, isPrivate: next.isPrivate }
    }
    setCanRemember(writeChannelDraft(userId, workspaceId, { ...next, keys: keysRef.current }))
  }
  // 開いたときの作りかけも、外側へ写しておく。
  useEffect(() => {
    if (liveDraftRef) {
      liveDraftRef.current = { name: initialDraft.name, description: initialDraft.description, isPrivate: initialDraft.isPrivate }
    }
  }, [liveDraftRef, initialDraft])

  function changeName(value: string) {
    if (atLimit) {
      return
    }
    setName(value)
    setNameError(null)
    saveDraft({ name: value, description, isPrivate })
  }

  function changeDescription(value: string) {
    if (atLimit) {
      return
    }
    setDescription(value)
    setDescriptionError(null)
    saveDraft({ name, description: value, isPrivate })
  }

  function changeKind(value: boolean) {
    if (atLimit) {
      return
    }
    setIsPrivate(value)
    saveDraft({ name, description, isPrivate: value })
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (submittingRef.current || atLimit) {
      // 上限のときは、送らない（理由は、上の枠に出ている）。
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    setNameError(null)
    setDescriptionError(null)

    // この内容の合言葉。なければ作って、送る前に覚える（送ったあとで読み込み直しても、同じものを使えるように）。
    const signature = draftSignature(name, description, isPrivate)
    let clientKey = keysRef.current.get(signature)
    if (clientKey === undefined) {
      clientKey = newClientKey()
      keysRef.current.set(signature, clientKey)
      saveDraft({ name, description, isPrivate })
    }

    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 鍵は名前ごと（別の名前で作るのが失敗しても、前の名前の知らせを差しかえて消さない。Q-345 の 3）。
    const awayKey = `create-channel:${workspaceId}:${name}`
    const awayLead = `#${name} を作れませんでした。`
    // 枠の文の続き（入力は、作りかけとしてタブに残っている。4.8 操作の表）。
    // ワークスペースが見つからないときは、作る画面をもう開けないので、続きを付けない（Q-345 の 1）。
    // キックされた・やめたときは付ける（設定の画面を開くと退出の画面になり、入力した文はそこに出る。Q-346 の 1）。
    const awayFail = (err: Parameters<typeof failAway>[2]) =>
      failAway(
        awayKey,
        awayLead,
        err,
        err?.kind === 'http' && err.code === 'not_found' ? '' : ' 入力は、作る画面を開くと残っています。',
      )
    try {
      const result = await createChannel(workspaceId, { name, description, isPrivate }, clientKey)
      if (result.ok) {
        clearChannelDraft(userId, workspaceId)
        doneAway(awayKey)
        if (liveDraftRef) {
          liveDraftRef.current = null
        }
        // 返事を待っている間に、ほかの場所へ移っていたら（この部品が残っていても、札が外れていたら）、
        // 作ったチャンネルへは移さない（一覧には、知らせで出る。U-02・Q-343）。
        if (!away()) {
          navigate(`/w/${workspaceId}/c/${result.data.id}`)
        }
        return
      }

      const err = result.error
      if (err.kind === 'http') {
        // はっきり断られた（作られていない）ときは、この合言葉を捨てる。次に押したときは、新しい合言葉で送る。
        // 届かなかった・サーバーの中の失敗・ログインが切れていたときは、作られたかどうかが分からない・
        // やり直す送信なので、合言葉を残す。
        const refused =
          err.code === 'not_found' ||
          err.code === 'channel_limit' ||
          err.code === 'client_key_used' ||
          err.code === 'bad_request' ||
          err.code === 'validation'
        if (refused) {
          keysRef.current.delete(signature)
          saveDraft({ name, description, isPrivate })
        }
      }
      if (away()) {
        // 後始末（読み直し）は、離れたあとでも動かす。
        if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_limit')) {
          onReload()
        }
        awayFail(err)
        return
      }
      if (err.kind === 'http' && err.code === 'not_found') {
        onNotFound()
        return
      }
      if (err.kind === 'http' && err.code === 'channel_limit') {
        // 入れた名前と説明は残したまま、上限の形に変える（理由は、上の枠に出る）。数も読み直す。
        setLimitHit({ stamp, count })
        onReload()
        return
      }
      if (err.kind === 'http' && err.code === 'validation' && err.fields !== undefined) {
        const nameMessage = err.fields.name
        const descriptionMessage = err.fields.description
        if (nameMessage !== undefined || descriptionMessage !== undefined) {
          setNameError(nameMessage ?? null)
          setDescriptionError(descriptionMessage ?? null)
          // 最初の、直すところへフォーカスを移す。
          if (nameMessage !== undefined) {
            nameRef.current?.focus()
          } else {
            descriptionRef.current?.focus()
          }
          return
        }
      }
      setError(actionErrorMessage(err, 'チャンネルを作れませんでした。少ししてから、もう一度試してください。'))
    } catch {
      if (away()) {
        awayFail(null)
      } else {
        setError('チャンネルを作れませんでした。少ししてから、もう一度試してください。')
      }
    } finally {
      submittingRef.current = false
      if (aliveRef.current) {
        setSubmitting(false)
      }
    }
  }

  return (
    <section ref={sectionRef} id="new-channel" className="settings-section" aria-labelledby="new-channel-heading">
      <h2 id="new-channel-heading">チャンネルを作る</h2>

      {/* 上限のときは、押す前に分かるように、入力の上に理由を出す（Q-59）。 */}
      {atLimit && (
        <p id="channel-limit-notice" role="status" className="info-box limit-box">
          チャンネルは {limit} 個までです。使わないチャンネルを削除すると、また作れます。
        </p>
      )}
      {error !== null && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}
      {!canRemember && (
        <p role="status" className="info-box">
          このブラウザでは、送信の控えを覚えておけません。「作る」を押したあと、返事が来ないまま画面を読み込み直してもう一度押すと、チャンネルが
          2 つできることがあります。
        </p>
      )}

      <form className="channel-form" onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="channel-name">名前（1〜50 文字。あとから変えられません）</label>
          {/* 上限の間は、書き換えられないようにする。disabled にしないのは、入力からフォーカスが外れないようにするため。 */}
          <input
            id="channel-name"
            name="channel-name"
            type="text"
            ref={nameRef}
            value={name}
            onChange={(e) => changeName(e.target.value)}
            autoComplete="off"
            readOnly={atLimit}
            aria-disabled={atLimit}
            aria-describedby={[atLimit ? 'channel-limit-notice' : null, nameError !== null ? 'channel-name-error' : null]
              .filter((id) => id !== null)
              .join(' ') || undefined}
            aria-invalid={nameError !== null}
          />
          {nameError !== null && (
            <p id="channel-name-error" className="field-error" role="alert">
              {nameError}
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="channel-description">説明（なくてもよい。200 文字まで）</label>
          <input
            id="channel-description"
            name="channel-description"
            type="text"
            ref={descriptionRef}
            value={description}
            onChange={(e) => changeDescription(e.target.value)}
            autoComplete="off"
            readOnly={atLimit}
            aria-disabled={atLimit}
            aria-describedby={descriptionError !== null ? 'channel-description-error' : undefined}
            aria-invalid={descriptionError !== null}
          />
          {descriptionError !== null && (
            <p id="channel-description-error" className="field-error" role="alert">
              {descriptionError}
            </p>
          )}
        </div>

        <fieldset className="channel-kind">
          <legend>種類（あとから変えられません）</legend>
          <label>
            <input
              type="radio"
              name="channel-kind"
              checked={!isPrivate}
              onChange={() => changeKind(false)}
              aria-disabled={atLimit}
            />
            <span>パブリック：メンバーなら誰でも参加できます。</span>
          </label>
          <label>
            <input
              type="radio"
              name="channel-kind"
              checked={isPrivate}
              onChange={() => changeKind(true)}
              aria-disabled={atLimit}
            />
            <span>プライベート：招待された人だけが入れます。ほかの人には見えません。</span>
          </label>
        </fieldset>

        <div className="channel-submit-row">
          {!atLimit && (
            <p className={remaining <= NEAR_LIMIT ? 'limit-count limit-near' : 'limit-count sub'}>
              あと {remaining} 個作れます（1 つのワークスペースに {limit} 個まで）
            </p>
          )}
          {/* 送っている間・上限の間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。
              押されても、送る処理の入り口で止める。 */}
          <button type="submit" className="primary" aria-disabled={submitting || atLimit}>
            {submitting ? '作っています…' : '作る'}
          </button>
        </div>
      </form>
    </section>
  )
}
