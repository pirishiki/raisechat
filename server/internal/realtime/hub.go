// Package realtime は、つなぎっぱなしの通信（WebSocket）でつながっている人に、知らせを配る
// （機能定義書の「2.1 すぐ届く仕組み」）。
//
// ここが受け持つのは「誰の線が今つながっているか」を覚えて、知らせを配るところまで。
// 線そのもの（WebSocket の読み書き）は、httpapi が受け持つ。
// 知らせは、このサーバー 1 台の中でだけ配る（Q-37。2 台以上にするときは、要件定義書の L-09）。
package realtime

import (
	"context"
	"sync"
)

// 知らせの種類。
const (
	// TypeHello は、つながった直後に 1 回だけ送る。画面は、これを受けて、開いている会話を取り直す。
	TypeHello = "hello"
	// TypeMessage は、会話に新しいメッセージが入った知らせ。中身は送らない（Q-36）。
	TypeMessage = "message"
	// TypeMessageChanged は、会話のメッセージが編集・削除された知らせ（Q-93）。中身は送らない。
	// 付くのは、ワークスペース・会話の番号と、変わった回数の番号（Change）。
	TypeMessageChanged = "message_changed"
	// TypeChannels は、ワークスペースのチャンネルの一覧か人数が変わった知らせ（Q-56）。
	// 付くのはワークスペースの番号だけ。画面は、そのワークスペースを開いていれば、一覧を読み直す。
	TypeChannels = "channels"
	// TypeMembers は、ワークスペースのメンバーかオーナーが変わった知らせ（キック・やめる・譲る。Q-84）。
	// 付くのはワークスペースの番号だけ。画面は、そのワークスペースを開いていれば、ワークスペース・メンバーの一覧を読み直す。
	TypeMembers = "members"
	// TypeRead は、本人が会話を既読にした知らせ（F-41。Q-157）。本人の線にだけ送る。
	// ワークスペースの番号・会話の番号・読んだ通し番号（Seq）が付く。画面は、未読を読み直す。
	TypeRead = "read"
	// TypeNotify は、本人宛てのメンション・DM が届いた知らせ（F-42。Q-165）。本人の線にだけ送る。
	// ブラウザの通知に出す中身（Notify）が付く。「中身は送らない」（Q-36）の、ただ 1 つの例外。
	TypeNotify = "notify"
	// TypeResync は、「何か変わったかもしれない」という知らせ。画面は、開いている会話を取り直す。
	TypeResync = "resync"
	// TypePing は、線が生きているかの確かめ。画面は、何もしない（届いたこと自体が「生きている」印）。
	TypePing = "ping"
	// TypeProfile は、ある人のプロフィールが変わった知らせ（F-03。Q-199）。付くのはユーザーの番号（UserID）だけ。
	// 画面は、その人を名簿に持っていれば、その人のプロフィールだけを読み直す。
	TypeProfile = "profile"
)

// Event は、画面に送る知らせ 1 つ。
type Event struct {
	Type           string `json:"type"`
	WorkspaceID    int64  `json:"workspace_id,omitempty"`
	ConversationID int64  `json:"conversation_id,omitempty"`
	// Seq は、入ったメッセージの通し番号。画面は、もう読めている番号なら、取り直さない。
	Seq int64 `json:"seq,omitempty"`
	// Change は、編集・削除で進んだ、会話の「変わった回数」の番号（TypeMessageChanged のときだけ。Q-93）。
	// 画面は、もう読めている番号なら、聞き直さない。
	Change int64 `json:"change,omitempty"`
	// Notify は、ブラウザの通知に出す中身（TypeNotify のときだけ）。
	Notify *NotifyPayload `json:"notify,omitempty"`
	// UserID は、プロフィールが変わった人の番号（TypeProfile のときだけ）。
	UserID int64 `json:"user_id,omitempty"`
}

