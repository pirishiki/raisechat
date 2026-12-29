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
import { armWaitMs } from '../lib/useArmed.ts'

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

// 候補の 1 行。channel は @channel（チャンネルの全員）。loading は、人を読んでいる間の「メンバーを読んでいます…」（決めても何もしない）。
export type MentionOption = { kind: 'channel' } | { kind: 'loading' } | { kind: 'person'; person: MentionPerson }

// 候補の行の名前（選んでいる行を、番号でなくこれで追う）。
type OptionKey = 'channel' | 'loading' | number
const keyOf = (option: MentionOption): OptionKey => (option.kind === 'person' ? option.person.id : option.kind)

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

// 文が before から after に変わったあとも残っている「@」の位置。前と後ろの、変わっていない所にある @ だけを残す
// （後ろの分は、足した・消した長さだけずれる）。
function keptStarts(starts: ReadonlySet<number>, before: string, after: string): Set<number> {
  const short = Math.min(before.length, after.length)
  let head = 0
  while (head < short && before[head] === after[head]) {
    head++
  }
  let tail = 0
  while (tail < short - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) {
    tail++
  }
  const kept = new Set<number>()
  for (const at of starts) {
    if (at < head) {
      kept.add(at)
    } else if (at >= before.length - tail) {
      kept.add(at + after.length - before.length)
    }
  }
  return kept
}

type Options = {
  inputRef: RefObject<HTMLTextAreaElement | null>
  body: string
  // 決めたときに、新しい文を入れる。
  onInsert: (next: string) => void
  // 候補にする人（会話に入っている今のメンバー）。
  people: readonly MentionPerson[]
  // その人たちを、まだ 1 回も読めていないか（読んでいる途中。読めなかった・もう知っているなら false）。
  loading?: boolean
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
  // 人が欄の文を変えたとき（onChange）に、文を書き換える前に呼ぶ。ほかの理由で文が替わった時（送れずに戻った文など）と分けるため。
  onType: () => void
  // 入力欄のキーを先に受ける。候補の操作に使ったら true（入力欄の Enter で送らない）。
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean
  // カーソルが動いたとき（押す・矢印キー・打つ）に呼ぶ。
  onCaretMove: () => void
  // 入力欄に戻ったとき（フォーカス）に呼ぶ。続きを打つか上下キーで選ぶまで、Tab では決めない（Tab で通り過ぎるだけで、文が書き換わらないように）。
  onEnter: () => void
  // 入力欄に付ける読み上げの印。
  inputProps: {
    'aria-autocomplete': 'list'
    'aria-controls': string | undefined
    'aria-expanded': boolean
    'aria-activedescendant': string | undefined
  }
  // 候補の一覧（出していなければ null）。入力欄のすぐ上に置く。
  list: ReactNode
  // 入力欄を離れたときに呼ぶ（一覧を閉じる。戻れば、また開く。Esc で閉じた言葉は、閉じたまま）。
  close: () => void
  // カーソルの前の言葉の候補を、Esc と同じく、その言葉を出るまで出さない（@channel の確かめを開くとき。確かめに重ねない・閉じて戻っても開かない）。
  dismiss: () => void
}

