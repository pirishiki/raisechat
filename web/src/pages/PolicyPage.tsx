import { Fragment, useEffect, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import { Link, Outlet, useLocation, useNavigate, useNavigationType, useResolvedPath } from 'react-router'
import privacyText from '../../../docs/privacy-policy.md?raw'
import termsText from '../../../docs/terms.md?raw'
import { isPlainLeftClick, isRepeatedClick, useOncePerPlace } from '../lib/useOncePerPlace.ts'
import { pauseTabWatch } from '../notify/tabWatch.ts'
import { parsePolicyDoc, type PolicyBlock, type PolicyInline, type PolicyPage as PageName } from '../policy/policyDoc.ts'
import { BASE_TITLE } from '../unread/context.ts'

// プライバシーポリシー（S-09）・利用規約（S-10）のページ（機能定義書 A-20・Q-289）。
// 本文は docs の 2 つのファイルを、画面のファイルの中に取りこんで出す（サーバーには聞かない。
// ログインの確かめの途中・サーバーに届かないときも、すぐ本文を出す）。
// ログインの確かめを見ないので、ログインしている人もしていない人も、このページから移されない。

const PAGES: Record<PageName, { title: string; other: PageName; otherLabel: string; text: string }> = {
  privacy: { title: 'プライバシーポリシー', other: 'terms', otherLabel: '利用規約', text: privacyText },
  terms: { title: '利用規約', other: 'privacy', otherLabel: 'プライバシーポリシー', text: termsText },
}

// 本文は、どのページでも変わらないので、読み取りは 1 回だけ（ページを開くたびに読み直さない）。
const parsed = {
  privacy: parsePolicyDoc(privacyText),
  terms: parsePolicyDoc(termsText),
}

// URL の # のあとを、見出しの文に戻す（日本語は %E3… の形で入っている）。読めない形なら、ない印として扱う。
function hashToId(hash: string): string | null {
  if (hash === '' || hash === '#') {
    return null
  }
  try {
    return decodeURIComponent(hash.slice(1))
  } catch {
    return null
  }
}

// 場所（location.key）ごとの、最後に見ていたスクロールの位置（Q-372）。「戻る」「進む」で、その場所の位置に戻す。
// ブラウザに置かず（画面の中の覚えだけ）、読み込み直したら忘れる（読み込み直しは、ブラウザが覚えた位置に任せる）。
const scrollMemory = new Map<string, number>()
// ページのリンク（MoveLink）で移るときに立てる印。移った先で、フォーカスがどこにもなければページの名前の見出しへ移す
// （もう片方のページへ移ると、ページが作り直され、押したリンクが消えてフォーカスが行き場をなくすため。U-06）。
// URL を開いた・ない印のときは立てない（フォーカスを置かない決まり）。
let rescueFocusAfterMove = false
// このタブで、アプリを読み込んでから最初に出したページか（読み込み直し・ブラウザの「戻る」でアプリの外から来たときの見分け）。
let firstPageOfDocument = true

// このタブを開いた（読み込んだ）のが、読み込み直しか、ブラウザの「戻る」「進む」か。
function documentRestored(): boolean {
  const entry = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined
  return entry?.type === 'reload' || entry?.type === 'back_forward'
}

// 道が同じか（大文字小文字・末尾の / は見ない。行き先の表と同じ決まり。Q-355）。
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

// 2 つのページを包む枠。このページを出している間は「見られている」を送らない（Q-352）。離れたら、また送る。
// 枠で持つのは、2 つのページの間を移るときに、一瞬だけ「見られている」を送らないため
// （ページの部品で持つと、前のページの片づけで送り直してから、次のページで止めることになる）。
export function PolicyLayout() {
  useEffect(() => pauseTabWatch(), [])
  return <Outlet />
}

export function PolicyPage({ page }: { page: PageName }) {
  const info = PAGES[page]
  const doc = parsed[page]
  const location = useLocation()
  const mainRef = useRef<HTMLElement>(null)

  // タブの題（Q-356）。離れたら元の題に戻す（ログインしたあとの画面は、そのあと未読の数を付けた題にする）。
  useEffect(() => {
    document.title = `${info.title} - ${BASE_TITLE}`
    return () => {
      document.title = BASE_TITLE
    }
  }, [info.title])

  const navigationType = useNavigationType()

  // 今の場所のスクロールの位置を覚えておく（「戻る」「進む」で戻すため。Q-372）。
  useEffect(() => {
    const key = location.key
    const onScroll = () => scrollMemory.set(key, window.scrollY)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [location.key])

  // 開いたとき・# が変わったときの位置とフォーカス。描いた直後（useLayoutEffect）に動かし、一瞬ずれた位置を見せない。
  //   ・リンク・目次・URL で開いた：印の見出しへ移り、フォーカスもその見出しへ。印がない・ない印なら、ページの頭から
  //     （前のページのスクロールの位置を持ちこまない）。
  //   ・ブラウザの「戻る」「進む」：その場所で最後に見ていた位置に戻す。覚えがなく、タブを読み込み直した・
  //     アプリの外から戻ってきたときは、ブラウザが覚えた位置に任せる（Q-372）。
  // このページのリンクで移ってきて、フォーカスがどこにもない（押したリンクが、ページの作り直しで消えた）ときは、
  // ページの名前の見出しへ移す（U-06）。
  useLayoutEffect(() => {
    const first = firstPageOfDocument
    firstPageOfDocument = false
    const rescue = rescueFocusAfterMove
    rescueFocusAfterMove = false
    const focusIfLost = () => {
      if (!rescue) {
        return
      }
      const active = document.activeElement
      if (active === null || active === document.body) {
        mainRef.current?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true })
      }
    }
    if (navigationType === 'POP') {
      const saved = scrollMemory.get(location.key)
      if (saved !== undefined) {
        window.scrollTo?.(0, saved)
        focusIfLost()
        return
      }
      // 覚えがない：タブを読み込み直した直後のページ・読み込み直す前の場所へ「戻る」「進む」で来たとき。
      // ブラウザが履歴ごとに覚えた位置に任せる（ページの頭へ飛ばさない）。
      // ただし、新しいタブで開いた最初のページ（読み込み直しでも「戻る」でもない）は、ふつうに開いたときと同じ。
      if (!first || documentRestored()) {
        return
      }
    }
    const id = hashToId(location.hash)
    const target = id === null ? null : document.getElementById(id)
    if (target !== null && mainRef.current?.contains(target)) {
      target.scrollIntoView?.({ block: 'start' })
      target.focus({ preventScroll: true })
      return
    }
    window.scrollTo?.(0, 0)
    focusIfLost()
  }, [location.key, location.hash, page, navigationType])

  const [title, date, ...rest] = doc.blocks
  const toc = doc.blocks.filter((block): block is Extract<PolicyBlock, { kind: 'heading' }> => block.kind === 'heading' && block.level === 2)

  return (
    <main className="policy-page" data-page={page} ref={mainRef}>
      <p className="policy-exits">
        <MoveLink to="/">最初の画面へ</MoveLink>
        <MoveLink to={`/${info.other}`}>{info.otherLabel}</MoveLink>
      </p>
      {title !== undefined && <Block block={title} page={page} />}
      {date !== undefined && <Block block={date} page={page} />}
      <nav aria-label="目次" className="policy-toc">
        <ul>
          {toc.map((heading) => (
            <li key={heading.id}>
              <MoveLink to={`#${heading.id}`}>
                <Inlines inlines={heading.inlines} page={page} />
              </MoveLink>
            </li>
          ))}
        </ul>
      </nav>
      {rest.map((block, index) => (
        <Block key={index} block={block} page={page} />
      ))}
    </main>
  )
}

