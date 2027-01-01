import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { createChannel, deleteChannel } from '../api/channels.ts'
import type { Conversation } from '../api/workspaces.ts'
import {
  channelDraftName,
  clearChannelDraft,
  draftSignature,
  useChannelDraft,
  writeChannelDraft,
  type ChannelDraft,
} from '../lib/newChannelDraft.ts'
import { createKeysPrefix, takeCreateKey } from '../lib/createKeys.ts'
import { beginSending, isSending, useSending } from '../lib/sending.ts'
import { useCanRemember } from '../lib/tabStore.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { useFocusLockedRow, useKeptRows } from '../lib/useKeptRows.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { useFieldRefusals } from '../awayNotice/useFieldRefusals.ts'
import { ChannelInputTail } from './ChannelInputTail.tsx'
import { ConfirmBox } from '../components/ConfirmBox.tsx'
import { SteadyText } from '../components/SteadyText.tsx'

// ワークスペースの設定（S-07）の、「チャンネル」と「チャンネルを作る」のまとまり（F-22・F-23・F-33）。
// チャンネルの一覧と数は、外側（設定の画面）が読んで渡す。ここは、出すことと、作る・削除する呼び出しだけを持つ。

// 残りがこの数以下になったら、数をオレンジの太字にする（Q-59）。
const NEAR_LIMIT = 10

// 「メインの画面の『+』から来た」ことを表す、URL の印（/w/3/settings#new-channel）。
export const NEW_CHANNEL_HASH = '#new-channel'