// @ の候補の動き。入力欄の部品の中で呼ぶ。
export function useMentionSuggest({ inputRef, body, onInsert, people, loading = false, allowChannel, onOpen, inList = false, disabled }: Options): MentionSuggestControl {
  const [query, setQuery] = useState<(MentionQuery & { appeared: boolean }) | null>(null)
  // 選んでいる行。null は、まだ選んでいない（一番上）。
  const [chosen, setChosen] = useState<OptionKey | null>(null)
  // Esc で閉じた「@」の位置。カーソルがその言葉を出るまで、もう一度は開かない。
  const dismissedRef = useRef<number | null>(null)
  // もう開いた「@」の位置（新しい @ かを見分ける）。文が変わったら、消されずに残っている @ の分だけ残す。
  const openedRef = useRef(new Set<number>())
  // 人が打った（onType）。文を読み直すまで覚える。
  const typedRef = useRef(false)
  const bodyRef = useRef(body)
  // 欄に戻っただけで、まだ候補を使っていない（続きを打っていない・上下キーで選んでいない）。
  const justEnteredRef = useRef(false)
  // 決めたあとに置くカーソルの場所（画面を書き換えたあとに置く）。
  const caretRef = useRef<number | null>(null)
  const listId = useId()
  const onOpenRef = useRef(onOpen)
  useEffect(() => {
    onOpenRef.current = onOpen
  })

  // 付け直し（開発中の自動差しかえなど）で読みがやめられたら、同じ @ でも読み直すように。
  useEffect(
    () => () => {
      openedRef.current.clear()
    },
    [],
  )

  function dismiss() {
    const input = inputRef.current
    dismissedRef.current = input === null ? null : (mentionQueryAt(input.value, input.selectionStart)?.start ?? null)
    setQuery(null)
  }

  // カーソルの前の「@言葉」を読み直す。appeared は、打つ・カーソルを動かすのでなく、候補がひとりでに出るとき
  // （入力欄に戻った・書き換えられるようになった・送れなかった文が欄に戻った）。
  function readQuery(appeared = false) {
    const input = inputRef.current
    // ひとりでに出すのは、入力欄にいる時だけ（ほかの所を操作している間に、保存が失敗しても出さない）。
    if (input === null || disabled || (appeared && document.activeElement !== input)) {
      setQuery(null)
      return
    }
    const caret = input.selectionStart ?? input.value.length
    // 文を選んでいるときは出さない（決めると、選んだ文の扱いが分かりにくいため）。
    const found = input.selectionStart === input.selectionEnd ? mentionQueryAt(input.value, caret) : null
    if (found === null) {
      // 言葉の外へ出た。Esc で閉じた印も外す（次の @ では、また開く）。
      dismissedRef.current = null
      stopWait()
      setChosen(null)
      setQuery(null)
      return
    }
    if (found.start === dismissedRef.current) {
      // Esc で閉じた言葉の中。まだ開かない。
      setQuery(null)
      return
    }
    dismissedRef.current = null
    if (!openedRef.current.has(found.start)) {
      // 新しい @。メンバーを読み直す。カーソルだけで出て戻った @ では読まない（読めなかった後に、「読んでいます…」をまた出さないため）。
      openedRef.current.add(found.start)
      onOpenRef.current?.()
    }
    // 何も変わらない時は、描き直さない（キーを離すたびに呼ばれるため）。
    setQuery((q) => (q?.start === found.start && q.query === found.query && q.appeared === appeared ? q : { ...found, appeared }))
  }

  // 欄に戻った合図は、フォーカスの処理が終わってから届く。その間に書き換えられなくなる・なれることがあるので、いつも今の様子で読む。
  const enterRef = useRef(() => {})
  useLayoutEffect(() => {
    enterRef.current = () => {
      justEnteredRef.current = true
      readQuery(true)
    }
  })

  // 文が変わった・書き換えられなくなった・書き換えられるようになったら、読み直す。
  useEffect(() => {
    const typed = typedRef.current && bodyRef.current !== body
    typedRef.current = false
    if (typed) {
      justEnteredRef.current = false
    }
    if (bodyRef.current !== body) {
      openedRef.current = keptStarts(openedRef.current, bodyRef.current, body)
      bodyRef.current = body
    }
    readQuery(!typed)
    // readQuery は毎回作り直すが、中で読むのは ref と disabled だけ。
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
  // 言葉が変わったら（続きを打った・消した）、一番上から選び直す。閉じている間は、選んでいた行を覚えておく（同じ言葉に戻ったら、続きから）。
  const word = wordKey ?? shown.word
  const picked = shown.word === word ? chosen : null
  const has = (list: readonly MentionPerson[]) => optionsOf(list).some((o) => keyOf(o) === picked)
  let candidates = shown.people
  if ((shown.key !== namesKey || shown.word !== word) && !(typeof picked === 'number' && has(shown.people) && !has(named))) {
    candidates = named
    setShown({ key: namesKey, people: named, word })
  }
  // 人を読んでいる間は、最後に「メンバーを読んでいます…」を出す。その間の Enter で、打ちかけの文が送られないように。
  const options: MentionOption[] = loading && query !== null ? [...optionsOf(candidates), { kind: 'loading' }] : optionsOf(candidates)
  const open = query !== null && options.length > 0
  // 選んでいた「読んでいます…」が消えたら、一番上の人（@channel に戻さない）。
  const at = options.findIndex((o) => keyOf(o) === picked)
  const activeIndex = at !== -1 ? at : picked === 'loading' ? Math.max(0, options.findIndex((o) => o.kind === 'person')) : 0
  // 出ている行を覚える（あとから上に人が足されても、選んでいる人のまま）。出す行がない間は、前のまま。
  const next = open ? keyOf(options[activeIndex]) : picked
  if (next !== chosen) {
    setChosen(next)
  }

  // 打っていないのに候補が替わった・消えた（読めた・読めなかった・人が替わった）、打っていないのに候補が出た（欄に戻った・書き換えられるようになった）。そのあと 0.5 秒は、決める・閉じる操作を受けない（Q-774・Q-786）。
  // 見ていた候補とちがうものを、決めない・送らないように。続きを打つ・言葉の外へ動かすと、すぐ受ける。
  // 欄を離れて閉じても、待ちは続ける（消えたすぐあとに離れて戻り、Enter で送らないように）。
  const optionsKey = options.map(keyOf).join()
  const appeared = query?.appeared === true
  const drawnRef = useRef({ word: wordKey, options: optionsKey, appeared: false, open: false })
  const waitingRef = useRef(false)
  const waitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [waiting, setWaiting] = useState(false)
  function stopWait() {
    clearTimeout(waitTimerRef.current)
    waitingRef.current = false
    setWaiting(false)
  }
  useEffect(
    () => () => {
      clearTimeout(waitTimerRef.current)
      waitingRef.current = false
      setWaiting(false)
    },
    [],
  )
  useLayoutEffect(() => {
    const drawn = drawnRef.current
    if (wordKey === null) {
      drawnRef.current = { ...drawn, appeared: false, open: false }
      return
    }
    drawnRef.current = { word: wordKey, options: optionsKey, appeared, open: true }
    const changed = drawn.open && drawn.word === wordKey && drawn.options !== optionsKey
    const came = appeared && !drawn.appeared && optionsKey !== ''
    const ms = armWaitMs()
    if (ms > 0 && (changed || came)) {
      clearTimeout(waitTimerRef.current)
      waitingRef.current = true
      setWaiting(true)
      waitTimerRef.current = setTimeout(stopWait, ms)
    } else if (drawn.word !== wordKey) {
      stopWait()
    }
  }, [wordKey, optionsKey, appeared])

  function choose(option: MentionOption) {
    const input = inputRef.current
    if (query === null || input === null || option.kind === 'loading') {
      return
    }
    const caret = input.selectionStart
    // カーソルが動いた合図より先に決めた。出ている候補は、今の言葉のものではないので、入れずに読み直す。
    const now = mentionQueryAt(input.value, caret)
    if (now?.start !== query.start || now.query !== query.query) {
      readQuery()
      return
    }
    const word = option.kind === 'channel' ? channelWord : option.person.loginId
    const inserted = `@${word} `
    caretRef.current = query.start + inserted.length
    setQuery(null)
    onInsert(body.slice(0, query.start) + inserted + body.slice(caret))
    focusNoScroll(input)
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    // 変換中のキーは、候補の操作に使わない（変換を決める Enter で、候補を決めない）。
    if (isComposingKey(event)) {
      return false
    }
    // 欄に戻っただけの Tab は、ふつうに次へ移る（押したままでも止めない）。
    if (event.key === 'Tab' && justEnteredRef.current) {
      return false
    }
    // 候補がひとりでに替わった・消えた・ひとりでに出たすぐあと。前の様子を見て押したキーなので、使わない（消えたあとの Enter で送る・Esc で編集をやめる、もしない）。
    if (waitingRef.current && (event.key === 'Escape' || ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey))) {
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    if (!open) {
      return false
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        justEnteredRef.current = false
        setChosen(keyOf(options[(activeIndex + 1) % options.length]))
        return true
      case 'ArrowUp':
        event.preventDefault()
        justEnteredRef.current = false
        setChosen(keyOf(options[(activeIndex - 1 + options.length) % options.length]))
        return true
      case 'Enter':
      case 'Tab':
        if (event.shiftKey) {
          return false
        }
        event.preventDefault()
        // 押したままの Enter・Tab では決めない（「読んでいます…」の間に押したままだと、読めた瞬間の、まだ見ていない人が入るため）。
        if (!event.repeat) {
          choose(options[activeIndex])
        }
        return true
      case 'Escape':
        event.preventDefault()
        // 一覧だけ閉じる（文は残す。ほかの Esc の動き＝編集のキャンセルなどにも使わない）。
        event.stopPropagation()
        dismiss()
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
    () => setQuery(null),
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
  const optionId = (option: MentionOption) => `${listId}-opt-${keyOf(option)}`
  const list = open ? (
    <ul
      ref={boxRef}
      className={waiting ? 'mention-suggest float-box mention-suggest-wait' : 'mention-suggest float-box'}
      style={style}
      id={listId}
      role="listbox"
      aria-label="メンションの候補"
      // 押してもフォーカスを入力欄から動かさない（押し終わったら、そのまま続きを打てるように。スクロールバーをつかんだ時も）。
      onMouseDown={(e) => e.preventDefault()}
    >
      {options.map((option, i) => (
        <li
          key={keyOf(option)}
          id={optionId(option)}
          role="option"
          aria-selected={i === activeIndex}
          aria-disabled={waiting || option.kind === 'loading' ? true : undefined}
          className={i === activeIndex ? 'mention-option mention-option-active' : 'mention-option'}
          onClick={(e) => {
            // 「読んでいます…」と、ひとりでに替わった・出たすぐあとの押しは、受けない。
            if (waitingRef.current || option.kind === 'loading') {
              return
            }
            // 一覧が消えたすぐあとの 2 回目の押しが、下にあるメッセージへ届かないように。
            ignoreRepeatedPressAt(e)
            choose(option)
          }}
        >
          {option.kind === 'loading' ? (
            <span className="mention-option-id">メンバーを読んでいます…</span>
          ) : option.kind === 'channel' ? (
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
    onType: () => {
      typedRef.current = true
    },
    onCaretMove: () => readQuery(),
    onEnter: () => enterRef.current(),
    inputProps: {
      'aria-autocomplete': 'list',
      'aria-controls': open ? listId : undefined,
      'aria-expanded': open,
      'aria-activedescendant': open ? optionId(options[activeIndex]) : undefined,
    },
    list,
    // 入力欄を離れたとき。
    // 今開いている「@」の位置は残す：同じ @ に戻った時は、読み直さず、前の様子（読めなかった、もふくむ）のまま出す。
    close: () => setQuery(null),
    dismiss,
  }
}
