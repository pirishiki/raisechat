import { registerStates } from './test/hideMatrix.tsx'

// 状態 × 出来事の表（docs/matrix-k10.md）のうち、S5a・S5b・S5c のマス（1 マス 1 本）。状態ごとにファイルを分け、vitest が同時に走らせる（Q-508）。
registerStates(['S5a', 'S5b', 'S5c'])
