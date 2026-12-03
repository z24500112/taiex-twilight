package jobs

import (
	"time"
	"twstock/internal/provider"
)

// Period datasets are keyed by period boundaries, not by the day the user
// starts a research window. Include the intersecting week/month and the last
// completed financial quarter for warm-up; this is not announcement evidence.
func historyPeriodStart(d provider.Dataset, start time.Time) time.Time {
	switch {
	case d.ID == "TaiwanStockWeekPrice":
		return start.AddDate(0, 0, -(int(start.Weekday())+6)%7)
	case d.Frequency == "monthly":
		return time.Date(start.Year(), start.Month(), 1, 0, 0, 0, 0, start.Location())
	case d.Frequency == "quarterly":
		if start.Month()%3 == 0 && start.AddDate(0, 0, 1).Day() == 1 {
			return start
		}
		month := time.Month((int(start.Month())-1)/3*3 + 1)
		return time.Date(start.Year(), month, 1, 0, 0, 0, 0, start.Location()).AddDate(0, 0, -1)
	default:
		return start
	}
}
