import { useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { FromWorkspaceBackLink } from '../components/SettingsBackLink.tsx'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayDone, useAwayReporter } from '../awayNotice/context.ts'
import { useAwayFailure } from '../awayNotice/useAwayFailure.ts'
import type { User } from '../api/auth.ts'
import { createWorkspace, recentWorkspaceOf, type RecentWorkspace } from '../api/workspaces.ts'
import { AskAgainBox } from '../components/AskAgainBox.tsx'
import { LogoutButton } from '../components/LogoutButton.tsx'
import { USER_CHANGED_MESSAGE } from '../lib/messages.ts'
import { ConfirmGroup, ConfirmGroupContext } from '../lib/confirmGroup.ts'
import { takeCreateKey } from '../lib/createKeys.ts'
import { clearDraft, draftKeyName, useDraft, writeDraft } from '../lib/newWorkspaceDraft.ts'
import { beginSending, isSending, useSending } from '../lib/sending.ts'
import { useAskAgain } from '../lib/useAskAgain.ts'
import { announceWorkspacesChanged } from '../workspaces/changedEvent.ts'
import { useWorkspaces } from '../workspaces/context.ts'

// S-04 ワークスペースを作る（F-21）。
// 送っている最中の覚え（lib/sending.ts）での、この操作の名前。
const SENDING = 'create-workspace'

