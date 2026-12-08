import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // ほかのアプリ（5173・5176）と同時に動かせるよう、5177 にした。
    port: 5177,
    // 5177 が使われていたら、別の番号に逃げずにエラーで止まる
    // （気づかないうちに、別のポートで動いているのを防ぐ）。
    strictPort: true,
    proxy: {
      // 画面からの /api と /ws を、手元のサーバー（Go、8090 番）に回す。
      // 画面とサーバーが同じ場所にあるように見えるので、Cookie（クッキー）がそのまま使える。
      //
      // changeOrigin: false は「あて先（Host ヘッダー）を書きかえずに渡す」という意味。
      // サーバーは、よそのサイトからの呼び出しを断るために、ブラウザが名のる送り元（Origin）と、あて先（Host）を比べる。
      // 行き先を文字だけで書く（'/api': 'http://…'）と、Vite があて先を 127.0.0.1:8090 に書きかえ、
      // 送り元（localhost:5177）と食いちがって、登録やログインが 403 で断られることがある。
      '/api': { target: 'http://127.0.0.1:8090', changeOrigin: false },
      '/ws': { target: 'ws://127.0.0.1:8090', ws: true, changeOrigin: false },
    },
  },
  test: {
    // ブラウザの代わりに、画面の部品を動かせるにせものの環境（jsdom）を使う。
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    // テストが終わるたびに、にせものにした関数を元に戻す（前のテストの設定が残らないように）。
    restoreMocks: true,
    unstubGlobals: true,
  },
})
