// ほかのタブで変えた知らせのあとの読み直しが失敗したとき、聞き直す回数の上限（機能定義書の F-03「ほかのタブで変えたとき」）。
// 間の長さは、ほかの画面と同じ共通の段（lib/spreadReader.ts の READ_RETRY_STEPS_MS）。
// 部品だけを export しているファイル（ProfileSection.tsx）から部品でないものを export すると、作りながら画面を直す仕組み
// （Fast Refresh）が効かなくなるので、ここに分けている。
export const PROFILE_REFRESH_RETRIES = 3
