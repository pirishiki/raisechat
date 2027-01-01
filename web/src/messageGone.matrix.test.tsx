import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { previewNames } from './test/attachWorld.tsx'
import { push } from './test/editWorld.tsx'
import { flush, pass, until } from './test/heldClock.ts'
import { browserPush } from './test/helpers.tsx'
import { R, withR } from './test/reactionWorld.tsx'
import { json } from './test/helpers.tsx'
import { T, jiro, jiroUser, mainItems, mainRowWith, noticeOf, queryThreadColumn, rep, replyRowWith, taroUser, threadColumn, tmk, trange } from './test/threadWorld.tsx'
import {
  installGoneHooks,
  TEXT,
  EDIT,
  NAME,
  CONV_GONE,
  CHANNEL_DELETED,
  general,
  secret,
  C7,
  WS,
  MAIN,
  POST,
  replies,
  one,
  down,
  offline,
  noCode,
  setup,
  type X,
  start,
  later,
  button,
  click,
  go,
  replyButton,
  replyInput,
  threadBox,
  openThread,
  type,
  closeThread,
  lineDown,
  lineBack,
  release,
  login,
  attach,
  lost,
  lostTexts,
  draft,
  mainDraft,
  readonlyTexts,
  editBoxes,
  notLoaded,
  leftNotice,
  inColumn,
  comeBack,
  backInThread,
  backInEdit,
  closedCheck,
  editCheck,
  many,
  columnCheck,
  offlineClose,
} from './test/goneWorld.ts'

// L-194 の場面の一覧（docs/matrix-message-gone.md）の表 1〜5 と版の入れ替え。1 マス 1 本。記号と偽のサーバーの根拠は test/goneWorld.ts。

installGoneHooks()

