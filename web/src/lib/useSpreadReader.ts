import { useEffect, useLayoutEffect, useState } from 'react'
import { SpreadReader, type SpreadReaderOptions } from './spreadReader.ts'

// SpreadReader（ずらして 1 本ずつ読む部品）を、画面の部品に付ける。読む相手が変わる部品は、key で作り直すこと。
// read は描き直しのたびに新しいものに替わってよい（読みを始める時に、一番新しいものを呼ぶ）。
export function useSpreadReader(options: SpreadReaderOptions): SpreadReader {
  const { read } = options
  const [reader] = useState(() => new SpreadReader(options))
  useLayoutEffect(() => {
    reader.setRead(read)
  }, [reader, read])
  // 「外れた」は、画面が書き換わるのと同じ瞬間に付ける（useAliveRef と同じ理由。useEffect の後片づけは少し遅れる）。
  useLayoutEffect(() => {
    reader.attach()
    return () => reader.detach()
  }, [reader])
  useEffect(() => () => reader.dispose(), [reader])
  return reader
}
