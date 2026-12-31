// 落としたファイル・リンクで、画面から離れないようにする見張り。入口の 1 か所で止める（L-204 の K10・Q-864）。
//
// 入力欄（送信の欄・返信の欄・編集の欄）の外にファイルを落とすと、ブラウザーは、そのファイルをこのタブで開く。
// 画面から離れてしまい、送っている途中の文も見えなくなる。どこに落とすかは人の手しだいなので、場所ごとには防がず、ここで全部を見る。
// 落としたファイルを受ける欄は、先に自分で受けて止めたしるし（preventDefault）を付ける（messages/attachHooks.ts）。それにはさわらない。

// 文字を書ける欄か。リンクは、書く欄に落とせば文字として入るので、そのままにする。
const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number'])
const canWrite = (target: EventTarget | null): boolean => {
  if (target instanceof HTMLTextAreaElement) {
    return !target.readOnly && !target.disabled
  }
  if (target instanceof HTMLInputElement) {
    return TEXT_TYPES.has(target.type) && !target.readOnly && !target.disabled
  }
  return target instanceof Element && target.closest('[contenteditable]:not([contenteditable="false"])') !== null
}

const onDrag = (e: DragEvent) => {
  // 運んでいる物が分からない合図（dataTransfer がない）では、何もしない。
  const data = e.dataTransfer ?? null
  if (e.defaultPrevented || data === null) {
    return
  }
  const types = Array.from(data.types)
  const opens = types.includes('Files') || (types.includes('text/uri-list') && !canWrite(e.target))
  if (!opens) {
    return
  }
  e.preventDefault()
  // 「ここには置けません」の印。
  data.dropEffect = 'none'
}

// アプリの始まりに 1 回だけ付ける（main.tsx）。戻り値で外せる（テスト用）。
// 欄の側（React）の処理が先に終わるように、いちばん外の window で、上がってきた合図を受ける。
export function installDropGuard(): () => void {
  window.addEventListener('dragover', onDrag)
  window.addEventListener('drop', onDrag)
  return () => {
    window.removeEventListener('dragover', onDrag)
    window.removeEventListener('drop', onDrag)
  }
}
