import { openedBeforeSend } from './sentJumps.ts'

// 途中を開く場所の名前（URL の ?at= と thread_at=）。
export type JumpName = 'at' | 'thread_at'

// 場所に付ける印（location.state）。
//   jumpSettled：会話の列が自分で at（thread_at）を外した場所。自分で書きかえた場所かを見分けるのに使う。
//   openedAt：途中を開いた順番の番号（lib/sentJumps.ts）。同じ途中のまま場所を書きかえる時（スレッドを開く・閉じる）は引きつぐ。
//     番号が違えば、同じ at でも「もう一度開いた」（検索の結果をもう一度押した。Q-242）。
export type JumpLocationState = { jumpSettled?: true; openedAt?: Partial<Record<JumpName, number>> } | null

// 場所の印から、開いた番号だけを取り出す（names：引きつぐもの）。なければ何も付けない。
export function carryOpened(state: unknown, names: JumpName[]): { openedAt?: Partial<Record<JumpName, number>> } {
  const from = (state as JumpLocationState)?.openedAt
  const kept = names.flatMap((name) => (typeof from?.[name] === 'number' ? [[name, from[name]]] : []))
  return kept.length === 0 ? {} : { openedAt: Object.fromEntries(kept) as Partial<Record<JumpName, number>> }
}

// 会話の列（スレッドの列）を作り直すかを決める印（key に使う）。
// 作り直すのは：移る先が変わった・同じ所をもう一度開いた・途中を見ている会話で、at のない場所へ人が移った（最新を読み直す。Q-239）。
// 自分で at を外したとき（settled）は作り直さない（作り直すと読み直しになり、見ていた所が消える）。
// scope は、会話（スレッドなら会話と親）。scope が変わったら、いつも作り直す。openedAt は、開いた番号（まだ付いていなければ undefined）。
export type JumpTrack = { scope: string; at: number | null; token: string; openedAt: number | undefined }
// 途中を出すのをやめて at を外した列の印（track）と、その時に描いていた履歴の 1 件（key）。
// closing：その時、スレッドの「閉じる」で 1 つ戻っている途中だった。
// 履歴には残さず、画面の中だけに持つ：履歴に残すと、「戻る・進む」で着いた時にも効いてしまう（Q-666）。
export type Settled = { track: JumpTrack; key: string; closing: boolean }

export function trackJump(
  userId: number,
  track: JumpTrack,
  scope: string,
  at: number | null,
  openedAt: number | undefined,
  locationKey: string,
  viaHistory: boolean,
  settled: Settled | undefined,
): JumpTrack {
  const open = (): JumpTrack => {
    // 開いたあとに自分が送っていたら、最新にする（Q-661）。at は、開いたあとで場所から外す。
    // 番号がまだないのは、アプリの中のリンクなどで新しく開いた時（描いたあとに付ける）。「戻る」で着いて番号がなければ、送る前とみなす。
    const old = (openedAt !== undefined || viaHistory) && openedBeforeSend(userId, scope, openedAt)
    const token = `${old ? 'latest' : 'at'}-${locationKey}`
    // 最新を出して at を外した列から、もとの 1 件へ「戻る」と、同じ印になる。同じだと列が作り直されず、場所は途中なのに
    // 画面は最新のまま残るので、印を変える（Q-666）。
    return { scope, at, token: token === track.token ? `${token}-again` : token, openedAt }
  }
  // この列が、もう at を外したか。
  const settledHere = settled?.track === track
  if (track.scope !== scope) {
    return at === null ? { scope, at, token: 'latest', openedAt } : open()
  }
  if (at !== null) {
    if (at !== track.at) {
      // スレッドの「閉じる」で 1 つ戻っている間に at を外し、そのあと同じ途中の 1 件へ戻り終わった。人は本流の最新を見ているので、
      // 列はそのまま（at はあとで外す。Q-669）。
      const before = settled?.track
      const closed = viaHistory && settled?.closing === true && before?.token === track.token && before.at === at && before.openedAt === openedAt
      return closed ? before : open()
    }
    if (openedAt !== undefined && openedAt !== track.openedAt) {
      // 描いたあとに番号が付いただけなら、同じ列のまま。番号が違えば、別に開いた 1 件。
      return track.openedAt === undefined ? { ...track, openedAt } : open()
    }
    // 外した場所を描く前に「戻る・進む」で同じ途中の別の 1 件に着いた。画面は最新のままなので、開き直す（Q-668）。
    // 「閉じる」で戻った時は、人は本流の最新を見ているので、そのまま（at はあとで外す。Q-669）。
    return settledHere && viaHistory && settled.key !== locationKey && !settled.closing ? open() : track
  }
  if (track.at === null) {
    return track
  }
  return settledHere ? { ...track, at: null } : { scope, at: null, token: `latest-${locationKey}`, openedAt: undefined }
}

// 途中を開く列か（上の open で、最新を開くことにした列ではないか）。
export const opensMiddle = (track: JumpTrack) => track.token.startsWith('at-')
export const NO_JUMP: JumpTrack = { scope: '', at: null, token: 'latest', openedAt: undefined }
