import { isComposingKey } from '../lib/composing.ts'
import { focusNoScroll } from '../lib/focusFrame.ts'
// @ の候補（機能定義書の F-18「@ユーザー名」、画面設計書 S-05「@ の候補」）。
//
// 入力欄で「@」に続けて打つと、入力欄のすぐ上に候補の一覧を出す。上下のキーで選び、Enter か Tab で決める。
// 決めると「@ユーザー ID 」を入れる。Esc で一覧だけ閉じる（文は残す）。押しても決められる（スマホの幅）。
// フォーカスは入力欄に置いたまま、選んでいる候補を読み上げる（aria-activedescendant）。
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { PersonAvatar } from '../components/PersonAvatar.tsx'
import { useClosesOnOutside } from '../lib/outsidePress.ts'
import { revealInBox, useFloatBeside } from '../lib/floatBeside.ts'
import { useCover } from '../lib/cover.ts'
import { ignoreRepeatedPressAt } from '../lib/useOncePerPlace.ts'
import { channelWord } from '../lib/mentions.ts'
import { useNameOf, useSeedPeople } from '../lib/roster.tsx'

// 候補にする人。
export type MentionPerson = { id: number; loginId: string; displayName: string }

// 候補の数の上限（S-05）。
export const mentionSuggestLimit = 8

// 入力欄の、カーソルの前にある「@言葉」。start は @ の位置、query は @ のあと（カーソルまで）。
export type MentionQuery = { start: number; query: string }

function isIdChar(c: string | undefined): boolean {
  return c !== undefined && /^[A-Za-z0-9_]$/.test(c)
}

// 打った言葉に入る文字。表示名でも探せるように、日本語などもふくめ、空白と @ 以外は全部入れる（S-05「表示名とユーザー ID のどちらでも探せる」）。
function isQueryChar(c: string | undefined): boolean {
  return c !== undefined && !/[\s@]/.test(c)
}

// カーソルの前の「@言葉」を見つける。@ の前が ID の文字なら、メンションではない（メールアドレス）。
// 言葉は @ のあとの、空白か @ までの文字（30 文字まで）。見つからなければ null。
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  // 言葉は 30 文字まで（下）。1 文字は UTF-16 で 2 単位までなので、カーソルの 61 単位前（@ の場所）より前は見ない
  // （空白のない長い文で、キーを 1 つ押すたびに文の頭まで見直さないため）。
  const floor = caret - 61
  let i = caret - 1
  while (i >= 0 && i >= floor && isQueryChar(text[i])) {
    i--
  }
  if (i < floor) {
    return null
  }
  if (i < 0 || text[i] !== '@' || isIdChar(text[i - 1])) {
    return null
  }
  const query = text.slice(i + 1, caret)
  // 表示名の長さの上限（30 文字。F-01）までにする（ユーザー ID は 20 文字なので、こちらに入る）。
  if ([...query].length > 30) {
    return null
  }
  // カーソルの後ろに言葉の文字が続いていたら（言葉の途中）、候補は出さない（決めると後ろが残って壊れるため）。
  if (isQueryChar(text[caret])) {
    return null
  }
  return { start: i, query }
}

// 候補の 1 行。channel は @channel（チャンネルの全員）。
export type MentionOption = { kind: 'channel' } | { kind: 'person'; person: MentionPerson }

// 候補を絞る：ユーザー ID か表示名に、打った言葉を含む人（大文字と小文字は区別しない）。
// ID の始まりが合う人を先に、あとは表示名の順。@channel は、使えるときだけ先頭に。
export function filterMentionOptions(people: readonly MentionPerson[], query: string, allowChannel: boolean): MentionOption[] {
  const q = query.toLowerCase()
  const options: MentionOption[] = []
  if (allowChannel && channelWord.startsWith(q)) {
    options.push({ kind: 'channel' })
  }
  const hits = people.filter((p) => p.loginId.toLowerCase().includes(q) || p.displayName.toLowerCase().includes(q))
  hits.sort((a, b) => {
    const aStart = a.loginId.toLowerCase().startsWith(q) ? 0 : 1
    const bStart = b.loginId.toLowerCase().startsWith(q) ? 0 : 1
    if (aStart !== bStart) {
      return aStart - bStart
    }
    return a.displayName.localeCompare(b.displayName, 'ja') || a.loginId.localeCompare(b.loginId)
  })
  for (const p of hits) {
    if (options.length >= mentionSuggestLimit) {
      break
    }
    options.push({ kind: 'person', person: p })
  }
  return options
}

