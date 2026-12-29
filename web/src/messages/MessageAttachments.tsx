import { focusAndReveal, focusNoScroll } from '../lib/focusFrame.ts'
// メッセージの添付（画面設計書の「メッセージの添付」「画像を大きく見る」。機能定義書の F-16「表示」「読み上げ」「読み込めなかったとき」「保存」）。

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'

import { flushSync } from 'react-dom'
import { attachmentUrl, downloadName, probeAttachment, type Attachment } from '../api/attachments.ts'
import { useArmed } from '../lib/useArmed.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { ModalLayer } from '../components/ModalLayer.tsx'
import { WholeImage } from '../components/WholeImage.tsx'
import { coverWhileFullscreen } from '../lib/cover.ts'
import { REPEAT_MS, sincePress } from '../lib/repeatPress.ts'
import { useInertOutside } from '../lib/useInertOutside.ts'

// 縦横が分からない動画の形（Q-183）。
const FALLBACK_RATIO = 16 / 9

// 出す大きさ：幅 360px まで・列の幅まで・高さは画面の 6 割まで（F-16「表示」）。縦横の形の場所を、読み込む前から空けておく。
function boxStyle(a: Attachment): CSSProperties {
  const ratio = a.width !== null && a.height !== null ? a.width / a.height : FALLBACK_RATIO
  // 幅は CSS（.msg-attachment）が、この形（--ratio）から決める。高さの上限（60vh）から決まる幅も上限に入れる
  // （縦長の画像が画面からはみ出さないように）。スマホの幅では 360px の上限を外す。
  return {
    aspectRatio: String(ratio),
    ['--ratio' as string]: ratio.toFixed(6),
  } as CSSProperties
}

// 動画。その場で再生する（自動では再生しない。F-16「表示」）。最初は長さなどだけを読む。
// 画面に出てから 0.5 秒は、再生の操作を出さない（Q-847）：操作の上の押しは、ページに届かないブラウザー（Firefox）があり、
// 続けて押した 2 回目を、入口の見張り（lib/repeatPress.ts）が止められない。操作のない動画への押しは、どのブラウザーでも届く。
function VideoPlayer({ src, label, onReady, onBroken }: { src: string; label: string; onReady: () => void; onBroken: () => void }) {
  const [controls, setControls] = useState(false)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const show = () => {
      // 最後に押してから 0.5 秒は、出さずに待つ：指を離した瞬間に操作が出ると、見張りが捨てたはずの押しでも、再生が始まるため（Q-848）。
      const left = REPEAT_MS - sincePress()
      if (left > 0) {
        timer = setTimeout(show, left)
        return
      }
      // その場で描く。あとで描くと、描くまでの間に始まった押しに、操作が割りこむ。
      flushSync(() => setControls(true))
    }
    // 予約をもう 1 つはさむ：見張りが「1 回目の処理が終わった」と数え始めるのも予約なので、それよりあとから数える。
    timer = setTimeout(() => {
      timer = setTimeout(show, REPEAT_MS)
    }, 0)
    return () => clearTimeout(timer)
  }, [])
  return (
    <video
      ref={coverWhileFullscreen}
      src={src}
      aria-label={label}
      controls={controls}
      // 操作のない間も、フォーカスを受けられるように（「もう一度」のあとの行き先。F-16）。
      tabIndex={0}
      preload="metadata"
      playsInline
      onLoadedMetadata={onReady}
      onError={onBroken}
    />
  )
}