describe('表 1 確かめた答え × 確かめる所', () => {
  describe('T1 閉じたスレッドの確かめ', () => {
    it('ある：残り、聞き直さない /A1/T1', async () => {
      const x = setup()
      await closedCheck(x, () => {})
      await later(40_000)
      expect(lost()).toEqual([])
      expect(x.count(replies(2))).toBe(0)
      expect(x.count(WS)).toBe(0)
      await openThread()
      expect(threadBox().value).toBe(TEXT)
    })
    it('消されたが返信が残る：残り、スレッドは開ける /A2/T1', async () => {
      const x = setup([...trange(1, 5), rep(1001, 2)])
      await closedCheck(x, () => x.w.deleteExt(2))
      expect(lost()).toEqual([])
      expect(x.count(WS)).toBe(0)
      await openThread()
      expect(inColumn(T.PARENT_DELETED)).not.toBeNull()
      expect(threadBox().value).toBe(TEXT)
    })
    it('消されて返信 0 件：枠へ移す /A3/T1', async () => {
      const x = setup()
      await closedCheck(x, () => x.w.deleteExt(2))
      expect(lostTexts()).toEqual([TEXT])
      expect(draft(2).body).toBe('')
      expect(x.count(WS)).toBe(0)
    })
    it('メッセージがない：枠へ移し、一覧は読み直さない /A4/T1', async () => {
      const x = setup()
      await closedCheck(x, () => x.vanish(2))
      expect(lostTexts()).toEqual([TEXT])
      expect(x.count(WS)).toBe(0)
    })
    it('会話が読めない：残り、一覧を 1 回だけ読み直す /A5/T1', async () => {
      const x = setup()
      let list = () => {}
      await closedCheck(x, () => {
        x.leave()
        list = x.slow(WS)
      })
      expect(lost()).toEqual([])
      expect(draft(2).body).toBe(TEXT)
      expect(x.count(WS)).toBe(1)
      await release(list)
      await later(40_000)
      expect(x.count(WS)).toBe(1)
      await backInThread(x)
    })
    it('チャンネルが削除された：残り、一覧を読み直して「削除されました」の枠に文が出る /A6/T1', async () => {
      const x = setup()
      await closedCheck(x, () => x.w.removeChannel(7))
      expect(lost()).toEqual([])
      expect(x.count(WS)).toBe(1)
      await later(300)
      expect(screen.queryByText('#secret は削除されました')).not.toBeNull()
      expect(readonlyTexts()).toContain(TEXT)
    })
    it('ログインが切れた（401）：残る。ログインし直すと元の場所にある /A7/T1', async () => {
      const x = setup()
      await closedCheck(x, () => void (x.w.me = null))
      await login()
      expect(lost()).toEqual([])
      await openThread()
      expect(threadBox().value).toBe(TEXT)
    })
    it('人が替わった（409）：残る。元の人に戻ると元の場所にある /A7/T1', async () => {
      const x = setup()
      const taro = x.w.me
      await closedCheck(x, () => void (x.w.me = jiro))
      await later(300)
      expect(lost()).toEqual([])
      expect(draft(2).body).toBe(TEXT)
      x.w.me = taro
      act(() => void window.dispatchEvent(new Event('focus')))
      await later(300)
      await until(() => expect(mainItems().length).toBeGreaterThan(0))
      expect(lost()).toEqual([])
      await openThread()
      expect(threadBox().value).toBe(TEXT)
    })
    it.each([
      ['500', down],
      ['届かない', offline],
      ['code のない 404', noCode],
    ])('%s：残り、2 秒あとに聞き直す /A8/T1', async (_name, answer) => {
      const x = setup()
      await closedCheck(x, () => {}, answer)
      expect(lost()).toEqual([])
      expect(x.count(replies(2))).toBe(0)
      await later(2_100)
      expect(x.count(replies(2))).toBe(1)
      expect(x.count(WS)).toBe(0)
      expect(lost()).toEqual([])
      await openThread()
      expect(threadBox().value).toBe(TEXT)
    })
  })

  describe('T2 編集の相手探し', () => {
    it('ある：出るまで古い分を読み、編集の欄が開く /A1/T2', async () => {
      const x = setup(many())
      await editCheck(x, () => {})
      await until(() => expect(editBoxes()).toEqual([EDIT]))
      expect(lost()).toEqual([])
      expect(notLoaded()).toBeNull()
      expect(x.count(WS)).toBe(0)
    })
    it.each([
      ['消されたが返信が残る', 'A2', [rep(1001, 2)]],
      ['消されて返信 0 件', 'A3', []],
    ])('%s：枠へ移す /%s/T2', async (_name, _a, more) => {
      const x = setup([...many(), ...more])
      await editCheck(x, () => x.w.deleteExt(2))
      expect(lostTexts()).toEqual([EDIT])
      expect(mainDraft().edit ?? null).toBeNull()
      expect(x.count(WS)).toBe(0)
    })
    it('メッセージがない：枠へ移し、一覧は読み直さない /A4/T2', async () => {
      const x = setup(many())
      await editCheck(x, () => x.vanish(2))
      expect(lostTexts()).toEqual([EDIT])
      expect(x.count(WS)).toBe(0)
    })
    it('会話が読めない：残り、「読み込めませんでした」の枠、一覧を 1 回読み直す /A5/T2', async () => {
      const x = setup(many())
      let list = () => {}
      await editCheck(x, () => {
        x.leave()
        list = x.slow(WS)
      })
      expect(lost()).toEqual([])
      expect(notLoaded()).not.toBeNull()
      expect(readonlyTexts()).toBe(EDIT) // 「読み込めませんでした」の枠の 1 つだけ（読むだけの欄と 2 つ並ばない）
      expect(mainDraft().edit?.body).toBe(EDIT)
      expect(x.count(WS)).toBe(1)
      await release(list)
      await backInEdit(x)
    })
    it('チャンネルが削除された：残り、「読み込めませんでした」の枠、一覧を 1 回読み直す /A6/T2', async () => {
      const x = setup(many())
      let list = () => {}
      await editCheck(x, () => {
        x.w.removeChannel(7)
        list = x.slow(WS)
      })
      expect(lost()).toEqual([])
      expect(notLoaded()).not.toBeNull()
      expect(readonlyTexts()).toBe(EDIT)
      expect(x.count(WS)).toBe(1)
      await release(list)
      await later(300)
      expect(screen.queryByText('#secret は削除されました')).not.toBeNull()
      expect(readonlyTexts()).toContain(EDIT)
    })
    it('ログインが切れた（401）：残り、枠。ログインし直すと編集の欄に戻る /A7/T2', async () => {
      const x = setup(many())
      let me = () => {}
      await editCheck(x, () => {
        x.w.me = null
        // ログインの確かめ直しの返事が来る前の画面を見る（来たら、ログインの画面に替わる）。
        me = x.slow(/^GET \/api\/me$/)
      })
      expect(lost()).toEqual([])
      expect(notLoaded()).not.toBeNull()
      await release(me)
      await login()
      expect(lost()).toEqual([])
      await until(() => expect(editBoxes()).toEqual([EDIT]))
    })
    it('人が替わった（409）：残り、枠。元の人に戻ると編集の欄に戻る /A7/T2', async () => {
      const x = setup(many())
      const taro = x.w.me
      let me = () => {}
      await editCheck(x, () => {
        x.w.me = jiro
        me = x.slow(/^GET \/api\/me$/)
      })
      expect(lost()).toEqual([])
      expect(notLoaded()).not.toBeNull()
      await release(me)
      await later(300)
      x.w.me = taro
      act(() => void window.dispatchEvent(new Event('focus')))
      await later(300)
      await until(() => expect(editBoxes()).toEqual([EDIT]))
      expect(lost()).toEqual([])
    })
    it.each([
      ['500', down],
      ['届かない', offline],
      ['code のない 404', noCode],
    ])('%s：残り、枠。「もう一度試す」で編集の欄に戻る /A8/T2', async (_name, answer) => {
      const x = setup(many())
      await editCheck(x, () => {}, answer)
      expect(lost()).toEqual([])
      expect(notLoaded()).not.toBeNull()
      expect(x.count(WS)).toBe(0)
      await click(screen.getByRole('button', { name: 'もう一度試す' }))
      await until(() => expect(editBoxes()).toEqual([EDIT]))
      expect(notLoaded()).toBeNull()
    })
  })

  describe('T3 スレッドの列を開いた・読み直した', () => {
    it('ある：親と書きかけが出る /A1/T3', async () => {
      const x = setup()
      await columnCheck(x, () => {})
      expect(within(threadColumn()).queryByText('本文2')).not.toBeNull()
      expect(threadBox().value).toBe(TEXT)
      expect(x.count(WS)).toBe(0)
    })
    it('消されたが返信が残る：親は「削除されました」、書きかけはそのまま /A2/T3', async () => {
      const x = setup([...trange(1, 5), rep(1001, 2)])
      await columnCheck(x, () => x.w.deleteExt(2))
      expect(inColumn(T.PARENT_DELETED)).not.toBeNull()
      expect(threadBox().value).toBe(TEXT)
      expect(lost()).toEqual([])
    })
    it('消されて返信 0 件：列に「削除されました」、書きかけは枠へ /A3/T3', async () => {
      const x = setup()
      await columnCheck(x, () => x.w.deleteExt(2))
      expect(inColumn(T.PARENT_DELETED_DOT)).not.toBeNull()
      expect(replyInput()).toBeNull()
      expect(lostTexts()).toEqual([TEXT])
      expect(x.count(WS)).toBe(0)
    })

    // 「このメッセージは見つかりません。」・書きかけはその場で枠へ・一覧は読み直さない。閉じても枠は 1 つのまま。
    async function goneInColumn(x: X) {
      expect(inColumn(T.NOT_FOUND)).not.toBeNull()
      expect(replyInput()).toBeNull()
      expect(lostTexts()).toEqual([TEXT])
      expect(x.count(WS)).toBe(0)
      await closeThread()
      expect(lostTexts()).toEqual([TEXT])
      expect(x.count(WS)).toBe(0)
    }
    it('メッセージがない：文はその場で枠へ、一覧は読み直さない /A4/T3', async () => {
      const x = setup()
      await columnCheck(x, () => x.vanish(2))
      await goneInColumn(x)
    })
    it.each([
      ['手で打った、ない番号', 99],
      ['手で打った、返信の番号', 1001],
    ])('%s：読み込み中に書いた文も、その場で枠へ /A4/T3', async (_name, id) => {
      const x = setup([...trange(1, 5), rep(1001, 2)])
      const h = x.hold(replies(id))
      await start(`/w/3/c/7?thread=${id}`)
      await type(threadBox(), TEXT)
      x.mark()
      await release(() => h.go())
      await goneInColumn(x)
    })
    it('開いたまま、つなぎ直しの読み直しで分かった：同じ /A4/T3', async () => {
      const x = setup()
      await start()
      await openThread()
      await type(threadBox(), TEXT)
      lineDown()
      x.vanish(2)
      lineBack()
      // つなぎ直しで、一覧そのものは 1 回読む。そのあとを数える。
      x.mark()
      await pass(95)
      const reconnect = x.count(WS)
      await later(300)
      expect(inColumn(T.NOT_FOUND)).not.toBeNull()
      expect(replyInput()).toBeNull()
      expect(lostTexts()).toEqual([TEXT])
      expect(x.count(WS)).toBe(reconnect)
    })

    // 「この会話は見つかりません。」・文は残る・一覧を 1 回読み直す。
    function conversationGone(x: X) {
      expect(inColumn(CONV_GONE)).not.toBeNull()
      expect(inColumn(T.NOT_FOUND)).toBeNull()
      expect(lost()).toEqual([])
      expect(draft(2).body).toBe(TEXT)
      expect(x.count(WS)).toBe(1)
    }
    it('会話が読めない：「この会話は見つかりません。」、文は残り、一覧を 1 回読み直す /A5/T3', async () => {
      const x = setup()
      let list = () => {}
      await columnCheck(x, () => {
        x.leave()
        list = x.slow(WS)
      })
      conversationGone(x)
      await release(list)
      await backInThread(x)
    })
    it('開いたまま、線は生きていて変化の知らせで読み直した：同じ /A5/T3', async () => {
      const x = setup()
      await start()
      await openThread()
      await type(threadBox(), TEXT)
      x.leave()
      const list = x.slow(WS)
      x.mark()
      x.w.lastChange += 1
      push(noticeOf(x.w))
      await later(300)
      expect(inColumn(CONV_GONE)).not.toBeNull()
      expect(inColumn(T.NOT_FOUND)).toBeNull()
      expect(lost()).toEqual([])
      expect(draft(2).body).toBe(TEXT)
      await release(list)
      await backInThread(x)
    })
    it('チャンネルが削除された：「このチャンネルは削除されました。」、残り、一覧を 1 回読み直す /A6/T3', async () => {
      const x = setup()
      let list = () => {}
      await columnCheck(x, () => {
        x.w.removeChannel(7)
        list = x.slow(WS)
      })
      expect(inColumn(CHANNEL_DELETED)).not.toBeNull()
      expect(lost()).toEqual([])
      expect(x.count(WS)).toBe(1)
      await release(list)
      await later(300)
      expect(readonlyTexts()).toContain(TEXT)
    })
    it('ログインが切れた（401）：今と同じ文、残る /A7/T3', async () => {
      const x = setup()
      let me = () => {}
      await columnCheck(x, () => {
        x.w.me = null
        me = x.slow(/^GET \/api\/me$/)
      })
      expect(inColumn('ログインが切れています。ログインし直してください。')).not.toBeNull()
      expect(lost()).toEqual([])
      await release(me)
      await login()
      if (queryThreadColumn() === null) {
        await openThread()
      }
      expect(threadBox().value).toBe(TEXT)
      expect(lost()).toEqual([])
    })
    it('人が替わった（409）：今と同じ文、残る /A7/T3', async () => {
      const x = setup()
      const taro = x.w.me
      let me = () => {}
      await columnCheck(x, () => {
        x.w.me = jiro
        me = x.slow(/^GET \/api\/me$/)
      })
      expect(inColumn('ログインしている人が変わっています。画面が切り替わらないときは、読み込み直してください。')).not.toBeNull()
      await release(me)
      await later(300)
      x.w.me = taro
      act(() => void window.dispatchEvent(new Event('focus')))
      await later(300)
      await until(() => expect(mainItems().length).toBeGreaterThan(0))
      if (queryThreadColumn() === null) {
        await openThread()
      }
      expect(threadBox().value).toBe(TEXT)
      expect(lost()).toEqual([])
    })
    it.each([
      ['500', down],
      ['届かない', offline],
      ['code のない 404', noCode],
    ])('%s：「もう一度試す」、残る /A8/T3', async (_name, answer) => {
      const x = setup()
      await columnCheck(x, () => {}, answer)
      expect(inColumn(T.LOAD_FAILED)).not.toBeNull()
      expect(lost()).toEqual([])
      expect(x.count(WS)).toBe(0)
      await click(button(threadColumn(), T.RETRY))
      expect(within(threadColumn()).queryByText('本文2')).not.toBeNull()
      expect(threadBox().value).toBe(TEXT)
    })
  })
})

