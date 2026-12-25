import { openedBeforeSend } from './sentJumps.ts'

// 会話の列（スレッドの列）を作り直すかを決める印（key に使う）。
// 作り直すのは：移る先が変わった・同じ所をもう一度開いた・途中を見ている会話で、at のない場所へ人が移った（最新を読み直す。Q-239）。
// 自分で at を外したとき（settled）は作り直さない（作り直すと読み直しになり、見ていた所が消える）。
// scope は、会話（スレッドなら会話と親）。scope が変わったら、いつも作り直す。
export type JumpTrack = { scope: string; at: number | null; token: string; nonce: string | undefined }
// 途中を出すのをやめて at を外した列の印（track）と、その時に描いていた履歴の 1 件（key）。
// 履歴には残さず、画面の中だけに持つ：履歴に残すと、「戻る・進む」で着いた時にも効いてしまう（Q-666）。
export type Settled = { track: JumpTrack; key: string }
export function trackJump(
  userId: number,
  track: JumpTrack,
  scope: string,
  at: number | null,
  nonce: string | undefined,
  locationKey: string,
  viaHistory: boolean,
  settled: Settled | undefined,
): JumpTrack {
  // 「戻る・進む」・読み込み直しで着いた 1 件が、ここで自分が送る前に開いたものなら、最新にする（Q-661）。at は、開いたあとで
  // 場所から外す。新しく開いた検索の結果は、いつも途中を開く。
  // 最新を出して at を外した列から、もとの 1 件へ「戻る」と、同じ印になる。同じだと列が作り直されず、場所は途中なのに
  // 画面は最新のまま残るので、印を変える（Q-666）。
  const opened = () => {
    const token = `${viaHistory && openedBeforeSend(userId, locationKey, scope) ? 'latest' : 'at'}-${locationKey}`
    return token === track.token ? `${token}-again` : token
  }
  // この列が、もう at を外したか。
  const settledHere = settled?.track === track
  if (track.scope !== scope) {
    return { scope, at, token: at === null ? 'latest' : opened(), nonce }
  }
  if (at !== null) {
    // 最後は、外した場所を描く前に「戻る・進む」で同じ at の別の 1 件に着いた時。画面は最新のままなので、開き直す（Q-668）。
    if (at !== track.at || (nonce !== undefined && nonce !== track.nonce) || (settledHere && viaHistory && settled.key !== locationKey)) {
      return { scope, at, token: opened(), nonce }
    }
    return track
  }
  if (track.at === null) {
    return track
  }
  return settledHere ? { ...track, at: null } : { scope, at: null, token: `latest-${locationKey}`, nonce: undefined }
}
// 途中を開く列か（上の opened で、最新を開くことにした列ではないか）。
export const opensMiddle = (track: JumpTrack) => track.token.startsWith('at-')
export const NO_JUMP: JumpTrack = { scope: '', at: null, token: 'latest', nonce: undefined }
