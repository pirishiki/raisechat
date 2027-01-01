// 画面のテストで「画面に出ているか」などを確かめる言い方（toBeInTheDocument など）を足す。
import '@testing-library/jest-dom/vitest'
import { cleanup, configure } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from '../lib/attachmentUploads.ts'
import { installKeepInput } from '../lib/keepInput.ts'
import { setArmMsForTest } from '../lib/useArmed.ts'
import { resetEmojiMemory } from '../lib/emojiMemory.ts'
import { resetMessageDraftMemory } from '../lib/messageDrafts.ts'
import { resetSending } from '../lib/sending.ts'
import { profileSave } from '../lib/profileSave.ts'
import { resetTabStore } from '../lib/tabStore.ts'
import { resetTabGuard } from '../lib/tabGuard.ts'
import { resetOutboxInFlight } from '../messages/outbox.ts'
import { setSpreadForTest } from '../lib/spreadReader.ts'
import { resetEditSaves } from '../messages/editSaves.ts'
import { resetLeaving } from '../lib/leaving.ts'
import { startNewPageForTest } from '../search/searchMemory.ts'
import { installClickPointerType } from './clickPointerType.ts'
import { FakeWebSocket } from './fakeWebSocket.ts'
import { finishFocusWatch, startFocusWatch } from './focusWatch.ts'
import { finishInertWatch, installInertRules, startInertWatch } from './inertWatch.ts'
import { forgetCoversForTest } from '../lib/cover.ts'
import { resetGoneWorkspaces } from '../lib/goneWorkspaces.ts'
import { cancelScreenTopRescueForTest } from '../lib/screenTop.ts'
import { resetTipInputForTest } from '../lib/tipInput.ts'
import { forgetOpenPartsForTest, openPartCount } from '../lib/outsidePress.ts'
import { installFrameSize, removeFrameSize } from './frameSize.ts'
import { installImageWidth, removeImageWidth } from './imageWidth.ts'
import { resetImageReadsForTest } from '../lib/imageReads.ts'

// 本物のブラウザーと同じく、inert の中の要素は focus() しても何も起きず、押しても届かない（U-05 ⑥・Q-336）。
// テストの環境（jsdom）は inert を扱わないので、置き換えないと、窓がまだ画面にある間に後ろのボタンへ focus() する誤り
// （本物のブラウザーではフォーカスが body に落ちる）を、テストが見つけられない（PR #40 の差分レビューの指摘）。
// テストの間ずっと、窓の後ろが止まっているか・閉じたあとに inert が残っていないかも見張る（中身は inertWatch.ts）。
installInertRules()

// 画面に出るのを待つ長さ（waitFor・findBy）の見切り。標準の 1 秒だと、PC が重くて最初の表示が 1 秒をこえた時に、正しい画面でも落ちる
// （2026-12-28 に全テストの中で 1 本落ちた）。出たらすぐ先へ進むので、テストは遅くならない。
// テスト 1 本の見切り（5 秒）より短くして、出なかった時に「何が見つからないか」の理由が残るようにする。
configure({ asyncUtilTimeout: 4000 })

// 本物のブラウザーと同じく、マウス・指の click に、押したものの種類（pointerType）を入れる（中身は clickPointerType.ts。L-144）。
installClickPointerType()

// 本物の入口（main.tsx）と同じく、欄の合図を守るしくみを、input を聞く物の中で最初に付ける（L-128。上の installClickPointerType は input を聞かない）。画面のテストが、本物の画面と同じ形になる。
installKeepInput()

// 描画の合図（requestAnimationFrame）を、setTimeout で動かす。
// 偽の時計（vi.useFakeTimers）を使ったテストのあと、jsdom の合図は、時計を戻しても二度と来ない（合図を刻む時計が、偽の時計の中で作られるため）。
// すると、そのファイルの次のテストから、描画の合図を待つ部品（行の「…」のメニューなど）が開かない（2026-12-28 に測った）。
globalThis.requestAnimationFrame = (callback) => Number(setTimeout(() => callback(performance.now()), 16))
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)

// タブどうしの連絡の線（BroadcastChannel）の名前を、テストのファイルごとに分ける。
// Node の本物の線は、同じプロセスの別スレッドにも届く。並べて動かしている別のファイルの「見られている」（notify/tabWatch.ts）が
// 届くと、「ほかのタブが見られている」と読まれて通知が出ず、「通知を押した」のテストが混んだときだけ落ちていた（2026-12-23）。
const RealBroadcastChannel = globalThis.BroadcastChannel
const channelSuffix = `#${crypto.randomUUID()}`
globalThis.BroadcastChannel = class extends RealBroadcastChannel {
  constructor(name: string) {
    super(name + channelSuffix)
  }
}

