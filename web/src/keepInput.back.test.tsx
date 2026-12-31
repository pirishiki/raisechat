import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { readMessageDraft } from './lib/messageDrafts.ts'
import { closeBrowserApp, installBrowser, openBrowserApp, quiet, resetBrowser } from './test/browserHistory.tsx'
import { currentLocation } from './test/helpers.tsx'
import { interruptClick, interruptInput } from './test/interrupt.ts'
import { installViewport, makeMobileWorld, setupMobileSuite } from './test/mobileWorld.tsx'

// 戻る先が捨てられていた「戻る」（失敗の知らせが、あとから届く）と、入力・押しが重なる場面（L-128）。
// テストの名前の終わりは、場面の一覧（docs/matrix-keep-input.md）のマスの名前。

setupMobileSuite()
afterEach(() => {
  closeBrowserApp()
  resetBrowser()
})

async function push(b: ReturnType<typeof installBrowser>, r: ReturnType<typeof openBrowserApp>, path: string) {
  await act(async () => {
    await r.navigate(path)
  })
  await waitFor(() => expect(currentLocation()).toBe(path))
  await quiet(b)
}

async function open(start: string, narrow: boolean) {
  installViewport(narrow)
  makeMobileWorld({ owner: true })
  const b = installBrowser(start)
  const r = openBrowserApp()
  await quiet(b)
  return { b, r }
}

describe('「戻る」の失敗と重なる', () => {
  it('戻る先が捨てられた「←」を押して、失敗が着く前に入れた文は残る /W2/K1', async () => {
    const { b, r } = await open('/me', true)
    await push(b, r, '/w/3')
    // 一覧から会話を押して開く（「←」が 1 つ戻る形になる）。
    fireEvent.click(await waitFor(() => document.querySelector<HTMLElement>('a[href="/w/3/c/9"]')!))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
    await quiet(b)
    const box = (await screen.findByRole('textbox', { name: 'メッセージ' })) as HTMLTextAreaElement
    b.drop(1)
    const cut = interruptInput()
    fireEvent.click(screen.getByRole('button', { name: /^一覧へ戻る/ }))
    fireEvent.input(box, { target: { value: '戻る途中の文' } })
    expect(box.isConnected).toBe(true)
    await quiet(b)
    await waitFor(() => expect(currentLocation()).toBe('/w/3'))
    cut.stop()
    expect(cut.count()).toBe(1)
    // 名指しの「戻る」が失敗して、置き換えで移った印（戻れていれば、1 つ前の 1 件にいる）。
    expect(b.at).toBe(2)
    expect(readMessageDraft(1, 9).body).toBe('戻る途中の文')
  })

  it('戻る先が捨てられた設定の「戻る」を押して、失敗が着く前にラジオを押しても、選びが残る /W2/K3', async () => {
    const { b, r } = await open('/w/3/c/7', false)
    fireEvent.click(await waitFor(() => document.querySelector<HTMLElement>('.ws-settings-link')!))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/settings'))
    await quiet(b)
    const radio = (await screen.findByRole('radio', { name: /^プライベート/ })) as HTMLInputElement
    b.drop(0)
    const cut = interruptClick()
    fireEvent.click(screen.getByRole('link', { name: '戻る' }))
    expect(radio.isConnected).toBe(true)
    fireEvent.click(radio)
    expect(radio.checked).toBe(true)
    await quiet(b)
    cut.stop()
    expect(cut.count()).toBe(1)
    // 失敗のあと置き換えでワークスペースの画面へ移る。開き直すと、押した種類が書きかけから出る。
    await waitFor(() => expect(currentLocation()).not.toBe('/w/3/settings'))
    expect(b.at).toBe(1)
    await push(b, r, '/w/3/settings')
    expect(((await screen.findByRole('radio', { name: /^プライベート/ })) as HTMLInputElement).checked).toBe(true)
  })
})

// 本物のブラウザーの一時保存（bfcache）は、同じ画面が止まって、そのまま戻る。jsdom ではできないので、
// 出る・戻るの合図（pagehide・pageshow の persisted）だけをまねる。本物は、GitHub の Chromium で確かめた（台本はリポジトリに入れていない）。
describe('一時保存の画面に戻ったあと（jsdom のまね）', () => {
  it('ほかのページから戻った合図のあと、キーなしで入れた文は、返事が重なっても残る /N6', async () => {
    const { b } = await open('/w/3/c/9', false)
    const box = (await screen.findByRole('textbox', { name: 'メッセージ' })) as HTMLTextAreaElement
    act(() => void window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    act(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    await quiet(b)
    // 同じ画面が続いている（作り直されていない）。
    expect(box.isConnected).toBe(true)
    const cut = interruptInput(() => window.dispatchEvent(new Event('focus')))
    fireEvent.input(box, { target: { value: '戻ったあとの文' } })
    await quiet(b)
    cut.stop()
    expect(cut.count()).toBe(1)
    expect(box.value).toBe('戻ったあとの文')
    expect(readMessageDraft(1, 9).body).toBe('戻ったあとの文')
  })
})
