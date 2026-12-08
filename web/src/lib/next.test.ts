import { describe, expect, it } from 'vitest'
import { loginPathWithNext, safeNext } from './next.ts'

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
})
