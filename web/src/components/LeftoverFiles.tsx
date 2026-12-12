// もう送れない書きかけに付けていた添付の名前（機能定義書の F-16「もう送れない書きかけの添付」）。
// ファイルは本人の手元にあるので、名前で分かるように出す。「閉じる」を押すと、その添付はサーバーから消える。

export function LeftoverFiles({ names }: { names: string[] }) {
  if (names.length === 0) {
    return null
  }
  return <p className="leftover-files">添付していたファイル：{names.join('、')}</p>
}
