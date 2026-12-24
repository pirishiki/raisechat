// 会話の枠（.ws-messages）の位置の計算を 1 か所にまとめたもの（かたまり 18 ③・設計 K1）。
// 枠は column-reverse（K0）なので、scrollTop は一番下で 0、上へ行くほど負になる。
// 枠の scrollTop を読み書きするのは、このファイルの関数だけ（N15。keepView.ts も readTop・writeTop を通す）。

// 一番下にいるとみなす距離。拡大率が端数の画面で、一番下でも 1px ほどずれて止まることがあるため 2px（Q-489 イ）。
export const AT_BOTTOM_PX = 2
// 既読にする帯（一番下からこれより近ければ、見ているとみなす。Q-437）。
export const READ_BAND_PX = 40
// 古い分を読み足す、上の端からの距離。
export const LOAD_NEAR_PX = 80
// これより小さいずれは直さない（Firefox の丸めで行き来しないため。N6）。
export const MIN_FIX_PX = 1
// 一番上の端にいるとみなす、丸めのゆとり。上からの距離は scrollHeight・clientHeight（どちらも整数に丸めて返る）と
// scrollTop から計算するので、本当は端でも、0.5px × 3 までずれて見える（実物の Chromium で 1px。L-108）。
export const TOP_ROUND_PX = 1.5
// 自分のでない scroll が止まってから、動きが終わったとみなすまで（Q-469）。
export const MOTION_IDLE_MS = 400
// 早く鳴ったタイマーを置き直す時の下限。
export const TIMER_MIN_MS = 4
// スクロールを起こす入力のあと、scroll が来なければ待ちを解くまで（Q-476）。
export const INPUT_HOLD_MS = 100
// 新着の知らせの丸が入る、枠のいちばん低い高さ（丸 44px ＋ 下 8px ＋ 上の余り 8px）。これより低い間は、丸が枠の上へ
// はみ出して見出しのボタンに重なるので、知らせを出さない（L-109。messages/NewNotice.tsx）。
export const NOTICE_MIN_FRAME = 60

// 枠の scrollTop を読む（ほかのファイルは scrollTop を直接さわらず、これを通す）。
export function readTop(frame: HTMLElement): number {
  return frame.scrollTop
}

// 枠の scrollTop を書き、ブラウザーが実際に置いた値（端で止まる・丸める）を読み返して返す。
export function writeTop(frame: HTMLElement, st: number): number {
  frame.scrollTop = st
  return frame.scrollTop
}

// 枠の外の部品（知らせの丸）の上で回したホイールの分だけ、枠を動かす。
// 回した量の単位（deltaMode）：0 は px、1 は行（Firefox のマウス。1 行を 16px とみなす）、2 は画面。
// ブラウザーは scrollTop を画面の点に丸めるので、とてもゆっくり回すと、足した分が毎回消える。消えた 1px 未満の余りを次に足す。
const wheelRest = new WeakMap<HTMLElement, number>()
export function moveByWheel(frame: HTMLElement, e: WheelEvent): void {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? frame.clientHeight : 1
  const want = frame.scrollTop + (wheelRest.get(frame) ?? 0) + e.deltaY * unit
  frame.scrollTop = want
  const rest = want - frame.scrollTop
  // 1px 以上残ったのは、端に着いて動けなかった分。次に持ちこさない。
  wheelRest.set(frame, Math.abs(rest) < 1 ? rest : 0)
}

// 一番下からの距離（iOS のゴムで正の scrollTop になっても 0）。
export function fromBottom(frame: HTMLElement): number {
  return Math.max(0, -frame.scrollTop)
}

// 一番上からの距離。
export function fromTop(frame: HTMLElement): number {
  return frame.scrollHeight - frame.clientHeight + frame.scrollTop
}

export function atBottom(frame: HTMLElement): boolean {
  return fromBottom(frame) <= AT_BOTTOM_PX
}

// 操作を受けた要素から枠までの間に、まだ下へ動ける別のスクロールする物（編集中の長い文の欄など）があるか（Q-532）。
// あれば、その操作はその物を動かすので、枠の「一番下で下へ」にはしない。読むのは枠の中の別の物の位置だけ（枠は読まない）。
export function innerCanScrollDown(frame: HTMLElement, target: EventTarget | null): boolean {
  // 枠の外の部品（知らせの丸）から来た操作は、枠への操作。間に別の物はない。
  let el = target instanceof Element && frame.contains(target) ? target : null
  while (el !== null && el !== frame) {
    if (el instanceof HTMLElement && el.scrollHeight - el.clientHeight - el.scrollTop > 1) {
      const oy = getComputedStyle(el).overflowY
      if (oy === 'auto' || oy === 'scroll' || el instanceof HTMLTextAreaElement) {
        return true
      }
    }
    el = el.parentElement
  }
  return false
}

// 枠の中の入力欄（編集の欄）の中を、文の終わりまで送る。会話の枠は動かさない。
export function scrollFieldToEnd(field: Element): void {
  const box = field.querySelector('textarea')
  if (box !== null) {
    box.scrollTop = box.scrollHeight
  }
}

