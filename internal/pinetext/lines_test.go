package pinetext

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

// The stock page's K線標籤 read the lines of a text and look for phrases in
// them in the browser (web/src/chart-tags.ts): by the same cases as here.
func TestLinesAsTheStockPageReadsThem(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/pine-text-lines.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Text                  string
		Phrases, Lines, Shown []string
	}
	if err = json.Unmarshal(raw, &cases); err != nil || len(cases) == 0 {
		t.Fatal(err, len(cases))
	}
	for _, c := range cases {
		lines := Lines([]Text{{Text: c.Text}})
		if !reflect.DeepEqual(lines, c.Lines) {
			t.Errorf("%q: %q", c.Text, lines)
		}
		shown := []string{}
		for _, line := range lines {
			for _, phrase := range c.Phrases {
				if phrase != "" && strings.Contains(line, phrase) {
					shown = append(shown, line)
					break
				}
			}
		}
		if met, _ := Judge(lines, Any, c.Phrases); !reflect.DeepEqual(shown, c.Shown) || met != (len(c.Shown) > 0) {
			t.Errorf("%q: %q %v", c.Text, shown, met)
		}
	}
}
