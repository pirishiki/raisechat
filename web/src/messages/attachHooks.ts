// 入力欄・編集の欄の添付で使う関数（部品のファイルと分ける。開発中の画面の書き換え（Fast Refresh）のため）。

import { useSyncExternalStore, type ClipboardEvent, type DragEvent } from 'react'

import { addFiles, readSlot, subscribeUploads, type SlotState, type UploadTarget } from '../lib/attachmentUploads.ts'

// 入れ物の中身を読む（店が変わったら描き直す）。
export function useUploadSlot(userId: number, slot: string): SlotState {
  return useSyncExternalStore(subscribeUploads, () => readSlot(userId, slot))
}

// 入れ物の、送れる添付があるか・終わっていない見本があるか。
export function slotSummary(state: SlotState): { done: number; unfinished: boolean } {
  return {
    done: state.items.filter((i) => i.status === 'done').length,
    unfinished: state.items.some((i) => i.status !== 'done'),
  }
}

// 落とした・貼りつけたデータの中から、ファイルだけを取り出す。
export function filesOf(list: FileList | null): File[] {
  return list === null ? [] : Array.from(list)
}

// 入力欄に落とす・貼りつける処理（入力欄の枠に付ける）。dragging は、落とせる間の印（枠を青い点線にする）。
export function useAttachDrop(
  target: UploadTarget | null,
  slot: string,
  disabled: boolean,
  setDragging: (v: boolean) => void,
  // 見本の外にもう付いている添付の数（編集の欄の元の添付）。10 個の上限に数える。
  reserved = 0,
): {
  onDragOver: (e: DragEvent<HTMLElement>) => void
  onDragLeave: (e: DragEvent<HTMLElement>) => void
  onDrop: (e: DragEvent<HTMLElement>) => void
  onPaste: (e: ClipboardEvent<HTMLElement>) => void
} {
  // ファイルを運んでいるか（文字を運んでいるときは、ふだんどおり入力欄に入れる）。
  const carriesFiles = (e: DragEvent<HTMLElement>) => Array.from(e.dataTransfer.types).includes('Files')
  return {
    onDragOver: (e) => {
      if (target === null || disabled || !carriesFiles(e)) {
        return
      }
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      setDragging(true)
    },
    onDragLeave: (e) => {
      // 枠の中の部品の間を動いただけ（まだ枠の中）なら、印は消さない。
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) {
        return
      }
      setDragging(false)
    },
    onDrop: (e) => {
      setDragging(false)
      if (target === null || disabled || !carriesFiles(e)) {
        return
      }
      e.preventDefault()
      const files = filesOf(e.dataTransfer.files)
      if (files.length > 0) {
        addFiles(target, slot, files, reserved)
      }
    },
    onPaste: (e) => {
      if (target === null || disabled) {
        return
      }
      const files = filesOf(e.clipboardData.files)
      if (files.length === 0) {
        // 文字の貼りつけは、ふだんどおり。
        return
      }
      e.preventDefault()
      addFiles(target, slot, files, reserved)
    },
  }
}

