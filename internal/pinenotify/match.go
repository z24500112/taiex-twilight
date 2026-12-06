package pinenotify

import (
	"regexp"
	"strings"
	"time"

	"twstock/internal/pinescreen"
)

// Text is one text on a stock's last bar, as a run keeps it.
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

// Match is what a stock is listed for: the ticked phrases that a line of its
// texts contains, in the order they were ticked. With all, any text lists
// the stock, by its own lines.
func Match(texts []Text, markers []string, all bool) []string {
	lines := Lines(texts)
	if all {
		return lines
	}
	matched := []string{}
	for _, marker := range markers {
		for _, line := range lines {
			if marker != "" && strings.Contains(line, marker) {
				matched = append(matched, marker)
				break
			}
		}
	}
	return matched
}

var taipei = time.FixedZone("Asia/Taipei", 8*3600)

// barDate is the Taipei date of a bar's opening time in milliseconds.
func barDate(ms int64) string { return time.UnixMilli(ms).In(taipei).Format("2006-01-02") }

var minuteTimeframe = regexp.MustCompile(`^\d+$`)

// missingMinutes are the minute timeframes a script asked for and received no
// candles of: the site keeps minute candles for few stocks, and a script that
// needs them shows less on the others.
func missingMinutes(requests []pinescreen.Request) []string {
	missing, seen := []string{}, map[string]bool{}
	for _, request := range requests {
		if request.Rows == 0 && minuteTimeframe.MatchString(request.Timeframe) && !seen[request.Timeframe] {
			seen[request.Timeframe] = true
			missing = append(missing, request.Timeframe)
		}
	}
	return missing
}
