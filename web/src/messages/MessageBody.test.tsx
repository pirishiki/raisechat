import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MessageBody } from './MessageBody.tsx'

// 本文を読んだ回数を数える（Q-559）。MessageBody は、覚えがない本文のときだけ react-markdown の Markdown を
// 関数として呼んで読む（覚えがあれば呼ばない）。中身は本物のまま、呼ばれた回数と本文だけを控える。
const parsed = vi.hoisted(() => ({ bodies: [] as string[] }))
vi.mock('react-markdown', async (importOriginal) => {
  const real = await importOriginal<typeof import('react-markdown')>()
  return {
    ...real,
    default: (options: Parameters<typeof real.default>[0]) => {
      parsed.bodies.push(String(options.children ?? ''))
      return real.default(options)
    },
  }
})

// このテストが使った CPU 時間（ミリ秒。Q-560）。経過時間と違い、CI が混んでほかの仕事を待たされた分は入らない。
// 数えるのはこのプロセス全体（テストは 1 ファイルずつ別のプロセスで動く。vitest の forks）。
function cpuMs(run: () => void): number {
  const before = process.cpuUsage()
  run()
  const used = process.cpuUsage(before)
  return (used.user + used.system) / 1000
}
import { bodyCacheSize } from '../lib/bodyCache.ts'
import { logoutMarkKey, resetTabGuard } from '../lib/tabGuard.ts'
import { consumeLogoutMark, forgetUserInTab } from '../lib/tabMemory.ts'

// メッセージ本文のマークダウン表示（F-15・C-10・Q-100〜Q-106）のテスト。
// 設計書（features.md の F-15 の節、requirements.md の Q-100〜Q-106、screen-design.md の見た目の決まり）だけを見て書いている。
// 作りは見ていない。

// ---- 手伝いの部品 ----

// 本文を出して、外側の div（.msg-body）を返す。
function show(body: string, className?: string) {
  const { container } = render(<MessageBody body={body} className={className} />)
  const root = container.querySelector('.msg-body') as HTMLElement | null
  if (!root) throw new Error('.msg-body が出ていない')
  return { container, root }
}

// 空白を全部取った本文の文字（「黙って消えない」の確かめに使う）。
function compact(text: string): string {
  return text.replace(/\s+/g, '')
}

// 見える文字のうち「記号でない文字」（日本語・英数字）の一覧。
function wordChars(text: string): string[] {
  return Array.from(text.matchAll(/[\p{L}\p{N}]/gu), (m) => m[0])
}

// 見える文字（読み上げだけの .visually-hidden の中は除く）。
function visible(root: Element): string {
  const clone = root.cloneNode(true) as Element
  clone.querySelectorAll('.visually-hidden').forEach((el) => el.remove())
  return clone.textContent ?? ''
}

// 見える文字を、空白もそのまま比べられる形にする（Q-107〜Q-112 の「書いた文字を消さない」の見張り用）。
// 決め方：.visually-hidden を除く／br は "\n"／番号つきの li は data-marker を頭に足す（区切りなし）／
// p・pre・div（コードの上の文字の入れ物）・箇条書きの li（中に p がないもの）は終わりに "\n"／最後の "\n" は取る。
function shown(root: Element): string {
  const clone = root.cloneNode(true) as Element
  clone.querySelectorAll('.visually-hidden').forEach((el) => el.remove())
  clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'))
  clone.querySelectorAll('ol > li[data-marker]').forEach((li) => {
    li.insertBefore(document.createTextNode(li.getAttribute('data-marker') ?? ''), li.firstChild)
  })
  clone.querySelectorAll('p, pre, div, li').forEach((el) => {
    if (el.tagName === 'LI' && el.querySelector(':scope > p')) return
    el.appendChild(document.createTextNode('\n'))
  })
  return (clone.textContent ?? '').replace(/\n+$/, '')
}

// 入れ子の深さ（指定の要素が、何段重なっているか）。
function maxDepth(root: Element, tag: string): number {
  let max = 0
  root.querySelectorAll(tag).forEach((el) => {
    let depth = 0
    let node: Element | null = el
    while (node && node !== root) {
      if (node.tagName.toLowerCase() === tag) depth++
      node = node.parentElement
    }
    if (depth > max) max = depth
  })
  return max
}

// 出てはいけない要素（C-10・Q-105）。
const forbidden = 'h1,h2,h3,h4,h5,h6,table,hr,img,script,b,iframe'