describe('表 2 会話が読めない（A5）のあとの、一覧の答え', () => {
  // 一覧の返事を待たせた形で、T1〜T3 の A5 まで進める。返す関数で、一覧の返事が来る。
  const places = {
    T1: async (change: (x: X) => void) => {
      const x = setup()
      let list = () => {}
      await closedCheck(x, () => {
        change(x)
        list = x.slow(WS)
      })
      return { x, list, text: TEXT, back: () => backInThread(x) }
    },
    T2: async (change: (x: X) => void) => {
      const x = setup(many())
      let list = () => {}
      await editCheck(x, () => {
        change(x)
        list = x.slow(WS)
      })
      return { x, list, text: EDIT, back: () => backInEdit(x) }
    },
    T3: async (change: (x: X) => void) => {
      const x = setup()
      let list = () => {}
      await columnCheck(x, () => {
        change(x)
        list = x.slow(WS)
      })
      return { x, list, text: TEXT, back: () => backInThread(x) }
    },
  }
  const names = ['T1', 'T2', 'T3'] as const

  it.each(names)('会話が消えた：「抜けました」の枠に文が出て、入り直すと元の場所に戻る /L1/%s', async (t) => {
    const { list, text, back } = await places[t]((x) => x.leave())
    await release(list)
    await later(300)
    expect(leftNotice()).not.toBeNull()
    expect(readonlyTexts()).toContain(text)
    expect(lost()).toEqual([])
    await back()
  })

  it.each([
    ['退出させられた', 'T1', '「開発チーム」から退出になりました', (x: X): void => x.kick()],
    ['退出させられた', 'T2', '「開発チーム」から退出になりました', (x: X): void => x.kick()],
    ['退出させられた', 'T3', '「開発チーム」から退出になりました', (x: X): void => x.kick()],
    ['自分でやめた', 'T1', '「開発チーム」をやめました', (x: X): void => x.quit()],
    ['自分でやめた', 'T2', '「開発チーム」をやめました', (x: X): void => x.quit()],
    ['自分でやめた', 'T3', '「開発チーム」をやめました', (x: X): void => x.quit()],
  ] as const)('%s：退出の画面に文が出て、招待し直されると元の場所に戻る /L2/%s', async (_how, t, title, change) => {
    const { list, text, back } = await places[t](change)
    await release(list)
    await later(300)
    expect(screen.queryByRole('heading', { name: title })).not.toBeNull()
    expect(readonlyTexts()).toContain(text)
    await back()
  })

  it('まだ入っている：1 回だけ聞き直し、元の場所に残る /L3/T1', async () => {
    const { x, list } = await places.T1((y) => y.leave())
    x.rejoin()
    await release(list)
    await later(60_000)
    expect(lost()).toEqual([])
    expect(x.count(replies(2))).toBe(1)
    expect(x.count(WS)).toBe(1)
    await openThread()
    expect(threadBox().value).toBe(TEXT)
  })
  it('まだ入っていると出たが、聞き直しも会話が読めない：止まり、次のつなぎ直しで聞く /L3/T1', async () => {
    const { x, list } = await places.T1((y) => y.leave())
    // 一覧を読む瞬間だけ入っていた（入り直して、またすぐ抜けた）。
    x.w.channels = [general, secret]
    await release(list)
    await later(60_000)
    expect(x.count(replies(2))).toBe(1)
    // 頼むのは最初に断られた時の 1 回だけ（聞き直しが断られても頼まない。K6）。
    expect(x.count(WS)).toBe(1)
    expect(lost()).toEqual([])
    x.rejoin()
    x.mark()
    lineBack()
    await later(300)
    expect(x.count(replies(2))).toBe(1)
    expect(lost()).toEqual([])
    await openThread()
    expect(threadBox().value).toBe(TEXT)
  })
  it('まだ入っている：枠のまま。「もう一度試す」で戻る /L3/T2', async () => {
    const { x, list } = await places.T2((y) => y.leave())
    x.rejoin()
    await release(list)
    await later(300)
    expect(lost()).toEqual([])
    expect(notLoaded()).not.toBeNull()
    await click(screen.getByRole('button', { name: 'もう一度試す' }))
    await until(() => expect(editBoxes()).toEqual([EDIT]))
    expect(notLoaded()).toBeNull()
  })
  it('まだ入っている：列を読み直して、書きかけが出る /L3/T3', async () => {
    const { x, list } = await places.T3((y) => y.leave())
    expect(inColumn(CONV_GONE)).not.toBeNull()
    x.rejoin()
    await release(list)
    await later(5_000)
    expect(within(threadColumn()).queryByText('本文2')).not.toBeNull()
    expect(threadBox().value).toBe(TEXT)
    expect(lost()).toEqual([])
    expect(x.count(replies(2))).toBe(1)
  })

  it.each(names)('届かない・500：文は残り、一覧が読めた時に「抜けました」の枠に出る /L4/%s', async (t) => {
    const { x, list, text, back } = await places[t]((y) => y.leave())
    x.failOnce(WS)
    await release(list)
    expect(lost()).toEqual([])
    expect(leftNotice()).toBeNull()
    if (t === 'T2') {
      expect(notLoaded()).not.toBeNull()
    }
    if (t === 'T3') {
      expect(inColumn(CONV_GONE)).not.toBeNull()
    }
    await later(2_100)
    await later(300)
    expect(leftNotice()).not.toBeNull()
    expect(readonlyTexts()).toContain(text)
    await back()
  })
})