type Options = {
  inputRef: RefObject<HTMLTextAreaElement | null>
  body: string
  // 決めたときに、新しい文を入れる。
  onInsert: (next: string) => void
  // 候補にする人（会話に入っている今のメンバー）。
  people: readonly MentionPerson[]
  // @channel を候補に出すか（チャンネルの本流の入力欄だけ。Q-170）。
  allowChannel: boolean
  // 候補を開き始めたとき（メンバーを読み直す合図。会話のメンバーが変わっていても、新しい顔ぶれで出す）。
  onOpen?: () => void
  // 入力欄が、会話の一覧の中にあるか（編集の欄）。
  inList?: boolean
  // 書き換えられない間（送っている途中など）は出さない。
  disabled?: boolean
}

export type MentionSuggestControl = {
  // 入力欄のキーを先に受ける。候補の操作に使ったら true（入力欄の Enter で送らない）。
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean
  // カーソルが動いたとき（押す・矢印キー・打つ）に呼ぶ。
  onCaretMove: () => void
  // 入力欄に付ける読み上げの印。
  inputProps: {
    'aria-autocomplete': 'list'
    'aria-controls': string | undefined
    'aria-expanded': boolean
    'aria-activedescendant': string | undefined
  }
  // 候補の一覧（出していなければ null）。入力欄のすぐ上に置く。
  list: ReactNode
  // 入力欄を離れたときに呼ぶ（一覧を閉じる。戻ってカーソルを動かせば、また開く）。
  close: () => void
}

