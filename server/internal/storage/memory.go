package storage

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"sort"
	"sync"
)

// Memory は、メモリーの中の置き場（テスト用）。決めた名前・決めた操作をわざと失敗させられる
// （「置き場が止まっている」場面を作るため）。
type Memory struct {
	mu    sync.Mutex
	files map[string][]byte
	types map[string]string
	// FailPut・FailOpen・FailRemove が true の間、その操作は失敗する。
	FailPut, FailOpen, FailRemove bool
	// BeforePut は、入れる前に呼ばれる（テストが、入れている途中に別のことを起こすため）。nil なら何もしない。
	BeforePut func(key string)
	// BeforeRemove は、消す前に呼ばれる（テストが、消している途中に別のことを起こすため）。nil なら何もしない。
	BeforeRemove func(key string)
	// RemoveFails は、true を返した名前だけ、消すのに失敗させる。nil なら何もしない。
	RemoveFails func(key string) bool
	// PutHook は、入れる前に呼ばれ、返したエラーで失敗させる（nil なら、ふつうに入れる）。札を見て、途中で去る場面を作れる。
	PutHook func(ctx context.Context, key string) error
	// OpenHook は、開く前に呼ばれる。両方 nil を返せば、ふつうに開く。
	OpenHook func(ctx context.Context, key string) (Object, error)
	// Removed は、消した名前の記録（同じ名前を 2 回消しても 2 つ並ぶ）。
	Removed []string
}

// errMemoryFail は、わざと失敗させたとき。
var errMemoryFail = errors.New("置き場が止まっています（テスト）")

// NewMemory は、空の Memory を作る。
func NewMemory() *Memory {
	return &Memory{files: map[string][]byte{}, types: map[string]string{}}
}

// Change は、失敗のさせ方や途中で呼ぶものを、使っている最中に変える。f の中で、この Memory の印を書きかえる。
// じかに書きかえると、終わりかけの呼び出しが読むのとぶつかる（go test -race で落ちる）。
func (m *Memory) Change(f func(m *Memory)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f(m)
}

// Put は Store の Put。
func (m *Memory) Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) error {
	m.mu.Lock()
	fail, before, hook := m.FailPut, m.BeforePut, m.PutHook
	m.mu.Unlock()
	if before != nil {
		before(key)
	}
	if fail {
		return errMemoryFail
	}
	if hook != nil {
		if err := hook(ctx, key); err != nil {
			return err
		}
	}
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	if int64(len(data)) != size {
		return fmt.Errorf("大きさが合いません：%d と %d", len(data), size)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.files[key] = data
	m.types[key] = contentType
	return nil
}

type memoryObject struct {
	*bytes.Reader
}

func (memoryObject) Close() error { return nil }

// Open は Store の Open。
func (m *Memory) Open(ctx context.Context, key string) (Object, error) {
	m.mu.Lock()
	hook := m.OpenHook
	m.mu.Unlock()
	if hook != nil {
		if obj, err := hook(ctx, key); obj != nil || err != nil {
			return obj, err
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.FailOpen {
		return nil, errMemoryFail
	}
	data, ok := m.files[key]
	if !ok {
		return nil, ErrNotFound
	}
	return memoryObject{bytes.NewReader(data)}, nil
}

// Remove は Store の Remove。
func (m *Memory) Remove(ctx context.Context, key string) error {
	m.mu.Lock()
	before, fails := m.BeforeRemove, m.RemoveFails
	m.mu.Unlock()
	if before != nil {
		before(key)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.FailRemove || (fails != nil && fails(key)) {
		return errMemoryFail
	}
	delete(m.files, key)
	delete(m.types, key)
	m.Removed = append(m.Removed, key)
	return nil
}

// Keys は、今ある名前を、名前の順に返す。
func (m *Memory) Keys() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	keys := make([]string, 0, len(m.files))
	for k := range m.files {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// Get は、入れたファイルの中身を返す（ないときは nil, false）。
func (m *Memory) Get(key string) ([]byte, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.files[key]
	return d, ok
}

// SetFail は、わざと失敗させる操作を、同時に動く処理から安全に切りかえる。
func (m *Memory) SetFail(put, open, remove bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.FailPut, m.FailOpen, m.FailRemove = put, open, remove
}