// NotifyPayload は、ブラウザの通知に出す中身（F-42「ブラウザの通知」。Q-165）。
type NotifyPayload struct {
	// MessageID は、メッセージの番号。画面は、同じメッセージの通知を 1 つにまとめるのに使う（Q-173）。
	MessageID int64 `json:"message_id"`
	// ParentID は、返信のときの親の番号（押したらスレッドも開く）。本流は 0（出さない）。
	ParentID int64 `json:"parent_id,omitempty"`
	// ConversationKind は、会話の種類（channel か dm）。
	ConversationKind string `json:"conversation_kind"`
	// ConversationName は、受け取る人から見た会話の名前（チャンネルは名前、DM は相手＝書いた人の表示名）。
	ConversationName string `json:"conversation_name"`
	// SenderName は、書いた人の表示名。
	SenderName string `json:"sender_name"`
	// Text は、本文の始め（100 文字まで。@ユーザー ID は @表示名 に直してある）。
	Text string `json:"text"`
	// Reason は、通知の理由（mention・channel・dm）。
	Reason string `json:"reason"`
}

// CloseReason は、線を閉じた理由。
type CloseReason int

const (
	// ReasonNone は、まだ閉じていない。
	ReasonNone CloseReason = iota
	// ReasonUnsubscribed は、線の持ち主（httpapi）が、自分で登録を外した（相手が切れた、など）。
	ReasonUnsubscribed
	// ReasonLoggedOut は、その札（Cookie）でログアウトした。
	ReasonLoggedOut
	// ReasonSlow は、知らせを受け取るのが遅くて、ためておける数をこえた。
	ReasonSlow
	// ReasonShutdown は、サーバーを止める。
	ReasonShutdown
	// ReasonTooMany は、その人の線がもう上限までつながっているので、登録しなかった。
	ReasonTooMany
)

// MaxLinesPerUser は、1 人が同時につなげる線の数（タブの数。ユーザーが 2026-12-28 に決めた）。
const MaxLinesPerUser = 30

// BufferSize は、1 本の線が、ためておける知らせの数。
// これをこえたら、知らせを黙って捨てずに、線を閉じる（画面は、つなぎ直して取り直す）。
const BufferSize = 64

// Subscriber は、つながっている線 1 本。
type Subscriber struct {
	userID     int64
	sessionKey string
	events     chan Event
	done       chan struct{}
	// reason は、done を閉じる前に 1 回だけ書く。読むのは、done が閉じたあと。
	reason CloseReason
}

// Events は、知らせを受け取る口。この口は閉じない（閉じたかどうかは Done で見る）。
func (s *Subscriber) Events() <-chan Event { return s.events }

// Done は、線が閉じられたら閉じる。
func (s *Subscriber) Done() <-chan struct{} { return s.done }

// Reason は、閉じた理由。Done が閉じたあとで読む。
func (s *Subscriber) Reason() CloseReason {
	select {
	case <-s.done:
		return s.reason
	default:
		return ReasonNone
	}
}

// Hub は、つながっている線の集まり。
type Hub struct {
	mu sync.Mutex
	// 人の番号 → その人の線の集まり（同じ人が、いくつものタブでつなぐ）。
	byUser map[int64]map[*Subscriber]struct{}
	closed bool
	// 1 人がつなげる線の数。0 なら上限なし。
	maxPerUser int
	// 線を扱っている流れ（httpapi の serve）の数。登録を外したあと、閉じる番号を書いている間も数える。
	serving int
	// 流れが 0 になるのを待っている人がいるとき、0 になったら閉じる。待っている人がいなければ nil。
	idle chan struct{}
}

// Enter は、線を扱う流れが 1 つ始まったことを数える。終わったら、必ず Leave を呼ぶ。
func (h *Hub) Enter() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.serving++
}

// Leave は、線を扱う流れが 1 つ終わったことを数える。
func (h *Hub) Leave() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.serving--
	if h.serving == 0 && h.idle != nil {
		close(h.idle)
		h.idle = nil
	}
}

// Wait は、線を扱う流れが全部終わるまで待つ（サーバーを止めるとき、閉じる番号を書き終えるのを待つため）。
// 全部終わったら true、その前に ctx が終わったら false を返す。
// sync.WaitGroup を使わないのは、待っている最中にも新しい線が来ることがあり、WaitGroup ではそれが決まり違反になるため。
func (h *Hub) Wait(ctx context.Context) bool {
	h.mu.Lock()
	if h.serving == 0 {
		h.mu.Unlock()
		return true
	}
	if h.idle == nil {
		h.idle = make(chan struct{})
	}
	idle := h.idle
	h.mu.Unlock()
	select {
	case <-idle:
		return true
	case <-ctx.Done():
		return false
	}
}