describe('表 3 閉じたスレッドの確かめの入口', () => {
  // 入口ごとに、確かめの答えが来た所まで進める。
  const openAndWrite = async () => {
    await start()
    await openThread()
    await type(threadBox(), TEXT)
  }
  // 1 回目の確かめが 500 の所まで。
  const failedCheck = (x: X) => closedCheck(x, () => {}, down)
  const entries: [string, string, (x: X, change: () => void) => Promise<void>][] = [
    ['会話を開いた', 'E1', (x, change) => closedCheck(x, change)],
    [
      'スレッドを閉じた（線が切れている）',
      'E2',
      async (x, change) => {
        await openAndWrite()
        await offlineClose(x, change)
      },
    ],
    [
      '別のスレッドへ移った（線が切れている）',
      'E3',
      async (x, change) => {
        await openAndWrite()
        lineDown()
        change()
        x.mark()
        await click(replyButton(3))
        await flush(8)
      },
    ],
    [
      '送信が届かずに終わった',
      'E4',
      async (x, change) => {
        await openAndWrite()
        const post = x.hold(POST)
        fireEvent.keyDown(threadBox(), { key: 'Enter' })
        await until(() => expect(post.hit).toBe(true))
        await closeThread()
        lineDown()
        change()
        x.mark()
        await release(() => post.go(offline))
      },
    ],
    [
      '送信が断られて終わった（サーバーが会話・親を見る前に断る。長すぎる文など）',
      'E8',
      async (x, change) => {
        await openAndWrite()
        const post = x.hold(POST)
        fireEvent.keyDown(threadBox(), { key: 'Enter' })
        await until(() => expect(post.hit).toBe(true))
        await closeThread()
        lineDown()
        change()
        x.mark()
        await release(() => post.go(() => json(422, { code: 'validation', message: '入力を確かめてください', fields: { body: '長すぎます' } })))
        expect(x.count(replies(2))).toBe(1)
      },
    ],
    [
      'つなぎ直し（確かめの答えが、一覧より先）',
      'E5',
      async (x, change) => {
        await failedCheck(x)
        lineDown()
        change()
        x.mark()
        const list = x.slow(WS)
        lineBack()
        await later(300)
        expect(x.count(replies(2))).toBe(1)
        await release(list)
      },
    ],
    [
      'つなぎ直し（一覧の答えが先）',
      'E5',
      async (x, change) => {
        await failedCheck(x)
        lineDown()
        change()
        x.mark()
        const h = x.hold(replies(2))
        lineBack()
        await later(300)
        expect(h.hit).toBe(true)
        await release(() => h.go())
      },
    ],
    [
      '聞き直しのタイマー（2 秒）',
      'E6',
      async (x, change) => {
        await failedCheck(x)
        change()
        x.mark()
        await later(2_100)
        expect(x.count(replies(2))).toBe(1)
      },
    ],
    [
      '本流が読めなくなって、また出た',
      'E7',
      async (x, change) => {
        await openAndWrite()
        await closeThread()
        await go(8)
        x.failOnce(MAIN)
        await go(7)
        const h = x.hold(replies(2))
        await click(screen.getByRole('button', { name: 'もう一度試す' }))
        await until(() => expect(h.hit).toBe(true))
        change()
        x.mark()
        await release(() => h.go())
      },
    ],
  ]

  it.each(entries)('%s：抜けた → 枠へ移らず、入り直すと元の場所にある /%s/A5', async (_name, id, enter) => {
    const x = setup()
    await enter(x, () => x.leave())
    await later(300)
    expect(lost()).toEqual([])
    if (id === 'E4') {
      // 送れなかった文は、「もう一度送る」のまま戻る。
      await comeBack(x)
      expect(lost()).toEqual([])
      await openThread()
      expect(within(threadColumn()).queryByRole('button', { name: 'もう一度送る' })).not.toBeNull()
      expect(within(threadColumn()).queryByText(TEXT)).not.toBeNull()
      return
    }
    if (id === 'E8') {
      // 断られた文は、薄いメッセージのまま戻る（L-204）。入力欄に戻せる。
      await comeBack(x)
      expect(lost()).toEqual([])
      await openThread()
      await click(button(threadColumn(), '入力欄に戻す'))
      expect(threadBox().value).toBe(TEXT)
      return
    }
    await backInThread(x)
  })

  it.each(entries)('%s：メッセージがない → 枠へ移る /%s/A4', async (_name, _id, enter) => {
    const x = setup()
    await enter(x, () => x.vanish(2))
    await later(300)
    expect(lostTexts()).toEqual([TEXT])
    expect(draft(2).body).toBe('')
    expect(draft(2).pending).toBeNull()
  })
})

