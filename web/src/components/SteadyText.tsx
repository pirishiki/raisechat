// 待つ間などで文が替わるボタン・行の文（L-203 の K9・Q-898。「招待する」→「招待しています…」など）。
// いちばん大きい文の幅と高さを、はじめから取る：文が替わっても、横や下にある押す物が動かないように。
// all は、この場所に出うる文の全部。今の文のほかは CSS が見えない形で描く（index.css の .steady）。画面の文字としては
// 今の文だけを置くので、読み上げ・検索・コピーには入らない。
export function SteadyText({ now, all, block = false }: { now: string; all: readonly string[]; block?: boolean }) {
  return (
    <span className={block ? 'steady steady-block' : 'steady'}>
      <span>{now}</span>
      {all
        .filter((text) => text !== now)
        .map((text) => (
          <span key={text} className="steady-other" data-text={text} aria-hidden="true" />
        ))}
    </span>
  )
}
