import { useEffect, useState } from 'react'

// スマホの幅（768px より小さい）かを決める、ただ 1 つの決まり（画面設計書の「4. スマホの幅」）。
// 幅だけで決める（横に向けて 768px 以上なら PC の形）。幅を調べる仕組み（matchMedia）がないブラウザは PC の形。
export const NARROW_QUERY = '(max-width: 767px)'

// 今この瞬間の幅で決める（キーを押したときなど、その場で 1 回だけ見るところ用）。
export function isNarrowNow(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches
}

// 幅が変わったら描き直す（出す画面を幅で変えるところ用）。
export function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = useState(isNarrowNow)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return
    }
    const query = window.matchMedia(NARROW_QUERY)
    const onChange = () => setNarrow(query.matches)
    // 見張りを付ける前に幅が変わっていたときのために、付けた直後にも 1 回合わせる。
    onChange()
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return narrow
}

// ---- 「一覧から来た」の印（画面設計書 4.2） ----
// スマホの幅で、一覧の画面から押して来た場所にだけ付ける（location.state の fromList）。
// 印のある場所の「←」は履歴を 1 つ戻り、ない場所の「←」は今の場所を一覧に置き換える。
// PC の幅で開いた場所には付けない（狭めたあとの「←」が、一覧ではなく前の会話へ戻ってしまうため）。

export function cameFromList(state: unknown): boolean {
  return typeof state === 'object' && state !== null && (state as { fromList?: unknown }).fromList === true
}

// アプリが自分で場所を置き換えるときに、今の場所の印を引きつぐ（4.2）。
// 引きつがないと、「←」が置き換えになり、そのあとのブラウザの「戻る」が一覧から一覧へ移るだけになる。
// next は、置き換えた先に付けたい印（なければ null）。
export function carryFromList<T extends object>(current: unknown, next: T | null): T | { fromList: true } | null {
  if (!cameFromList(current)) {
    return next
  }
  return { ...(next ?? {}), fromList: true } as T & { fromList: true }
}