// 添付 1 つ。読み込めなかったら「読み込めませんでした」と「もう一度」。
function AttachmentItem({ attachment, onOpen }: { attachment: Attachment; onOpen: (button: HTMLButtonElement) => void }) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  // 「もう一度」を押した回数。URL に付けて、ブラウザに読み直させる。
  const [retry, setRetry] = useState(0)
  const src = attachmentUrl(attachment.id) + (retry > 0 ? `&r=${retry}` : '')
  const label = `${attachment.kind === 'image' ? '画像' : '動画'}：${attachment.fileName}`
  // 「もう一度」にフォーカスがあったまま押したか。押すと「もう一度」は消えるので、同じ場所の画像のボタン（動画は再生の部品）へ
  // フォーカスを移す（F-16「読み込めなかったとき」）。移さないと、押した人のフォーカスが行き場をなくす。
  // もう一度読んで、また読めなかったとき（画像のボタンが消えて「もう一度」に変わる）も、フォーカスがこの添付の中にあれば、
  // 「もう一度」へ移す（同じ形。F-16）。
  const refocusRef = useRef(false)
  const itemRef = useRef<HTMLLIElement>(null)
  useLayoutEffect(() => {
    if (!refocusRef.current) {
      return
    }
    refocusRef.current = false
    focusNoScroll(itemRef.current?.querySelector<HTMLElement>('button, video'))
  }, [state, retry])
  // 読めなかった：フォーカスがこの添付の中にあったかを、描き直す前に覚える。
  const failed = () => {
    refocusRef.current = itemRef.current?.contains(document.activeElement) === true
    setState('error')
  }

  if (state === 'error') {
    return (
      <li ref={itemRef} className="msg-attachment msg-attachment-failed" style={boxStyle(attachment)}>
        <p>読み込めませんでした</p>
        <p className="visually-hidden">{label}</p>
        <button
          type="button"
          className="secondary"
          onClick={(e) => {
            refocusRef.current = document.activeElement === e.currentTarget
            setState('loading')
            setRetry((n) => n + 1)
          }}
        >
          もう一度
        </button>
      </li>
    )
  }
  return (
    <li ref={itemRef} className={`msg-attachment${state === 'loading' ? ' msg-attachment-loading' : ''}`} style={boxStyle(attachment)}>
      {attachment.kind === 'image' ? (
        <button
          type="button"
          className="msg-attachment-open"
          aria-label={`${attachment.fileName} を大きく見る`}
          onClick={(e) => onOpen(e.currentTarget)}
        >
          {/* 画面に入ってきた画像だけを読む（L-33）。 */}
          <WholeImage
            src={src}
            alt={label}
            loading="lazy"
            decoding="async"
            onReady={() => setState('ready')}
            onBroken={() => {
              failed()
              // 理由を聞き直す（ログインが切れた・人が変わったなら、画面全体が確かめ直す）。
              void probeAttachment(attachment.id)
            }}
          />
        </button>
      ) : (
        <VideoPlayer
          key={retry}
          src={src}
          label={label}
          onReady={() => setState('ready')}
          onBroken={() => {
            failed()
            void probeAttachment(attachment.id)
          }}
        />
      )}
    </li>
  )
}