// 名前の決まりは、サーバーだけが確かめる（決まりを 2 か所に書くと、片方だけ直し忘れて食い違うため）。
export function NewWorkspacePage({ user }: { user: User }) {
  const { state: list, add } = useWorkspaces()
  const navigate = useNavigate()
  // 作りかけ（入れた名前）。タブの中の覚えを、そのまま映す（この部品は写しを持たない。Q-547）。
  // だから、離れて戻っても・ログインし直しても・読み込み直しても、同じ中身が出る。
  // 合言葉：同じ名前で送り直すときは、同じ合言葉を使う。「送ったのに応答が届かなかった」あとのやり直しで、
  // サーバーが 2 つ目を作らない（C-04）。名前を変えたときは、別の送信として、別の合言葉にする。
  const name = useDraft(user.id)
  const [fieldError, setFieldError] = useState<string | null>(null)
  // サーバーの応答を待っているか。離れて戻った画面でも分かるように、ページの中に 1 つだけ覚える。
  // 待つ間は、打てず、押せない（応答で片づけるものが、送ったものと食いちがわないように。Q-547）。
  const submitting = useSending(user.id, SENDING)
  const inputRef = useRef<HTMLInputElement>(null)
  const mainRef = useRef<HTMLButtonElement>(null)
  // 少し前に同じ名前で作っていたときの「もう 1 つ作りますか？」と、「作る」の結果の文（L-105）。
  // ログアウトの確かめとは、同時に出さない（confirmGroup）。
  const [confirmGroup] = useState(() => new ConfirmGroup())
  const ask = useAskAgain<RecentWorkspace>(confirmGroup, mainRef, inputRef)
  const takeTicket = usePlaceTicket()
  const failAway = useAwayFailure()
  // 同じ鍵の操作が成功したら、枠の古い失敗の知らせを消す（Q-345 の 4）。
  const doneAway = useAwayDone()
  const reportAway = useAwayReporter()

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    if (isSending(user.id, SENDING)) {
      return
    }
    // 前の名前についての確かめ・結果の文は、もう当てはまらない。空白を足しただけでも閉じる（押せば、また聞く）。
    ask.close(false)
    ask.clearResult()
    setFieldError(null)
    writeDraft(user.id, event.target.value)
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    void send()
  }

  // 「作ったほうを開く」。
  function openExisting(existing: RecentWorkspace) {
    clearDraft(user.id)
    navigate(`/w/${existing.id}/c/${existing.generalConversationId}`)
  }

  // 送る。afterId は、「もう 1 つ作る」のとき、確かめで見せた番号（L-105）。
  async function send(afterId?: number) {
    if (isSending(user.id, SENDING)) {
      return
    }
    const more = afterId !== undefined
    ask.begin(more)
    setFieldError(null)

    // この名前の合言葉。なければ作って、送る前に覚える（送ったあとで読み込み直しても、同じものを使えるように）。
    const keyName = draftKeyName(name)
    const { clientKey, settled } = takeCreateKey(user.id, SENDING, keyName)
    const finishSending = beginSending(user.id, SENDING)
    // 応答のあとの片づけ。待つ間は入り直しても打てない（Q-549）ので、覚えてあるのは、送ったものか、ログアウトで消えて空のどちらか。
    const settle = (made: boolean) => {
      settled()
      if (made) {
        clearDraft(user.id)
      }
    }

    // 押した時と同じ場所に、まだいるか（U-02・Q-306。離れたあとに届いた返事で、画面を動かさない）。
    const stillHere = takeTicket()
    // 枠に出す文の頭（押した時の名前。操作の表）。
    const lead = `『${name}』を作れませんでした。`
    try {
      const result = await createWorkspace(name, clientKey, afterId)
      if (result.ok) {
        settle(true)
        if (result.data.replayed) {
          // 新しく作られず、前に作ったものが返った（前に押したとき、作れていたのに応答が届かなかった）。黙って開くと、
          // もう 1 つ作ったつもりの人に、増えない理由が分からない。このあと画面が移っても残る、共通の枠に出す（Q-601）。
          reportAway(
            `create-workspace:${keyName}`,
            `『${result.data.workspace.name}』は、前に作ったものです。新しくは作っていません。もう 1 つ作るときは、もう一度、ワークスペースを作る画面で作ってください。`,
            true,
          )
        } else {
          doneAway(`create-workspace:${keyName}`)
        }
        // 左の印に、読み込み直しを待たずに出す（離れていても出す。サーバーでは済んでいる。U-02）。
        // 返事を待っている間に、別の人の画面に切り替わっていたら（足せない）、ここでやめる。
        // 作ったのは前の人のワークスペースなので、新しい人の画面を、そこへ移さない。
        // 作った人は、そのワークスペースのオーナー（F-21）。
        if (!add({ ...result.data.workspace, isOwner: true })) {
          // 足せなかった：この画面の外側がもう片づけられている（別の人に替わった・外側のちがう画面〔ログインしている人の S-03〕へ移った）。
          // 今の外側に、一覧の読み直しを頼む（同じ人のときだけ効く。別の人なら、受け取る側が捨てる。Q-340）。
          announceWorkspacesChanged(user.id)
          return
        }
        // 全員のチャンネルを開く。離れていたら移さない（一覧に足すだけ。画面設計書 4.8 の操作の表）。
        if (stillHere()) {
          navigate(`/w/${result.data.workspace.id}/c/${result.data.generalConversationId}`)
        }
        return
      }

      const err = result.error
      const existing = recentWorkspaceOf(err)
      if (existing !== null) {
        // 少し前に、同じ名前で作っていた（別のタブ・返事が届かなかった送信）。新しくは作られていない。
        // 合言葉は捨てない：遅れている前の送信があとから届いても、「もう 1 つ作る」と合わせて 1 つしかできないように。
        // 入っているワークスペースの一覧を読み直して、前に作ったものを出す（今の外側がどれでも、それが読む）。
        announceWorkspacesChanged(user.id)
        if (stillHere()) {
          ask.refused(
            existing,
            more,
            `『${existing.name}』は、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、もう一度「作る」を押してください。`,
          )
        } else {
          // 失敗ではないので、赤くない枠に出す（Q-601 と同じ）。あとで作れたら消える。
          reportAway(
            `create-workspace:${keyName}`,
            `『${existing.name}』は、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、もう一度、ワークスペースを作る画面で作ってください。`,
            true,
          )
        }
        return
      }
      // はっきり断られた（作られていない）：この名前の合言葉を捨てて、次に押したときは新しい合言葉で送る。
      // それ以外の失敗は、作られたかどうか分からないので残す。
      if (err.kind === 'http' && (err.code === 'client_key_used' || err.code === 'bad_request' || err.code === 'validation')) {
        settle(false)
      }
      if (!stillHere()) {
        // 離れたあとに届いた失敗は、共通の枠へ（Q-338）。名前の決まりの理由は、入力ごとの理由の文を使う。
        const fieldReason = err.kind === 'http' && err.code === 'validation' ? err.fields?.name : undefined
        failAway(`create-workspace:${keyName}`, lead, fieldReason !== undefined && err.kind === 'http' ? { ...err, message: fieldReason } : err)
        return
      }
      // 名前の決まりで断られたときだけ、フォーカスは名前の欄へ（下）。ほかは、閉じた確かめの中にあったら「作る」へ。
      const nameRefused = err.kind === 'http' && err.code === 'validation' && err.fields?.name !== undefined
      ask.close(!nameRefused)
      if (err.kind === 'network') {
        // 送れなかっただけなので、名前は残す。合言葉も残すので、もう一度押しても 2 つできない。
        ask.fail('送れませんでした。通信を確かめて、もう一度「作る」を押してください。')
        return
      }
      if (err.code === 'unauthenticated') {
        // ほかのタブでログアウトしていた。このあと、外側（RequireAuth）がログインの画面に移す。
        // 名前は上で覚えてあるので、同じ人がログインし直して戻ると、入力に残っている。
        // 移るまでの間・ログインの状態を確かめられなかったときのために、ここにも理由を出しておく。
        ask.fail('ログインが切れています。ログインし直してください。')
        return
      }
      if (err.code === 'user_changed') {
        // ほかのタブで、別の人がログインしていた。サーバーは作っていない（前の人の入力で、新しい人のものを作らない）。
        // このあと、外側が確かめ直して、新しい人の画面に作り直す。入れた名前は、前の人の作りかけとして残る。
        ask.fail(USER_CHANGED_MESSAGE)
        return
      }
      if (err.code === 'validation' && err.fields?.name !== undefined) {
        setFieldError(err.fields.name)
        inputRef.current?.focus()
        return
      }
      ask.fail(err.message !== '' ? err.message : '作れませんでした。少ししてから、もう一度試してください。')
    } catch {
      if (!stillHere()) {
        failAway(`create-workspace:${keyName}`, lead, null)
        return
      }
      ask.close(true)
      ask.fail('作れませんでした。少ししてから、もう一度試してください。')
    } finally {
      finishSending()
    }
  }

  return (
    <ConfirmGroupContext.Provider value={confirmGroup}>
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <h2>ワークスペースを作る</h2>

      {ask.error !== null && (
        <p role="alert" className="alert-box">
          {ask.error}
        </p>
      )}
      {/* 確かめを出せないときの、断りの文。入れ物は、いつも画面に置いておく（読み上げる道具が、入れた文を読むように）。 */}
      <p role="status" className="sub status-line">
        {ask.notice}
      </p>

      <form onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="workspace-name">ワークスペースの名前</label>
          <input
            id="workspace-name"
            name="workspace-name"
            type="text"
            ref={inputRef}
            value={name}
            onChange={handleChange}
            autoComplete="off"
            autoFocus
            // 応答を待つ間は、書き換えられない。disabled にしないのは、入力からフォーカスが外れないようにするため。
            readOnly={submitting}
            aria-disabled={submitting}
            aria-describedby="workspace-name-hint workspace-name-error"
            aria-invalid={fieldError !== null}
          />
          <p id="workspace-name-hint" className="hint">
            1〜50 文字。あとから変えられません。
          </p>
          {fieldError !== null && (
            <p id="workspace-name-error" className="field-error" role="alert">
              {fieldError}
            </p>
          )}
        </div>

        {/* 送っている間は、disabled ではなく aria-disabled にする（disabled にすると、キーボードで押した人の
            フォーカスが、ボタンから外れてどこにもなくなる）。押されても、送る処理の入り口で止める。 */}
        {ask.asked === null && (
          <button ref={mainRef} type="submit" className="primary" aria-disabled={submitting}>
            {submitting ? '作っています…' : '作る'}
          </button>
        )}
      </form>
      <AskAgainBox
        ask={ask}
        subject={(existing) => `『${existing.name}』`}
        busy={submitting}
        mainRef={mainRef}
        onMore={(existing) => void send(existing.id)}
        onOpen={openExisting}
      />

      {/* 0 個と分かったときだけ出す。一覧を読めていないときは、0 個かどうか分からないので出さない。 */}
      {list.status === 'ready' && list.workspaces.length === 0 && (
        <p className="sub">招待リンクをもらった人は、そのリンクを開いてください。</p>
      )}
      {list.status === 'ready' && list.workspaces.length > 0 && (
        <p>
          {/* ワークスペースの画面の「+」から来たら 1 つ戻り、ほかから来たら最後に開いていた場所に置き換える（Q-304。「/」が行き先を決める）。 */}
          <FromWorkspaceBackLink to="/">戻る</FromWorkspaceBackLink>
        </p>
      )}

      {/* ワークスペースが 0 個の人は、ほかにログアウトできる画面がないので、ここに置く。 */}
      <p className="account-line">
        <strong>{user.displayName}</strong>
        <span className="sub">（@{user.loginId}）</span>
        さんとしてログインしています。
      </p>
      <LogoutButton />
    </main>
    </ConfirmGroupContext.Provider>
  )
}
