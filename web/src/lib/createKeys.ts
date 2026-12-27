// 「作る」（ワークスペース・チャンネル・招待リンク）の、結果がまだ分からない送信の合言葉（C-04・Q-600）。
//
// 合言葉は、同じ送信が 2 回届いてもサーバーが 1 つしか作らないための札。結果が分からないうちにやり直すときは、
// 同じ合言葉で送らないと 2 つできる。だから、結果が分かる（作れた・はっきり断られた）まで覚える。
//   - 送るときに作り、結果が分かったら捨てる。ここに残っているのは、結果の分からない送信と、「少し前に作っています」と
//     聞かれた送信（L-105）だけ。聞かれた分も残すのは、遅れていた前の送信があとから届いても、
//     「もう 1 つ作る」と合わせて 1 つしかできないように（同じ合言葉で送るので、サーバーが同じ送信と分かる）。
//   - 「何を作るか」（kind）と、入れた内容（content）の組ごとに 1 つ。内容を変えたら別の送信、元に戻したら元の合言葉。
//   - ログアウトしても消さない（Q-600）。消すと、入り直してからのやり直しで 2 つできる。
//     残してよいように、入れた文字はそのまま置かず、印（fingerprint）に変えて置く。書きかけの文は別に覚え、ログアウトで消える。
//   - 1 つずつ別の項目に置く。1 つの表にまとめると、入れ物がいっぱいで書き足せなかったときに、前の分まで失う。
//   - このタブの中だけ・人ごと。書けないブラウザでは、ページを開いている間だけ（tabStore.ts）。

import { CLIENT_KEY_PATTERN, newClientKey } from './newWorkspaceDraft.ts'
import { readTab, removeTab, writeTab } from './tabStore.ts'

// 置き場の名前の頭（後ろに印が付く）。
export function createKeysPrefix(userId: number): string {
  return `raisechat:create-keys:${userId}:`
}

// 文字の並びを、元の文字をそのまま見せない 106 ビットの印に変える（cyrb53 を、種を変えて 2 回）。
// 別の内容が同じ印になることは、まず起きない長さ。暗号ではない：短い名前を 1 つずつ試せば当てられるので、
// 「書いた文を、ぱっと見て読める形で残さない」ためだけに使う。
export function fingerprint(text: string): string {
  return [0, 1].map((seed) => cyrb53(text, seed).toString(36).padStart(11, '0')).join('')
}

function cyrb53(text: string, seed: number): number {
  let a = 0xdeadbeef ^ seed
  let b = 0x41c6ce57 ^ seed
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return 4294967296 * (2097151 & b) + (a >>> 0)
}

// 送る前に呼ぶ：この内容の合言葉。結果の分からない・聞かれた前の送信があれば同じもの、なければ新しく作って覚える。
// settled は、結果が分かった（作れた・はっきり断られた）ときに呼ぶ：この送信の合言葉だけを捨てる。
// ログアウトしたあとに届いた応答でも捨てる（残すと、次に同じ名前で作るとき、前に作ったものが開くだけになる）。
export function takeCreateKey(userId: number, kind: string, content: string): { clientKey: string; settled: () => void } {
  const name = createKeysPrefix(userId) + fingerprint(`${kind}\n${content}`)
  const before = readTab(name)
  const clientKey = before !== null && CLIENT_KEY_PATTERN.test(before) ? before : newClientKey()
  writeTab(userId, name, clientKey, { survivesLogout: true })
  return {
    clientKey,
    settled: () => {
      if (readTab(name) === clientKey) {
        removeTab(name)
      }
    },
  }
}
