// user-event は、マウス・指の click の pointerType を空のまま作る。本物のブラウザーは 'mouse'・'touch' を入れる
// （2026-12-28 に Chromium・Firefox・WebKit で測った）。空のままだと、アプリはどの押しも「読み上げの道具」と読む
// （lib/pointerClick.ts・Q-719）ので、直前に置いたものの種類を入れて、本物と同じ形にする。
// キー・click()（detail が 0）は、本物でも空なので変えない。
//
// user-event は、作った合図に、あとから書きかえられない形で値を付ける。だから、付ける瞬間（Object.defineProperty）に直す。
// 直すのは「click の合図に、空の pointerType を get で付ける」ときだけ。テストが value で付けた空（Firefox の道具の形）は変えない。
let last = 'mouse'

export function installClickPointerType(): void {
  // 外を押して閉じる処理ではない：直前に置いたものの種類を覚えるだけ
  window.addEventListener(
    'pointerdown',
    (e) => {
      last = e.pointerType === '' ? 'mouse' : e.pointerType
    },
    true,
  )
  const real = Object.defineProperty
  Object.defineProperty = ((o: object, key: PropertyKey, d: PropertyDescriptor & ThisType<unknown>) => {
    if (key === 'pointerType' && o instanceof MouseEvent && o.type === 'click' && d.get?.() === '') {
      const by = last
      return real(o, key, { ...d, get: () => (o.detail > 0 ? by : '') })
    }
    return real(o, key, d)
  }) as typeof Object.defineProperty
}
