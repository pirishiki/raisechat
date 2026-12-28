package httpapi

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// つなぎっぱなしの通信（WebSocket）の入り口（機能定義書の「2.1 すぐ届く仕組み」）。
//
// 線で送るのは、サーバーから画面への「知らせ」だけ（Q-36）。画面からは、何も送らない。

// 線を閉じるときの番号。4000 番台は、アプリが自由に決めてよい番号。
// 画面は、この番号を見て、ログインの状態を確かめ直す。
const (
	// ログインしていない・ログアウトした・札の期限が切れた。
	closeUnauthenticated websocket.StatusCode = 4401
	// 画面が思っている人と、ログインの札の人が違う（C-11）。
	closeUserChanged websocket.StatusCode = 4409
	// 1 人がつないでいる線が多すぎる（機能定義書の 2.1）。
	closeTooManyLines websocket.StatusCode = 4429
)

// 線の設定の、書かないときの値。
const (
	// 「聞こえる？」を送る間隔。画面は、25 秒何も届かないと、切れたものとして扱う（1 回逃しても待てる長さ。機能定義書の 2.1）。
	defaultPingInterval = 10 * time.Second
	// つないだままの線の札が、まだ使えるかを確かめる間隔。
	defaultSessionCheckInterval = time.Minute
	// 1 つ書くのを待つ長さ。これをこえたら、切れたものとして閉じる。
	// 部品が自分で書くもの（1002・Pong など）は、前の書きこみを 5 秒しか待たない。それより短くして、先に必ず片づける。
	// サーバーを止めるときの待ち（5 秒）の中で、閉じる番号を書き始めるためでもある。
	wsWriteTimeout = 4 * time.Second
	// 「聞こえる？」の返事を待つ長さの、書かないときの値（Options.PongTimeout）。これをこえたら、切れたものとして閉じる。
	wsPongTimeout = 10 * time.Second
	// 閉じ始めてから、番号を書いて相手の返事を待つまでの、全部の長さ。相手が何をしても、これで終わる。
	wsCloseTimeout = 4 * time.Second
	// 札の確かめ・知らせる相手の調べで、DB を待つ長さ。
	wsQueryTimeout = 3 * time.Second
)

type realtimeHandlers struct {
	auth     *authHandlers
	hub      *realtime.Hub
	messages *message.Service
	// チャンネルの一覧が変わったときに、知らせる相手を調べるのに使う。
	channels *channel.Service
	// 「聞こえる？」を送る間隔・その返事を待つ長さ・札を確かめる間隔。
	pingInterval         time.Duration
	pongTimeout          time.Duration
	sessionCheckInterval time.Duration
}

// sessionKey は、札から、線の集まりの中で札を見分ける文字を作る。
// 札そのものは、メモリーの中にも長く持たない（札は、持っている人をその人として扱う合言葉なので）。
func sessionKey(token string) string {
	if token == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// errWSClosing は、閉じる理由がもうあるので、書かずにやめたことを表す。
var errWSClosing = errors.New("線を閉じるところなので、書きません")

// wsPingFirstByte は、WebSocket の Ping のフレームの 1 バイト目（終わりの印＋種類 9）。
const wsPingFirstByte = 0x89

// wsRawConn は、生の線。WebSocket の Ping を書き終えたことだけを知らせる（部品の Ping は、書き終えたことを教えない）。
type wsRawConn struct {
	net.Conn
	pinged chan struct{} // 口は 1 つ分。受け取る人がいなくても、書く側を止めない
}

func (c *wsRawConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	// 部品は、フレーム 1 つを 1 回で書く（ためる大きさをこえる知らせだけは分ける）。
	if err == nil && len(p) > 0 && p[0] == wsPingFirstByte {
		select {
		case c.pinged <- struct{}{}:
		default:
		}
	}
	return n, err
}

// hijackKeeper は、つなぎっぱなしに切り替えるときの生の線を覚える、返事の口。
// 線の部品は生の線を外に見せないので、切り替え（Hijack）が通るときに覚えて、上の wsRawConn に包んで渡す。
type hijackKeeper struct {
	http.ResponseWriter
	raw *wsRawConn
	// refused は、切り替えずにふつうの返事で断るとき、番号を書く前に呼ぶ。
	refused func()
}

func (k *hijackKeeper) WriteHeader(code int) {
	if code != http.StatusSwitchingProtocols {
		k.refused()
	}
	k.ResponseWriter.WriteHeader(code)
}

func (k *hijackKeeper) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	raw, brw, err := http.NewResponseController(k.ResponseWriter).Hijack()
	if err != nil {
		return raw, brw, err
	}
	k.raw = &wsRawConn{Conn: raw, pinged: make(chan struct{}, 1)}
	// 書くほうの入れ物は、元の線に直接書くので、包んだ線に書くものに替える（切り替えの返事は、もう流し出してある）。
	// 読むほうは、もう届いている分が入っているかもしれないので、そのまま渡す。
	return k.raw, bufio.NewReadWriter(brw.Reader, bufio.NewWriter(k.raw)), nil
}

