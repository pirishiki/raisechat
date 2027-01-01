import { act, configure, fireEvent, getConfig, screen, waitFor } from '@testing-library/react'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeButtons, expectTexts, failWith, open, rowWith, type S } from './test/awayOps.tsx'
import { fireResize, installFakeResizeObserver } from './test/fakeResizeObserver.ts'
import { pending } from './test/helpers.tsx'
import { connect, jiro, mk, pushTo, setupMobileSuite } from './test/mobileWorld.tsx'
import { notice, push, settle, unreadLines } from './test/unreadWorld.tsx'

// 知らせの枠に隠れた新着を、既読にしない（L-203 の K17・I10・残103・表④。Q-1031）。本物の画面で、つなぎ方を確かめる。
// 順番を混ぜた確かめは messages/frameRead.order.test.tsx、本物の大きさは try/l203-read.mjs。
setupMobileSuite()
const waits = getConfig().asyncUtilTimeout
configure({ asyncUtilTimeout: 4000 })
afterAll(() => configure({ asyncUtilTimeout: waits }))

// 四角を偽物にする：枠は 0〜100、会話の枠は 50〜500。行は、番号ごとに決めた所（なければ 300）に高さ 40。
let rowTop: Record<number, number> = {}
beforeEach(() => {
  rowTop = {}
  const box = (top: number, height: number) => ({ x: 0, y: top, top, bottom: top + height, left: 0, right: 375, width: 375, height, toJSON: () => ({}) }) as DOMRect
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.matches('.away-notices')) return box(0, 100)
    if (this.matches('.ws-messages')) return box(50, 450)
    const id = this.getAttribute('data-msg-id')
    return id === null ? box(0, 0) : box(rowTop[Number(id)] ?? 300, 40)
  })
})

const CONV = 11
// 会話 8 でリアクションを押し、会話 11（1 件だけ）へ移る。返事はまだ。
async function start(top: number) {
  rowTop[1] = top
  const s = open('/w/3/c/8', { prepare: (mw) => void (mw.w.readSeq[CONV] = 1) })
  const p = pending()
  s.on('POST /api/workspaces/3/conversations/8/messages/5/reactions/remove', p.handler)
  const row = await rowWith('リアクション付き')
  await connect()
  await s.user.click(row.querySelector('.reaction-mine') as HTMLElement)
  await pushTo(`/w/3/c/${CONV}`)
  await waitFor(() => expect(reads(s)).toEqual([1]))
  const fail = async () => {
    act(() => p.resolve(failWith('いまは操作できません。')))
    await expectTexts(['#random の 👍 を外せませんでした。いまは操作できません。'])
  }
  return { s, fail }
}
const reads = (s: S) => s.mw.w.reads(CONV)
const arrive = async (s: S, seq: number, top: number) => {
  rowTop[seq] = top
  s.mw.w.msgs[CONV] = [...(s.mw.w.msgs[CONV] ?? []), mk(seq, jiro)]
  push(notice(seq, CONV))
  await screen.findByText(`本文${seq}`)
  await settle(80)
}

describe('枠と既読', () => {
  it('[④1 件だけ・I10] 枠に重なる新着は既読にせず線を引き、閉じて 1 秒ほどで既読にする', async () => {
    const { s, fail } = await start(60)
    await fail()
    await arrive(s, 2, 90)
    expect(reads(s)).toEqual([1])
    expect(unreadLines()).toHaveLength(1)
    await s.user.click(closeButtons()[0] as HTMLElement)
    await settle(300)
    expect(reads(s)).toEqual([1])
    await waitFor(() => expect(reads(s)).toEqual([1, 2]))
  })

  it('[④一番新しい] 枠が出ていても、重ならない新着はすぐ既読にする', async () => {
    const { s, fail } = await start(60)
    await fail()
    await arrive(s, 2, 300)
    expect(reads(s)).toEqual([1, 2])
    expect(unreadLines()).toHaveLength(0)
  })

  it('[④長くて枠より高い] 会話の枠の外（見出しの裏）へ送られた分は、枠に重なっていると数えない', async () => {
    const { s, fail } = await start(60)
    await fail()
    // 会話の枠（50〜）より上にだけある行。枠（0〜100）とは重なるが、見えている分ではない。
    await arrive(s, 2, 5)
    expect(reads(s)).toEqual([1, 2])
  })

  it('[G2] 閉じてすぐ別の会話へ移ったら、既読にしない', async () => {
    const { s, fail } = await start(60)
    await fail()
    await arrive(s, 2, 90)
    await s.user.click(closeButtons()[0] as HTMLElement)
    await pushTo('/w/3/c/7')
    await settle(1300)
    expect(reads(s)).toEqual([1])
  })

  it('[④・大きさ] 枠は出たまま、入力欄や中身の大きさが変わって見えるようになったら、既読にする', async () => {
    const off = installFakeResizeObserver()
    try {
      const { s, fail } = await start(60)
      await fail()
      await arrive(s, 2, 90)
      fireResize()
      await settle(60)
      expect(reads(s)).toEqual([1])
      rowTop[2] = 300
      fireResize()
      await waitFor(() => expect(reads(s)).toEqual([1, 2]))
    } finally {
      off()
    }
  })

  it('[④・守り] 枠に隠れている間は、窓にフォーカスが戻っても既読にしない', async () => {
    const { s, fail } = await start(60)
    await fail()
    await arrive(s, 2, 90)
    fireEvent(window, new Event('focus'))
    await settle(60)
    expect(reads(s)).toEqual([1])
  })
})