describe('メッセージ本文のマークダウン（F-15）', () => {
  // ---- 質問 1：使えるもの ----
  describe('1. 使えるもの', () => {
    it('1-0 外側は div.msg-body で、className を足せる', () => {
      const { root } = show('あ', 'extra')
      expect(root.tagName).toBe('DIV')
      expect(root).toHaveClass('msg-body')
      expect(root).toHaveClass('extra')
    })

    it('1-1 段落は p', () => {
      const { root } = show('あいう')
      expect(root.querySelector('p')?.textContent).toBe('あいう')
    })

    it('1-2 太字は strong', () => {
      const { root } = show('**太字**')
      expect(root.querySelector('strong')?.textContent).toBe('太字')
    })

    it('1-3 斜体は em', () => {
      const { root } = show('*斜体*')
      expect(root.querySelector('em')?.textContent).toBe('斜体')
    })

    it('1-4 `_` と `__` も斜体・太字になる', () => {
      const { root } = show('_斜体_ と __太字__')
      expect(root.querySelector('em')?.textContent).toBe('斜体')
      expect(root.querySelector('strong')?.textContent).toBe('太字')
    })

    it('1-5 打ち消しは del', () => {
      const { root } = show('~~消す~~')
      expect(root.querySelector('del')?.textContent).toBe('消す')
    })

    it('1-6 1 行のコードは code（pre の中ではない）', () => {
      const { root } = show('`abc`')
      const code = root.querySelector('code')
      expect(code?.textContent).toBe('abc')
      expect(root.querySelector('pre')).toBeNull()
    })

    it('1-7 複数行のコードは pre（tabindex=0・aria-label=コード）の中の code。中の改行・空白はそのまま', () => {
      const { root } = show('```\nline1\n  line2\n```')
      const pre = root.querySelector('pre')
      expect(pre).not.toBeNull()
      expect(pre).toHaveAttribute('tabindex', '0')
      expect(pre).toHaveAttribute('aria-label', 'コード')
      expect(pre?.querySelector('code')?.textContent).toContain('line1\n  line2')
    })

    it('1-8 引用は blockquote', () => {
      const { root } = show('> 引用です')
      expect(root.querySelector('blockquote')?.textContent).toContain('引用です')
    })

    it('1-9 箇条書きは ul の li（- * + のどれでも）', () => {
      for (const mark of ['-', '*', '+']) {
        const { root } = show(`${mark} あ\n${mark} い`)
        const items = root.querySelectorAll('ul > li')
        expect(items).toHaveLength(2)
        expect(items[0].textContent).toBe('あ')
        expect(items[1].textContent).toBe('い')
        document.body.innerHTML = ''
      }
    })

    it('1-10 番号つきは ol の li', () => {
      const { root } = show('1. あ\n2. い')
      expect(root.querySelectorAll('ol > li')).toHaveLength(2)
    })

    it('1-11 [文字](https://…) は a になる', () => {
      const { root } = show('[文字](https://example.com)')
      const a = root.querySelector('a')
      expect(a).not.toBeNull()
      expect(a).toHaveAttribute('href', 'https://example.com')
    })

    it('1-12 改行 1 つは br', () => {
      const { root } = show('あ\nい')
      expect(root.querySelector('br')).not.toBeNull()
    })
  })

  // ---- 質問 2：日本語の太字・斜体・打ち消し（Q-103） ----
  describe('2. 日本語の記号（Q-103）', () => {
    it('2-1 **「大事」**です は太字になる', () => {
      const { root } = show('**「大事」**です')
      expect(root.querySelector('strong')?.textContent).toBe('「大事」')
      expect(root.textContent).not.toContain('**')
    })

    it('2-2 ~~「古い」~~です は打ち消しになる', () => {
      const { root } = show('~~「古い」~~です')
      expect(root.querySelector('del')?.textContent).toBe('「古い」')
      expect(root.textContent).not.toContain('~~')
    })

    it('2-3 *「斜め」*です は斜体になる', () => {
      const { root } = show('*「斜め」*です')
      expect(root.querySelector('em')?.textContent).toBe('「斜め」')
      expect(root.textContent).not.toContain('*')
    })
  })

  // ---- 質問 3：記号のまま出るもの ----
  describe('3. 記号まじりの文', () => {
    it('3-1 ~ 1 つは打ち消しにならない', () => {
      const { root } = show('10~20 と 30~40')
      expect(root.querySelector('del')).toBeNull()
      expect(root.textContent).toBe('10~20 と 30~40')
    })

    it('3-2 5 * 3 * 2 は斜体にならない', () => {
      const { root } = show('5 * 3 * 2')
      expect(root.querySelector('em')).toBeNull()
      expect(root.textContent).toBe('5 * 3 * 2')
    })

    it('3-3 \\*あ\\* は斜体にならず、\\ も消えずに「\\*あ\\*」のまま出る（Q-109）', () => {
      const { root } = show('\\*あ\\*')
      expect(root.querySelector('em')).toBeNull()
      expect(root.textContent).toBe('\\*あ\\*')
    })
  })

  // ---- 質問 4：コードの中は記号のまま ----
  describe('4. コードの中', () => {
    it('4-1 1 行のコードの中の **太字**・<b>・URL は文字のまま', () => {
      for (const text of ['**太字**', '<b>', 'https://example.com']) {
        const { root } = show('`' + text + '`')
        const code = root.querySelector('code')
        expect(code?.textContent).toBe(text)
        expect(root.querySelector('strong, b, a')).toBeNull()
        document.body.innerHTML = ''
      }
    })

    it('4-2 複数行のコードの中の **太字**・<b>・URL は文字のまま', () => {
      const { root } = show('```\n**太字**\n<b>あ</b>\nhttps://example.com\n```')
      const code = root.querySelector('pre code')
      expect(code?.textContent).toContain('**太字**')
      expect(code?.textContent).toContain('<b>あ</b>')
      expect(code?.textContent).toContain('https://example.com')
      expect(root.querySelector('strong, b, a')).toBeNull()
    })
  })

  // ---- 質問 5：コードの閉じ忘れ ----
  describe('5. コードの閉じ忘れ', () => {
    it('5-1 ``` で始めて閉じなければ、最後までコードになる', () => {
      const { root } = show('```\nabc\n**def**\nghi')
      const code = root.querySelector('pre code')
      expect(code).not.toBeNull()
      expect(code?.textContent).toContain('abc')
      expect(code?.textContent).toContain('**def**')
      expect(code?.textContent).toContain('ghi')
      expect(root.querySelector('strong')).toBeNull()
    })
  })

  // ---- 質問 6：そのまま書いた URL（Q-102） ----
  describe('6. そのまま書いた URL（Q-102）', () => {
    it('6-1 https://example.comです は「です」がリンクの外', () => {
      const { root } = show('https://example.comです')
      const a = root.querySelector('a')
      expect(a).toHaveAttribute('href', 'https://example.com')
      expect(root.textContent).toContain('です')
      expect(a?.textContent).not.toContain('です')
    })

    it('6-2 空白で終わる', () => {
      const { root } = show('https://example.com を見て')
      expect(root.querySelector('a')).toHaveAttribute('href', 'https://example.com')
    })

    it('6-3 対のかっこは入り、外の全角かっこは入らない', () => {
      const { root } = show('（https://example.com/a_(b)）')
      expect(root.querySelector('a')).toHaveAttribute('href', 'https://example.com/a_(b)')
    })

    it('6-4 最後の . , ! は入らない', () => {
      const cases = ['https://example.com.', 'https://example.com,', '見て https://example.com!']
      for (const text of cases) {
        const { root } = show(text)
        expect(root.querySelector('a'), text).toHaveAttribute('href', 'https://example.com')
        document.body.innerHTML = ''
      }
    })

    it('6-5 最後の : ; ? 引用符と、対になっていない ) ] も入らない', () => {
      const cases = [
        'https://example.com:',
        'https://example.com;',
        'https://example.com?',
        "https://example.com'",
        'https://example.com"',
        'https://example.com)',
        'https://example.com]',
      ]
      for (const text of cases) {
        const { root } = show(text)
        expect(root.querySelector('a'), text).toHaveAttribute('href', 'https://example.com')
        document.body.innerHTML = ''
      }
    })

    it('6-6 www. とメールアドレスはリンクにならない', () => {
      for (const text of ['www.example.com', 'a@example.com']) {
        const { root } = show(text)
        expect(root.querySelector('a'), text).toBeNull()
        expect(root.textContent).toBe(text)
        document.body.innerHTML = ''
      }
    })

    it('6-7 http:// もリンクになる', () => {
      const { root } = show('http://example.com')
      expect(root.querySelector('a')).toHaveAttribute('href', 'http://example.com')
    })
  })

  // ---- 質問 7：[文字](URL) のリンク（Q-104） ----
  describe('7. リンクの属性（Q-104）', () => {
    it('7-1 href・target・rel・読み上げの注意書きを持つ', () => {
      const { root } = show('[文字](https://example.com)')
      const a = root.querySelector('a') as HTMLAnchorElement
      expect(a).toHaveAttribute('href', 'https://example.com')
      expect(a).toHaveAttribute('target', '_blank')
      expect(a).toHaveAttribute('rel', 'noopener noreferrer')
      const hidden = a.querySelector('span.visually-hidden')
      expect(hidden?.textContent).toBe('（新しいタブで開きます）')
      expect(a.textContent).toContain('文字')
    })

    it('7-2 そのまま書いた URL のリンクも同じ属性を持つ', () => {
      const { root } = show('https://example.com')
      const a = root.querySelector('a') as HTMLAnchorElement
      expect(a).toHaveAttribute('target', '_blank')
      expect(a).toHaveAttribute('rel', 'noopener noreferrer')
      expect(a.querySelector('.visually-hidden')?.textContent).toBe('（新しいタブで開きます）')
    })
  })

  // ---- 質問 8：http・https 以外 ----
  describe('8. http・https 以外のリンク', () => {
    const cases = [
      '[文字](javascript:alert(1))',
      '[文字](ftp://example.com)',
      '[文字](data:text/html,x)',
    ]
    for (const text of cases) {
      it(`8 ${text} は a にならず、書いた文字のまま見える`, () => {
        const { root } = show(text)
        expect(root.querySelector('a')).toBeNull()
        expect(root.textContent).toContain(text)
      })
    }
  })

  // ---- 質問 9：HTML・見出し・表・区切り線・画像 ----
  describe('9. 出さないもの（C-10・Q-105）', () => {
    const cases: string[] = [
      '<b>あ</b>',
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '# 見出し',
      'あ\n---',
      '| a | b |\n| - | - |\n| 1 | 2 |',
      '---',
      '&lt;b&gt;',
      '![絵](https://example.com/a.png)',
    ]
    for (const input of cases) {
      it(`9 ${JSON.stringify(input)} は書いたとおりの文字で出る`, () => {
        const { root } = show(input)
        expect(root.querySelector(forbidden)).toBeNull()
        // 空白を取った見える文字が、書いた文字と同じ（黙って消えない・増えない）。
        // URL がリンクになったときの読み上げだけの文（.visually-hidden）は除く。
        expect(compact(visible(root))).toBe(compact(input))
      })
    }

    it('9-b &lt; は 4 文字のまま見える（< に直らない）', () => {
      const { root } = show('&lt;')
      expect(root.textContent).toBe('&lt;')
    })

    it('9-c 画像の URL にはリンクもできない（読み込まない・開けない）', () => {
      const { root } = show('![絵](https://example.com/a.png)')
      expect(root.querySelector('img')).toBeNull()
    })
  })

  // ---- 質問 10：空白 4 つ ----
  describe('10. 空白 4 つで下げた行', () => {
    it('10-1 pre/code にならず、ふつうの文として出る', () => {
      const { root } = show('    下げた行')
      expect(root.querySelector('pre')).toBeNull()
      expect(root.querySelector('code')).toBeNull()
      expect(root.textContent).toContain('下げた行')
    })

    it('10-2 文のあとに続けて空白 4 つで下げても、コードにならない', () => {
      const { root } = show('あ\n\n    い')
      expect(root.querySelector('pre, code')).toBeNull()
      expect(root.textContent).toContain('い')
    })
  })

  // ---- 質問 11：改行・空行（Q-101） ----
  describe('11. 改行・空行（Q-101）', () => {
    it('11-1 改行 1 つは br になる', () => {
      const { root } = show('あ\nい')
      expect(root.querySelectorAll('br')).toHaveLength(1)
    })

    it('11-1c 番号つきの番号は、書いたとおりに出す（Q-107。数え直さない）', () => {
      // 2026-12-11 に本物の画面で見つけた：「1. 2. （空行）2026.」の 2026 が 3 と出た。
      const cases: [string, number[]][] = [
        ['1. 一つ目\n2. 二つ目\n\n2026. 年末', [1, 2, 2026]],
        ['1. あ\n1. い\n1. う', [1, 1, 1]],
        ['3. あ\n5. い\n9. う', [3, 5, 9]],
        ['1) あ\n7) い', [1, 7]],
      ]
      for (const [body, numbers] of cases) {
        const { root } = show(body)
        const items = [...root.querySelectorAll('ol > li')] as HTMLLIElement[]
        expect(items.map((li) => li.value)).toEqual(numbers)
        document.body.innerHTML = ''
      }
    })

    it('11-1b改行 1 つは空行にならない（br のあとに改行の文字が残らない。本文は空白を書いたとおりに出すので、残ると 2 行あく）', () => {
      // 2026-12-11 に本物の画面で見つけた：br のあとに「\n」の文字が入り、改行 1 つが空行に見えた。
      const { root } = show('あ\nい\n[う](https://example.com)\nえ')
      for (const br of root.querySelectorAll('br')) {
        const next = br.nextSibling
        if (next !== null && next.nodeType === Node.TEXT_NODE) {
          expect(next.textContent?.startsWith('\n')).toBe(false)
        }
      }
      expect(root.textContent).not.toContain('\n')
    })

    it('11-2 空行 1 つと空行 3 つで、出る HTML が違う', () => {
      const one = show('あ\n\nい').container.innerHTML
      document.body.innerHTML = ''
      const three = show('あ\n\n\n\nい').container.innerHTML
      // 印の形は決まっていないので、違うことだけ確かめる。
      expect(three).not.toBe(one)
    })

    it('11-3 空行 2 つでも 1 つとは違い、3 つとも違う', () => {
      const one = show('あ\n\nい').container.innerHTML
      document.body.innerHTML = ''
      const two = show('あ\n\n\nい').container.innerHTML
      document.body.innerHTML = ''
      const three = show('あ\n\n\n\nい').container.innerHTML
      expect(two).not.toBe(one)
      expect(two).not.toBe(three)
    })

    it('11-4 空行をあけても、前後の文字は残る', () => {
      const { root } = show('あ\n\n\n\nい')
      expect(root.textContent).toContain('あ')
      expect(root.textContent).toContain('い')
    })
  })

  // ---- 質問 12：番号・入れ子 ----
  describe('12. 番号つき・入れ子の箇条書き', () => {
    it('12-1 3. あ / 4. い は 3・4 から数える（Q-107。書いたとおり）', () => {
      const { root } = show('3. あ\n4. い')
      const ol = root.querySelector('ol')
      const items = [...(ol?.querySelectorAll(':scope > li') ?? [])] as HTMLLIElement[]
      expect(items.map((li) => li.getAttribute('data-marker'))).toEqual(['3.', '4.'])
    })

    it('12-2 - あ / 空白 2 つ - い は入れ子の ul', () => {
      const { root } = show('- あ\n  - い')
      expect(root.querySelector('ul ul li')?.textContent).toBe('い')
    })
  })

  // ---- 質問 13：深い入れ子・長い文（Q-106） ----
  describe('13. 深い入れ子・長い文（Q-106）', () => {
    // 例外を投げず、CPU 時間で 3 秒以内に終わり（Q-560）、入れ子が 10 段をこえない。
    function heavy(body: string) {
      let result: ReturnType<typeof show> | undefined
      const used = cpuMs(() => {
        result = show(body)
      })
      expect(used, `CPU 時間 ${used}ms`).toBeLessThan(3000)
      return result!
    }

    it('13-1 > を 4,000 個並べた行', () => {
      const { root } = heavy('>'.repeat(4000))
      expect(maxDepth(root, 'blockquote')).toBeLessThanOrEqual(10)
      // 11 段目以降は文字で出る（> がどこかに残る）。
      expect(root.textContent).toContain('>')
    })

    it('13-2 > の後ろに文字があっても、10 段をこえず、文字が残る', () => {
      const { root } = heavy('>'.repeat(1000) + '底')
      expect(maxDepth(root, 'blockquote')).toBeLessThanOrEqual(10)
      expect(root.textContent).toContain('底')
    })

    it('13-3 "- " を 2 文字ずつ下げて 1,000 段', () => {
      // 4,000 文字（F-11）以内で作れる、いちばん深い入れ子。
      const lines: string[] = []
      let total = 0
      for (let i = 0; ; i++) {
        const line = ' '.repeat(i * 2) + '- x' + i
        if (total + line.length + 1 > 4000) break
        lines.push(line)
        total += line.length + 1
      }
      const body = lines.join('\n')
      expect(body.length).toBeLessThanOrEqual(4000)
      expect(lines.length).toBeGreaterThan(40)
      const { root } = heavy(body)
      expect(maxDepth(root, 'ul')).toBeLessThanOrEqual(10)
      // 深い所の文字も、黙って消えない。
      expect(root.textContent).toContain('x0')
      expect(root.textContent).toContain('x' + (lines.length - 1))
    })

    it('13-4 [ を 2,000 個', () => {
      const { root } = heavy('['.repeat(2000))
      expect(root.textContent).toContain('[')
    })

    it('13-5 * を 4,000 個', () => {
      const { root } = heavy('*'.repeat(4000))
      expect(root.textContent).toContain('*')
    })

    it('13-6 4,000 文字いっぱいの入れ子でも、例外を投げない', () => {
      expect(() => show('> '.repeat(2000))).not.toThrow()
      expect(() => show('- '.repeat(2000))).not.toThrow()
      expect(() => show('1. '.repeat(1300))).not.toThrow()
    })
  })

  // ---- 質問 14：空の本文 ----
  describe('14. 空の本文', () => {
    for (const [name, body] of [
      ['空文字', ''],
      ['空白だけ', '   '],
      ['改行だけ', '\n\n\n'],
    ] as const) {
      it(`14 ${name}でも例外を投げない`, () => {
        expect(() => show(body)).not.toThrow()
      })
    }
  })

  // ---- 質問 15：書いた文字が黙って消えない ----
  describe('15. 書いた文字が黙って消えない', () => {
    const inputs = [
      // 8 の全部
      '[文字](javascript:alert(1))',
      '[文字](ftp://example.com)',
      '[文字](data:text/html,x)',
      // 9 の全部
      '<b>あ</b>',
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '# 見出し',
      'あ\n---',
      '| a | b |\n| - | - |\n| 1 | 2 |',
      '---',
      '&lt;b&gt;',
      '![絵](https://example.com/a.png)',
      // ほか
      'a_b_c',
    ]
    for (const input of inputs) {
      it(`15 ${JSON.stringify(input)} の文字が全部残る`, () => {
        const { root } = show(input)
        const seen = compact(visible(root))
        for (const ch of wordChars(input)) {
          expect(seen, `「${ch}」が消えた`).toContain(ch)
        }
        // 文字の数も減らない（同じ文字が複数あっても 1 つ残ればよい、ではなく数えて比べる）。
        expect(wordChars(seen).length).toBeGreaterThanOrEqual(wordChars(input).length)
      })
    }

    // 番号つきの箇条書きになるものは、番号が ol の start（画面では番号の印）で出て、textContent には入らない。
    // 番号と記号は、書いたとおり li の data-marker に持つ（Q-107）。
    it('15 "2026. 年末" は番号つきで、番号の印が 2026. で、残りの文字が残る', () => {
      const { root } = show('2026. 年末')
      expect(root.querySelector('ol > li')).toHaveAttribute('data-marker', '2026.')
      expect(compact(visible(root))).toContain('年末')
    })

    it('15 "1) あ" は番号つきで、番号の印が「1)」（Q-107）で、残りの文字が残る', () => {
      const { root } = show('1) あ')
      expect(root.querySelector('ol > li')).toHaveAttribute('data-marker', '1)')
      expect(compact(visible(root))).toContain('あ')
    })
  })

  describe('16. 番号の幅・やり直し', () => {
    it('16-1 "2026. 年末" の ol は、"1. あ" の ol より左の余白（padding-left）が広い', () => {
      const wide = show('2026. 年末').root.querySelector('ol') as HTMLElement
      const widePad = parseFloat(wide.style.paddingLeft)
      document.body.innerHTML = ''
      const narrow = show('1. あ').root.querySelector('ol') as HTMLElement
      const narrowPad = parseFloat(narrow.style.paddingLeft)
      expect(Number.isNaN(widePad)).toBe(false)
      expect(Number.isNaN(narrowPad)).toBe(false)
      expect(widePad).toBeGreaterThan(narrowPad)
    })

    it('16-2 同じ body で rerender しても、例外を投げず、同じ HTML が出る', () => {
      const body = '**太字** と https://example.com\n\n- あ\n- い\n\n```\ncode\n```'
      const { container, rerender } = render(<MessageBody body={body} />)
      const first = container.innerHTML
      expect(() => rerender(<MessageBody body={body} />)).not.toThrow()
      expect(container.innerHTML).toBe(first)
    })
  })

  // ---- A. 見える文字と書いた文字を比べる大きな表（Q-107〜Q-112） ----
  // 期待は設計書から手で書いた。「見える文字」の決め方は shown() を見る。
  describe('A. 見える文字の表（書いた文字を消さない）', () => {
    const table: Array<[string, string]> = [
      // Q-109：\ は消さない
      ['\\\\server\\share', '\\\\server\\share'],
      ['C:\\Users\\_x', 'C:\\Users\\_x'],
      ['あ\\', 'あ\\'],
      ['\\*あ\\*', '\\*あ\\*'],
      // Q-108：コードの囲み
      ['```js\nx\n```', 'js\nx'],
      ['```ここに貼ります\nx\n```', 'ここに貼ります\nx'],
      ['~~~\nx\n~~~', 'x'],
      ['```\nx\n```', 'x'],
      ['```\n**太字**\n```', '**太字**'],
      // Q-110：説明文つきのリンクは、書いたとおり
      ['[a](https://x "説明")', '[a](https://x "説明")'],
      ['[b](https://y (t))', '[b](https://y (t))'],
      // Q-111：行の頭の空白・1 行のコードの中の改行
      ['    下げた行', '    下げた行'],
      ['あ\n    い', 'あ\n    い'],
      ['> a\n>    b', 'a\n   b'],
      ['- x\n     y', 'x\n   y'],
      ['`a\nb`', 'a\nb'],
      // Q-112・Q-102：URL の中の記号
      ['https://a.com/*a*b', 'https://a.com/*a*b'],
      ['https://a.com/a~~b~~c', 'https://a.com/a~~b~~c'],
      ['**https://a.com**', 'https://a.com'],
      // C-10：区切り線・見出しなど
      ['- - -', '- - -'],
      ['* * *', '* * *'],
      ['-', '-'],
      ['あ\n---', 'あ\n---'],
      ['---', '---'],
      ['# 見出し', '# 見出し'],
      ['| a | b |', '| a | b |'],
      ['<b>あ</b>', '<b>あ</b>'],
      ['<script>alert(1)</script>', '<script>alert(1)</script>'],
      ['&lt;', '&lt;'],
      ['&lt;b&gt;', '&lt;b&gt;'],
      // Q-107：番号と記号は書いたとおり（番号は data-marker を頭に足して比べる）
      ['1. a\n1. b\n1. c', '1.a\n1.b\n1.c'],
      ['2. 二\n10. 十', '2.二\n10.十'],
      ['1) あ', '1)あ'],
      ['2026. 年末', '2026.年末'],
      // Q-106：11 段目からの > は 1 つずつ文字として見え、二重に出ない
      ['>>>>>>>>>>>a\n>>>>>>>>>>>b', '>a\n>b'],
      ['> [a\n> b](javascript:x)', '[a\nb](javascript:x)'],
      ['> ![a\n> b](https://x/a.png)', '![a\nb](https://x/a.png)'],
      // 記号まじりの文
      ['5 * 3 * 2', '5 * 3 * 2'],
      ['10~20', '10~20'],
      ['10~20 と 30~40', '10~20 と 30~40'],
      ['a_b_c', 'a_b_c'],
      ['*a', '*a'],
      ['**a', '**a'],
      // 効くときは、効いた記号だけが消える
      ['**太字**', '太字'],
      ['*斜体*', '斜体'],
      ['~~消す~~', '消す'],
      ['`c`', 'c'],
      ['**「大事」**です', '「大事」です'],
      ['> 引用', '引用'],
      ['+ x', 'x'],
      ['[文字](https://example.com)', '文字'],
      ['https://example.comです', 'https://example.comです'],
      ['![絵](https://example.com/a.png)', '![絵](https://example.com/a.png)'],
      ['[文字](javascript:alert(1))', '[文字](javascript:alert(1))'],
      ['www.example.com', 'www.example.com'],
      ['a@example.com', 'a@example.com'],
      ['あ\nい', 'あ\nい'],
    ]
    expect(table.length).toBeGreaterThanOrEqual(40)

    for (const [input, expected] of table) {
      it(`A ${JSON.stringify(input)} → ${JSON.stringify(expected)}`, () => {
        const { root } = show(input)
        expect(shown(root)).toBe(expected)
      })
    }
  })

  // ---- B. 空行（Q-101）：印は、外側のかたまりに付く ----
  describe('B. 空行は、そのかたまりの外側に印がある（Q-101）', () => {
    const kinds: Array<[string, string]> = [
      ['段落', 'い'],
      ['引用', '> い'],
      ['箇条書き', '- い'],
      ['番号つき', '1. い'],
      ['コード', '```\nx\n```'],
      ['ラベルつきのコード', '```js\nx\n```'],
    ]
    for (const [name, block] of kinds) {
      it(`B ${name} の前に空行 3 つ：外側のかたまりの印が、空行 1 つのときと違う`, () => {
        const one = show('あ\n\n' + block).root
        const oneBlock = one.lastElementChild as HTMLElement
        const oneShallow = oneBlock.cloneNode(false) as HTMLElement
        const oneCode = oneBlock.querySelector('code')?.cloneNode(false) as HTMLElement | undefined
        document.body.innerHTML = ''
        const three = show('あ\n\n\n\n' + block).root
        const threeBlock = three.lastElementChild as HTMLElement
        const threeShallow = threeBlock.cloneNode(false) as HTMLElement
        const threeCode = threeBlock.querySelector('code')?.cloneNode(false) as HTMLElement | undefined
        // 外側のかたまり自身（子は含めない）の HTML が違う。
        expect(threeShallow.outerHTML).not.toBe(oneShallow.outerHTML)
        // 印が中の code に付いていない（付くと空行があかない）。
        if (oneCode && threeCode) expect(threeCode.outerHTML).toBe(oneCode.outerHTML)
      })
    }
  })

  // ---- C. コード（Q-108・画面設計書） ----
  describe('C. コードの枠', () => {
    it('C-1 ```js の js は、枠（pre）の外に見える文字として出る', () => {
      const { root } = show('```js\nx\n```')
      const pre = root.querySelector('pre') as HTMLElement
      expect(pre.textContent).not.toContain('js')
      expect(visible(root)).toContain('js')
    })

    it('C-2 読み上げの名前は「コード（js）」', () => {
      const { root } = show('```js\nx\n```')
      expect(root.querySelector('pre')).toHaveAttribute('aria-label', 'コード（js）')
    })

    it('C-3 ``` ここに貼ります の文字も、枠の外に出て、名前に入る', () => {
      const { root } = show('```ここに貼ります\nx\n```')
      const pre = root.querySelector('pre') as HTMLElement
      expect(pre.textContent).not.toContain('ここに貼ります')
      expect(visible(root)).toContain('ここに貼ります')
      expect(pre.getAttribute('aria-label')).toBe('コード（ここに貼ります）')
    })

    it('C-4 文字のない囲みは、名前が「コード」', () => {
      const { root } = show('```\nx\n```')
      expect(root.querySelector('pre')).toHaveAttribute('aria-label', 'コード')
    })

    it('C-5 中身が空の枠は、tabindex を持たない（Tab で止めない）', () => {
      const { root } = show('```\n```')
      const pre = root.querySelector('pre')
      if (pre) expect(pre).not.toHaveAttribute('tabindex')
    })

    it('C-6 中身のある枠は、tabindex=0', () => {
      const { root } = show('```\nx\n```')
      expect(root.querySelector('pre')).toHaveAttribute('tabindex', '0')
    })
  })

  // ---- D. 番号つき（Q-107） ----
  describe('D. 番号つき', () => {
    it('D-1 1. a / 1. b の番号の印は 1・1', () => {
      const { root } = show('1. a\n1. b')
      const marks = [...root.querySelectorAll('ol > li')].map((li) => li.getAttribute('data-marker'))
      expect(marks).toEqual(['1.', '1.'])
    })

    it('D-2 「1. 2. （空行）2026.」は 1・2・2026、「1)」は「1)」', () => {
      const a = show('1. a\n2. b\n\n2026. c').root
      expect([...a.querySelectorAll('ol > li')].map((li) => li.getAttribute('data-marker'))).toEqual(['1.', '2.', '2026.'])
      document.body.innerHTML = ''
      const b = show('1) a').root
      expect(b.querySelector('ol > li')).toHaveAttribute('data-marker', '1)')
    })

    it('D-3 2026. の余白は 1. より広い', () => {
      const wide = show('2026. 年末').root.querySelector('ol') as HTMLElement
      const widePad = parseFloat(wide.style.paddingLeft)
      document.body.innerHTML = ''
      const narrow = show('1. あ').root.querySelector('ol') as HTMLElement
      expect(widePad).toBeGreaterThan(parseFloat(narrow.style.paddingLeft))
    })
  })

  // ---- E. 重い本文（Q-106） ----
  describe('E. 重い本文（Q-106）', () => {
    it('E-1 強調の記号が 500 個ある本文は、em・strong ができず、書いたとおりに見える', () => {
      const body = '*a* '.repeat(250) // 記号 500 個（1,000 文字）
      const { root } = show(body)
      expect(root.querySelector('em, strong')).toBeNull()
      expect(root.textContent?.trimEnd()).toBe(body.trimEnd())
    })

    it('E-2 強調の記号が 499 個以下なら、強調ができる', () => {
      const body = '*a* '.repeat(249) + '*b'
      const { root } = show(body)
      expect(root.querySelector('em')).not.toBeNull()
    })

    it('E-3 私用の文字 U+E000 が入った本文は、書いたとおりの文字で出る', () => {
      const body = '\uE000 **x** あ'
      const { root } = show(body)
      expect(root.querySelector('strong')).toBeNull()
      expect(root.textContent).toBe(body)
    })

    it('E-4 4,000 文字以内の重い本文を 50 件並べても、CPU 時間で合計 5 秒以内（Q-560）', () => {
      const heavies = ['- '.repeat(2000), 'a_*'.repeat(1333), '> - '.repeat(1000), '1. '.repeat(1300)]
      const bodies = Array.from({ length: 50 }, (_, i) => heavies[i % 4] + (i % 4 === 1 ? '' : ''))
      for (const b of bodies) expect(b.length).toBeLessThanOrEqual(4000)
      const used = cpuMs(() => {
        render(
          <ul>
            {bodies.map((b, i) => (
              <li key={i}>
                <MessageBody body={b} />
              </li>
            ))}
          </ul>,
        )
      })
      expect(used, `CPU 時間 ${used}ms`).toBeLessThan(5000)
    })

    it('E-5 同じ本文の 2 回目は、読み直さない（覚えた結果を使う。Q-106・Q-559）', () => {
      // 前のテストの覚えに当たらないよう、このテストだけの本文にする。
      const body = '> - '.repeat(900) + '一意' + Math.random()
      parsed.bodies.length = 0
      const first = show(body)
      // 1 回目は読む（読まずに文字のまま出す形だと、2 回目の確かめが意味を持たないので、ここで止める）。
      const firstReads = parsed.bodies.length
      expect(firstReads, '1 回目に本文を読んでいない').toBeGreaterThan(0)
      first.container.remove()
      const second = show(body)
      expect(parsed.bodies.length, '2 回目に本文を読み直した').toBe(firstReads)
      // 覚えた結果でも、見える中身は 1 回目と同じ。
      expect(second.root.innerHTML).toBe(first.root.innerHTML)
    })
  })

  // 2026-12-11 の差分の再レビューで見つけたもの。
  describe('R. 再レビューで見つけたもの', () => {
    it('R-1 [文字](URL) の URL の中の \\ は、リンク先に入れない（Q-109 は見える文字の決まり。リンク先が別の URL にならないように）', () => {
      for (const [body, href] of [
        ['[a](https://x.com/a\\_b)', 'https://x.com/a_b'],
        ['[a](https://x.com/a\\*b)', 'https://x.com/a*b'],
      ] as const) {
        const { root } = show(body)
        expect(root.querySelector('a')?.getAttribute('href')).toBe(href)
        document.body.innerHTML = ''
      }
    })

    it('R-3 ログアウトしたら、本文を読んだ結果の覚えを全部消す（自分のログアウト・ほかのタブのログアウトの知らせ）', () => {
      show('**ログアウト前の本文**')
      expect(bodyCacheSize()).toBeGreaterThan(0)
      forgetUserInTab(1)
      expect(bodyCacheSize()).toBe(0)

      show('**ほかのタブのログアウトの前の本文**')
      expect(bodyCacheSize()).toBeGreaterThan(0)
      window.localStorage.setItem(logoutMarkKey(1), '1')
      consumeLogoutMark(1)
      expect(bodyCacheSize()).toBe(0)
      window.localStorage.clear()
      resetTabGuard()
    })

    it('R-6 リンクの文字の中の \\ は消さない（リンク先にだけ入れない。Q-109）', () => {
      for (const [body, text, href] of [
        ['[a\\*b](https://x.com)', 'a\\*b', 'https://x.com'],
        ['[a\\_b](https://x.com/a\\_b)', 'a\\_b', 'https://x.com/a_b'],
        ['[**a\\*b**](https://x.com)', 'a\\*b', 'https://x.com'],
      ] as const) {
        const { root } = show(body)
        const link = root.querySelector('a')!
        expect(shown(link)).toBe(text)
        expect(link.getAttribute('href')).toBe(href)
        document.body.innerHTML = ''
      }
    })

    it('R-7 覚えを消すのは、ログアウトの回数が増えたときだけ（タブに戻るたびの確かめでは消さない）', () => {
      window.localStorage.setItem(logoutMarkKey(2), '1')
      consumeLogoutMark(2)
      show('**回数が同じなら残る本文**')
      expect(bodyCacheSize()).toBeGreaterThan(0)
      consumeLogoutMark(2)
      expect(bodyCacheSize()).toBeGreaterThan(0)
      window.localStorage.setItem(logoutMarkKey(2), '2')
      consumeLogoutMark(2)
      expect(bodyCacheSize()).toBe(0)
      window.localStorage.clear()
      resetTabGuard()
    })

    it('R-8 複数行を書いたとおりに戻すとき、最後の行の、戻した所より後ろの文字が二重に出ない', () => {
      const { root } = show('> [a\n> b](javascript:x) のあと')
      expect(shown(root)).toBe('[a\nb](javascript:x) のあと')
    })

    it('R-4 リンクの文字の中の太字の URL は、太字が効く（URL は「](」の手前まで。Q-112）', () => {
      const { root } = show('[**https://a.com/x**](https://b.com)')
      const link = root.querySelector('a')!
      expect(link.getAttribute('href')).toBe('https://b.com')
      expect(link.querySelector('strong')?.textContent).toBe('https://a.com/x')
      expect(shown(root)).not.toContain('**')
    })

    it.each([
      ['>'.repeat(11) + ' *a*', '>' + ' *a*'],
      ['>'.repeat(11) + ' `x` [b](https://x.com)', '> `x` [b](https://x.com)'],
      ['>'.repeat(11) + ' ```\n' + '>'.repeat(11) + ' x\n' + '>'.repeat(11) + ' ```', '> ```\n> x\n> ```'],
    ])('R-5 11 個目の記号のあとは、その行の残りも書いたとおりの文字（Q-106）：%j', (body, expected) => {
      const { root } = show(body)
      expect(root.querySelector('em, code, pre')).toBeNull()
      expect(shown(root)).toBe(expected)
    })

    it.each([
      ['  - a\n    b', 'a\nb'],
      ['   - a\n     b', 'a\nb'],
      ['>  - a\n>    b', 'a\nb'],
      ['1.\n   a', 'a'],
      ['- a\n    b', 'a\n  b'],
      ['10. a\n    b', 'a\nb'],
      // タブは 4 の倍数の列まで進む。中身の始まり（2 列目）より右の余り 2 列は、空白として出す。
      ['- a\n\tb', 'a\n  b'],
      ['> - a\n>   b', 'a\nb'],
      ['1) a\n   b', 'a\nb'],
    ])('R-2 箇条書きの続きの行は、項目の中身の始まりより右の空白だけを出す：%j → %j', (body, expected) => {
      const { root } = show(body)
      const li = root.querySelector('li')!
      expect(shown(li).replace(/\n$/, '')).toBe(expected)
    })

    it.each([
      ['-   a\n    b', 'a\nb'],
      ['1.  a\n    b', 'a\nb'],
      ['- a', 'a'],
      // タブは 4 の倍数の列まで進む。記号のあとが 3 列ぶん＝区切り。
      ['-\ta', 'a'],
      // 記号のあとの空白が 5 つ以上なら、区切りは 1 つだけ。残りの 4 つは書いたとおり見せる。
      ['-     a', '    a'],
    ])('R-9 箇条書きの記号の行も、記号のあとの区切りの空白（1〜4 つ）は出さない：%j → %j', (body, expected) => {
      const { root } = show(body)
      const li = root.querySelector('li')!
      expect(shown(li).replace(/\n$/, '')).toBe(expected)
    })

    it('R-10 生の文字に戻した深い行の中の URL も、「](」の手前で切る（Q-112）', () => {
      const { root } = show('>'.repeat(11) + ' https://a.com](x)')
      const link = root.querySelector('a')!
      expect(link.getAttribute('href')).toBe('https://a.com')
      expect(shown(root)).toBe('> https://a.com](x)')
    })
  })
})
