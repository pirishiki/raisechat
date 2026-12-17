import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setCurrentPathForTest } from './currentPath.ts'
import { keepDemotedMark, markSettingsDemoted, readSettingsDemoted, scheduleDemotedClear, takeRememberedDemoted } from './settingsDemoted.ts'

// 画面設計書 4.8「設定の印の表」（S-07「オーナーではなくなった」の印 × 起きたこと。Q-312・Q-348 の 1）のうち、
// 印の寿命の関数（lib/settingsDemoted.ts）が受け持つマス。画面の片づけ（WorkspaceSettingsPage）の呼び方をまねる：
//   開いた → takeRememberedDemoted、作り直された直後の効果 → keepDemotedMark、片づけ → scheduleDemotedClear。
// 画面が受け持つマス（読み込み直し・一時保存〔bfcache〕・オーナーとして読めた）は mobile.matrix.added.test.tsx。

const USER = 1
const WS = 3
const SETTINGS = '/w/3/settings'

beforeEach(() => {
  vi.useFakeTimers()
  sessionStorage.clear()
  setCurrentPathForTest(SETTINGS)
  markSettingsDemoted(USER, WS, '開発チーム')
})
afterEach(() => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  setCurrentPathForTest(null)
})

describe('設定の印の表（印の寿命の関数）', () => {
  it('設定の印の表：印がある × アプリの中でほかの場所へ移った：消す（あとで開くと「見つかりません」）', () => {
    scheduleDemotedClear(USER, WS)
    setCurrentPathForTest('/w/3/c/7')
    vi.advanceTimersByTime(1)
    expect(readSettingsDemoted(USER, WS)).toBeNull()
    expect(takeRememberedDemoted(USER, WS)).toBeNull()
  })

  it('設定の印の表：印がある × 移ってすぐ、同じ設定の画面を開き直した：消して使わない（「見つかりません」）', () => {
    scheduleDemotedClear(USER, WS)
    // 消す予約が動く前に、ほかの場所（/me）から開き直した。
    setCurrentPathForTest('/me')
    expect(takeRememberedDemoted(USER, WS)).toBeNull()
    expect(readSettingsDemoted(USER, WS)).toBeNull()
  })

  it('設定の印の表：印がある × 同じ場所のまま作り直された（ログインの確かめ直し）：残す（作り直したあとも「オーナーではなくなった」）', () => {
    scheduleDemotedClear(USER, WS)
    // 「読み込んでいます…」の間も、場所は設定の画面のまま。
    vi.advanceTimersByTime(1)
    expect(readSettingsDemoted(USER, WS)).toBe('開発チーム')
    expect(takeRememberedDemoted(USER, WS)).toBe('開発チーム')
  })

  it('設定の印の表：印がある × 開発の確かめの作り直し（StrictMode）：残す', () => {
    // 作った直後の片づけ → 同じ画面の効果がもう一度動く（予約をやめる）。場所はほかでも、予約が取り消されるので消えない。
    scheduleDemotedClear(USER, WS)
    keepDemotedMark(USER, WS)
    setCurrentPathForTest('/w/3/c/7')
    vi.advanceTimersByTime(1)
    expect(readSettingsDemoted(USER, WS)).toBe('開発チーム')
  })
})
