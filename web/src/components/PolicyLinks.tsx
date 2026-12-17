// 利用規約（S-10）・プライバシーポリシー（S-09）へのリンク（機能定義書 A-20・Q-351・Q-353）。
// 新しいタブで開く（このタブの入力・フォーカス・URL を変えない）。開いた先がこのタブを書き換えられないよう、
// どこから来たかも送らないよう、rel を付ける（Q-104 と同じ決まり）。
// 行き先の表（react-router）を通さないふつうのリンクにする（新しいタブで開くので、このタブは移らない）。

function PolicyLink({ to, label }: { to: '/terms' | '/privacy'; label: string }) {
  return (
    <a href={to} target="_blank" rel="noopener noreferrer" aria-label={`${label}（新しいタブで開きます）`}>
      {label}
    </a>
  )
}

// 登録の画面（S-01）の、同意の一文（Q-350）。
export function PolicyConsent() {
  return (
    <p className="sub policy-consent">
      登録すると、
      <PolicyLink to="/terms" label="利用規約" />
      と
      <PolicyLink to="/privacy" label="プライバシーポリシー" />
      に同意したものとします（どちらも新しいタブで開きます）。
    </p>
  )
}

// ログインの画面（S-02）・自分の設定（S-08）の、2 つのリンクの並び（Q-353）。
export function PolicyLinks() {
  return (
    <p className="sub policy-links">
      <PolicyLink to="/terms" label="利用規約" />
      {' '}
      <PolicyLink to="/privacy" label="プライバシーポリシー" />
      （どちらも新しいタブで開きます）
    </p>
  )
}