// closeWS は、番号を付けて線を閉じる。こちらから番号を書くのは、ここだけ。
//
// 部品の Close は、番号を書いたあと、相手が「これから送る」と名乗った長さを読み終えるまで、上限なしで待つ。
// 大きい長さを名乗って黙る相手がいると、いつまでも終わらない。先に生の線へ期限を付ければ、
// どの読み方・書き方で待っていても、期限で必ず終わる（部品は、この期限を消さない）。
func closeWS(conn *websocket.Conn, raw net.Conn, code websocket.StatusCode, reason string) {
	_ = raw.SetDeadline(time.Now().Add(wsCloseTimeout))
	_ = conn.Close(code, reason)
}

// serve は、線を 1 本受け付けて、閉じるまで知らせを送り続ける。
// どの状態で何が起きるとどう閉じるかは、設計書の「線を閉じるときの表」（docs/matrix-ws-close.md）。
func (h *realtimeHandlers) serve(w http.ResponseWriter, r *http.Request) {
	// この線を扱っている間は、集まりに「扱っている流れが 1 つある」と数えてもらう。
	// サーバーを止めるとき、閉じる番号（1001）を書き終えるまで、止めるのを少し待つため。
	// 数え始めるのは、つなぎっぱなしに切り替える（Accept）より前。切り替えた線は、サーバーの
	// 「処理中の呼び出しを待つ」対象から外れる。切り替えたあとに数え始めると、その短い間に止める合図が来たとき、
	// どちらにも待ってもらえず、番号を書く前にプログラムが終わる。
	h.hub.Enter()
	leave := sync.OnceFunc(h.hub.Leave)
	defer leave()

	// 先に、ログインしている人を調べる。札の期限をのばしたときは、「つなぎっぱなしに切り替える」返事に、
	// 新しい期限の Cookie が一緒に付く（切り替えたあとは、もう Cookie を書けない）。
	token := h.auth.sessionToken(r)
	user, loggedIn, authErr := h.auth.currentUser(w, r)
	if authErr != nil {
		// 札の確かめの失敗。原因が打ち切りなら書かない（機能定義書 2.5 の WebSocket）。
		reqctx.LogFailure(r.Context(), slog.LevelError, "線の札を確かめられませんでした", authErr)
	}
	// 乗っ取る前に相手がいなくなったら、乗っ取らずに終わる（見張りが 499・Info にする）。
	if reqctx.ClientGone(r.Context()) {
		return
	}

	// つなぎっぱなしに切り替える（HTTP の返事 101）。
	// ここで、どのサイトのページからの頼みか（Origin）を確かめる。宛先（Host）と違えば、403 で断る。
	// ブラウザは、よそのサイトのページからの頼みにも Cookie を付けることがある。確かめないと、
	// わなのページが、ログイン中の人の線をつないで、知らせをのぞける。
	// nil は「書かないときの値を使う」。Origin を広げる設定（OriginPatterns）は、足さない。
	// 断る返事は、書く前に本文の残りを待つことがある（body_wait.go）。切り替えていないので、サーバーの「処理中の呼び出し」に
	// 数えられている。集まりのほうは先に抜ける。抜けないと、止めるときに、ない線を待って「閉じ終わらない線」と記録する。
	keeper := &hijackKeeper{ResponseWriter: w, refused: leave}
	conn, err := websocket.Accept(keeper, r, nil)
	if err != nil {
		// 断る返事は、Accept がもう書いている。
		slog.InfoContext(r.Context(), "線をつなげませんでした", "error", err)
		return
	}
	// どの出口から出ても、線を必ず閉じる（もう閉じていれば、何もしない）。
	defer func() { _ = conn.CloseNow() }()

	// つないだあとで断る理由は、閉じる番号で伝える。
	// つなぐ前に HTTP の番号（401 など）で断ると、ブラウザの画面のプログラムには、理由が見えない。
	switch {
	case authErr != nil:
		// 記録は、乗っ取る前に書いた。
		closeWS(conn, keeper.raw, websocket.StatusInternalError, "internal")
		return
	case !loggedIn:
		closeWS(conn, keeper.raw, closeUnauthenticated, "unauthenticated")
		return
	}
	// 画面が「自分は、この人のつもり」と付けた番号（C-11）。付いていなければ、比べない。
	if raw := r.URL.Query().Get("user"); raw != "" {
		expected, ok := parseID(raw)
		if !ok {
			closeWS(conn, keeper.raw, websocket.StatusPolicyViolation, "bad user")
			return
		}
		if expected != user.ID {
			closeWS(conn, keeper.raw, closeUserChanged, "user_changed")
			return
		}
	}

	// 先に、線を集まりに登録する。hello を送るのは、そのあと。
	// 画面は、hello を受けてから、開いている会話を取り直す。登録の前に入ったメッセージは取り直しで読め、
	// 登録のあとに入ったメッセージは知らせで届く。順番が逆だと、その間に入ったメッセージを取りこぼす。
	sub := h.hub.Subscribe(user.ID, sessionKey(token))
	defer h.hub.Unsubscribe(sub)

	// 画面からは、何も送らない決まり。それでも、後ろで読み続ける流れが 1 つ要る。
	// 読んでいる間に、部品が「聞こえるよ」（Pong）や「閉じます」の合図を受け取ってくれる。
	//
	// 読む流れが知らせることは 2 つで、1 本の線では、どちらか 1 つしか起きない：
	//   - gotData：画面が、決まりを破って何か送ってきた（1008 で閉じる）。
	//   - ctx の終わり：何も届かないまま、読めなくなった（相手が閉じた・切れた）。
	// 届いたあとに読めなくなっても、ctx は終わらせない。両方起きると、どちらを先に見るかの運で、番号が消える。
	//
	// 中身は、ためずに捨てる。だから大きさの上限も外す：上限があると、部品がその場で線を切り、番号が届かないことがある。
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	gotData := make(chan struct{})
	conn.SetReadLimit(-1)
	go func() {
		_, first, err := conn.Reader(ctx)
		if err != nil {
			cancel()
			return
		}
		close(gotData) // 届き始めた時点で知らせる（終わりまで待つと、終わらない送り方で閉じられない）
		// 読むのをやめると、相手の「閉じます」も受け取れないので、読めなくなるまで捨て続ける。
		for m := first; err == nil; _, m, err = conn.Reader(ctx) {
			if _, err := io.Copy(io.Discard, m); err != nil {
				return
			}
		}
	}()

	// 線を閉じる出口。どの道から出ても、ここを 1 回だけ通る（番号を書く場所を 1 つにして、書き忘れる道をなくす）。
	// あとに登録した defer が先に動くので、上の cancel より前に番号を書ける（cancel が先だと、線がその場で切れる）。
	var closeCode websocket.StatusCode // 札を確かめて分かった番号。0 なら、まだない。
	var closeReason string
	defer func() {
		if closeCode == 0 {
			// 集まりのほうから閉じられた理由・画面から届いた印があれば、その番号にする。
			switch sub.Reason() {
			case realtime.ReasonLoggedOut:
				closeCode, closeReason = closeUnauthenticated, "unauthenticated"
			case realtime.ReasonSlow:
				closeCode, closeReason = websocket.StatusTryAgainLater, "slow"
			case realtime.ReasonShutdown:
				closeCode, closeReason = websocket.StatusGoingAway, "shutdown"
			case realtime.ReasonTooMany:
				closeCode, closeReason = closeTooManyLines, "too many lines"
			default:
				select {
				case <-gotData:
					closeCode, closeReason = websocket.StatusPolicyViolation, "unexpected message"
				default:
				}
			}
		}
		// 先に、集まりから外す（閉じるのを待つ間、使わない線を集まりに残さない）。
		h.hub.Unsubscribe(sub)
		if closeCode != 0 {
			closeWS(conn, keeper.raw, closeCode, closeReason)
		}
		// 理由がないとき（相手が閉じた・切れた・書けない）は、番号なしで切る（最初の CloseNow）。
	}()

	// 閉じる理由が、もうあるか。
	closing := func() bool {
		select {
		case <-sub.Done():
			return true
		case <-gotData:
			return true
		default:
			return false
		}
	}
	write := func(ev realtime.Event) error {
		data, err := json.Marshal(ev)
		if err != nil {
			return err
		}
		// 書く直前に、毎回見る。select は用意のできたものから運で選ぶので、ここで見ないと、
		// ログアウトしたあとに、たまっていた知らせ（通知の中身もふくむ）を書いてしまう。
		if closing() {
			return errWSClosing
		}
		// 相手が受け取らないまま、いつまでも待たない。
		// ctx とは切り離す：相手が送るのをやめても、受け取りはできることがある。ctx で打ち切ると、
		// 部品が線ごと切ってしまい、閉じる番号を伝えられない。
		wctx, cancel := context.WithTimeout(context.Background(), wsWriteTimeout)
		defer cancel()
		return conn.Write(wctx, websocket.MessageText, data)
	}

	// サーバーを止めている最中に、つなぎに来た・線が多すぎて登録されなかった。札を確かめずに閉じる。
	if closing() {
		return
	}
	// 登録したあとで、札をもう一度確かめる。
	// 上でログインを確かめてから登録するまでの短い間にログアウトされると、ログアウトの側は
	// 「閉じる線がまだない」と見て通りすぎ、この線だけが残る。登録のあとに確かめれば、
	// ログアウトが先でもあとでも、どちらかが必ず閉じる。
	{
		cctx, cancel := context.WithTimeout(ctx, wsQueryTimeout)
		alive, err := h.auth.service.SessionAlive(cctx, token)
		cancel()
		if err != nil {
			// 乗っ取ったあとは、呼び出しの札ではなく、線が閉じると切れる札（ctx）で相手を見る
			// （機械の検査の、理由つきの除外）。
			gone := ctx.Err() != nil
			if !gone || !errors.Is(err, context.Canceled) { // 相手が先に切れて、やめられただけなら、記録しない。
				reqctx.LogFailure(ctx, slog.LevelError, "線の札を確かめられませんでした", err)
			}
			if gone {
				return
			}
			closeCode, closeReason = websocket.StatusInternalError, "internal"
			return
		}
		if !alive {
			closeCode, closeReason = closeUnauthenticated, "unauthenticated"
			return
		}
	}
	if err := write(realtime.Event{Type: realtime.TypeHello}); err != nil {
		return
	}

	ping := time.NewTicker(h.pingInterval)
	defer ping.Stop()
	check := time.NewTicker(h.sessionCheckInterval)
	defer check.Stop()
	// 「聞こえる？」の返事を待った結果。口を 1 つ分空けておくので、先に線を閉じても、待つ流れは必ず終わる。
	pong := make(chan error, 1)
	waitingPong := false

	// 知らせを書くのと、番号を書くのは、この流れ 1 つだけ（順番が混ざらない）。
	for {
		// 閉じる理由があるのに、札の確かめ（最大 3 秒）などを始めない。
		if closing() {
			return
		}
		select {
		case <-ctx.Done():
			// 相手が閉じた・切れた・サーバーが呼び出しを終わらせた。
			return
		case <-gotData:
			// 画面から何か届いた。決まりを破った線として閉じる（番号は出口で決める）。
			return
		case <-sub.Done():
			// ログアウト・あふれた・サーバーを止める（番号は出口で決める）。
			return
		case ev := <-sub.Events():
			if err := write(ev); err != nil {
				return
			}
		case <-ping.C:
			// 2 つの確かめを送る。
			//   1. WebSocket の決まりの Ping。ブラウザが自動で返事（Pong）をする。返事がなければ、
			//      サーバーから見て相手はもういないので、閉じる（つながっていない線を持ち続けない）。
			//   2. 知らせとしての ping。ブラウザの画面のプログラムからは 1. が見えないので、
			//      画面が「線は生きている」と分かるように、普通の知らせでも送る。
			// 1. の返事（最大 10 秒）は、別の流れで待つ。ここで待つと、その間のログアウトやサーバーを止める合図に
			// 気づけず、2. の間隔も延びて、画面が「何も届かない」と見てつなぎ直してしまう。
			if err := write(realtime.Event{Type: realtime.TypePing}); err != nil {
				return
			}
			// 前の返事をまだ待っているときは、重ねて送らない（待つ流れは、1 本の線に 1 つまで）。
			if !waitingPong {
				// 上の知らせを書いている間に、閉じる理由ができたかもしれない。見ないと、書くのをもう 1 つ待つことになり、
				// サーバーを止めるときの待ち（5 秒）の中で番号を書けない。
				if closing() {
					return
				}
				waitingPong = true
				select {
				case <-keeper.raw.pinged: // 前の回の合図が残っていたら、捨てる
				default:
				}
				go func() {
					// ctx と切り離す理由は、write と同じ。線が閉じれば、Ping も終わる。
					pctx, cancel := context.WithTimeout(context.Background(), h.pongTimeout)
					defer cancel()
					pong <- conn.Ping(pctx)
				}()
				// 書き終えるまでは、ここで待つ（返事は待たない）。待たずに次の知らせを書くと、部品の中で順番を取り合い、
				// 順番を待つ間にログアウトしても、その知らせを書いてしまう。待った分だけ、書く期限も短くなる。
				select {
				case <-keeper.raw.pinged:
				case err := <-pong:
					// もう返事が来た。または、書けなかった（相手がいなくなったか、線が切れた）。
					waitingPong = false
					if err != nil {
						return
					}
				case <-time.After(wsWriteTimeout):
					return // 相手が受け取らない（1 つ書くのを待つ長さは、知らせと同じ）
				}
			}
		case err := <-pong:
			waitingPong = false
			if err != nil {
				return
			}
		case <-check.C:
			// つないだあとで、札が使えなくなっていないか（期限切れ・ほかの台でのログアウト）。
			// このサーバーでのログアウトは、集まりが、すぐ閉じる（sub.Done）。
			cctx, cancel := context.WithTimeout(ctx, wsQueryTimeout)
			alive, err := h.auth.service.SessionAlive(cctx, token)
			cancel()
			if err != nil {
				// 確かめられなかっただけ。閉じずに、次の回でもう一度確かめる。
				// 乗っ取ったあとは、線が閉じると切れる札（ctx）で相手を見る（機械の検査の、理由つきの除外）。
				if ctx.Err() == nil || !errors.Is(err, context.Canceled) {
					reqctx.LogFailure(ctx, slog.LevelWarn, "線の札を確かめ直せませんでした", err)
				}
				continue
			}
			if !alive {
				closeCode, closeReason = closeUnauthenticated, "unauthenticated"
				return
			}
		}
	}
}

