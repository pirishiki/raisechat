import { useEffect, useRef, useState } from 'react'
import { Menu } from '@base-ui/react/menu'
import { useCover } from '../lib/cover.ts'
import { RELEASE_WAIT_MS } from '../lib/outsidePress.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { ignoreRepeatedPressAt } from '../lib/useOncePerPlace.ts'
import { useOpenerHiddenRescue } from '../lib/useOpenerHiddenRescue.ts'
import type { RowMenuHandle } from './rowMenuHandle.ts'

// 指の画面・スマホの幅での、メッセージの操作（画面設計書「4.10 メッセージの操作の「…」」）。
// 行ごとの「…」を押すと、メニューが開く。押し・外の押し・Esc・矢印のキー・フォーカスの出入りは Base UI に任せ、
// 指やマウスの合図を自分では覚えない。
// メニューの箱は列に 1 つだけ置き、どの「…」で開いたかで中身を変える（行ごとに箱を作ると、行の数だけ重くなる）。

export type RowAction = {
  key: 'react' | 'who' | 'thread' | 'copy' | 'edit' | 'delete'
  label: string
}

// 開いてすぐの押し（「…」を続けて押した 2 回目）では閉じない（U-05 ②）。
const ARM_MS = 500

export function RowDots({ handle, messageId, name }: { handle: RowMenuHandle; messageId: number; name: string }) {
  return (
    <Menu.Trigger handle={handle} className="row-dots" data-action="more" data-menu-for={messageId} aria-label={`${name}さんのメッセージの操作`}>
      <span aria-hidden="true">…</span>
    </Menu.Trigger>
  )
}

// メニューを付ける場所＝「…」の今の場所。画面が低くなって「…」が見える範囲の外へ出たら、いちばん近い端とみなす
// （そのまま付けると、メニューごと画面の外へ出る）。
function placeOf(dots: HTMLElement): Opened['place'] {
  const { x, y, width, height } = dots.getBoundingClientRect()
  const rect = new DOMRect(x, Math.max(0, Math.min(y, window.innerHeight - height)), width, height)
  return { getBoundingClientRect: () => rect }
}

type Opened = {
  messageId: number
  dots: HTMLElement
  at: number
  // dots は、開いている間は同じボタン（行を描き直しても作り直さない。MessagePane の .msg-row の key）。
  // 開いた時の「…」の場所と、並び。開いている間は動かさない：新着で行がずれたり、ほかの人の操作で項目が増減したりして、
  // 押す直前に別の項目が指の下へ来ると、ちがう操作が動く。
  place: { getBoundingClientRect: () => DOMRect }
  items: RowAction[]
}

