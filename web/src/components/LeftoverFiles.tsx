import { reasonHasName, type FileReason } from '../lib/attachmentUploads.ts'

// もう送れない書きかけに付けていた添付の名前（機能定義書の F-16「もう送れない書きかけの添付」）。
// ファイルは本人の手元にあるので、名前で分かるように出す。チャンネルの知らせの「閉じる」を押すと、その添付はサーバーから消える
// （退出の画面・もう入っていないワークスペースの知らせの「閉じる」は、隠すだけで、消さない。L-192 の T11）。
// reasons は、断られて付かなかった添付の理由（名前の下に、1 つにつき 1 行。Q-1022）。

export function LeftoverFiles({ names, reasons = [] }: { names: string[]; reasons?: readonly FileReason[] }) {
  if (names.length === 0) {
    return null
  }
  return (
    <>
      <p className="leftover-files">添付していたファイル：{names.join('、')}</p>
      {reasons.map((r, i) => (
        <p key={i} className="attach-error leftover-reason">
          {!reasonHasName(r) && <span>{r.name}：</span>}
          {r.reason}
        </p>
      ))}
    </>
  )
}