// 移るリンク（出口・もう片方のページ・目次・本文の中の見出しへのリンク）。
// 続けて 2 回押しても、移るのは 1 回だけ（U-01・useOncePerPlace）。Ctrl・中ボタンなどで新しいタブに開くときは、
// ブラウザに任せ、このタブは動かず、2 回押しにも数えない。
function MoveLink({ to, children }: { to: string; children: ReactNode }) {
  const navigate = useNavigate()
  const once = useOncePerPlace()
  const location = useLocation()
  const target = useResolvedPath(to)
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) {
      return
    }
    event.preventDefault()
    // 目次は移ったあとも同じ所にあり、もう片方のページへのリンクは、移った先の同じ所に「戻る」向きのリンクがある。
    // ダブルクリックの 2 回目は、移った先での 1 回目に見えるので、ここで捨てる（claim() は移る前の 2 回目を止める）。
    if (isRepeatedClick(event) || !once.claim()) {
      return
    }
    // 今いる場所と同じ所（同じ見出しの目次をもう一度押した、など）は、履歴に積まずに置き換える
    // （積むと、「戻る」を押しても同じ場所のままで、何も起きないように見える）。
    const here = samePath(location.pathname, target.pathname) && hashToId(location.hash) === hashToId(target.hash)
    // 印は、ポリシー・規約のページへ移るときだけ立てる（ほかの画面へ移ると、このページが印を下ろす機会がないため）。
    rescueFocusAfterMove = samePath(target.pathname, '/privacy') || samePath(target.pathname, '/terms')
    void navigate(to, { replace: here })
  }
  return (
    <Link to={to} onClick={onClick}>
      {children}
    </Link>
  )
}

