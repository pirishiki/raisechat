import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// 番号を環境変数から読む。ないときは既定の番号。
// 打ちまちがい（数字でない・範囲の外）は、既定の番号に黙って戻さず、エラーで止める
// （黙って 8090 に戻ると、同じ PC で動かしている別の作業用フォルダーのサーバーに、気づかないままつながる）。
function portFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') {
    return fallback
  }
  const port = Number(raw)
  if (!/^\d+$/.test(raw) || port < 1 || port > 65535) {
    throw new Error(`${name} は 1〜65535 の数字にしてください（今は「${raw}」）`)
  }
  return port
}

// 画面（Vite）の番号と、/api・/ws を回す先のサーバーの番号。
// 同じ PC で 2 つの作業用フォルダーの画面を同時に動かすときに、片方だけ変える（README の「ポート」）。
const webPort = portFromEnv('RAISECHAT_WEB_PORT', 5177)
const apiPort = portFromEnv('RAISECHAT_API_PORT', 8090)
// 画面が待ち受ける場所。ないときは Vite の既定（localhost）。
// 127.0.0.1 にして http://127.0.0.1:〇〇 で開くと、ブラウザは localhost とは別の場所として扱い、
// ログインの札（Cookie）が分かれる（Cookie はポートの番号では分かれないため、同じ localhost だと、片方のログインでもう片方が外れる）。
const webHost = process.env.RAISECHAT_WEB_HOST || undefined

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // ほかのアプリ（5173・5176）と同時に動かせるよう、既定は 5177 にした。
    port: webPort,
    host: webHost,
    // その番号が使われていたら、別の番号に逃げずにエラーで止まる
    // （気づかないうちに、別のポートで動いているのを防ぐ）。
    strictPort: true,
    // プライバシーポリシー・利用規約の本文（docs/ の 2 つのファイル）を、画面が取りこむ（Q-289）。
    // 開発の画面は、決めた場所の外のファイルを読ませないので、docs の 2 つだけを足す。
    fs: { allow: ['.', '../docs/privacy-policy.md', '../docs/terms.md'] },
    proxy: {
      // 画面からの /api と /ws を、手元のサーバー（Go、既定は 8090 番）に回す。
      // 画面とサーバーが同じ場所にあるように見えるので、Cookie（クッキー）がそのまま使える。
      //
      // changeOrigin: false は「宛先（Host ヘッダー）を書き換えずに渡す」という意味。
      // サーバーは、よそのサイトからの呼び出しを断るために、ブラウザが名のる送り元（Origin）と、宛先（Host）を比べる。
      // 行き先を文字だけで書く（'/api': 'http://…'）と、Vite が宛先を 127.0.0.1:8090 に書き換え、
      // 送り元（localhost:5177）と食い違って、登録やログインが 403 で断られることがある。
      '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
      '/ws': { target: `ws://127.0.0.1:${apiPort}`, ws: true, changeOrigin: false },
    },
  },
  test: {
    // ブラウザの代わりに、画面の部品を動かせる偽物の環境（jsdom）を使う。
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    // 手元の道具を、テスト全体が始まる前に 1 回だけ動かすための差しこみ口（Q-714）。
    // 2 つの作業用フォルダーで全テストが重なって PC が重くならないよう、順番を待つ道具を入れている。
    // 環境変数がなければ何も足さないので、自動のチェックと、ふだんの npm test には影響しない。
    globalSetup: process.env.HEAVY_TEST_SETUP ? [process.env.HEAVY_TEST_SETUP] : [],
    // テストが終わるたびに、偽物にした関数を元に戻す（前のテストの設定が残らないように）。
    restoreMocks: true,
    unstubGlobals: true,
  },
})
