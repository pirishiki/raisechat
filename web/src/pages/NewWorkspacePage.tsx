import { useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { FromWorkspaceBackLink } from '../components/SettingsBackLink.tsx'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayDone } from '../awayNotice/context.ts'
import { useAwayFailure } from '../awayNotice/useAwayFailure.ts'
import type { User } from '../api/auth.ts'
import { createWorkspace } from '../api/workspaces.ts'
import { LogoutButton } from '../components/LogoutButton.tsx'
import { USER_CHANGED_MESSAGE } from '../lib/messages.ts'
import { clearDraft, draftKeyName, newClientKey, readDraft, writeDraft } from '../lib/newWorkspaceDraft.ts'
import { announceWorkspacesChanged } from '../workspaces/changedEvent.ts'
import { useWorkspaces } from '../workspaces/context.ts'

// S-04 ワークスペースを作る（F-21）。
// 名前の決まりは、サーバーだけが確かめる（決まりを 2 か所に書くと、片方だけ直し忘れて食い違うため）。
export function NewWorkspacePage({ user }: { user: User }) {
  const { state: list, add } = useWorkspaces()
  const navigate = useNavigate()
  // 作りかけ（前に入れた名前と、送信の合言葉）。ログインし直して戻ってきたとき・読み込み直したときに、ここから戻す。
  const [initialDraft] = useState(() => readDraft(user.id))
  const [name, setName] = useState(initialDraft.name)
  // 名前ごとの合言葉。同じ名前で送り直すときは、同じ合言葉を使う。
  // こうすると、「送ったのに返事が届かなかった」あとのやり直しで、サーバーが 2 つ目を作らない（C-04）。
  // 名前を変えたときは、別の送信として、別の合言葉にする（前の名前のまま作られてしまわないように）。
  const keysRef = useRef<Map<string, string>>(initialDraft.keys)
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う（LoginPage と同じ理由）。
  const submittingRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const takeTicket = usePlaceTicket()
  const failAway = useAwayFailure()
  // 同じ鍵の操作が成功したら、枠の古い失敗の知らせを消す（Q-345 の 4）。
  const doneAway = useAwayDone()

  // 作りかけを、タブの中に覚えられるか。開いたときに 1 回書いてみて確かめ、そのあとも書くたびに見直す。
  // 覚えられないブラウザ（入れ物がいっぱい・設定で止めている）では、「返事が来ないうちに読み込み直してやり直す」と
  // 合言葉が変わり、同じ名前のワークスペースが 2 つできる。黙ってそうならないように、先に知らせを出す。
  const [canRemember, setCanRemember] = useState(() => writeDraft(user.id, initialDraft))

  // 作りかけを覚える。覚えられたかどうかを、知らせの表示に反映する。
  function saveDraft(draftName: string) {
    setCanRemember(writeDraft(user.id, { name: draftName, keys: keysRef.current }))
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    setName(event.target.value)
    saveDraft(event.target.value)
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (submittingRef.current) {
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    setFieldError(null)

    // この名前の合言葉。なければ作って、送る前に覚える（送ったあとで読み込み直しても、同じものを使えるように）。
    const keyName = draftKeyName(name)
    let clientKey = keysRef.current.get(keyName)
    if (clientKey === undefined) {
      clientKey = newClientKey()
      keysRef.current.set(keyName, clientKey)
      saveDraft(name)
    }

    // 押した時と同じ場所に、まだいるか（U-02・Q-306。離れたあとに届いた返事で、画面を動かさない）。
    const stillHere = takeTicket()
    // 枠に出す文の頭（押した時の名前。操作の表）。
    const lead = `『${name}』を作れませんでした。`
    try {
      const result = await createWorkspace(name, clientKey)
      if (result.ok) {
        clearDraft(user.id)
        doneAway(`create-workspace:${keyName}`)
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
      if (!stillHere()) {
        // 離れたあとに届いた失敗は、共通の枠へ（Q-338）。名前の決まりの理由は、入力ごとの理由の文を使う。
        if (err.kind === 'http' && (err.code === 'client_key_used' || err.code === 'bad_request')) {
          keysRef.current.delete(keyName)
          saveDraft(name)
        }
        const fieldReason = err.kind === 'http' && err.code === 'validation' ? err.fields?.name : undefined
        failAway(`create-workspace:${keyName}`, lead, fieldReason !== undefined && err.kind === 'http' ? { ...err, message: fieldReason } : err)
        return
      }
      if (err.kind === 'network') {
        // 送れなかっただけなので、名前は残す。合言葉も残すので、もう一度押しても 2 つできない。
        setError('送れませんでした。通信を確かめて、もう一度「作る」を押してください。')
        return
      }
      if (err.code === 'unauthenticated') {
        // ほかのタブでログアウトしていた。このあと、外側（RequireAuth）がログインの画面に移す。
        // 名前は上で覚えてあるので、同じ人がログインし直して戻ると、入力に残っている。
        // 移るまでの間・ログインの状態を確かめられなかったときのために、ここにも理由を出しておく。
        setError('ログインが切れています。ログインし直してください。')
        return
      }
      if (err.code === 'user_changed') {
        // ほかのタブで、別の人がログインしていた。サーバーは作っていない（前の人の入力で、新しい人のものを作らない）。
        // このあと、外側が確かめ直して、新しい人の画面に作り直す。入れた名前は、前の人の作りかけとして残る。
        setError(USER_CHANGED_MESSAGE)
        return
      }
      if (err.code === 'validation' && err.fields?.name !== undefined) {
        setFieldError(err.fields.name)
        inputRef.current?.focus()
        return
      }
      if (err.code === 'client_key_used' || err.code === 'bad_request') {
        // この合言葉は、もう使えない。捨てて、次に押したときは新しい合言葉で送る。
        keysRef.current.delete(keyName)
        saveDraft(name)
      }
      setError(err.message !== '' ? err.message : '作れませんでした。少ししてから、もう一度試してください。')
    } catch {
      if (!stillHere()) {
        failAway(`create-workspace:${keyName}`, lead, null)
        return
      }
      setError('作れませんでした。少ししてから、もう一度試してください。')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <h2>ワークスペースを作る</h2>

      {error !== null && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}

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

        {!canRemember && (
          <p role="status" className="info-box">
            このブラウザでは、作りかけを覚えておけません。「作る」を押したあと、返事が来ないうちに画面を読み込み直してやり直すと、同じ名前のワークスペースが
            2 つできることがあります。読み込み直したときは、先に、もうできていないかを確かめてください。
          </p>
        )}

        {/* 送っている間は、disabled ではなく aria-disabled にする（disabled にすると、キーボードで押した人の
            フォーカスが、ボタンから外れてどこにもなくなる）。押されても、送る処理の入り口で止める。 */}
        <button type="submit" className="primary" aria-disabled={submitting}>
          {submitting ? '作っています…' : '作る'}
        </button>
      </form>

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
  )
}