describe('表 4 残っている物（線が切れている間に起きて、スレッドを閉じる）', () => {
  // 入り直して、スレッドを開く所まで。枠はない。
  async function reopen(x: X) {
    expect(lost()).toEqual([])
    await later(300)
    await comeBack(x)
    expect(lost()).toEqual([])
    await openThread()
  }
  async function prepare(write: () => Promise<void>) {
    await start()
    await openThread()
    await write()
  }

  it('文：入力欄に戻る /D1/A5', async () => {
    const x = setup()
    await prepare(() => type(threadBox(), TEXT))
    await offlineClose(x, () => x.leave())
    expect(x.count(WS)).toBe(1)
    await reopen(x)
    expect(threadBox().value).toBe(TEXT)
  })
  it('文：枠 /D1/A4', async () => {
    const x = setup()
    await prepare(() => type(threadBox(), TEXT))
    await offlineClose(x, () => x.vanish(2))
    expect(lost()).toEqual([{ text: TEXT, files: [] }])
    expect(x.count(WS)).toBe(0)
  })

  const textAndFile = async () => {
    await type(threadBox(), TEXT)
    await attach()
  }
  it('文と添付：両方戻る /D2/A5', async () => {
    const x = setup()
    await prepare(textAndFile)
    await offlineClose(x, () => x.leave())
    await reopen(x)
    expect(threadBox().value).toBe(TEXT)
    expect(previewNames(threadColumn())).toEqual([NAME])
  })
  it('文と添付：枠に文とファイル名 /D2/A4', async () => {
    const x = setup()
    await prepare(textAndFile)
    await offlineClose(x, () => x.vanish(2))
    expect(lost()).toEqual([{ text: TEXT, files: [NAME] }])
  })

  it('添付だけ：戻る /D3/A5', async () => {
    const x = setup()
    await prepare(() => attach())
    await offlineClose(x, () => x.leave())
    await reopen(x)
    expect(previewNames(threadColumn())).toEqual([NAME])
  })
  it('添付だけ：枠にファイル名 /D3/A4', async () => {
    const x = setup()
    await prepare(() => attach())
    await offlineClose(x, () => x.vanish(2))
    expect(lost()).toEqual([{ text: '', files: [NAME] }])
  })

  it('アップロードの途中：残る /D3a/A5', async () => {
    const x = setup()
    await prepare(() => attach(false))
    await offlineClose(x, () => x.leave())
    await reopen(x)
    expect(previewNames(threadColumn())).toEqual([NAME])
  })
  it('アップロードの途中：枠にファイル名 /D3a/A4', async () => {
    const x = setup()
    await prepare(() => attach(false))
    await offlineClose(x, () => x.vanish(2))
    expect(lost()).toEqual([{ text: '', files: [NAME] }])
  })
  // アップロードの途中で読み込み直して、名前だけが残った形。
  const interrupted = async () => {
    await attach(false)
    cleanup()
    resetAttachmentUploadsForTest()
    await start()
    await openThread()
    expect(threadColumn().textContent).toContain(`アップロードの途中だったファイルがあります：${NAME}`)
  }
  it('途中で切れた名前だけ：残る /D3a/A5', async () => {
    const x = setup()
    await prepare(interrupted)
    await offlineClose(x, () => x.leave())
    await reopen(x)
    expect(threadColumn().textContent).toContain(`アップロードの途中だったファイルがあります：${NAME}`)
  })
  it('途中で切れた名前だけ：枠にファイル名 /D3a/A4', async () => {
    const x = setup()
    await prepare(interrupted)
    await offlineClose(x, () => x.vanish(2))
    expect(lost()).toEqual([{ text: '', files: [NAME] }])
  })

  // 使えない添付で断られて、「入力欄に戻す」で戻した（添付だけ）。
  const refused = (x: X) => async () => {
    await attach()
    x.s.refuseAttachments = true
    await click(button(threadColumn(), '送信'))
    x.s.refuseAttachments = false
    await click(button(threadColumn(), '入力欄に戻す'))
    expect(previewNames(threadColumn())).toEqual([NAME])
  }
  it('断られて戻った添付だけ：残る /D3b/A5', async () => {
    const x = setup()
    await prepare(refused(x))
    await offlineClose(x, () => x.leave())
    await reopen(x)
    expect(previewNames(threadColumn())).toEqual([NAME])
  })
  it('断られて戻った添付だけ：枠にファイル名 /D3b/A4', async () => {
    const x = setup()
    await prepare(refused(x))
    await offlineClose(x, () => x.vanish(2))
    expect(lost()).toEqual([{ text: '', files: [NAME] }])
  })

  const failedSend = (x: X) => async () => {
    await type(threadBox(), TEXT)
    x.failOnce(POST, offline)
    fireEvent.keyDown(threadBox(), { key: 'Enter' })
    await flush(8)
    expect(within(threadColumn()).queryByRole('button', { name: 'もう一度送る' })).not.toBeNull()
  }
  it('送れなかった文：「もう一度送る」がある /D4/A5', async () => {
    const x = setup()
    await prepare(failedSend(x))
    await offlineClose(x, () => x.leave())
    await reopen(x)
    expect(within(threadColumn()).queryByRole('button', { name: 'もう一度送る' })).not.toBeNull()
    expect(within(threadColumn()).queryByText(TEXT)).not.toBeNull()
  })
  it('送れなかった文：枠 /D4/A4', async () => {
    const x = setup()
    await prepare(failedSend(x))
    await offlineClose(x, () => x.vanish(2))
    expect(lost()).toEqual([{ text: TEXT, files: [] }])
    expect(draft(2).pending).toBeNull()
  })

  it.each([
    ['送信の答え（会話が読めない）で断られた文として残り、入り直すと入力欄に戻せる', 'A5'],
    ['送信の答え（parent_not_found）で枠へ移る', 'A4'],
  ])('送っている途中：%s /D5/%s', async (_name, a) => {
    const x = setup()
    const post = x.hold(POST)
    await prepare(async () => {
      await type(threadBox(), TEXT)
      fireEvent.keyDown(threadBox(), { key: 'Enter' })
      await until(() => expect(post.hit).toBe(true))
    })
    await offlineClose(x, () => (a === 'A5' ? x.leave() : x.vanish(2)))
    // 返事を待つ間は、動かさない。
    expect(lost()).toEqual([])
    expect(draft(2).pending?.body).toBe(TEXT)
    await release(() => post.go())
    if (a === 'A4') {
      expect(lostTexts()).toEqual([TEXT])
      return
    }
    await reopen(x)
    await click(button(threadColumn(), '入力欄に戻す'))
    expect(threadBox().value).toBe(TEXT)
  })

  const withMyReply = () => setup([...trange(1, 5), rep(1001, 2, { user: taroUser })])
  const editReply = async (text = EDIT) => {
    await click(button(replyRowWith('返信1001'), '編集'))
    await type(threadColumn().querySelector('.msg-edit textarea') as HTMLElement, text)
    expect(editBoxes()).toEqual([text])
  }
  it('スレッドの中の編集：編集の欄に戻る /D6/A5', async () => {
    const x = withMyReply()
    await prepare(() => editReply())
    await offlineClose(x, () => x.leave())
    await reopen(x)
    await later(300)
    expect(editBoxes()).toEqual([EDIT])
  })
  it('スレッドの中の編集：枠 /D6/A4', async () => {
    const x = withMyReply()
    await prepare(() => editReply())
    await offlineClose(x, () => x.vanish(2))
    expect(lostTexts()).toEqual([EDIT])
  })

  it('もう枠にある文：枠に 1 つのまま /D7/A5', async () => {
    const x = withMyReply()
    await prepare(async () => {
      // 直しかけの返信が、ほかで消された（スレッドの列の枠に出る）。親は生きている。
      await editReply()
      x.w.deleteExt(1001)
      push(noticeOf(x.w))
      await later(300)
      expect(lostTexts()).toEqual([EDIT])
    })
    await offlineClose(x, () => x.leave())
    expect(lostTexts()).toEqual([EDIT])
    await comeBack(x)
    expect(lostTexts()).toEqual([EDIT])
  })
  it('もう枠にある文：枠に足す。同じ文でも、書いた回数だけ足す（L-204 の K6） /D7/A4', async () => {
    const x = setup()
    // 手で打った、ない番号のスレッドは、読み込み中だけ文を書ける（J6）。書いて閉じる → 枠。これを 3 回。
    const writeAndClose = async (text: string) => {
      await type(threadBox(), text)
      await closeThread()
      await flush(8)
    }
    x.hold(replies(99))
    await start('/w/3/c/7?thread=99')
    await writeAndClose(TEXT)
    expect(lostTexts()).toEqual([TEXT])
    for (const [text, expected] of [
      [TEXT, [TEXT, TEXT]],
      ['別の文', [TEXT, TEXT, '別の文']],
    ] as [string, string[]][]) {
      x.hold(replies(99))
      await browserPush('/w/3/c/7?thread=99')
      await until(() => expect(replyInput()).not.toBeNull())
      await writeAndClose(text)
      expect(lostTexts()).toEqual(expected)
    }
  })

  // 閉じる（E2）では 1 つの親しか確かめないので、会話を開いた時（E1）で 3 つまとめて確かめる。
  async function threeParents(x: X, change: () => void) {
    await start()
    for (const n of [2, 3, 4]) {
      await openThread(n)
      await type(threadBox(), `${TEXT}${n}`)
      await closeThread()
    }
    await go(8)
    const holds = [2, 3, 4].map((n) => x.hold(replies(n)))
    await go(7)
    await until(() => expect(holds.every((h) => h.hit)).toBe(true))
    change()
    x.mark()
    await release(...holds.map((h) => () => h.go()))
  }
  it('書きかけのある親が 3 つ：3 つとも残り、一覧の読み直しは 1 回 /D8/A5', async () => {
    const x = setup()
    let list = () => {}
    await threeParents(x, () => {
      x.leave()
      list = x.slow(WS)
    })
    expect(lost()).toEqual([])
    expect(x.count(WS)).toBe(1)
    await release(list)
    await later(300)
    await comeBack(x)
    for (const n of [2, 3, 4]) {
      await openThread(n)
      expect(threadBox().value).toBe(`${TEXT}${n}`)
      await closeThread()
    }
  })
  it('書きかけのある親が 3 つ：ない親の分だけ移る /D8/A4', async () => {
    const x = setup()
    await threeParents(x, () => x.vanish(3))
    expect(lostTexts()).toEqual([`${TEXT}3`])
    expect(x.count(WS)).toBe(0)
    for (const n of [2, 4]) {
      await openThread(n)
      expect(threadBox().value).toBe(`${TEXT}${n}`)
      await closeThread()
    }
  })
})