function Block({ block, page }: { block: PolicyBlock; page: PageName }) {
  switch (block.kind) {
    case 'heading': {
      const Tag = block.level === 1 ? 'h1' : block.level === 2 ? 'h2' : 'h3'
      // 目次やリンクから移ったとき、フォーカスを受け取れるようにする（tabIndex -1。Tab の順には入らない）。
      return (
        <Tag id={block.id} tabIndex={-1}>
          <Inlines inlines={block.inlines} page={page} />
        </Tag>
      )
    }
    case 'paragraph':
      return (
        <p>
          <Inlines inlines={block.inlines} page={page} />
        </p>
      )
    case 'list': {
      const items = block.items.map((item, index) => (
        <li key={index}>
          <Inlines inlines={item} page={page} />
        </li>
      ))
      return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>
    }
    case 'table':
      // 入りきらないときは、表だけを横に動かす（ページ全体を横に広げない）。キーボードでも動かせるよう、
      // 動かす枠にフォーカスが入るようにし、読み上げの名前を付ける。
      return (
        <div className="policy-table" tabIndex={0} role="region" aria-label="表">
          <table>
            <thead>
              <tr>
                {block.header.map((cell, index) => (
                  <th key={index} scope="col">
                    <Inlines inlines={cell} page={page} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td key={index}>
                      <Inlines inlines={cell} page={page} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

function Inlines({ inlines, page }: { inlines: PolicyInline[]; page: PageName }) {
  return (
    <>
      {inlines.map((inline, index) => (
        <Fragment key={index}>
          <InlineNode inline={inline} page={page} />
        </Fragment>
      ))}
    </>
  )
}

function InlineNode({ inline, page }: { inline: PolicyInline; page: PageName }) {
  switch (inline.kind) {
    case 'text':
      return inline.text
    case 'code':
      return <code>{inline.text}</code>
    case 'strong':
      return (
        <strong>
          <Inlines inlines={inline.children} page={page} />
        </strong>
      )
    case 'link':
      if (inline.href.startsWith('mailto:')) {
        return (
          <a href={inline.href}>
            <Inlines inlines={inline.children} page={page} />
          </a>
        )
      }
      return (
        <MoveLink to={inline.href}>
          <Inlines inlines={inline.children} page={page} />
        </MoveLink>
      )
  }
}

