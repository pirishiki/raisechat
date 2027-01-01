/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PRESSABLE } from '../lib/repeatPress.ts'
import { pressedElements, type Pressed } from './pressables.ts'

// 入口の見張り（lib/repeatPress.ts。L-189）の決まりを、機械で見る。

// 入口で付ける順番（docs/matrix-double-press.md の K1）。行の頭の呼び出しだけを見る（コメントは数えない）。
const ORDER = ['installDragPointer()', 'installEnterRepeatGuard()', 'installPressNotice()', 'installRepeatPress(showPressNotice)', 'createRoot(']
const placesOf = (main: string) => ORDER.map((call) => main.split('\n').flatMap((line, i) => (line.startsWith(call) ? [i] : [])))
const inOrder = (main: string) => {
  const places = placesOf(main)
  return places.every((p) => p.length === 1) && places.flat().every((p, i, all) => i === 0 || all[i - 1] < p)
}

describe('入口で付ける順番（K1）', () => {
  it('main.tsx：引きずりの合図 → 押し続け → 知らせ → 見張り → 画面、の順に 1 回ずつ', () => {
    expect(inOrder(readFileSync(resolve(process.cwd(), 'src/main.tsx'), 'utf8'))).toBe(true)
  })

  it('検査の検査：逆の順・抜け・2 回・コメントだけ、は落ちる', () => {
    const good = ORDER.join('\n')
    const swapped = [ORDER[0], ORDER[1], ORDER[3], ORDER[2], ORDER[4]].join('\n')
    expect([good, swapped, good.replace(ORDER[3], ''), `${good}\n${ORDER[3]}`, good.replace(ORDER[3], `// ${ORDER[3]}`)].map(inOrder)).toEqual([true, false, false, false, false])
  })
})

describe('押しで動くものは、どれも「押せるもの」の一覧（PRESSABLE）に入っている（K3・K6）', () => {
  // なぜ：見張りは、相手を「押せるもの」の単位でくらべ、押せるものを止めた時だけ知らせる。一覧にないものを押しで動かすと、
  // 中の文字や絵を別のものと数えて止めたり、止めたのに黙っていたりする。押すと動く行には data-pressable を付ける。
  const sources = import.meta.glob<string>(['../**/*.tsx', '!../**/*.test.tsx', '!../test/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  const pressed = Object.entries(sources).flatMap(([path, text]) => pressedElements(text, path).map((p) => ({ ...p, path: path.replace('../', '') })))
  // 部品（大文字の名前）と、{ onClick } を作って広げる書き方は、何として描かれるかをここに書く。
  const PARTS: Record<string, string> = {
    Link: 'ルーターのリンク（<a href>）',
    'Menu.Item': '「…」のメニューの項目（role="menuitem"）',
  }
  // 押しを聞くが、「押せるもの」ではないもの（ファイル 要素.クラス）と、その理由。
  const NOT_PRESSABLE: Record<string, string> = {
    'channels/MembersDialog.tsx div.dialog-backdrop': '窓の後ろの幕。止めても知らせない（K6）',
    'components/ConfirmBox.tsx div.dialog-backdrop': '同上',
    'dms/StartDmDialog.tsx div.dialog-backdrop': '同上',
    'messages/ReactorsDialog.tsx div.dialog-backdrop': '同上',
    'messages/MessageAttachments.tsx div.lightbox': '画像を大きく見る幕。止めても知らせない（K6）',
    'messages/MessageAttachments.tsx div.lightbox-stage': '同じ幕の、画像のまわり',
    'messages/RowMenu.tsx Menu.Backdrop.row-menu-back': '「…」のメニューの幕。止めても知らせない（K6）',
    'pages/ChannelMenu.tsx Menu.Backdrop.row-menu-back': '会話の見出しの「…」の幕。同上',
    'messages/MentionSuggest.tsx ul.': '候補の入れ物。フォーカスを欄から動かさないだけ。押せるのは中の role="option"',
    'messages/NewNotice.tsx span.msg-new-notice msg-new-pressed': '薄い間の丸。フォーカスを動かさないだけで、押しは何も起こさない',
    'pages/WorkspacePage.tsx {…}.': '一覧の行の listLinkProps。広げる先は 2 か所ともリンク（<a href>）',
  }
  const nameOf = (p: Pressed & { path: string }) => `${p.path} ${p.tag}.${p.attrs.className ?? ''}`
  // 本物の一覧で決めるために、読み取った属性の要素を作って、その場で当てる。
  const isPressable = (p: Pressed) => {
    if (/^[^a-z]/.test(p.tag)) {
      return PARTS[p.tag] !== undefined
    }
    const el = document.createElement(p.tag)
    for (const name of ['href', 'role', 'data-pressable']) {
      if (p.attrs[name] !== undefined) {
        el.setAttribute(name, p.attrs[name])
      }
    }
    return el.matches(PRESSABLE)
  }

  it('画面のコードを読めている', () => {
    expect(pressed.length).toBeGreaterThanOrEqual(100)
  })

  it('一覧にないものは、data-pressable を付けるか、上に理由を書く', () => {
    const missing = pressed.filter((p) => !isPressable(p) && NOT_PRESSABLE[nameOf(p)] === undefined)
    expect(missing.map((p) => `${nameOf(p)}（${p.line} 行目・${p.handlers.join('・')}）`)).toEqual([])
  })

  it('上に書いたものは、まだコードにある（古い例外を残さない）', () => {
    const names = new Set(pressed.map(nameOf))
    expect(Object.keys(NOT_PRESSABLE).filter((name) => !names.has(name))).toEqual([])
    const tags = new Set(pressed.map((p) => p.tag))
    expect(Object.keys(PARTS).filter((tag) => !tags.has(tag))).toEqual([])
  })

  it('一覧の行（listLinkProps）を広げる先は、リンクだけ', () => {
    const page = sources['../pages/WorkspacePage.tsx'] ?? ''
    const uses = [...page.matchAll(/<([\w.]+)[^<>]*\{\.\.\.listLinkProps\}/g)].map((m) => m[1])
    expect(uses.length).toBeGreaterThan(0)
    expect(uses.length, '広げている所を全部読めた').toBe(page.split('{...listLinkProps}').length - 1)
    expect(uses.filter((tag) => tag !== 'Link' && tag !== 'NavLink')).toEqual([])
  })

  it('検査の検査：漏れる形を拾い、正しい形は拾わない', () => {
    const missing = (jsx: string) => pressedElements(`const x = ${jsx}`, 'a.tsx').filter((p) => !isPressable(p)).length
    const bad = ['<li onClick={f} />', '<div onPointerDown={f} />', '<a onClick={f} />', '<span onMouseUpCapture={f} />', '<div role="listbox" onClick={f} />', '<Mystery onClick={f} />', '<div {...{ onClick: f }} />']
    const good = ['<button onClick={f} />', '<a href={to} onClick={f} />', '<li data-pressable onClick={f} />', '<li role="option" onClick={f} />', "<div role={open ? 'menuitem' : undefined} onClick={f} />", '<Link to="/" onClick={f} />', '<div onKeyDown={f} />', '<div />']
    expect(bad.filter((jsx) => missing(jsx) !== 1)).toEqual([])
    expect(good.filter((jsx) => missing(jsx) !== 0)).toEqual([])
  })
})