// テストごとに、WebSocket（つなぎっぱなしの通信）を偽物に置き換える。
// 置き換えないと、テストの環境が、本当にどこかへつなごうとする。
beforeEach(() => {
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  // フォーカスの迷子の見張りを始める（Q-71。focusWatch.ts）。
  startFocusWatch()
  // 窓の後ろを止める決まりの見張りを始める（U-05 ⑥・Q-336。inertWatch.ts）。
  startInertWatch()
  // 確かめを開いて 0.5 秒の待ち（U-05 ②）は、ふだん 0（開いてすぐ押せる）。
  // 0.5 秒を確かめるテストだけ、test/armTime.ts の realArmTime() で本物に戻す（Q-331 ⑤）。
  setArmMsForTest(0)
  // 知らせでの読み直しをずらす長さ（乱数。F-41「読み直しをずらす」）は、どの画面も、ふだん 0（待たずに読む）。Q-422。
  // 本物の乱数のままだと、テストが時間で待つことになる（Q-276）。Math.random は差しかえない（つなぎ直しの待ちも使うため）。
  // ずらす長さを確かめるテスト（unread.jitter*.test.tsx）だけ、test/jitterWorld.tsx の setJitter で自分で決める。
  setSpreadForTest(() => 0)
  // 会話の枠の高さ（jsdom は 0 と答える＝隠れていると読まれる）を、見えている枠だけ 500 にする（frameSize.ts）。
  installFrameSize()
  // 画像の幅（jsdom はいつも 0 と答える）を、絵が出ている形にする（imageWidth.ts）。
  installImageWidth()
})

// テストが終わるたびに、出した画面を片づける（次のテストに前の画面が残らないように）。
afterEach(() => {
  // 画面を片づける前に、フォーカスの迷子を判定する（片づけると、どの画面も消えるので）。
  const focusLost = finishFocusWatch()
  const inertBroken = finishInertWatch()
  cleanup()
  // ずらす長さを決める関数を、本物に戻す（次のテストに、テストが決めた長さを持ちこさない。Q-422）。
  setSpreadForTest(null)
  removeFrameSize()
  removeImageWidth()
  // 画面を片づけたら、切れた画像の知らせを待つ名簿も空のはず（L-179）。落とすのは下。
  const imagesLeft = resetImageReadsForTest()
  // 片づけで付いた、フォーカスを見出しへ移す見張り（App.tsx の BeforeRebuild）を、次のテストに持ちこさない。
  cancelScreenTopRescueForTest()
  // sessionStorage に書けなかったときにページの中に覚えた書きかけを、次のテストに持ちこさない。
  resetMessageDraftMemory()
  // 返事が来ないまま終わったテストの「返事を待っている送信」も、持ちこさない。
  resetOutboxInFlight()
  resetEditSaves()
  resetLeaving()
  // 「作る」の応答待ちと、sessionStorage に書けなかった作りかけの控えも、持ちこさない。
  resetSending()
  // 結果を確かめているプロフィールの保存（時計・鍵・ページの中の 1 件）も、持ちこさない（L-245）。
  profileSave.reset()
  resetTabStore()
  // 「最近使った絵文字」・肌の色（ページの中の印と、ブラウザ全体の分）も、持ちこさない。
  resetEmojiMemory()
  // 添付の見本の店（アップロードの途中・待っている見本・タブで 1 回だけの読み直しの印）も、持ちこさない。
  resetAttachmentUploadsForTest()
  // ログアウトで付けた「書かせない」印と、ログアウトした回数・書いたときの回数の表も、持ちこさない（Q-67・Q-69・Q-73）。
  resetTabGuard()
  // 退出の画面を出したワークスペースの印（ファイルを選ぶ窓の遅れた答えを止める。Q-329）も、持ちこさない。
  resetGoneWorkspaces()
  // 検索の結果の覚え（S-06「戻ったとき」）も、次のテストは「新しいページ」として、前のテストの覚えを使わない。
  startNewPageForTest()
  // 「誰が付けたか」の札の覚え（最後に使ったもの・マウスの場所・捨てる押し・<html> の data-tip-by）も、持ちこさない（4.10）。
  resetTipInputForTest()
  // 画面を片づけたら、「外を押したら閉じる部品」の名簿は空のはず（閉じた・消えた部品が名簿に残ると、外を押すたびに
  // 閉じる処理が動く。Q-418）。数えるのはここ（画面を片づけた直後）、落とすのは下（片づけを全部終えたあと）。
  const partsLeft = openPartCount()
  forgetOpenPartsForTest()
  forgetCoversForTest()
  for (const storage of [window.localStorage, window.sessionStorage]) {
    for (const name of Object.keys(storage)) {
      if (/^raisechat:(logged-out|written|recent-emojis|emoji-tone):/.test(name)) {
        storage.removeItem(name)
      }
    }
  }
  // 片づけを全部終えてから落とす（途中で落とすと、次のテストに前の画面や印が残る）。
  if (focusLost !== null) {
    throw new Error(`フォーカスの迷子（画面設計書「フォーカスの迷子を、機械で見張る」）：
${focusLost}
行き先を決めて移すか、わざとなら allowFocusLoss(理由) を呼び、focusScenes.test.tsx の表に書く`)
  }
  if (imagesLeft !== 0) {
    throw new Error(`画面を片づけたのに、切れた画像の知らせを待つ名簿に ${imagesLeft} 個残っている（lib/imageReads.ts）`)
  }
  if (partsLeft !== 0) {
    throw new Error(`画面を片づけたのに、外を押したら閉じる部品が名簿に ${partsLeft} 個残っている（lib/outsidePress.ts）`)
  }
  if (inertBroken !== null) {
    throw new Error(`窓の後ろを止める決まり（U-05 ⑥・Q-336。test/inertWatch.ts）を破った：
${inertBroken}`)
  }
})