// 見える要素か（部品に選ぶ・「消えた」の見分けの両方でこれを使う）。
// つながっていて、箱があり、高さがあり、自分から上（枠まで）に position: absolute / fixed がないもの。
export function isShown(el: Element): boolean {
  if (!el.isConnected || el.getClientRects().length === 0) {
    return false
  }
  if (el.getBoundingClientRect().height <= 0) {
    return false
  }
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    if (cur.classList.contains('ws-messages')) {
      break
    }
    const pos = getComputedStyle(cur).position
    if (pos === 'absolute' || pos === 'fixed') {
      return false
    }
  }
  return true
}

// 部品にしないもの（名前で飛ばす）：
//   .msg-actions：スマホの幅で開く行の操作の箱。開くたびに大きさが変わる。
//   .msg-older・.msg-newer：古い分・新しい分を読むボタンの行。中身の端にいつもいるので、上（下）に読み足すと、
//     ボタンの行も中身の新しい端へ動く。これを覚えて戻すと、見ていた行ではなくボタンについていき、
//     一番上で止まったまま古い分を読み続けてしまう（本物のアプリで見つけた：Chromium で 1 回に 1533px ずつ上へ）。
function skipByName(el: Element): boolean {
  return el.classList.contains('msg-actions') || el.classList.contains('msg-older') || el.classList.contains('msg-newer')
}

// 「行」の候補：中身の箱の子。ただし ol.msg-list はその子の li に開く。DOM の順＝上から下。
// 見えるかはここでは調べない（行が多いと、1 回ごとに全部の箱を計ることになるため）。調べるのは使う所だけ。
export function rowCandidates(body: HTMLElement): Element[] {
  const rows: Element[] = []
  for (const child of Array.from(body.children)) {
    if (child.tagName === 'OL' && child.classList.contains('msg-list')) {
      rows.push(...Array.from(child.children))
    } else {
      rows.push(child)
    }
  }
  return rows.filter((r) => !skipByName(r))
}

// 見える行の並び（全部を計る。大きさの見張りの登録など、全部が要る所だけで使う）。
export function rowsOf(body: HTMLElement): Element[] {
  return rowCandidates(body).filter((r) => isShown(r))
}

// rows[i] から dir（+1 か -1）の向きに、limit（含む）までで最初の見える行の番号。なければ -1。
export function shownFrom(rows: Element[], i: number, dir: 1 | -1, limit: number): number {
  for (let k = i; dir > 0 ? k <= limit : k >= limit; k += dir) {
    if (isShown(rows[k])) {
      return k
    }
  }
  return -1
}

// 枠の上の端をまたぐ部品を選ぶ（K1）。
// 行を二分探索して「上の端をまたぐ行」（top ≤ 上の端 < bottom）を見つけ、そこから、上の端をまたぐ子へ降りる。
// 見えない行（高さ 0・浮かぶもの）に当たったら、範囲の中で近い見える行に置きかえて比べる。
// またぐ子が複数（横に並ぶアバターと中身）なら、下の端が一番下の子。降りられなくなった一番深い要素を返す。
// どの行もまたがないときは、上の端より下にある最初の見える行（なければ最後の見える行）。見える行がなければ null。
export function pickPart(frame: HTMLElement, body: HTMLElement): Element | null {
  const rows = rowCandidates(body)
  const top = frame.getBoundingClientRect().top
  let lo = 0
  let hi = rows.length - 1
  let found: Element | null = null
  // 上の端より下にある見える行のうち、一番上のもの（二分探索の途中で見つけたもの）。
  let below = -1
  while (lo <= hi) {
    let mid = (lo + hi) >> 1
    // 見えない行なら、下へ（なければ上へ）近い見える行を探す。範囲の中にひとつもなければ終わり。
    let at = shownFrom(rows, mid, 1, hi)
    if (at < 0) {
      at = shownFrom(rows, mid - 1, -1, lo)
      if (at < 0) {
        break
      }
    }
    mid = at
    const r = rows[mid].getBoundingClientRect()
    if (r.bottom <= top) {
      lo = mid + 1
    } else if (r.top > top) {
      below = mid
      hi = mid - 1
    } else {
      found = rows[mid]
      break
    }
  }
  if (found === null) {
    if (below >= 0) {
      return rows[below]
    }
    // どの見える行も上の端より上：最後の見える行。
    const last = shownFrom(rows, rows.length - 1, -1, 0)
    return last < 0 ? null : rows[last]
  }
  let cur: Element = found
  for (;;) {
    let best: Element | null = null
    let bestBottom = -Infinity
    for (const child of Array.from(cur.children)) {
      if (!isShown(child) || skipByName(child)) {
        continue
      }
      const r = child.getBoundingClientRect()
      if (r.top <= top && top < r.bottom && r.bottom > bestBottom) {
        best = child
        bestBottom = r.bottom
      }
    }
    if (best === null) {
      return cur
    }
    cur = best
  }
}

// その要素の、枠の上の端からの距離。
export function distOf(frame: HTMLElement, el: Element): number {
  return el.getBoundingClientRect().top - frame.getBoundingClientRect().top
}
