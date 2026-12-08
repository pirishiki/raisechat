// 画面のテストで「画面に出ているか」などを確かめる言い方（toBeInTheDocument など）を足す。
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// テストが終わるたびに、出した画面を片づける（次のテストに前の画面が残らないように）。
afterEach(() => {
  cleanup()
})