// @ の候補の動き。入力欄の部品の中で呼ぶ。
export function useMentionSuggest({ inputRef, body, onInsert, people, allowChannel, onOpen, inList = false, disabled }: Options): MentionSuggestControl {
  const [query, setQuery] = useState<MentionQuery | null>(null)
  const [active, setActive] = useState(0)
  // Esc で閉じた「@」の位置。カーソルがその言葉を出るまで、もう一度は開かない。
  const dismissedRef = useRef<number | null>(null)
  // 今開いている「@」の位置（新しく開いたかを見分ける）。
  const openStartRef = useRef<number | null>(null)
  // 決めたあとに置くカーソルの場所（画面を書き換えたあとに置く）。
  const caretRef = useRef<number | null>(null)
  const listId = useId()
  const onOpenRef = useRef(onOpen)
  useEffect(() => {
    onOpenRef.current = onOpen
  })

  // カーソルの前の「@言葉」を読み直す。
  function readQuery() {
    const input = inputRef.current
    if (input === null || disabled) {
      setQuery(null)
      return
    }
    const caret = input.selectionStart ?? input.value.length
    // 文を選んでいるときは出さない（決めると、選んだ文の扱いが分かりにくいため）。
    const found = input.selectionStart === input.selectionEnd ? mentionQueryAt(input.value, caret) : null
    if (found === null) {
      // 言葉の外へ出た。Esc で閉じた印も外す（次の @ では、また開く）。
      dismissedRef.current = null
      openStartRef.current = null
      setQuery(null)
      return
    }
    if (found.start === dismissedRef.current) {
      // Esc で閉じた言葉の中。まだ開かない。
      setQuery(null)
      return
    }
    dismissedRef.current = null
    if (openStartRef.current !== found.start) {
      // 新しく開いた（別の @ に移った）。メンバーを読み直し、選んでいる行は一番上に戻す。
      openStartRef.current = found.start
      onOpenRef.current?.()
      setActive(0)
    }
    setQuery(found)
  }

  // 文が変わったら（打つ・貼る・消す）、読み直す。
  useEffect(() => {
    readQuery()
    // readQuery は毎回作り直すが、中で読むのは ref と disabled だけ。文とその 2 つが変わったときだけ読み直す。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [body, disabled])

  useLayoutEffect(() => {
    const caret = caretRef.current
    const input = inputRef.current
    if (caret === null || input === null) {
      return
    }
    caretRef.current = null
    input.setSelectionRange(caret, caret)
  }, [body, inputRef])

  // 表示名は名簿の今の名前で探し・出す（F-03「反映」。メンバーを読み直す前に名前が変わっても、新しい名前で見つかる）。
  useSeedPeople(people)
  const nameOf = useNameOf()
  const named = people.map((p) => ({ ...p, displayName: nameOf(p.id, p.displayName) }))
  const optionsOf = (list: readonly MentionPerson[]) => (query === null ? [] : filterMentionOptions(list, query.query, allowChannel))
  // 候補を出している間に、人の顔ぶれ・名前が変わった（読み直した）。Enter で別の人をメンションしないように（L-93）：
  //   選んでいる人がまだいれば、新しい候補に替え、選んでいる行は番号でなく人で追う。
  //   いなくなっていたら（抜けた・8 人の外へ出た）、前の候補のまま替えない。続きを打つ・ほかの人を選ぶ・閉じると替わる。
  const namesKey = named.map((p) => `${p.id}:${p.loginId}:${p.displayName}`).join('\n')
  const wordKey = query === null ? null : `${query.start}:${query.query}`
  const [shown, setShown] = useState({ key: namesKey, people: named, word: wordKey })
  let candidates = shown.people
  if (shown.key !== namesKey || shown.word !== wordKey) {
    const before = shown.word === wordKey ? optionsOf(shown.people) : []
    const was = before[Math.min(active, before.length - 1)]
    const at = was?.kind === 'person' ? optionsOf(named).findIndex((o) => o.kind === 'person' && o.person.id === was.person.id) : null
    if (at !== -1) {
      candidates = named
      setShown({ key: namesKey, people: named, word: wordKey })
      if (at !== null && at !== active) {
        setActive(at)
      }
    }
  }
  const options = optionsOf(candidates)
  const open = query !== null && options.length > 0
  const activeIndex = open ? Math.min(active, options.length - 1) : 0

  function choose(option: MentionOption) {
    if (query === null) {
      return
    }
    const input = inputRef.current
    const caret = input?.selectionStart ?? query.start + 1 + query.query.length
    const word = option.kind === 'channel' ? channelWord : option.person.loginId
    const inserted = `@${word} `
    caretRef.current = query.start + inserted.length
    openStartRef.current = null
    setQuery(null)
    onInsert(body.slice(0, query.start) + inserted + body.slice(caret))
    focusNoScroll(input)
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!open) {
      return false
    }
    // 変換中のキーは、候補の操作に使わない（変換を決める Enter で、候補を決めない）。
    if (isComposingKey(event)) {
      return false
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        setActive((activeIndex + 1) % options.length)
        return true
      case 'ArrowUp':
        event.preventDefault()
        setActive((activeIndex - 1 + options.length) % options.length)
        return true
      case 'Enter':
      case 'Tab':
        if (event.shiftKey) {
          return false
        }
        event.preventDefault()
        choose(options[activeIndex])
        return true
      case 'Escape':
        event.preventDefault()
        // 一覧だけ閉じる（文は残す。ほかの Esc の動き＝編集のキャンセルなどにも使わない）。
        event.stopPropagation()
        dismissedRef.current = query?.start ?? null
        openStartRef.current = null
        setQuery(null)
        return true
      default:
        return false
    }
  }

  // 候補の一覧と入力欄の外を押したら閉じる（共通の部品。lib/outsidePress.ts）。前は入力欄を離れたとき（blur）だけ閉じていて、
  // 指で長く押した時（フォーカスが動かない）は閉じなかった。入力欄を離れたときに閉じるのは、今までどおり（close）。
  // 一覧は重ねて出すので、外に置いた瞬間に閉じる（閉じても行も入力欄も動かない。Q-753）。
  const listRef = useRef<HTMLUListElement>(null)
  useClosesOnOutside(
    open,
    () => [listRef.current, inputRef.current],
    () => {
      openStartRef.current = null
      setQuery(null)
    },
  )

  // 候補の下に隠れた新着を、既読にしない（F-41）。
  useCover(open)
  // 幅は、入力欄とボタンの並び全体に合わせる（スマホで名前を折り返さないため）。
  const { setBox, style } = useFloatBeside(open, () => inputRef.current?.closest<HTMLElement>('.composer-row, .msg-edit-row') ?? inputRef.current, inList, true)
  const boxRef = useCallback(
    (node: HTMLUListElement | null) => {
      listRef.current = node
      setBox(node)
    },
    [setBox],
  )
  // 選んでいる候補を、一覧の中の見える所に出す（見えない人を決めないように）。キーで選んだ時のほか、中身・高さが変わった時も。
  const optionsKey = options.map((o) => (o.kind === 'channel' ? 'channel' : o.person.id)).join()
  useLayoutEffect(() => {
    const box = listRef.current
    if (!open || box === null) {
      return
    }
    const reveal = () => {
      const row = box.children[activeIndex]
      if (row instanceof HTMLElement) {
        // 4px は、一覧の内側のあき（.mention-suggest の padding）。
        revealInBox(box, row, 4)
      }
    }
    reveal()
    // テストの環境（jsdom）には ResizeObserver がない。
    if (typeof ResizeObserver === 'undefined') {
      return
    }
    const watch = new ResizeObserver(reveal)
    watch.observe(box)
    return () => watch.disconnect()
  }, [open, activeIndex, optionsKey])
  const optionId = (i: number) => `${listId}-opt-${i}`
  const list = open ? (
    <ul
      ref={boxRef}
      className="mention-suggest float-box"
      style={style}
      id={listId}
      role="listbox"
      aria-label="メンションの候補"
      // 押してもフォーカスを入力欄から動かさない（押し終わったら、そのまま続きを打てるように。スクロールバーをつかんだ時も）。
      onMouseDown={(e) => e.preventDefault()}
    >
      {options.map((option, i) => (
        <li
          key={option.kind === 'channel' ? 'channel' : option.person.id}
          id={optionId(i)}
          role="option"
          aria-selected={i === activeIndex}
          className={i === activeIndex ? 'mention-option mention-option-active' : 'mention-option'}
          onClick={(e) => {
            // 一覧が消えたすぐあとの 2 回目の押しが、下にあるメッセージへ届かないように。
            ignoreRepeatedPressAt(e)
            choose(option)
          }}
        >
          {option.kind === 'channel' ? (
            <>
              <span className="mention-option-name">@channel</span>
              <span className="mention-option-id">チャンネルの全員</span>
            </>
          ) : (
            <>
              <PersonAvatar
                userId={option.person.id}
                displayName={option.person.displayName}
                loginId={option.person.loginId}
                size={24}
              />
              <span className="mention-option-name">{option.person.displayName}</span>
              <span className="mention-option-id">@{option.person.loginId}</span>
            </>
          )}
        </li>
      ))}
    </ul>
  ) : null

  return {
    onKeyDown,
    onCaretMove: readQuery,
    inputProps: {
      'aria-autocomplete': 'list',
      'aria-controls': open ? listId : undefined,
      'aria-expanded': open,
      'aria-activedescendant': open ? optionId(activeIndex) : undefined,
    },
    list,
    // 入力欄を離れたとき。
    close: () => {
      openStartRef.current = null
      setQuery(null)
    },
  }
}
