package bench

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"time"
)

// DelayProxy は、TCP をそのまま通し、決めた時間だけ遅らせて渡す中継（DB 設計書の 7.4）。
// DB・Redis の前に挟んで、Neon・Upstash までの往復の遅れを手元で足す。
//
// 遅らせ方：受け取った中身のかたまりごとに wait(ctx, oneWay) を呼んでから渡す（両方向とも、順番は変えない）。
// DB・Redis の話し方は「頼む → 返事」のくり返しがほとんどなので、かたまりごとに遅らせれば、往復で 2×oneWay 増える。
// 続けて何個も送る形（パイプライン）では、遅れが積み重なって本物より遅く見える。そのときは結果に書く。
type DelayProxy struct {
	ln     net.Listener
	target string
	oneWay time.Duration
	wait   func(context.Context, time.Duration) bool

	ctx    context.Context
	cancel context.CancelFunc

	mu    sync.Mutex
	conns map[net.Conn]struct{}
	wg    sync.WaitGroup
}

// SleepWait は、本物の時計で d だけ待つ（測るときに使う wait）。ctx が終わったら false。
func SleepWait(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// NewDelayProxy は、listen で待ち受け、受けた線を target へつなぐ中継を始める。
func NewDelayProxy(listen, target string, oneWay time.Duration, wait func(context.Context, time.Duration) bool) (*DelayProxy, error) {
	ln, err := net.Listen("tcp", listen)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &DelayProxy{ln: ln, target: target, oneWay: oneWay, wait: wait, ctx: ctx, cancel: cancel, conns: map[net.Conn]struct{}{}}
	p.wg.Add(1)
	go p.accept()
	return p, nil
}

// Addr は、待ち受けている所（host:port）。
func (p *DelayProxy) Addr() string { return p.ln.Addr().String() }

// Close は、待ち受けをやめ、全部の線を閉じて、中の処理が終わるのを待つ。
func (p *DelayProxy) Close() error {
	p.cancel()
	err := p.ln.Close()
	p.mu.Lock()
	for c := range p.conns {
		_ = c.Close()
	}
	p.mu.Unlock()
	p.wg.Wait()
	return err
}

// track は、閉じるときのために線を覚える。もう閉じ始めていたら false（その線はすぐ閉じる）。
func (p *DelayProxy) track(c net.Conn) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ctx.Err() != nil {
		return false
	}
	p.conns[c] = struct{}{}
	return true
}

func (p *DelayProxy) untrack(c net.Conn) {
	p.mu.Lock()
	delete(p.conns, c)
	p.mu.Unlock()
	_ = c.Close()
}

func (p *DelayProxy) accept() {
	defer p.wg.Done()
	for {
		in, err := p.ln.Accept()
		if err != nil {
			return
		}
		if !p.track(in) {
			_ = in.Close()
			return
		}
		p.wg.Add(1)
		go p.serve(in)
	}
}

// serve は、受けた線 1 本を相手へつなぎ、両方向を中継する。片方の向きが終わったら（相手が書き終えた・切れた）、両方を閉じる。
// 書き終えたこと（CloseWrite）は向こうへ伝えるが、反対の向きの残りは待たない（pgx・Redis は、返事を受けてから自分で閉じるので、
// 今の使い方では困らない。半分閉じたまま話し続ける相手を中継するなら、反対の向きが終わるまで待つ形にする）。
func (p *DelayProxy) serve(in net.Conn) {
	defer p.wg.Done()
	defer p.untrack(in)
	var d net.Dialer
	out, err := d.DialContext(p.ctx, "tcp", p.target)
	if err != nil {
		// 相手につながらないときは、受けた線を閉じる（上の defer）。
		return
	}
	if !p.track(out) {
		_ = out.Close()
		return
	}
	defer p.untrack(out)

	done := make(chan struct{}, 2)
	go func() { p.pipe(out, in); done <- struct{}{} }()
	go func() { p.pipe(in, out); done <- struct{}{} }()
	<-done
	// 片方が終わったら、もう片方も止めるために両方閉じる（defer の untrack）。
	_ = in.Close()
	_ = out.Close()
	<-done
}

// pipe は、src から読んだかたまりを、それぞれ読んだ時刻から oneWay だけ遅らせて、順番どおり dst へ書く。
// かたまりごとの遅れは並んで進む（前のかたまりを待っている間に、次のかたまりの遅れも始まる）。
// 1 かたまりずつ順に寝ると、大きい返事が何回かの Read に分かれたときに、分かれた数だけ遅れが足されてしまう
// （PR 前のレビューの指摘 5）。読む係と書く係を分け、かたまりに「遅れが終わった」合図をつけて渡す。
func (p *DelayProxy) pipe(dst, src net.Conn) {
	type chunk struct {
		data []byte
		ok   chan bool // 遅れが終わったら true（止める合図なら false）
		eof  bool      // 相手が書き終えた（半分閉じた）
	}
	// 並べておけるかたまりの数。超えたら読む係が待つ（メモリーを使い切らない）。
	queue := make(chan chunk, pipeQueue)
	stop := make(chan struct{})
	defer close(stop)

	// 読む係：読んだらすぐ、そのかたまりの遅れを始めて、書く係へ渡す。読む係と遅れの係も、Close で待つ（p.wg）。
	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		defer close(queue)
		buf := make([]byte, 32*1024)
		for {
			n, err := src.Read(buf)
			if n > 0 {
				c := chunk{data: append([]byte(nil), buf[:n]...), ok: make(chan bool, 1)}
				if p.oneWay > 0 {
					p.wg.Add(1)
					go func() {
						defer p.wg.Done()
						c.ok <- p.wait(p.ctx, p.oneWay)
					}()
				} else {
					c.ok <- true
				}
				select {
				case queue <- c:
				case <-stop:
					return
				}
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					select {
					case queue <- chunk{eof: true}:
					case <-stop:
					}
				}
				return
			}
		}
	}()

	// 書く係：かたまりを順に取り、遅れが終わってから書く。
	for c := range queue {
		if c.eof {
			// 相手が書き終えた（半分閉じた）ことを、向こうにも伝える。
			if tc, ok := dst.(*net.TCPConn); ok {
				_ = tc.CloseWrite()
			}
			return
		}
		if !<-c.ok {
			return
		}
		if _, err := dst.Write(c.data); err != nil {
			return
		}
	}
}

// pipeQueue は、1 方向に並べておけるかたまりの数（1 つ 32KB まで）。
const pipeQueue = 256
