// 窓の後ろを止める決まりの見張り（inertWatch.ts）を外した所（allowInertBreak を呼んだテスト）の表。
// 呼んだら、ここに 1 回ごとに 1 行、理由つきで足す。rules.test.ts が、テストのファイルの呼び出しの数と、この表の行の数を突き合わせる。
export const inertBreaks: { file: string; why: string }[] = [
  { file: 'inertOutside.test.tsx', why: '見張り自身のテスト：理由を書けば、記録があっても落とさないことを確かめる' },
  { file: 'inertOutside.test.tsx', why: '見張り自身のテスト：理由が空なら落ちることを確かめる（見張りは外れない）' },
]
