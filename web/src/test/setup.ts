// 画面のテストで「画面に出ているか」などを確かめる言い方（toBeInTheDocument など）を足す。
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'
import { resetMessageDraftMemory } from '../lib/messageDrafts.ts'
import { resetOutboxInFlight } from '../messages/outbox.ts'
import { FakeWebSocket } from './fakeWebSocket.ts'

// テストごとに、WebSocket（つなぎっぱなしの通信）を偽物に置き換える。
// 置き換えないと、テストの環境が、本当にどこかへつなごうとする。
beforeEach(() => {
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
})

// テストが終わるたびに、出した画面を片づける（次のテストに前の画面が残らないように）。
afterEach(() => {
  cleanup()
  // sessionStorage に書けなかったときにページの中に覚えた書きかけを、次のテストに持ちこさない。
  resetMessageDraftMemory()
  // 返事が来ないまま終わったテストの「返事を待っている送信」も、持ちこさない。
  resetOutboxInFlight()
})
