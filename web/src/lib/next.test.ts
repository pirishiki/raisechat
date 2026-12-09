import { describe, expect, it } from 'vitest'
import { carryNext, destinationAfterLogin, loginPathWithNext, safeNext } from './next.ts'

describe('safeNext（ログインしたあとの戻り先）', () => {
  it.each([
    ['/workspaces/new', '/workspaces/new'],
    ['/invite/abc123', '/invite/abc123'],
    ['/w/1/c/2?x=1#m5', '/w/1/c/2?x=1#m5'],
    // /login・/signup に似ているだけの、別の場所。
    ['/login-help', '/login-help'],
    ['/loginx', '/loginx'],
    ['/w/1/login', '/w/1/login'],
    ['/signup2?x=1', '/signup2?x=1'],
    // 「.」の区切りは、整えた形で返す。
    ['/a/./b/../c', '/a/c'],
  ])('アプリの中の場所 %s は、そのまま使う', (raw, want) => {
    expect(safeNext(raw)).toBe(want)
  })

  it.each([
    [null],
    [''],
    ['https://warui.example/'],
    ['//warui.example/'],
    ['/\\warui.example/'],
    ['\\\\warui.example/'],
    ['javascript:alert(1)'],
    ['workspaces/new'],
    ['/\t/warui.example/'],
    ['/\n/warui.example/'],
    [' /workspaces/new'],
    // ブラウザが整えると「//warui.example」になるもの。
    ['/.//warui.example'],
    ['/..//warui.example'],
    ['/a/..//warui.example'],
    ['/%2e//warui.example'],
    ['/./\\warui.example'],
    ['/.//warui.example?x=1#y'],
    // ログイン・登録の画面には戻さない。
    ['/login'],
    ['/signup?next=/x'],
    ['/login/'],
    ['/Login'],
    ['/%6Cogin'],
    ['/SIGNUP//?x=1'],
    ['/login%2F'],
    ['/%4cOGIN/'],
    ['/login/.'],
    ['/./login'],
    ['/a/../login'],
  ])('外のサイトや使えない場所 %j は、ふつうの行き先にする', (raw) => {
    expect(safeNext(raw)).toBe('/')
  })
})

describe('loginPathWithNext', () => {
  it('戻り先を付ける', () => {
    expect(loginPathWithNext('/invite/abc?x=1')).toBe('/login?next=%2Finvite%2Fabc%3Fx%3D1')
  })

  it('ふつうの行き先のときは、戻り先を付けない', () => {
    expect(loginPathWithNext('/')).toBe('/login')
  })

  it('だれの戻り先かを渡すと、その人の番号も付ける', () => {
    expect(loginPathWithNext('/w/3/c/7', 1)).toBe('/login?next=%2Fw%2F3%2Fc%2F7&for=1')
  })

  it('ふつうの行き先のときは、人の番号も付けない', () => {
    expect(loginPathWithNext('/', 1)).toBe('/login')
  })
})

describe('destinationAfterLogin（ログインしたあとの行き先）', () => {
  it('人の印がない戻り先は、だれがログインしても使う', () => {
    expect(destinationAfterLogin('/invite/abc', null, 2)).toBe('/invite/abc')
  })

  it('人の印が、ログインした人と同じなら、戻り先を使う', () => {
    expect(destinationAfterLogin('/w/3/c/7', '1', 1)).toBe('/w/3/c/7')
  })

  it.each(['2', '', 'abc', '01', '1 ', '1.0'])('人の印 %j が、ログインした人（1）とちがうなら、ふつうの行き先にする', (forRaw) => {
    expect(destinationAfterLogin('/w/3/c/7', forRaw, 1)).toBe('/')
  })

  it('人の印が合っていても、外のサイトには送らない', () => {
    expect(destinationAfterLogin('https://warui.example/', '1', 1)).toBe('/')
  })

  it('戻り先がないときは、ふつうの行き先', () => {
    expect(destinationAfterLogin(null, null, 1)).toBe('/')
  })
})

describe('carryNext（登録とログインを行き来するリンク）', () => {
  it('戻り先がなければ、何も付けない', () => {
    expect(carryNext('/signup', new URLSearchParams(''))).toBe('/signup')
  })

  it('戻り先を持ちこす', () => {
    expect(carryNext('/signup', new URLSearchParams('next=%2Finvite%2Fabc'))).toBe('/signup?next=%2Finvite%2Fabc')
  })

  it('人の印も持ちこす', () => {
    expect(carryNext('/login', new URLSearchParams('next=%2Fw%2F3&for=1'))).toBe('/login?next=%2Fw%2F3&for=1')
  })

  it('戻り先がないのに人の印だけあるときは、何も付けない', () => {
    expect(carryNext('/login', new URLSearchParams('for=1'))).toBe('/login')
  })
})
