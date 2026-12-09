// ログインしたあとに戻る場所（C-01）の扱い。

// ログインしたあとの、普通の行き先。
export const HOME_PATH = '/'

// 戻り先として受け取った文字を、安全な「このアプリの中の場所」に直す。
// 戻り先は URL に付いて来るので、誰でも好きな文字を入れたリンクを作れる。
// 外のサイトを指すものをそのまま使うと、「このアプリのログインの画面」から、偽物のサイトへ送り込めてしまう。
export function safeNext(raw: string | null): string {
  if (raw === null || raw === '') {
    return HOME_PATH
  }
  // このアプリの中の場所は、/ で始まる。
  // // や /\ で始まるものは、ブラウザが「別のサイト」と読むので断る。
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) {
    return HOME_PATH
  }
  // 改行などの見えない文字が入っているものは断る（ブラウザが取り除いて、別の意味の URL になることがある）。
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return HOME_PATH
    }
  }

  let url: URL
  try {
    url = new URL(raw, window.location.origin)
  } catch {
    return HOME_PATH
  }
  // 読んだ結果が、やはりこのアプリの場所であること。
  if (url.origin !== window.location.origin) {
    return HOME_PATH
  }
  // ログイン・登録の画面には戻さない（ログインした人はそこを開けないので、行ったり来たりになる）。
  // 大文字・% で書いた文字・終わりの / が違うだけのもの（/Login・/%6Cogin・/login/）も、同じ画面として扱う。
  let path = url.pathname
  try {
    path = decodeURIComponent(path)
  } catch {
    // % の書き方が壊れている。そのまま比べる。
  }
  path = path.toLowerCase().replace(/\/+$/, '')
  if (path === '/login' || path === '/signup') {
    return HOME_PATH
  }
  // ブラウザが整えたあとの形を、もう一度確かめる。
  // 「/.//warui.example」のような入力は、整えると「//warui.example」になり、上の最初の確かめをすり抜ける。
  const result = url.pathname + url.search + url.hash
  if (!result.startsWith('/') || result.startsWith('//') || result.startsWith('/\\')) {
    return HOME_PATH
  }
  return result
}

// ログインの画面への行き先を、戻り先つきで作る。
// forUserId は、その戻り先が「誰の画面のものか」。開いていた画面でログインが切れて移るときに付ける。
// 付いているとき、別の人がログインしたら、戻り先を使わない（前の人の場所に送らない。F-02）。
export function loginPathWithNext(next: string, forUserId?: number): string {
  const safe = safeNext(next)
  if (safe === HOME_PATH) {
    return '/login'
  }
  const owner = forUserId === undefined ? '' : `&for=${forUserId}`
  return `/login?next=${encodeURIComponent(safe)}${owner}`
}

// ログインしたあとの行き先を決める。
// next は戻り先、forRaw は「誰の戻り先か」（URL の for。なければ null）、userId は今ログインした人。
export function destinationAfterLogin(next: string | null, forRaw: string | null, userId: number): string {
  // 「誰の戻り先か」が付いていて、今ログインした人と違うときは、戻り先を捨てて、普通の行き先へ。
  // 印が付いていない戻り先（自分で開いたリンク・招待リンクなど）は、誰がログインしても使う（C-01）。
  if (forRaw !== null && forRaw !== String(userId)) {
    return HOME_PATH
  }
  return safeNext(next)
}

// 登録の画面とログインの画面を行き来するリンクに、戻り先と「誰の戻り先か」を持ちこす。
export function carryNext(path: '/login' | '/signup', searchParams: URLSearchParams): string {
  const next = searchParams.get('next')
  if (next === null) {
    return path
  }
  const forRaw = searchParams.get('for')
  const owner = forRaw === null ? '' : `&for=${encodeURIComponent(forRaw)}`
  return `${path}?next=${encodeURIComponent(next)}${owner}`
}
