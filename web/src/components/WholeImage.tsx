import { useLayoutEffect, useRef, useState, type ImgHTMLAttributes } from 'react'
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

// 場所が替わったら、別の <img> を作る（同じ <img> の場所だけを替えると、前の画像の遅れた onLoad が新しい画像のものに見える。
// Firefox で起きた。別の <img> なら、合図が混ざりようがない）。
// 前の絵は、新しい絵が読めるまで残す（アバターは、名前を変えただけでも場所が替わるので、残さないと一瞬空く）。
export function WholeImage({ onReady, ...props }: Props) {
  // 最後に読めた画像の場所。
  const [shownSrc, setShownSrc] = useState<string | null>(null)
  const { src } = props
  const swapping = shownSrc !== null && shownSrc !== src
  return (
    <>
      {swapping && <OneRead key={shownSrc} {...props} src={shownSrc} onBroken={ignore} />}
      <OneRead
        key={src}
        {...props}
        // 隠している間も読ませる（lazy のままだと、隠れた画像は読み始めない）。
        {...(swapping ? { loading: 'eager', style: { ...props.style, display: 'none' } } : {})}
        onReady={() => {
          setShownSrc(src)
          onReady?.()
        }}
      />
    </>
  )
}

// 入れ替わりを待つ前の絵の知らせは、もう使わない。
function ignore() {}

function OneRead({ src, alt, onReady, onBroken, ...rest }: Props) {
  const imgRef = useRef<HTMLImageElement>(null)
  // 読めた（onLoad が来た）と決めたか。決めたあとに届く知らせは、ほかの画像の読みのものなので、何も見ない。
  const shownRef = useRef(false)
  // この画像を出してから知らせが届いた読みのうち、最後に終わったもの。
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
  // 届くので、onLoad の時に「最後に終わった読み」を、自分の読みとみなす。決めるのはこの 1 回だけで、あとから届く知らせは見ない
  // （もう出ている絵を使い回した画像には、自分の読みの計測がない。あとから届くのは、ほかの画像の読みの知らせ）。
  // この画像を出す前に終わった読みも、知らせがあとから届いたなら数える。画面の処理がふさがっている間に読みが終わり、そのあとに
  // 同じ画像が出ると、Firefox は終わったその読みを分け合う（自分の読みがほかにあれば、あとに終わるのでそちらで決まる）。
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
    const stop = watchImageReads(src, (read) => {
      if (shownRef.current) {
        return
      }
      if (lastReadRef.current === null || read.responseEnd >= lastReadRef.current.responseEnd) {
        lastReadRef.current = read
      }
      if (read.got !== 'cut') {
        wholeEndRef.current = Math.max(wholeEndRef.current, read.responseEnd)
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
        } else if (!brokenRef.current && !shownRef.current) {
          shownRef.current = true
          onReady?.()
        }
      }}
      onError={broken}
    />
  )
}
