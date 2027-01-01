// 送信が断られた理由の文（機能定義書の F-11「送れなかったとき」）。
//
// なぜ 1 つのファイルに集めるか：理由は、書く側（messages/outbox.ts）と、当てはまらなくなった時に消す側（会話の一覧・ログイン）の
// 両方が、文が同じかどうかで見分ける。別々に書くと、片方だけ直した時に、古い理由が消えなくなる。

// 使えなくなった添付で送ったときの文（F-16）。
export const ATTACHMENT_UNAVAILABLE_MESSAGE = '送れなかった添付があります。印の付いた添付を外して、もう一度選んでください。'
// 入っていないパブリックチャンネルに送って、断られたときの文（F-22）。入り直したら消す。
export const NOT_JOINED_MESSAGE = 'このチャンネルに入っていません。送れませんでした。'
// 会話そのものが見つからないと断られたときの文（プライベートチャンネルから外された・ワークスペースをやめた、など）。入り直したら消す。
export const NOT_FOUND_MESSAGE = 'この会話は見つかりません。送れませんでした。'
// DM の相手が、もうワークスペースにいない（F-12・Q-131）。相手が戻ったら消す。
export const DM_PARTNER_GONE_MESSAGE = 'この人はワークスペースにいません。送れませんでした。'
// ログインが切れていた。ログインし直して戻ったあとにも読むことがあるので、「今切れている」ではなく「切れていたので送れなかった」と分かる文にする。
export const LOGIN_EXPIRED_MESSAGE = 'ログインが切れていたため、送れませんでした。ログインし直して、もう一度送ってください。'
// ほかのタブで、別の人がログインしていた（C-11）。上と同じに、「今変わっている」ではない文にする。
export const USER_CHANGED_MESSAGE = '別の人がログインしていたため、送れませんでした。画面が切り替わらないときは、読み込み直してください。'
// サーバーが理由の文を返さない断り・合言葉が別の送信で使われていた（Q-31）。
export const SEND_AGAIN_MESSAGE = '送れませんでした。もう一度送ってください。'
// 送ったデータ全体が、サーバーの受け付ける大きさをこえた（413）。
export const TOO_LARGE_MESSAGE = 'メッセージのデータが大きすぎます。絵文字や記号を減らしてください'

// 送った文は届いていて、そのあと消されていた（L-100・Q-687・Q-688）。文は画面に出ていないので、「この文」とは言わない。
// 断りではないので、薄いメッセージではなく、その場所に理由だけを出す。
export const SENT_THEN_DELETED_MESSAGE = '送った文は、届いたあとに削除されました。'

// その人がログインしていると確かめられたら、当てはまらなくなる理由（Q-884）。
export const LOGIN_REASONS: readonly string[] = [LOGIN_EXPIRED_MESSAGE, USER_CHANGED_MESSAGE]
// あとで当てはまらなくなることがある理由の全部。画面は、これを出している間だけ、覚えが変わった知らせで消えていないかを見る。
export const PASSING_REASONS: readonly string[] = [NOT_JOINED_MESSAGE, NOT_FOUND_MESSAGE, DM_PARTNER_GONE_MESSAGE, ...LOGIN_REASONS]

// 上の理由が当てはまらなくなった時に、一緒に消す添付の断りの番号（R5）。添付の断りの文はサーバーが返し、ここの文と違うので、番号で見分ける。
// 「削除されました」（channel_deleted）は、当てはまらなくなることがない。ログインの理由は、添付では断りの行にならない（通信の失敗の形）。
const UPLOAD_CODES: ReadonlyMap<string, string> = new Map([
  [NOT_JOINED_MESSAGE, 'not_joined'],
  [NOT_FOUND_MESSAGE, 'not_found'],
  [DM_PARTNER_GONE_MESSAGE, 'dm_partner_gone'],
])

export function uploadCodesOf(reasons: readonly string[]): string[] {
  return reasons.flatMap((r) => UPLOAD_CODES.get(r) ?? [])
}

// 薄いメッセージのすぐ下では、出ているボタンだけを指す文に置きかえる（元の文は、入力欄の下に出す時の文）。
// withField は、入力欄がある画面（「入力欄に戻す」が出ている）、without は、ない画面（「本文をコピー」が出ている）。null は、理由の行を出さない
// （すぐ上に、いつも「送れませんでした」が出ているため）。
const UNDER_THIN: ReadonlyMap<string, { withField: string; without: string | null }> = new Map([
  [
    ATTACHMENT_UNAVAILABLE_MESSAGE,
    { withField: '送れなかった添付があります。「入力欄に戻す」を押して、印の付いた添付を外してください。', without: '送れなかった添付があります。' },
  ],
  [SEND_AGAIN_MESSAGE, { withField: '「入力欄に戻す」を押して、もう一度送ってください。', without: null }],
  [
    TOO_LARGE_MESSAGE,
    {
      withField: 'メッセージのデータが大きすぎます。「入力欄に戻す」を押して、絵文字や記号を減らしてください。',
      without: 'メッセージのデータが大きすぎます。',
    },
  ],
])

export function reasonUnderThin(reason: string, hasField: boolean): string | null {
  const other = UNDER_THIN.get(reason)
  return other === undefined ? reason : hasField ? other.withField : other.without
}
