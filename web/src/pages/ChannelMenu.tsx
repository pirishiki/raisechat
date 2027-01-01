import { useRef, useState, type Ref } from 'react'
import { Menu } from '@base-ui/react/menu'
import { useCover } from '../lib/cover.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { useMenuShield } from '../lib/useMenuShield.ts'
import { useOpenerHiddenRescue } from '../lib/useOpenerHiddenRescue.ts'

// 会話の見出しの「…」（画面設計書の S-05。Q-986・Q-987・Q-1033）。中は「チャンネルから抜ける」だけ。
// 開いている間の決まりは、行の「…」（messages/RowMenu.tsx・画面設計書 4.10）と同じ。
// 抜けられる時だけ置く（呼ぶ側が決める）。抜けられなくなると、この部品ごと消えて、メニューも閉じる（K21）。

type Opened = { dots: HTMLElement; at: number }

export function ChannelMenu({
  name,
  visible,
  leaving,
  onLeave,
  dotsRef,
}: {
  name: string
  // 会話の列が見えているか（隠れたら閉じる）。
  visible: boolean
  // 抜ける返事を待っている間。「…」は薄くし、中は押せない「抜けています…」にする。
  leaving: boolean
  onLeave: () => void
  dotsRef: Ref<HTMLButtonElement>
}) {
  const [opened, setOpened] = useState<Opened | null>(null)
  const [open, setOpen] = useState(false)
  // 開いたあとに、もう起きたこと。chosen＝選んだ。moved＝画面ごと移った。どれかが起きたら、もう選べない。
  const doneRef = useRef<'chosen' | 'moved' | null>(null)
  if (open && !visible) {
    setOpen(false)
  }
  useCloseOnMove(() => {
    doneRef.current ??= 'moved'
    setOpen(false)
  })
  // 大きさが変わった時の付け直しは、部品が「…」を追うので要らない（直後の項目の押しを受けないのは、行の「…」と同じ）。
  const shield = useMenuShield({ open, opened, close: () => setOpen(false) })
  return (
    <Menu.Root
      // 行の「…」と同じく modal にしない（後ろが inert になると、選んだあとの確かめへフォーカスを移せない）。
      modal={false}
      open={open}
      onOpenChange={(next, details) => {
        if (!next) {
          if (details.reason === 'outside-press' || (details.reason === 'trigger-press' && shield.justOpened())) {
            details.cancel()
            return
          }
          setOpen(false)
          return
        }
        const dots = details.trigger
        if (!(dots instanceof HTMLElement)) {
          return
        }
        doneRef.current = null
        shield.forgetPress()
        setOpened({ dots, at: Date.now() })
        setOpen(true)
      }}
    >
      <Menu.Trigger
        ref={dotsRef}
        type="button"
        className={leaving ? 'channel-dots is-leaving' : 'channel-dots'}
        data-channel-dots=""
        aria-label={`#${name} の操作`}
      >
        <span aria-hidden="true">…</span>
      </Menu.Trigger>
      <Menu.Portal>
        {/* 処理は 1 つずつ渡す（まとめて広げると、押しの検査が幕を見落とす）。 */}
        <Menu.Backdrop
          className="row-menu-back"
          onPointerDown={shield.backdrop.onPointerDown}
          onPointerUp={shield.backdrop.onPointerUp}
          onPointerCancel={shield.backdrop.onPointerCancel}
          onMouseDown={shield.backdrop.onMouseDown}
          onClick={shield.backdrop.onClick}
        />
        <Menu.Positioner className="row-menu-place" align="end" sideOffset={2} collisionPadding={8}>
          <Menu.Popup
            className="row-menu"
            finalFocus={() => {
              const active = document.activeElement
              // 開いた確かめの問いなど、もうフォーカスを置いた物がある時は、取り上げない（M10）。
              const taken = active !== null && active !== document.body && active.closest('.row-menu') === null
              if (!taken && doneRef.current !== 'moved' && opened?.dots.isConnected) {
                // 部品に任せず、ここで戻す（行の「…」と同じ理由。Android の Chrome）。
                opened.dots.focus({ preventScroll: true })
              }
              return false
            }}
          >
            <WhileOpen dots={() => opened?.dots ?? null} />
            <Menu.Item
              className="row-menu-item"
              data-menu="leave"
              closeOnClick={false}
              onMouseUp={(e) => e.preventBaseUIHandler()}
              disabled={leaving}
              onClick={(event) => {
                if (!open || doneRef.current !== null || leaving || (event.detail !== 0 && shield.justMoved())) {
                  return
                }
                doneRef.current = 'chosen'
                setOpen(false)
                onLeave()
              }}
            >
              {leaving ? '抜けています…' : 'チャンネルから抜ける'}
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}

// メニューが描かれている間だけ：会話を「見ていない」にする（Q-702）・開いた列が隠れたら、フォーカスを今の画面の見出しへ（4.12）。
function WhileOpen({ dots }: { dots: () => HTMLElement | null }) {
  useCover()
  useOpenerHiddenRescue(dots)
  return null
}
