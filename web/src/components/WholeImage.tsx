import { useLayoutEffect, useRef, type ImgHTMLAttributes } from 'react'
import { watchImageReads, type ImageRead } from '../lib/imageReads.ts'

// 画像を出す部品（機能定義書の F-16「読み込めなかったとき」。L-179）。画面のコードは、直に <img> を書かず、これを使う
// （test/rules.test.ts が止める）。
//
// 読めなかったことは onBroken の 1 つだけで、画像 1 つにつき 1 回だけ知らせる。気づき方は 3 つある：
//   - ブラウザーの onError。
//   - 途中で切れた知らせ（lib/imageReads.ts。Firefox は、切れても onLoad を出す）。
//   - 幅が 0 の onLoad（Firefox は、切れた WebP をこう知らせる）。
// 知らせを受けた側が、この部品を外して、読めなかったときの形に替える。

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'srcSet' | 'onLoad' | 'onError'> & {
  src: string
  alt: string
  onReady?: () => void
  onBroken: () => void
}

// 場所が替わったら、<img> ごと作り直す（前の場所の読みの知らせを、新しい画像が受け取らない）。
export function WholeImage(props: Props) {
  return <OneRead key={props.src} {...props} />
}

function OneRead({ src, alt, onReady, onBroken, ...rest }: Props) {
  const imgRef = useRef<HTMLImageElement>(null)
  // 読めた（onLoad が来た）時刻。まだなら Infinity。
  const shownAtRef = useRef(Infinity)
  // この画像を出してから終わった読みのうち、最後に終わったもの。
  const lastReadRef = useRef<ImageRead | null>(null)
  // 切れていない読みが、最後に終わった時刻。
  const wholeEndRef = useRef(-Infinity)
  const brokenRef = useRef(false)
  const onBrokenRef = useRef(onBroken)
  useLayoutEffect(() => {
    onBrokenRef.current = onBroken
  })

  function broken() {
    if (!brokenRef.current) {
      brokenRef.current = true
      onBrokenRef.current()
    }
  }

  // 同じ場所の画像がほかにもあると、ほかの画像の読みの知らせも届く。どのブラウザーも、自分の読みの計測は onLoad の直前に
  // 届くので、onLoad の時に「最後に終わった読み」を、自分の読みとみなす。
  // 切れた読みと、切れていない読みが重なって動いていたら、どちらが自分のものか言い切れないので、絵を残す
  // （重ねて読むのは Chrome だけで、Chrome は、切れた画像に onError を出すので困らない）。
  function lastReadWasCut(): boolean {
    const last = lastReadRef.current
    return last !== null && last.got === 'cut' && wholeEndRef.current <= last.startTime
  }

  // src は React に書かせず、見張りに登録したすぐあとに、ここで付ける。
  // 先に読みが始まると、登録の前に切れた知らせが届いて、取り逃がすことがある。
  useLayoutEffect(() => {
    const img = imgRef.current
    if (img === null) {
      return
    }
    const startedAt = performance.now()
    const stop = watchImageReads(src, (read) => {
      // この画像を出す前に終わった読みと、onLoad のあとに終わった読みは、ほかの画像のもの。
      if (read.responseEnd < startedAt || read.responseEnd > shownAtRef.current) {
        return
      }
      if (lastReadRef.current === null || read.responseEnd >= lastReadRef.current.responseEnd) {
        lastReadRef.current = read
      }
      if (read.got !== 'cut') {
        wholeEndRef.current = Math.max(wholeEndRef.current, read.responseEnd)
      }
      // 計測が onLoad のあとに届いたとき。
      if (shownAtRef.current !== Infinity && lastReadWasCut()) {
        broken()
      }
    })
    img.src = src
    return stop
  }, [src])

  return (
    <img
      {...rest}
      ref={imgRef}
      alt={alt}
      onLoad={(e) => {
        if (e.currentTarget.naturalWidth === 0 || lastReadWasCut()) {
          broken()
        } else if (!brokenRef.current) {
          shownAtRef.current = performance.now()
          onReady?.()
        }
      }}
      onError={broken}
    />
  )
}