// メッセージの添付の並び。添付がなければ何も出さない。
export function MessageAttachments({ attachments }: { attachments: Attachment[] }) {
  // 大きく見ている画像（添付の番号）と、開いたボタン（閉じたときにフォーカスを戻す）。
  const [openId, setOpenId] = useState<number | null>(null)
  const openerRef = useRef<HTMLButtonElement | null>(null)
  const listRef = useRef<HTMLUListElement | null>(null)
  // 人が幕を閉じた（Esc・幕・「閉じる」）ら、開いた画像のボタンへ戻す印。
  // 戻すのは、幕が画面から消えた書き直しのあと（幕がある間は後ろが inert で、focus() が効かない。U-05 ⑥・Q-336）。
  // 画像が外された（編集）・開いたボタンがもうないときは、ここでは何もしない：幕の部品が消えるときの見張り（Lightbox の中）が、
  // 行き場のなくなったフォーカスをメッセージの枠へ置く（画面設計書「画像を大きく見る」）。
  const returnToOpenerRef = useRef(false)
  useLayoutEffect(() => {
    // 印は、閉じる処理（onClose）が立て、閉じた（openId が null になった）この書き直しで必ず読んで消す。
    // 閉じる処理は幕が出ている間（openId がある間）にしか呼ばれないので、印が残ったまま次に開くことはない。
    if (openId !== null || !returnToOpenerRef.current) {
      return
    }
    returnToOpenerRef.current = false
    const opener = openerRef.current
    if (opener !== null && opener.isConnected) {
      focusAndReveal(opener)
    }
  }, [openId])

  const images = attachments.filter((a) => a.kind === 'image')
  const lightbox = openId !== null && (
    <Lightbox
      images={images}
      openId={openId}
      onMove={setOpenId}
      // 画面ごと移ったら閉じる（U-05 ④）。移った先のフォーカスを取り上げないので、開いたボタンへは戻さない。
      // 同じ列が残ったまま移り、行き場がなくなったときは、幕が消えるときの見張り（Lightbox の中）が、
      // 画像のあったメッセージの枠へ置く（メッセージごと消えたときと同じ仕組み。Q-335）。
      onMoved={() => setOpenId(null)}
      onClose={(vanished) => {
        // フォーカスを戻すのは、幕が画面から消えた書き直しのあと（上の効果）。ここで focus() すると、
        // 幕がまだ画面にあって後ろが inert なので、本物のブラウザーでは効かない（U-05 ⑥・Q-336）。
        returnToOpenerRef.current = !vanished
        setOpenId(null)
      }}
      listRef={listRef}
    />
  )
  // 開いている間に添付が全部外された（編集）ときも、並びだけを消し、幕は同じ場所に残して「画像が外された」の流れ
  // （onClose(true)）で閉じる。
  // - 何も描かずに返すと、開いていた番号（openId）が残り、あとで同じメッセージに画像が足されたときに、
  //   古い番号の幕が、頼んでいないのにまた開いてしまう（同じ画像が足し直されたとき）。
  // - 並びと幕の並び順（場所）を変えると、React が幕を作り直し、閉じる流れを通らない（どちらも PR #40 の差分レビューの指摘）。
  return (
    <>
      {attachments.length > 0 && (
        <ul className="msg-attachments" ref={listRef}>
          {attachments.map((a) => (
            <AttachmentItem
              key={a.id}
              attachment={a}
              onOpen={(button) => {
                openerRef.current = button
                setOpenId(a.id)
              }}
            />
          ))}
        </ul>
      )}
      {lightbox}
    </>
  )
}