describe('表 5 書く操作の答え', () => {
  const answers = [
    ['A4', T.NOT_FOUND, 0],
    ['A5', CONV_GONE, 1],
  ] as const
  // 削除・リアクションの失敗は、サーバーの理由をそのまま出す（L-191 の T6。前は、A5 だけ画面の決まった文だった）。
  const reasonOf = (a: 'A4' | 'A5') => (a === 'A4' ? T.NOT_FOUND : '見つかりません')
  // 操作の返事が来る時の様子にする。A5 は、一覧の返事を待たせて、その場の文を見る。
  function change(x: X, a: 'A4' | 'A5') {
    if (a === 'A4') {
      x.vanish(2)
      return
    }
    x.leave()
    x.slow(WS)
  }
  const start2 = async () => {
    const x = setup([tmk(1), withR(tmk(2), R('👍', jiroUser)), ...trange(3, 5)])
    await start()
    return x
  }

  it.each(answers)('文を出し、書きかけは残す /%s/編集', async (a, text, reads) => {
    const x = await start2()
    await click(button(mainRowWith('本文2'), '編集'))
    await type(document.querySelector('.msg-edit textarea') as HTMLElement, EDIT)
    change(x, a)
    x.mark()
    await click(screen.getByRole('button', { name: '保存' }))
    expect(screen.queryByText(text)).not.toBeNull()
    expect(editBoxes()).toEqual([EDIT])
    expect(mainDraft().edit?.body).toBe(EDIT)
    expect(lost()).toEqual([])
    expect(x.count(WS)).toBe(reads)
  })

  it.each(answers)('窓の中に文を出す /%s/削除', async (a, _text, reads) => {
    const x = await start2()
    await click(button(mainRowWith('本文2'), '削除'))
    change(x, a)
    x.mark()
    await click(screen.getByRole('button', { name: '削除する' }))
    expect(within(screen.getByRole('alertdialog')).queryByText(`メッセージを削除できませんでした。${reasonOf(a)}`)).not.toBeNull()
    expect(x.count(WS)).toBe(reads)
  })

  it.each(answers)('枠に文を出す（行の下には出さない。L-203 の Q-938） /%s/リアクション', async (a, _text, reads) => {
    const x = await start2()
    const press = button(mainRowWith('本文2'), '👍 1 人')
    change(x, a)
    x.mark()
    await click(press)
    expect(screen.queryByText(`#secret の 👍 を付けられませんでした。${reasonOf(a)}`)?.closest('.away-notices') ?? null).not.toBeNull()
    expect(x.count(WS)).toBe(reads)
  })

  it('返事を待つ間に離れた：共通の枠に文、次に開くと相手探しが枠へ移す /A4/編集', async () => {
    const x = await start2()
    await click(button(mainRowWith('本文2'), '編集'))
    await type(document.querySelector('.msg-edit textarea') as HTMLElement, EDIT)
    const h = x.hold(new RegExp(`^POST ${C7}/2/edit$`))
    await click(screen.getByRole('button', { name: '保存' }))
    await go(8)
    x.vanish(2)
    x.mark()
    await release(() => h.go())
    expect(
      screen.queryByText(
        '#secret のメッセージを編集できませんでした。このメッセージは見つかりません。 書きかけは、その会話を開くと残っています。',
      ),
    ).not.toBeNull()
    expect(x.count(WS)).toBe(0)
    await go(7)
    await later(300)
    expect(lostTexts()).toEqual([EDIT])
  })
})

