import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from './App.tsx'

// fetch をにせものにして、サーバーの答えを決める。
function stubFetch(impl: () => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(impl))
}

describe('App（土台の画面）', () => {
  it('答えが返るまでは「確かめています」と出す', () => {
    // いつまでも答えないサーバー。
    stubFetch(() => new Promise<Response>(() => {}))
    render(<App />)
    expect(screen.getByRole('status')).toHaveTextContent('サーバーを確かめています')
  })

  it('サーバーが 200 を返したら「動いています」と出す', async () => {
    stubFetch(() => Promise.resolve(new Response('{"status":"ok"}', { status: 200 })))
    render(<App />)
    expect(await screen.findByText('サーバーと DB は動いています。')).toBeInTheDocument()
  })

  it('サーバーが 503 を返したら、DB につながらないことをエラーとして出す', async () => {
    stubFetch(() => Promise.resolve(new Response('{"status":"db_down"}', { status: 503 })))
    render(<App />)
    expect(await screen.findByRole('alert')).toHaveTextContent('DB につながりません')
  })

  it('サーバーに届かないときは、そのことをエラーとして出す', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')))
    render(<App />)
    expect(await screen.findByRole('alert')).toHaveTextContent('サーバーに届きません')
  })

  it('あいだの仕組みが 502 を返したときも、「届かない」として出す', async () => {
    stubFetch(() => Promise.resolve(new Response('', { status: 502 })))
    render(<App />)
    expect(await screen.findByRole('alert')).toHaveTextContent('サーバーに届きません')
  })
})