// 画像を大きく見る（画面設計書の「画像を大きく見る」）。
function Lightbox({
  images,
  openId,
  onMove,
  onClose,
  onMoved,
  listRef,
}: {
  images: Attachment[]
  openId: number
  onMove: (id: number) => void
  // vanished：開いていた画像がなくなって閉じた。
  onClose: (vanished: boolean) => void
  // 画面ごと移った（U-05 ④）。
  onMoved: () => void
  listRef: RefObject<HTMLUListElement | null>
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)
  // 読めなかった画像の番号。前・次で移ったら消す（移った先も、あとで戻ってきた画像も、読み直す）。
  const [failedId, setFailedId] = useState<number | null>(null)
  // 開いてから 0.5 秒未満は、幕を押しても閉じない（U-05 ②・Q-316）。
  // 画像を続けて 2 回押すと、2 回目が開いたばかりの幕に当たり、すぐ閉じてしまうため。
  const { isArmed } = useArmed()
  useCloseOnMove(onMoved)
  const index = images.findIndex((a) => a.id === openId)
  const current = index >= 0 ? images[index] : null
  // 幕を出している間、後ろの画面を inert にする（読み上げ・Tab・押しで後ろへ届かない。U-05 ⑥・Q-336）。
  // 画像が外されて幕を出さなくなった（current が null）ときは、閉じる（onClose(true)。下の効果）のを待たず、その書き直しで外す
  // （幕がないのに後ろが押せない間を、1 回の書き直しぶんも残さない）。
  // inert は、このフックの後片づけ（useLayoutEffect）で外れる。幕が消えるときの見張り（下の useEffect の後片づけ）や、
  // 閉じたあとの戻し（MessageAttachments の useLayoutEffect）の focus() より、必ず先に動く（書いた順ではなく、React の段の順）。
  useInertOutside(dialogRef, current !== null)

  function move(id: number) {
    setFailedId(null)
    onMove(id)
  }

  // 開いたら「閉じる」にフォーカス。
  useLayoutEffect(() => {
    focusNoScroll(closeRef.current)
  }, [])

  // 開いている間に画像が外された（編集）ときは閉じる。
  useEffect(() => {
    if (current === null) {
      onClose(true)
    }
  }, [current, onClose])

  // 開いている間にメッセージごと消えた（削除・チャンネルの削除）ときは、この部品も消える。
  // そのときフォーカスが幕の中に残っていたら、行き場がなくなるので、メッセージの一覧の枠へ置く。
  // 置き場は、開いたときに、添付の並びの外側にある「フォーカスを受けられる枠」を内側から順に覚えておき、
  // 閉じたときにまだ画面にある一番内側のものにする（メッセージの枠が消えていれば、一覧の枠など）。
  useEffect(() => {
    const frames: HTMLElement[] = []
    for (let el = listRef.current?.parentElement ?? null; el !== null; el = el.parentElement) {
      if (el.hasAttribute('tabindex')) {
        frames.push(el)
      }
    }
    return () => {
      const active = document.activeElement
      if (active === null || active === document.body || !active.isConnected) {
        focusNoScroll(frames.find((el) => el.isConnected))
      }
    }
  }, [listRef])

  if (current === null) {
    return null
  }

  const hasPrev = index > 0
  const hasNext = index < images.length - 1

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose(false)
      return
    }
    // ← →：前・次の画像（端では止まる。回らない）。
    if (e.key === 'ArrowLeft' && hasPrev) {
      e.preventDefault()
      move(images[index - 1].id)
      return
    }
    if (e.key === 'ArrowRight' && hasNext) {
      e.preventDefault()
      move(images[index + 1].id)
      return
    }
    // Tab は、この中だけを回る。
    if (e.key === 'Tab') {
      const focusables = Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>('button, a[href]') ?? [],
      )
      if (focusables.length === 0) {
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        focusNoScroll(last)
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        focusNoScroll(first)
      }
    }
  }

  const label = `${current.fileName}（${index + 1}／${images.length}）`
  return (
    <ModalLayer>
      <div
        className="lightbox"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        // 画像など、押してもフォーカスを受けない所を押したとき、フォーカスが幕の外（ページの本体）へ抜けないように、
        // 幕自体もフォーカスを受けられるようにする（Tab の順には入れない）。
        tabIndex={-1}
        ref={dialogRef}
        onKeyDown={onKeyDown}
        // 幕（画像の外）を押したら閉じる（開いて 0.5 秒未満の押しは受けない）。
        onClick={(e) => {
          if (e.target === e.currentTarget && isArmed()) {
            onClose(false)
          }
        }}
      >
        <div className="lightbox-bar">
          <p className="lightbox-name">{current.fileName}</p>
          <a
            className="lightbox-button"
            href={attachmentUrl(current.id, true)}
            download={downloadName(current.fileName, current.contentType)}
            // ダウンロードの成否は画面に届かないので、ログインが切れていないかを一緒に聞く（F-16「保存」）。
            onClick={() => void probeAttachment(current.id)}
          >
            保存
          </a>
          <button type="button" className="lightbox-button" ref={closeRef} onClick={() => onClose(false)}>
            閉じる
          </button>
        </div>
        <div
          className="lightbox-stage"
          onClick={(e) => {
            if (e.target === e.currentTarget && isArmed()) {
              onClose(false)
            }
          }}
        >
          {images.length > 1 && (
            <button
              type="button"
              className="lightbox-nav lightbox-prev"
              aria-label="前の画像"
              aria-disabled={!hasPrev || undefined}
              onClick={() => hasPrev && move(images[index - 1].id)}
            >
              <span aria-hidden="true">‹</span>
            </button>
          )}
          {failedId === current.id ? (
            <p className="lightbox-failed">読み込めませんでした</p>
          ) : (
            <WholeImage
              key={current.id}
              src={attachmentUrl(current.id)}
              alt={`画像：${current.fileName}`}
              onBroken={() => {
                setFailedId(current.id)
                void probeAttachment(current.id)
              }}
            />
          )}
          {images.length > 1 && (
            <button
              type="button"
              className="lightbox-nav lightbox-next"
              aria-label="次の画像"
              aria-disabled={!hasNext || undefined}
              onClick={() => hasNext && move(images[index + 1].id)}
            >
              <span aria-hidden="true">›</span>
            </button>
          )}
        </div>
      </div>
    </ModalLayer>
  )
}