// 「チャンネル」のまとまり：一覧と、削除（F-33）。
export function ChannelSection({
  workspaceId,
  workspaceName,
  channels,
  count,
  limit,
  onDeleted,
  onReload,
}: {
  workspaceId: number
  // 失敗の文の「どこの」に使う名前（画面設計書 4.8 操作の表）。
  workspaceName: string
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
  // うまくいった操作の知らせ（読み上げる道具に伝える）。
  const [notice, setNotice] = useState('')
  // 「削除しますか？」と確かめているチャンネルの番号。
  const [confirmId, setConfirmId] = useState<number | null>(null)
  // 削除の返事を待っているチャンネルの番号（表示用と、2 回押しを止める用）。
  const [deletingIds, setDeletingIds] = useState<number[]>([])
  const deletingRef = useRef(new Set<number>())
  // 行。「削除する」を押した行は、この画面を開いている間、同じ場所に残す（L-203）。
  // 一覧は外側が読むので、渡された一覧が替わったら、残す行を重ねる（描画の途中で状態を直す、React の決まった書き方）。
  const keep = useKeptRows<Conversation>()
  const [seen, setSeen] = useState<Conversation[] | null>(null)
  if (seen !== channels) {
    setSeen(channels)
    // 削除したチャンネルは、外側が一覧から外していて、戻ることもない。番号は使わない。
    keep.read(channels, 0)
  }

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったかを見る札と、そのときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」。Q-334）。
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()

  const sectionRef = useRef<HTMLElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  // フォーカスが最後にあった行の番号（行の外・どこにもないときは null）。
  const focusRowRef = useRef<number | null>(null)

  // 確かめを出している行が、今も一覧にあるか。なくなったら（ほかの人が削除した、など）、確かめも閉じる。
  // 渡された一覧を、まだ重ねていない描画では見ない（行がないと見まちがえる）。
  const confirmVisible = confirmId !== null && keep.rows.some((c) => c.id === confirmId) && keep.shapeOf(confirmId) !== 'locked'
  if (confirmId !== null && !confirmVisible && seen === channels) {
    setConfirmId(null)
  }

  useFocusLockedRow(confirmId, keep.shapeOf, (id) => sectionRef.current?.querySelector<HTMLElement>(`button[data-delete-id="${id}"]`))

  // 書き直した直後（useLayoutEffect）に動かす。あとで動かすと、行が消えてからの短い間、フォーカスが行き場をなくす
  // （読み上げの人には、その間は場所が分からない。メンバーの画面のテストが、全部を同時に動かして重いときに落ちて見つかった）。
  useLayoutEffect(() => {
    // フォーカスがあった行が、押していないのに消えた（ほかの人が削除した）。
    // フォーカスがどこにもなくなっていたら、見出しへ移す。
    const focusRow = focusRowRef.current
    if (focusRow !== null && sectionRef.current?.querySelector(`li[data-channel-id="${focusRow}"]`) == null) {
      focusRowRef.current = null
      if (document.activeElement === document.body) {
        headingRef.current?.focus()
      }
    }
  })

  function openConfirm(id: number) {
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
    // 押した時から、行を同じ場所に残す（返事より先に、読み直しで一覧から消えることがある。Q-1075）。
    keep.press(id)
    setNotice('')
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 文の名前は、押したときの一覧の名前。
    const channelName = channels.find((c) => c.id === id)?.name ?? ''
    const awayOp = beginAway(`delete-channel:${workspaceId}:${id}`)
    const lead = { place: `『${workspaceName}』の `, head: `#${channelName} を削除できませんでした。` }
    try {
      const result = await deleteChannel(workspaceId, id)
      if (result.ok) {
        // 削除できた（もう削除されていたときも、同じ成功が返る）。外側が、行を外して読み直す。
        // この部品がもう片づけられていても、外側には伝える（一覧に、消えたチャンネルを残さない）。
        onDeleted(id)
        awayOp.done()
        // 行は同じ場所のまま「削除しました」に替わる（フォーカスは useFocusLockedRow が、その行のボタンへ置く）。
        keep.settle(id, 'done', keep.tick())
        setConfirmId((prev) => (prev === id ? null : prev))
        if (away()) {
          // 離れたあと：画面もフォーカスも動かさない（一覧は上で直した。U-02）。
          return
        }
        setNotice('チャンネルを削除しました。')
        return
      }
      const err = result.error
      if (err.kind === 'http' && err.code === 'not_found') {
        // もうオーナーでない・チャンネルがない。外側が読み直して、今の様子に合わせる
        // （オーナーでなくなっていたら、設定の画面ごと「見つかりません」になる）。
        onReload()
      }
      awayOp.fail(lead, err)
      keep.settle(id, 'failed', keep.tick())
    } catch {
      awayOp.fail(lead, null)
      keep.settle(id, 'failed', keep.tick())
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

      {/* 削除できたことは、行の「削除しました」で見えるので、読み上げだけ（下の行を動かさない。Q-1037）。
          入れ物は、いつも画面に置いておく（知らせと一緒に足すと、読み上げる道具が読まないことがある）。 */}
      <p role="status" className="visually-hidden">
        {notice}
      </p>

      <ul className="invite-list">
        {keep.rows.map((c) => {
          const nameId = `channel-name-${c.id}`
          const deleting = deletingIds.includes(c.id)
          const locked = keep.shapeOf(c.id) === 'locked'
          // 自分が削除した時だけ「削除しました」。失敗したあとで一覧から消えた時は、今の様子を書く（Q-1095）。
          const deleteLabel = !locked ? '削除' : keep.doneByMe(c.id) ? '削除しました' : '削除済み'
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
                        aria-disabled={locked}
                        data-delete-id={c.id}
                        onClick={() => {
                          if (!locked) {
                            openConfirm(c.id)
                          }
                        }}
                      >
                        <SteadyText now={deleteLabel} all={['削除', '削除しました', '削除済み']} />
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
  workspaceName,
  count,
  limit,
  stamp,
  onReload,
  onNotFound,
}: {
  userId: number
  workspaceId: number
  // 失敗の文の「どこの」に使う名前（画面設計書 4.8 操作の表）。
  workspaceName: string
  count: number
  limit: number
  // 外側が、一覧と数を読めた回数。読めるたびに増える（下の「上限と言われた」を、新しい数で見直すため）。
  stamp: number
  onReload: () => void
  // もうオーナーでない・メンバーでないと分かったときに呼ぶ（設定の画面ごと「見つかりません」にする）。
  onNotFound: () => void
}) {
  const navigate = useNavigate()
  const location = useLocation()
  // 作りかけ（入れた内容と、内容ごとの送信の合言葉）。タブの中の覚えを、そのまま映す（この部品は写しを持たない。Q-547）。
  // だから、離れて戻っても・ログインし直しても・オーナーでなくなって戻っても（Q-87）、同じ中身が出る。
  // 合言葉：同じ内容で送り直すときは、同じ合言葉を使う（C-04）。内容を変えたときは、別の送信として、別の合言葉にする。
  const { name, description, isPrivate } = useChannelDraft(userId, workspaceId)
  const refusals = useFieldRefusals<'name' | 'description'>()
  // サーバーの応答を待っているか。離れて戻った画面でも分かるように、ページの中に 1 つだけ覚える。
  // 待つ間は、打てず、押せない（応答で片づけるものが、送ったものと食いちがわないように。Q-547）。
  const sendingName = `create-channel:${workspaceId}`
  const submitting = useSending(userId, sendingName)
  // 作りかけを、タブの中に覚えられるか。
  const canRemember = useCanRemember(channelDraftName(userId, workspaceId), createKeysPrefix(userId))

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったかを見る札と、そのときの失敗の出し先（画面設計書 4.8。Q-343）。
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()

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

  // 入力を止めているか：上限に届いた・応答を待っている。
  const locked = atLimit || submitting

  function saveDraft(next: ChannelDraft, edited?: 'name' | 'description') {
    if (atLimit || isSending(userId, sendingName)) {
      return
    }
    // 直した欄の断りだけを消す（Q-1062・Q-1073。ほかの欄の分と、欄の断りでない失敗は残す）。
    if (edited !== undefined) {
      refusals.typed(edited)
    }
    writeChannelDraft(userId, workspaceId, next)
  }

  function changeName(value: string) {
    saveDraft({ name: value, description, isPrivate }, 'name')
  }

  function changeDescription(value: string) {
    saveDraft({ name, description: value, isPrivate }, 'description')
  }

  function changeKind(value: boolean) {
    saveDraft({ name, description, isPrivate: value })
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (isSending(userId, sendingName) || atLimit) {
      // 上限のときは、送らない（理由は、上の枠に出ている）。
      return
    }
    refusals.forget()

    // この内容の合言葉。なければ作って、送る前に覚える（送ったあとで読み込み直しても、同じものを使えるように）。
    const { clientKey, settled } = takeCreateKey(userId, sendingName, draftSignature(name, description, isPrivate))
    const finishSending = beginSending(userId, sendingName)
    // 応答のあとの片づけ。待つ間は入り直しても打てない（Q-549）ので、覚えてあるのは、送ったものか、ログアウトで消えて空のどちらか。
    const settle = (made: boolean) => {
      settled()
      if (made) {
        clearChannelDraft(userId, workspaceId)
      }
    }

    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 鍵は名前ごと（別の名前で作るのが失敗しても、前の名前の知らせを差しかえて消さない。Q-345 の 3）。
    const awayOp = beginAway(`create-channel:${workspaceId}:${name}`)
    // 文の続き（入力は、作りかけとしてタブに残っている。4.8 操作の表）は、描く時に決める（ChannelInputTail）。
    // ワークスペースが見つからないときは、作る画面をもう開けないので、続きを付けない（Q-345 の 1）。
    const lead = { place: `『${workspaceName}』に `, head: `#${name} を作れませんでした。` }
    const inputTail = <ChannelInputTail userId={userId} workspaceId={workspaceId} />
    const fail = (err: Parameters<typeof awayOp.fail>[1]) =>
      awayOp.fail(lead, err, err?.kind === 'http' && err.code === 'not_found' ? '' : inputTail)
    try {
      const result = await createChannel(workspaceId, { name, description, isPrivate }, clientKey)
      if (result.ok) {
        settle(true)
        awayOp.done()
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
          settle(false)
        }
      }
      if (err.kind === 'http' && err.code === 'validation') {
        // 欄の断り。画面にいれば、最初の、直すところへフォーカスを移す。
        const wrong = (['name', 'description'] as const).flatMap((field) => {
          const text = err.fields?.[field]
          return text === undefined ? [] : [{ fields: [field], text }]
        })
        if (wrong.length > 0) {
          const first = wrong[0].fields[0] === 'name' ? nameRef : descriptionRef
          refusals.refuse(awayOp, lead, wrong, away() ? null : first.current, inputTail)
          return
        }
      }
      if (away()) {
        // 後始末（読み直し）は、離れたあとでも動かす。
        if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_limit')) {
          onReload()
        }
        fail(err)
        return
      }
      if (err.kind === 'http' && err.code === 'not_found') {
        // 設定の画面ごと替わるので、作れなかったことは枠に出る（T14）。
        fail(err)
        onNotFound()
        return
      }
      if (err.kind === 'http' && err.code === 'channel_limit') {
        // 入れた名前と説明は残したまま、上限の形に変える（理由は、上の枠に出る）。数も読み直す。
        setLimitHit({ stamp, count })
        onReload()
        return
      }
      fail(err)
    } catch {
      fail(null)
    } finally {
      finishSending()
    }
  }

  return (
    <section ref={sectionRef} id="new-channel" className="settings-section" aria-labelledby="new-channel-heading">
      <h2 id="new-channel-heading">チャンネルを作る</h2>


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
            readOnly={locked}
            aria-disabled={locked}
            aria-describedby={atLimit ? 'channel-limit-notice' : undefined}
            aria-invalid={refusals.invalid('name')}
          />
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
            readOnly={locked}
            aria-disabled={locked}
            aria-invalid={refusals.invalid('description')}
          />
        </div>

        {/* ラジオは React が click で受けるので、keepInput（input を守る）が届かない。押しの途中の描き直しで選びが戻らないよう、
            onClick にも同じ処理を付ける（L-128。test/radio.rules.test.ts）。 */}
        <fieldset className="channel-kind">
          <legend>種類（あとから変えられません）</legend>
          <label>
            <input
              type="radio"
              name="channel-kind"
              checked={!isPrivate}
              onChange={() => changeKind(false)}
              onClick={() => changeKind(false)}
              aria-disabled={locked}
            />
            <span>パブリック：メンバーなら誰でも参加できます。</span>
          </label>
          <label>
            <input
              type="radio"
              name="channel-kind"
              checked={isPrivate}
              onChange={() => changeKind(true)}
              onClick={() => changeKind(true)}
              aria-disabled={locked}
            />
            <span>プライベート：招待された人だけが入れます。ほかの人には見えません。</span>
          </label>
        </fieldset>

        <div className="channel-submit-row">
          {/* 上限の間は、場所だけ残して隠す（見えず、読み上げもしない）。 */}
          <p className={`limit-count ${atLimit ? 'limit-gone' : remaining <= NEAR_LIMIT ? 'limit-near' : 'sub'}`}>
            あと {remaining} 個作れます（1 つのワークスペースに {limit} 個まで）
          </p>
          {/* 送っている間・上限の間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。
              押されても、送る処理の入り口で止める。 */}
          <button type="submit" className="primary" aria-disabled={submitting || atLimit}>
            <SteadyText now={submitting ? '作っています…' : '作る'} all={['作る', '作っています…']} />
          </button>
        </div>
      </form>

      {/* 上限の理由と「覚えておけません」は、返事や知らせでひとりでに出る。入力の上に出すと、入力と「作る」が下がるので、下に置く
          （L-203。Q-59 を変えた）。上限の間は入力と「作る」が薄くなり、「作る」のすぐ下に理由が見える。 */}
      {atLimit && (
        <p id="channel-limit-notice" role="status" className="info-box limit-box">
          チャンネルは {limit} 個までです。使わないチャンネルを削除すると、また作れます。
        </p>
      )}
      {!canRemember && (
        <p role="status" className="info-box">
          このブラウザでは、送信の控えを覚えておけません。「作る」を押したあと、返事が来ないまま画面を読み込み直してもう一度押すと、チャンネルが
          2 つできることがあります。
        </p>
      )}
    </section>
  )
}
