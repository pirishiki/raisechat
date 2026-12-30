import { createEvent, fireEvent } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installDropGuard } from './dropGuard.ts'

// 落としたファイル・リンクで、画面から離れないようにする見張り（L-204 の K10・Q-864。docs/matrix-typed-while-sending.md）。

let uninstall = () => {}
beforeEach(() => {
  document.body.innerHTML = `
    <p id="page">本文</p>
    <a id="link" href="/x">リンク</a>
    <textarea id="area"></textarea>
    <textarea id="readonly" readonly></textarea>
    <textarea id="disabled" disabled></textarea>
    <input id="text" />
    <input id="search" type="search" />
    <input id="check" type="checkbox" />
    <button id="button">押す</button>
    <div id="edit" contenteditable="true"><b id="inner">字</b></div>`
  uninstall = installDropGuard()
})
afterEach(() => {
  uninstall()
  document.body.innerHTML = ''
})

const el = (id: string) => document.getElementById(id) as HTMLElement
const FILES = ['Files']
const LINK = ['text/uri-list', 'text/plain']
const TEXT = ['text/plain']

// 運んで、落とす。止めたか（ブラウザーに開かせないか）と、出した印を返す。
function carry(target: EventTarget, types: string[]) {
  const over = { types, dropEffect: 'copy' }
  const drop = { types, dropEffect: 'copy' }
  const node = target as Element
  return {
    over: !fireEvent(node, createEvent.dragOver(node, { dataTransfer: over })),
    drop: !fireEvent(node, createEvent.drop(node, { dataTransfer: drop })),
    mark: over.dropEffect,
  }
}
const stopped = { over: true, drop: true, mark: 'none' }
const free = { over: false, drop: false, mark: 'copy' }

describe('ファイル：どこに落としても、ブラウザーに開かせない', () => {
  it.each(['page', 'link', 'area', 'readonly', 'text', 'check', 'button', 'inner'])('%s', (id) => {
    expect(carry(el(id), FILES)).toEqual(stopped)
  })
  it('ページの何もない所・画像を運んだ時（リンクとファイルの両方を持つ）', () => {
    expect(carry(document.body, FILES)).toEqual(stopped)
    expect(carry(document, FILES)).toEqual(stopped)
    expect(carry(el('area'), ['text/uri-list', 'text/html', 'Files'])).toEqual(stopped)
  })
})

describe('リンク：文字を書く欄の外でだけ止める', () => {
  it.each(['page', 'link', 'readonly', 'disabled', 'check', 'button'])('止める：%s', (id) => {
    expect(carry(el(id), LINK)).toEqual(stopped)
  })
  it.each(['area', 'text', 'search', 'edit', 'inner'])('止めない（書く欄に入る）：%s', (id) => {
    expect(carry(el(id), LINK)).toEqual(free)
  })
})

it('文字だけの物は、どこでも止めない', () => {
  expect(carry(el('page'), TEXT)).toEqual(free)
  expect(carry(el('area'), TEXT)).toEqual(free)
})

it('入力欄が受けた物（止めたしるしがある物）には、さわらない', () => {
  const take = (e: Event) => e.preventDefault()
  el('area').addEventListener('dragover', take)
  el('area').addEventListener('drop', take)
  expect(carry(el('area'), FILES)).toEqual({ over: true, drop: true, mark: 'copy' })
})

it('運んでいる物が分からない合図でも、落ちない', () => {
  expect(fireEvent(el('page'), new Event('drop', { bubbles: true, cancelable: true }))).toBe(true)
})

it('2 回付けても 1 回分で、外すと止めなくなる', () => {
  const again = installDropGuard()
  expect(carry(el('page'), FILES)).toEqual(stopped)
  again()
  uninstall()
  expect(carry(el('page'), FILES)).toEqual(free)
})

it('アプリの始まり（main.tsx）で付けている', () => {
  expect(readFileSync(resolve(process.cwd(), 'src/main.tsx'), 'utf8')).toMatch(/^installDropGuard\(\)$/m)
})
