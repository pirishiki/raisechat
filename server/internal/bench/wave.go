package bench

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
)

// defaultRand は、0〜n−1 の乱数（同時に呼んでよい）。
func defaultRand(n int) int { return rand.N(n) }

// waveRuns は、種の既読と使い捨ての人を書きかえる回（L-70 の S2・S7・S8。DB 設計書 7.7「画面のまね（L-70）」の表 H・K13）。
var waveRuns = map[string]bool{"s2": true, "s7": true, "s8": true}

// CheckWaveDo は、1 回の -do に、種を書きかえる回が 2 つ以上ないかを見る（同じ名前を 2 回書いても 2 と数える）。
func CheckWaveDo(do []string) error {
	n := 0
	for _, s := range do {
		if waveRuns[s] {
			n++
		}
	}
	if n > 1 {
		return fmt.Errorf("s2・s7・s8 は、1 回の -do に 1 つだけにしてください（種の既読を書きかえるので、1 つの種で 1 回だけ測ります）")
	}
	return nil
}

// errSeedUsed は、使った種で S2・S7・S8 を測ろうとしたとき。
var errSeedUsed = errors.New("この種は、もう S2・S7・S8 のどれかで使いました。種をまき直してください（-do seed）")

// readSeedFile は、seed.json を項目ごとに読む（ほかの項目を変えずに used_by だけ書きかえるため）。
func readSeedFile(dir string) (map[string]json.RawMessage, error) {
	b, err := os.ReadFile(filepath.Join(dir, "seed.json"))
	if err != nil {
		return nil, fmt.Errorf("seed.json を読めません: %w", err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, fmt.Errorf("seed.json の形が読めません: %w", err)
	}
	if m == nil {
		return nil, errors.New("seed.json の形が読めません（空）")
	}
	return m, nil
}

func usedBy(m map[string]json.RawMessage) ([]string, error) {
	raw, ok := m["used_by"]
	if !ok || string(raw) == "null" {
		return nil, nil
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err == nil {
		return list, nil
	}
	// 手で書きかえた 1 つの文字（"s2"）も受ける。空の文字は「使っていない」。
	var one string
	if err := json.Unmarshal(raw, &one); err != nil {
		return nil, fmt.Errorf("seed.json の used_by の形が読めません: %w", err)
	}
	if one == "" {
		return nil, nil
	}
	return []string{one}, nil
}

// CheckSeedUnused は、種がまだ S2・S7・S8 に使われていないかを見る。ない・読めない seed.json はエラー。
func CheckSeedUnused(dir string) error {
	m, err := readSeedFile(dir)
	if err != nil {
		return err
	}
	list, err := usedBy(m)
	if err != nil {
		return err
	}
	if len(list) > 0 {
		return errSeedUsed
	}
	return nil
}

// MarkSeedUsed は、seed.json の used_by に run を足す（ほかの項目は変えない）。
func MarkSeedUsed(dir, run string) error {
	m, err := readSeedFile(dir)
	if err != nil {
		return err
	}
	list, err := usedBy(m)
	if err != nil {
		return err
	}
	b, err := json.Marshal(append(list, run))
	if err != nil {
		return err
	}
	m["used_by"] = b
	out, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "seed.json"), out, 0o644)
}