// messageChanged は、会話のメッセージが編集・削除されたことを、その会話を読める人に知らせる（Q-93）。
// 編集・削除が DB に確定したあとで呼ぶ。change は、進んだ「変わった回数」の番号。
func (h *realtimeHandlers) messageChanged(ctx context.Context, workspaceID, conversationID, change int64) {
	h.publishToReaders(ctx, conversationID, realtime.Event{
		Type:           realtime.TypeMessageChanged,
		WorkspaceID:    workspaceID,
		ConversationID: conversationID,
		Change:         change,
	})
}

// messageCreated は、会話に新しいメッセージが入ったことを、その会話を読める人に知らせる。
// メッセージが DB に確定したあとで呼ぶ（知らせを受けた画面が取り直したときに、必ず読めるように）。
func (h *realtimeHandlers) messageCreated(ctx context.Context, workspaceID, conversationID, seq int64) {
	h.publishToReaders(ctx, conversationID, realtime.Event{
		Type:           realtime.TypeMessage,
		WorkspaceID:    workspaceID,
		ConversationID: conversationID,
		Seq:            seq,
	})
}

// notify は、ブラウザの通知の中身（知らせ notify）を、相手の本人の線にだけ送る（F-42。Q-165）。
// メッセージが DB に確定したあとで呼ぶ。相手は、送る直前にもう一度「今その会話を読めるか」で絞る
// （確定から送るまでの間にキックされた人に、中身を届けない。C-02）。
// 通知は「届いたことの合図」なので、相手を調べられなかったときは送らない（数の印で分かる。F-42「届かないとき」）。
func (h *realtimeHandlers) notify(ctx context.Context, workspaceID, conversationID int64, m message.Message, n message.Notify) {
	if len(n.Targets) == 0 {
		return
	}
	// 確定のあとに続く動き：打ち切られない札で、確定を始めてから 15 秒の期限の中（DB 設計書 5.1。Q-284）。
	ctx, cancel := db.AfterCommit(ctx)
	defer cancel()
	readers, err := h.messages.Readers(ctx, conversationID)
	if err != nil {
		reqctx.LogFailure(ctx, slog.LevelError, "通知の相手を調べられませんでした。通知を送りません", err)
		return
	}
	canRead := make(map[int64]bool, len(readers))
	for _, id := range readers {
		canRead[id] = true
	}
	// 会話の名前は、受け取る人から見た名前（DM は相手＝書いた人の表示名）。
	name := n.ChannelName
	if n.Kind == "dm" {
		name = m.UserDisplayName
	}
	text := message.NotifyText(m)
	for _, t := range n.Targets {
		if !canRead[t.UserID] {
			continue
		}
		h.hub.Publish([]int64{t.UserID}, realtime.Event{
			Type:           realtime.TypeNotify,
			WorkspaceID:    workspaceID,
			ConversationID: conversationID,
			Seq:            m.Seq,
			Notify: &realtime.NotifyPayload{
				MessageID:        m.ID,
				ParentID:         m.ParentID,
				ConversationKind: n.Kind,
				ConversationName: name,
				SenderName:       m.UserDisplayName,
				Text:             text,
				Reason:           t.Reason,
			},
		})
	}
}

// publishToReaders は、知らせを、その会話を読める人に送る。
func (h *realtimeHandlers) publishToReaders(ctx context.Context, conversationID int64, ev realtime.Event) {
	// 送った人が、返事を待たずに画面を閉じても（呼び出しがやめられても）、ほかの人への知らせは出す。
	// メッセージは、もう確定している。期限は、確定を始めてから 15 秒（DB 設計書 5.1。Q-284）。
	ctx, cancel := db.AfterCommit(ctx)
	defer cancel()

	readers, err := h.messages.Readers(ctx, conversationID)
	if err != nil {
		// 知らせる相手が分からない。知らせを黙って捨てると、相手の画面には出ないままになる。
		// 会話の番号を入れない「取り直して」を、つながっている全員に送る
		// （読めない人に、会話があることを教えない。C-02）。
		reqctx.LogFailure(ctx, slog.LevelError, "知らせる相手を調べられませんでした。全員に取り直しを頼みます", err)
		h.hub.Broadcast(realtime.Event{Type: realtime.TypeResync})
		return
	}
	h.hub.Publish(readers, ev)
}