describe('版の入れ替え：新しい画面 × 古いサーバー（本当にない番号でも not_found）', () => {
  it('閉じたスレッド：移さず、1 回聞き直して止まる。新しいサーバーにつなぎ直すと移る /V2', async () => {
    const x = setup()
    x.s.old = true
    x.hold(replies(99))
    await start('/w/3/c/7?thread=99')
    await type(threadBox(), TEXT)
    x.mark()
    await closeThread()
    await later(60_000)
    expect(lost()).toEqual([])
    expect(draft(99).body).toBe(TEXT)
    // 閉じた時の確かめと、一覧を読めたあとの聞き直し。
    expect(x.count(replies(99))).toBe(2)
    expect(x.count(WS)).toBe(1)
    x.s.old = false
    lineBack()
    await later(300)
    expect(lostTexts()).toEqual([TEXT])
  })
  it('編集の相手探し：移さず、回り続けない。新しいサーバーに聞き直すと移る /V2', async () => {
    const x = setup(many())
    x.s.old = true
    await editCheck(x, () => x.vanish(2))
    await later(60_000)
    expect(lost()).toEqual([])
    expect(notLoaded()).not.toBeNull()
    expect(x.count(one(2))).toBe(0) // 数え始めたのは、最初の答えが返る前
    expect(x.count(WS)).toBe(1)
    x.s.old = false
    await click(screen.getByRole('button', { name: 'もう一度試す' }))
    expect(lostTexts()).toEqual([EDIT])
  })
  it('スレッドの列：移さず、回り続けない。新しいサーバーにつなぎ直すと移る /V2', async () => {
    const x = setup()
    x.s.old = true
    const h = x.hold(replies(99))
    await start('/w/3/c/7?thread=99')
    await type(threadBox(), TEXT)
    x.mark()
    await release(() => h.go())
    await later(60_000)
    expect(inColumn(CONV_GONE)).not.toBeNull()
    expect(lost()).toEqual([])
    expect(draft(99).body).toBe(TEXT)
    expect(x.count(replies(99))).toBe(1)
    expect(x.count(WS)).toBe(1)
    x.s.old = false
    lineBack()
    await later(300)
    expect(inColumn(T.NOT_FOUND)).not.toBeNull()
    expect(lostTexts()).toEqual([TEXT])
  })
})

// V1（古い画面 × 新しいサーバー）は、直す前の画面のコードでだけ動くので、ここには置けない。直す前のコードで 1 回動かした記録が docs/matrix-message-gone.md にある。