// NewHub は Hub を作る。
func NewHub() *Hub {
	return &Hub{byUser: make(map[int64]map[*Subscriber]struct{}), maxPerUser: MaxLinesPerUser}
}

// LiftUserLimit は、1 人がつなげる線の数の上限を外す（測る道具のための設定 USER_LIMITS=off だけが使う）。
func (h *Hub) LiftUserLimit() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.maxPerUser = 0
}

// Subscribe は、線を 1 本登録する。sessionKey は、その線が使っている札を見分ける文字
// （ログアウトのときに、その札の線だけを閉じるため）。
// サーバーを止めたあと・その人の線が上限までつながっているときは、登録せずに、もう閉じた線を返す（理由は Reason で見る）。
func (h *Hub) Subscribe(userID int64, sessionKey string) *Subscriber {
	s := &Subscriber{
		userID:     userID,
		sessionKey: sessionKey,
		events:     make(chan Event, BufferSize),
		done:       make(chan struct{}),
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		s.reason = ReasonShutdown
		close(s.done)
		return s
	}
	set := h.byUser[userID]
	// 数えるのと登録を、同じ鍵の中で行う（同時に 2 本来ても、上限をこえない）。
	// 前からの線は閉じない：閉じられたタブがつなぎ直して、タブどうしで追い出し合うため。
	if h.maxPerUser > 0 && len(set) >= h.maxPerUser {
		s.reason = ReasonTooMany
		close(s.done)
		return s
	}
	if set == nil {
		set = make(map[*Subscriber]struct{})
		h.byUser[userID] = set
	}
	set[s] = struct{}{}
	return s
}

// Unsubscribe は、線の登録を外す。もう外れている線では、何もしない。
func (h *Hub) Unsubscribe(s *Subscriber) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeLocked(s, ReasonUnsubscribed)
}

// removeLocked は、線を集まりから外して閉じる。h.mu を持っているときに呼ぶ。
// 集まりにない線（もう外した線）では、何もしない。だから、done を 2 回閉じることはない。
func (h *Hub) removeLocked(s *Subscriber, reason CloseReason) {
	set := h.byUser[s.userID]
	if _, ok := set[s]; !ok {
		return
	}
	delete(set, s)
	if len(set) == 0 {
		delete(h.byUser, s.userID)
	}
	s.reason = reason
	close(s.done)
}

// deliverLocked は、1 本の線に知らせを入れる。h.mu を持っているときに呼ぶ。
// 入れ物がいっぱいなら、待たずに、その線を閉じる。
// 待つ作りにすると、受け取りの遅い 1 本のせいで、送信している人の呼び出しまで止まる。
// 捨てる作りにすると、その画面には知らせが届かないままになる。閉じれば、画面がつなぎ直して取り直す。
func (h *Hub) deliverLocked(s *Subscriber, ev Event) {
	select {
	case s.events <- ev:
	default:
		h.removeLocked(s, ReasonSlow)
	}
}

// Publish は、その人たちの、つながっている線の全部に、知らせを配る。待たない。
func (h *Hub) Publish(userIDs []int64, ev Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, id := range userIDs {
		// 配っている途中で集まりから外す（removeLocked）ことがある。Go では、回している途中の map から消してよい。
		for s := range h.byUser[id] {
			h.deliverLocked(s, ev)
		}
	}
}

// Broadcast は、つながっている線の全部に、知らせを配る。待たない。
func (h *Hub) Broadcast(ev Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, set := range h.byUser {
		for s := range set {
			h.deliverLocked(s, ev)
		}
	}
}

// CloseSession は、その札でつないでいる線を全部閉じる（ログアウトしたとき）。
// 同じ人の、別の札（別の端末）の線は閉じない。
func (h *Hub) CloseSession(sessionKey string) {
	if sessionKey == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, set := range h.byUser {
		for s := range set {
			if s.sessionKey == sessionKey {
				h.removeLocked(s, ReasonLoggedOut)
			}
		}
	}
}

// Shutdown は、全部の線を閉じる（サーバーを止めるとき）。このあとの Subscribe は、閉じた線を返す。
func (h *Hub) Shutdown() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	for _, set := range h.byUser {
		for s := range set {
			h.removeLocked(s, ReasonShutdown)
		}
	}
}

// Count は、今登録されている線の数。
func (h *Hub) Count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, set := range h.byUser {
		n += len(set)
	}
	return n
}
