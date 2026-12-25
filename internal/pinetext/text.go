// Package pinetext is what a Pine script writes on a stock's latest candle
// and how phrases are looked for in it: one part for the Pine script
// notifications (internal/pinenotify) and for the 腳本文字 condition of a
// 快速選股 (internal/research).
package pinetext

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// Text is one text on a stock's last bar.
type Text struct {
	Text    string `json:"text"`
	Tooltip string `json:"tooltip,omitempty"`
}

// Lines are the lines of the texts on a stock's last bar: a label often
// carries several phrases, one to a line. Each line is trimmed and listed
// once, in the chart's order.
func Lines(texts []Text) []string {
	lines, seen := []string{}, map[string]bool{}
	for _, text := range texts {
		for _, line := range strings.Split(text.Text, "\n") {
			line = strings.TrimSpace(line)
			if line != "" && !seen[line] {
				seen[line] = true
				lines = append(lines, line)
			}
		}
	}
	return lines
}

// Found are the phrases that a line contains, in the order they were given.
func Found(lines, phrases []string) []string {
	found := []string{}
	for _, phrase := range phrases {
		for _, line := range lines {
			if phrase != "" && strings.Contains(line, phrase) {
				found = append(found, phrase)
				break
			}
		}
	}
	return found
}

// How the phrases of a condition are to be found.
const (
	Any   = "any"   // at least one
	All   = "all"   // every one
	None  = "none"  // not one
	Drawn = "drawn" // any text at all, whatever it says
)

// Judge is whether the lines meet a condition, and the phrases found.
func Judge(lines []string, match string, phrases []string) (bool, []string) {
	found := Found(lines, phrases)
	switch match {
	case Any:
		return len(found) > 0, found
	case All:
		return len(found) == len(phrases), found
	case None:
		return len(found) == 0, found
	default:
		return len(lines) > 0, found
	}
}

// MaxPhrases is how many phrases one notification or condition may have.
const MaxPhrases = 200

// Clean trims the phrases a member chose and drops repeats.
func Clean(phrases []string) ([]string, error) {
	out, seen := []string{}, map[string]bool{}
	for _, phrase := range phrases {
		phrase = strings.TrimSpace(phrase)
		if phrase == "" || seen[phrase] {
			continue
		}
		if utf8.RuneCountInString(phrase) > 100 || strings.ContainsAny(phrase, "\r\n") {
			return nil, fmt.Errorf("標記文字須為單行，最多 100 個字")
		}
		seen[phrase] = true
		out = append(out, phrase)
	}
	if len(out) > MaxPhrases {
		return nil, fmt.Errorf("最多勾選 %d 個標記文字", MaxPhrases)
	}
	return out, nil
}