export function RowMenu({
  handle,
  concealed,
  actionsOf,
  onChoose,
  onBack,
  onLost,
}: {
  handle: RowMenuHandle
  // この列が、スレッドの列の後ろに隠れているか（隠れたら閉じる。4.12）。
  concealed: boolean
  // その行の、今の操作。行が消えた・操作がないときは空。
  actionsOf: (messageId: number) => RowAction[]
  // 選んだ操作を動かす。dots は「…」のボタン（絵文字の部品の置き場と、フォーカスの戻り先）。
  onChoose: (messageId: number, key: RowAction['key'], dots: HTMLElement) => void
  // 「…」へフォーカスを戻した。描き直しの途中なので、一覧の onFocus には知らせが届かない（React がその間の合図を止める）。
  // 一覧が覚えないと、そのあと「…」が消えた時に、フォーカスの行き先を探せない。
  onBack: (dots: HTMLElement) => void
  // 閉じたのに、フォーカスの戻り先の「…」がない。
  onLost: (messageId: number) => void
}) {
  // 最後に開いたもの。閉じても残す（消えるまでの一瞬に、中身のない箱を見せない）。
  const [opened, setOpened] = useState<Opened | null>(null)
  const [open, setOpen] = useState(false)
  // 開いたあとに、もう起きたこと。chosen＝選んだ（フォーカスは、その操作が移す）。copied＝コピーを選んだ（「…」へ戻す）。
  // moved＝画面ごと移った（フォーカスがどこにもない時だけ、行き先を探す）。どれかが起きたら、もう選べない（続けて押しても 1 回だけ）。
  const doneRef = useRef<'chosen' | 'copied' | 'moved' | null>(null)
  const actions = opened === null ? [] : actionsOf(opened.messageId)
  const can = (key: RowAction['key']) => actions.some((a) => a.key === key)
  // 開いている間に、行が消えた・できる操作が 1 つもなくなった・列が隠れた。
  if (open && (concealed || opened === null || !opened.items.some((item) => can(item.key)))) {
    setOpen(false)
  }
  useCloseOnMove(() => {
    doneRef.current ??= 'moved'
    setOpen(false)
  })
  // 画面の大きさが変わった（回した・キーボードが出た・引っこんだ）時だけは、「…」の今の場所へ付け直す。
  // 前の場所のままだと、メニューが画面の外へ出る。一覧も見ている所を合わせ直すので、それが済んだ次の描画で測る。
  // 動いた時刻を覚え、そのあと 0.5 秒は項目の押しを受けない：打っている途中に「…」を押すと、キーボードが引っこんで
  // メニューが動くので、ねらった物と別の項目が指の下に来る。
  const movedAtRef = useRef(-ARM_MS)
  useEffect(() => {
    if (!open) {
      return
    }
    let frame = 0
    const onResize = () => {
      movedAtRef.current = Date.now()
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          movedAtRef.current = Date.now()
          setOpened((now) => (now === null || !now.dots.isConnected ? now : { ...now, place: placeOf(now.dots) }))
        })
      })
    }
    window.addEventListener('resize', onResize)
    // iPhone のキーボードは画面の上に重なり、見えている高さだけが変わる（lib/viewportHeight.ts）。
    window.visualViewport?.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.visualViewport?.removeEventListener('resize', onResize)
      cancelAnimationFrame(frame)
    }
  }, [open])
  // 読み上げの道具は、幕を通らずに後ろの物を押せる。その時は、押した物を動かしたうえで、メニューを閉じる
  // （もう一方の列の「…」を押した時に、メニューが 2 つ残らないように）。指・ペン・マウスの押しは幕が受けるので、
  // 幕より後ろの物に「押した」が届いたら、道具かキーが押したもの（道具ごとの合図の形のちがいには頼らない）。
  // 項目と幕をまたいで押して離した時も、両方をふくむ箱に届いて、ここで閉じる（何も選ばない）。
  useEffect(() => {
    if (!open) {
      return
    }
    const onClick = (e: MouseEvent) => {
      const target = e.target
      if (!(target instanceof Element) || target.closest('.row-menu, .row-menu-back') !== null) {
        return
      }
      // 開いた「…」と、それをふくむ物：開いた押しの続き（押した所と離した所がちがうと、両方をふくむ物に届く）。
      if (opened === null || target.contains(opened.dots) || opened.dots.contains(target)) {
        return
      }
      setOpen(false)
    }
    // 外を押して閉じる処理ではない：指・ペン・マウスの外の押しは幕が受ける。ここは、読み上げの道具・キーの「押した」だけ。
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [open, opened])
  const justOpened = () => opened !== null && Date.now() - opened.at < ARM_MS
  // 幕への押し。閉じるのは押し終わりで、次の 3 つのどれか：「押した」（click）が来た・スクロールになった（pointercancel）・
  // 離して 0.5 秒たっても click が来ない（右クリック・長く押した）。続けて次を押したら、待つのをやめて、次の押しに任せる
  // （押している途中で幕が消えると、離した時の click が下の物に当たる）。2 本目の指は数えない。
  // 幕の上で押し始めたものだけを数える：マウスでは「…」を押した瞬間に幕が出て、その押しの「離した」が幕に届く。
  // early＝開いてすぐに押し始めたもの。続けて押した 2 回目とみなして、閉じない。
  const pressRef = useRef<'early' | 'late' | null>(null)
  const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(releaseTimerRef.current), [open])
  const endPress = () => {
    clearTimeout(releaseTimerRef.current)
    const early = pressRef.current === 'early' || justOpened()
    pressRef.current = null
    if (!early) {
      setOpen(false)
    }
    return !early
  }
  return (
    <Menu.Root
      handle={handle}
      // 部品の modal は、後ろを inert にする。そのままだと、選んだ操作が編集の欄などへフォーカスを移せないので、使わない。
      // 代わりに、下の透明な幕が、外の押しとスクロールを受け止める。
      modal={false}
      open={open}
      onOpenChange={(next, details) => {
        if (!next) {
          // 外の押しは、下の幕が受ける：部品は押した瞬間に閉じるので、幕が先に消えて、続きの合図（離した・click）が下の物に届く。
          if (details.reason === 'outside-press' || (details.reason === 'trigger-press' && justOpened())) {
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
        const messageId = Number(dots.dataset.menuFor)
        const place = placeOf(dots)
        doneRef.current = null
        pressRef.current = null
        setOpened({ messageId, dots, at: Date.now(), place, items: actionsOf(messageId) })
        setOpen(true)
      }}
    >
      <Menu.Portal>
        <Menu.Backdrop
          className="row-menu-back"
          onPointerDown={(e) => {
            if (e.isPrimary) {
              clearTimeout(releaseTimerRef.current)
              pressRef.current = justOpened() ? 'early' : 'late'
            }
          }}
          onPointerUp={(e) => {
            if (e.isPrimary && pressRef.current !== null) {
              clearTimeout(releaseTimerRef.current)
              releaseTimerRef.current = setTimeout(endPress, RELEASE_WAIT_MS)
            }
          }}
          onPointerCancel={(e) => {
            if (e.isPrimary && pressRef.current !== null) {
              endPress()
            }
          }}
          // フォーカスを、どこにもない所へ落とさない。
          onMouseDown={(e) => e.preventDefault()}
          // 離し終わってから閉じる。下の物には何も届かない。
          onClick={(e) => {
            if (endPress()) {
              ignoreRepeatedPressAt(e)
            }
          }}
        />
        <Menu.Positioner className="row-menu-place" anchor={opened?.place} align="end" sideOffset={2} collisionPadding={8}>
          <Menu.Popup
            className="row-menu"
            finalFocus={() => {
              const active = document.activeElement
              // 選んだ操作・移った先が、もうフォーカスを置いている時は、取り上げない。
              const taken = active !== null && active !== document.body && active.closest('.row-menu') === null
              if (doneRef.current === 'chosen' || taken || opened === null) {
                return false
              }
              if (doneRef.current !== 'moved' && opened.dots.isConnected) {
                // 部品に任せず、ここで戻す：部品は、外を押して閉じた時、Android の Chrome では戻さない。
                opened.dots.focus({ preventScroll: true })
                onBack(opened.dots)
                return false
              }
              onLost(opened.messageId)
              return false
            }}
          >
            <WhileOpen dots={() => opened?.dots ?? null} />
            {opened?.items.map((item) => (
              <Menu.Item
                key={item.key}
                className="row-menu-item"
                // 閉じるのは、下の onClick が決める（押しを受けない間に、部品がひとりでに閉じないように）。
                closeOnClick={false}
                // 「…」を押したまま項目まで動かして離しても、選ばない。部品がにせの「押した」を送り、そのあと本物の「押した」も
                // 別の所に届くので、1 回の押しが 2 回に見える（コピーの知らせが、出る前に消えた）。
                onMouseUp={(e) => e.preventBaseUIHandler()}
                data-menu={item.key}
                // できなくなった操作は、場所を残したまま、押せなくする。
                disabled={open && !can(item.key)}
                onClick={(event) => {
                  if (!open || doneRef.current !== null || !can(item.key)) {
                    return
                  }
                  if (event.detail !== 0 && Date.now() - movedAtRef.current < ARM_MS) {
                    return
                  }
                  // 続けて押した 2 回目が、メニューの下にある物に当たらないように。
                  ignoreRepeatedPressAt(event)
                  doneRef.current = item.key === 'copy' ? 'copied' : 'chosen'
                  setOpen(false)
                  // 押したその場で動かす（あとで動かすと、ブラウザーが「人が押した」と認めず、コピーを断る・スマホのキーボードを出さないことがある）。
                  onChoose(opened.messageId, item.key, opened.dots)
                }}
              >
                {item.label}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}

// メニューが描かれている間だけ：下に隠れた新着を既読にしない（Q-702）・開いた列が隠れたら、フォーカスを今の画面の見出しへ（4.12）。
function WhileOpen({ dots }: { dots: () => HTMLElement | null }) {
  useCover()
  useOpenerHiddenRescue(dots)
  return null
}
