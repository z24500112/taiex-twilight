package r4

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// The accepted history and the workbook's C/F wording come from the user's
// handoff package (暮盤_R4_工程師程式碼.zip), which stays outside the
// repository. Each file is checked against the hash its manifest recorded.
const (
	FrozenThrough      = "2026-12-04"
	handoffRaw         = "src/mupan_r4/core/bootstrap/raw_2010_20261204.json"
	handoffRawSHA      = "67741650546739f75f9ce612bf07d33ac06c6005e8e923dcaf1250d108792ee5"
	handoffLabels      = "src/mupan_r4/core/bootstrap/frozen_legacy_labels.json"
	handoffLabelsSHA   = "1e6874820907814e5b4035a40ba2736bb62fc2161d0b83b61dc5cdf6df6b8816"
	handoffRowCount    = 4147
	handoffLabelsCount = 2171
)

// Handoff is the accepted history through FrozenThrough.
type Handoff struct {
	Rows   []Row
	Labels map[string]Legacy
}

type handoffRow struct {
	Row
	OTCVerification string `json:"otcVerification"`
}

func readZipFile(z *zip.Reader, suffix, want string) ([]byte, error) {
	for _, f := range z.File {
		if !strings.HasSuffix(f.Name, "/"+suffix) && f.Name != suffix {
			continue
		}
		rc, e := f.Open()
		if e != nil {
			return nil, e
		}
		b, e := io.ReadAll(rc)
		rc.Close()
		if e != nil {
			return nil, e
		}
		sum := sha256.Sum256(b)
		if hex.EncodeToString(sum[:]) != want {
			return nil, fmt.Errorf("%s 與交接清單記錄的 SHA-256 不符", suffix)
		}
		return b, nil
	}
	return nil, fmt.Errorf("交接包缺少 %s", suffix)
}

// ReadHandoff reads the accepted rows and C/F wording from the handoff zip.
func ReadHandoff(r io.ReaderAt, size int64) (*Handoff, error) {
	z, e := zip.NewReader(r, size)
	if e != nil {
		return nil, fmt.Errorf("無法讀取交接包：%w", e)
	}
	raw, e := readZipFile(z, handoffRaw, handoffRawSHA)
	if e != nil {
		return nil, e
	}
	var source []handoffRow
	if e = json.Unmarshal(raw, &source); e != nil {
		return nil, fmt.Errorf("歷史資料格式錯誤：%w", e)
	}
	h := &Handoff{Rows: make([]Row, len(source))}
	for i, s := range source {
		h.Rows[i] = s.Row
		h.Rows[i].Note = s.OTCVerification
	}
	if len(h.Rows) != handoffRowCount || h.Rows[len(h.Rows)-1].Date != FrozenThrough {
		return nil, fmt.Errorf("歷史資料應有 %d 個交易日並止於 %s", handoffRowCount, FrozenThrough)
	}
	if e = Validate(h.Rows); e != nil {
		return nil, e
	}
	b, e := readZipFile(z, handoffLabels, handoffLabelsSHA)
	if e != nil {
		return nil, e
	}
	var labels map[string]struct{ C, F string }
	if e = json.Unmarshal(b, &labels); e != nil {
		return nil, fmt.Errorf("C／F 原文字格式錯誤：%w", e)
	}
	if len(labels) != handoffLabelsCount {
		return nil, fmt.Errorf("C／F 原文字應有 %d 日", handoffLabelsCount)
	}
	h.Labels = map[string]Legacy{}
	for date, l := range labels {
		h.Labels[date] = Legacy{C: l.C, CHeader: "主狀態", F: l.F, FHeader: "大回檔警報存續"}
	}
	return h, nil
}
