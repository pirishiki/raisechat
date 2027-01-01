import { reasonHasName, reasonWithoutRetry, type LeftFiles } from '../lib/attachmentUploads.ts'

// 入力欄のない所で、残っている書きかけを読むだけで出す部品（文・添付の名前・断られた理由）。
// 見つからない・削除された・読み込めない列、編集の相手を読めない枠、行き場のなくなった文の枠、知らせの枠、退出の画面が、どれもこれを使う。
// ここには「もう一度」も「×」も出さない：送る先がないので、押しても送れない（R3）。理由の文でも、やり直しを勧めない（Q-1086）。欄のある画面に戻れば、欄の行に出る。

// 付けていた添付の名前（機能定義書の F-16「もう送れない書きかけの添付」）。
// ファイルは本人の手元にあるので、名前で分かるように出す。チャンネルの知らせの「閉じる」を押すと、その添付はサーバーから消える
// （退出の画面・もう入っていないワークスペースの知らせの「閉じる」は、隠すだけで、消さない。L-192 の T11）。
// 断られて付かなかった添付の理由は、名前の下に、1 つにつき 1 行で出す（Q-1022）。
function LeftoverFiles({ files: { names, reasons } }: { files: LeftFiles }) {
  if (names.length === 0) {
    return null
  }
  return (
    <>
      <p className="leftover-files">添付していたファイル：{names.join('、')}</p>
      {reasons.map((r, i) => (
        <p key={i} className="attach-error leftover-reason">
          {!reasonHasName(r) && <span>{r.name}：</span>}
          {reasonWithoutRetry(r, false)}
        </p>
      ))}
    </>
  )
}

const NO_FILES: LeftFiles = { names: [], reasons: [] }

// 文は、選んでコピーできる、書き換えられない入力に出す。空の文を出すかどうかは、呼ぶ側が決める。
// hintId は、上に添えた説明の文の id。selectAll なら、押した時に全部を選ぶ（コピーしやすいように）。
export function LeftoverItems({
  texts,
  files = NO_FILES,
  hintId,
  selectAll = false,
}: {
  texts: readonly { label: string; body: string }[]
  files?: LeftFiles
  hintId?: string
  selectAll?: boolean
}) {
  return (
    <>
      {texts.map(({ label, body }) => (
        <textarea
          key={label}
          readOnly
          aria-label={label}
          aria-describedby={hintId}
          rows={Math.min(Math.max(body.split('\n').length, 2), 6)}
          value={body}
          onFocus={selectAll ? (e) => e.currentTarget.select() : undefined}
        />
      ))}
      <LeftoverFiles files={files} />
    </>
  )
}
