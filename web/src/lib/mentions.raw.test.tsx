import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MessageBody } from '../messages/MessageBody.tsx'
import { findMentions } from './mentions.ts'
import { maxEmphasisMarks } from './markdown.ts'

// Q-177：マークダウンとして読まず、書いたとおりの文字で出す本文（Q-106：強調の記号が多すぎる・仮の文字が入っている）でも、
// `@ID` と `@channel` はメンションにして色をつける。コード・URL の中かは見分けない（読まないので分からない）。
// 送るとき（findMentions）と表示（MessageBody）が同じ読み方をするので、色と通知が食いちがわない。

// 強調の記号を上限まで入れると、書いたとおりの文字で出す本文になる。
const manyMarks = '*'.repeat(maxEmphasisMarks)
// 仮の文字（私用の文字）が入っている本文も、書いたとおりの文字で出す。
const privateChar = ''

const jiro = { id: 2, loginId: 'jiro', displayName: '鈴木 次郎', active: true }

describe('findMentions：書いたとおりの文字で出す本文（Q-177）', () => {
  it('強調の記号が多すぎる本文でも、@ID と @channel を見つける', () => {
    expect(findMentions(`${manyMarks} @jiro と @channel`)).toEqual({ ids: ['jiro'], channel: true })
  })

  it('仮の文字が入っている本文でも、@ID を見つける', () => {
    expect(findMentions(`${privateChar} @jiro`)).toEqual({ ids: ['jiro'], channel: false })
  })

  it('コードの記号の中でも見つける（読まないので、コードかは見分けない）。ふつうの本文では見つけない', () => {
    expect(findMentions(`${manyMarks} \`@jiro\``)).toEqual({ ids: ['jiro'], channel: false })
    expect(findMentions('`@jiro`')).toEqual({ ids: [], channel: false })
  })
})

describe('MessageBody：書いたとおりの文字で出す本文の色（Q-177）', () => {
  it('宛先のメンションは「@表示名」にして色をつけ、ほかの文字はそのまま出す', () => {
    const body = `${manyMarks} @jiro 見て`
    const { container } = render(<MessageBody body={body} mentions={[jiro]} />)
    const root = container.querySelector('.msg-body-raw')
    expect(root).not.toBeNull()
    const marks = root?.querySelectorAll('.mention') ?? []
    expect(marks).toHaveLength(1)
    expect(marks[0].textContent).toBe('@鈴木 次郎')
    expect(root?.textContent).toBe(`${manyMarks} @鈴木 次郎 見て`)
  })

  it('宛先でない @ID・使っていない @channel には色をつけない', () => {
    const body = `${manyMarks} @saburo と @channel`
    const { container } = render(<MessageBody body={body} mentions={[jiro]} mentionsChannel={false} />)
    const root = container.querySelector('.msg-body-raw')
    expect(root?.querySelector('.mention')).toBeNull()
    expect(root?.textContent).toBe(body)
  })

  it('@channel を使ったときは、@channel に色をつける', () => {
    const body = `${privateChar} @channel`
    const { container } = render(<MessageBody body={body} mentions={[]} mentionsChannel />)
    const marks = container.querySelectorAll('.msg-body-raw .mention')
    expect(marks).toHaveLength(1)
    expect(marks[0].textContent).toBe('@channel')
  })
})

describe('MessageBody：検索の色が、メンションをまたぐ言葉にもつく（S-06。レビューで足した）', () => {
  // マークダウンの本文（rehypeSearchMarks）は、メンションの前後の文字をつないで比べる。書いたままの本文も同じにする。
  it.each([
    ['マークダウンの本文', '@jiroさん 見て'],
    ['書いたとおりの文字で出す本文', `${manyMarks} @jiroさん 見て`],
  ])('%s：「次郎さん」で探すと、メンションの中の「次郎」と後ろの「さん」がつながって囲まれる。メンションの色はそのまま', (_name, body) => {
    const { container } = render(<MessageBody body={body} mentions={[jiro]} searchWords={['次郎さん']} />)
    const marks = Array.from(container.querySelectorAll('mark.search-hit')).map((m) => m.textContent)
    expect(marks.join('')).toBe('次郎さん')
    const mention = container.querySelector('.mention')
    expect(mention?.textContent).toBe('@鈴木 次郎')
    expect(mention?.querySelector('mark')?.textContent).toBe('次郎')
    expect(container.textContent).toContain('@鈴木 次郎さん 見て')
  })
})
