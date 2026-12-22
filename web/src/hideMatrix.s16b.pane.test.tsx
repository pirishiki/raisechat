import { registerStates } from './test/hideMatrix.tsx'

// 状態 × 出来事の表（docs/matrix-k10.md）のうち、S16b のマス（1 マス 1 本）。状態ごとにファイルを分け、vitest が同時に走らせる（Q-508）。
registerStates(['S16b'])
