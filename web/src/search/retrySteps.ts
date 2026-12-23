// 検索の結果の読み直しに失敗したとき、もう一度聞くまでに待つ長さ（機能定義書 2.1「取り直しに失敗したとき」）。
// どの画面も同じ段なので、本体は共通の部品（lib/spreadReader.ts）にある。テストが、検索の名前のまま読みこむための入り口。
export { READ_RETRY_STEPS_MS as RETRY_STEPS_MS } from '../lib/spreadReader.ts'
