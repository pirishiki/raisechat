package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync/atomic"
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
)

// 線の設定の、書かないときの値。
const (
	// 「聞こえる？」を送る間隔。画面は、25 秒何も届かないと、切れたものとして扱う（1 回逃しても待てる長さ。機能定義書の 2.1）。
	defaultPingInterval = 10 * time.Second
	// つないだままの線の札が、まだ使えるかを確かめる間隔。
	defaultSessionCheckInterval = time.Minute
	// 1 回の書き込み・「聞こえる？」の返事を待つ長さ。これをこえたら、切れたものとして閉じる。
	wsWriteTimeout = 10 * time.Second
	// 札の確かめ・知らせる相手の調べで、DB を待つ長さ。
	wsQueryTimeout = 3 * time.Second
)

type realtimeHandlers struct {
	auth     *authHandlers
	hub      *realtime.Hub
	messages *message.Service
	// チャンネルの一覧が変わったときに、知らせる相手を調べるのに使う。
	channels *channel.Service
	// 「聞こえる？」を送る間隔と、札を確かめる間隔。
	pingInterval         time.Duration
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

// serve は、線を 1 本受け付けて、閉じるまで知らせを送り続ける。
func (h *realtimeHandlers) serve(w http.ResponseWriter, r *http.Request) {
	// この線を扱っている間は、集まりに「扱っている流れが 1 つある」と数えてもらう。
	// サーバーを止めるとき、閉じる番号（1001）を書き終えるまで、止めるのを少し待つため。
	// 数え始めるのは、つなぎっぱなしに切り替える（Accept）より前。切り替えた線は、サーバーの
	// 「処理中の呼び出しを待つ」対象から外れる。切り替えたあとに数え始めると、その短い間に止める合図が来たとき、
	// どちらにも待ってもらえず、番号を書く前にプログラムが終わる。
	h.hub.Enter()
	defer h.hub.Leave()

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
	conn, err := websocket.Accept(w, r, nil)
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
		_ = conn.Close(websocket.StatusInternalError, "internal")
		return
	case !loggedIn:
		_ = conn.Close(closeUnauthenticated, "unauthenticated")
		return
	}
	// 画面が「自分は、この人のつもり」と付けた番号（C-11）。付いていなければ、比べない。
	if raw := r.URL.Query().Get("user"); raw != "" {
		expected, ok := parseID(raw)
		if !ok {
			_ = conn.Close(websocket.StatusPolicyViolation, "bad user")
			return
		}
		if expected != user.ID {
			_ = conn.Close(closeUserChanged, "user_changed")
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
	// 読む流れが終わる（相手が閉じた・切れた・何か送ってきた）と、ctx が終わり、下の流れも終わる。
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	// 画面が、決まりを破って何か送ってきたか。
	var gotData atomic.Bool
	go func() {
		defer cancel()
		if _, _, err := conn.Read(ctx); err == nil {
			gotData.Store(true)
		}
	}()

	write := func(ev realtime.Event) error {
		data, err := json.Marshal(ev)
		if err != nil {
			return err
		}
		// 相手が受け取らないまま、いつまでも待たない。
		wctx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
		defer cancel()
		return conn.Write(wctx, websocket.MessageText, data)
	}
	// 番号を付けて閉じる。先に、集まりから外す（もう知らせを受け取らない）。
	// 閉じる処理は、相手の「閉じます」の返事を少し待つ。その間、使わない線を集まりに残さない。
	closeWith := func(code websocket.StatusCode, reason string) {
		h.hub.Unsubscribe(sub)
		_ = conn.Close(code, reason)
	}
	// 集まりのほうから閉じられたとき、理由に合った番号で閉じる。
	closeForReason := func() {
		switch sub.Reason() {
		case realtime.ReasonLoggedOut:
			closeWith(closeUnauthenticated, "unauthenticated")
		case realtime.ReasonSlow:
			closeWith(websocket.StatusTryAgainLater, "slow")
		case realtime.ReasonShutdown:
			closeWith(websocket.StatusGoingAway, "shutdown")
		}
	}

	select {
	case <-sub.Done():
		// サーバーを止めている最中に、つなぎに来た。hello を送らずに閉じる。
		closeForReason()
		return
	default:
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
			if ctx.Err() != nil {
				// 相手が先に切れたので、DB の呼び出しがやめられただけ。記録せずに終わる。
				return
			}
			reqctx.LogFailure(ctx, slog.LevelError, "線の札を確かめられませんでした", err)
			closeWith(websocket.StatusInternalError, "internal")
			return
		}
		if !alive {
			closeWith(closeUnauthenticated, "unauthenticated")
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

	// この線に書くのは、この流れ 1 つだけ（知らせ・「聞こえる？」・閉じる、が混ざらない）。
	for {
		select {
		case <-ctx.Done():
			if gotData.Load() {
				// 画面から何か届いた。決まりを破った線として閉じる。
				closeWith(websocket.StatusPolicyViolation, "unexpected message")
			}
			// そのほかは、相手が閉じた・切れた・サーバーが呼び出しを終わらせた。
			return
		case <-sub.Done():
			closeForReason()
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
			// 先に 2. を書く。1. は返事を最大 10 秒待つので、あとに書くと、返事の遅い線では
			// 知らせの間隔が延びて、画面が「何も届かない」と見てつなぎ直してしまう（遅いだけで、切れていないのに）。
			if err := write(realtime.Event{Type: realtime.TypePing}); err != nil {
				return
			}
			pctx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
			err := conn.Ping(pctx)
			cancel()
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
				if ctx.Err() == nil {
					reqctx.LogFailure(ctx, slog.LevelWarn, "線の札を確かめ直せませんでした", err)
				}
				continue
			}
			if !alive {
				closeWith(closeUnauthenticated, "unauthenticated")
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
