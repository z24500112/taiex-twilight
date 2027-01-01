package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/redis/go-redis/v9"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"twstock/internal/aiauth"
	"twstock/internal/analysis"
	"twstock/internal/industry"
	"twstock/internal/mailer"
	"twstock/internal/notify"
	"twstock/internal/pinescreen"
	"twstock/internal/security"
	"twstock/internal/store"
	"twstock/internal/webpush"
)

type Server struct {
	aiNotes    aiNotes
	OTPNow     func() time.Time
	MailSender func(context.Context, mailer.Config, mailer.Message) error
	S          *store.Store
	Redis      *redis.Client
	Vault      *security.Vault
	WebDir     string
	// PineDir holds the Pine engine's server files (PINE_DIR, /app/pine in
	// the image); empty means a web build with Pine in WebDir.
	PineDir string
	// The Node process that reads a script's inputs for the Pine Screener,
	// started on first use.
	pineInputsOnce    sync.Once
	pineInputs        *pinescreen.Host
	pineInputsRead    func(context.Context, int64) (pinescreen.Reader, error)
	PublicOrigin      string
	AdditionalOrigins []string
	mu                sync.Mutex
	limits            map[string][]time.Time
	// r4Exports keeps the last R4 workbooks built (one build at a time).
	r4Exports r4ExportCache
	// daytradeLists keeps the last 當沖 lists built (daytrade.go).
	daytradeLists daytradeCache
	// tradeValues works out what a backtest's trades can show (backtest_trade_values.go).
	tradeValues tradeValueJobs
	// heatIndustries keeps each stock's industry for 熱力圖 (heatmap.go).
	heatIndustries industry.Cache
	// brokerNameList is the exchange's broker list for the 籌碼 tab (broker_chips.go).
	brokerNameList brokerNameCache
	// notifySender pushes the 通知設定 test notifications (notify.go).
	notifyMu     sync.Mutex
	notifySender *webpush.Sender
	// NotifyMessenger sends to Telegram and Discord; a default one when nil
	// (tests point it at stand-in services).
	NotifyMessenger *notify.Messenger
	// webRead is the page's version as last read (web_version.go).
	webRead webVersionRead
	// AIDocuments reads the descriptions of AI software (ai_auth.go).
	AIDocuments *aiauth.Documents
	aiTidied    time.Time
	// api is the routes of Handler, which the tools of an AI call without
	// going out (ai_mcp.go), and aiServers the tools by what is allowed.
	api       http.Handler
	aiServers map[string]*mcp.Server
	// aiQueue is held while an AI's screening or backtest is counted and queued.
	aiQueue sync.Mutex
}
type identity struct {
	ID                        int64
	Username, CSRF            string
	DisplayName, Role, Status string
	Email                     *string
	EmailVerifiedAt           *time.Time
	EmailVerificationRequired bool
	OTPStatus                 string
	OTPEnabledAt              *time.Time
	AuthVersion               int64
	CreatedAt                 time.Time
}
type ctxKey int

const identityKey ctxKey = 1

// aiIdentityKey carries the member of a tool call made inside the server. No
// request from outside can set it.
const aiIdentityKey ctxKey = 2

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/health", s.health)
	mux.HandleFunc("GET /api/v1/rule-fields", s.protect(s.ruleFields))
	mux.HandleFunc("GET /api/v1/screeners", s.protect(s.screeners))
	mux.HandleFunc("POST /api/v1/screeners", s.protect(s.screeners))
	mux.HandleFunc("GET /api/v1/screeners/{id}", s.protect(s.screeners))
	mux.HandleFunc("GET /api/v1/screeners/{id}/days", s.protect(s.screenerDays))
	mux.HandleFunc("PUT /api/v1/screeners/{id}", s.protect(s.screeners))
	mux.HandleFunc("DELETE /api/v1/screeners/{id}", s.protect(s.deleteScreener))
	mux.HandleFunc("GET /api/v1/screeners/{id}/auto", s.protect(s.screeningAuto))
	mux.HandleFunc("PUT /api/v1/screeners/{id}/auto", s.protect(s.screeningAutoSave))
	mux.HandleFunc("PUT /api/v1/screeners/{id}/sharing", s.protect(s.shareItem(sharedScreeners)))
	mux.HandleFunc("PUT /api/v1/strategies/{id}/sharing", s.protect(s.shareItem(sharedStrategies)))
	mux.HandleFunc("PUT /api/v1/pine-scripts/{id}/sharing", s.protect(s.shareItem(sharedPine)))
	mux.HandleFunc("GET /api/v1/shared/screeners", s.protect(s.sharedItems(sharedScreeners)))
	mux.HandleFunc("GET /api/v1/shared/strategies", s.protect(s.sharedItems(sharedStrategies)))
	mux.HandleFunc("GET /api/v1/shared/pine-scripts", s.protect(s.sharedItems(sharedPine)))
	mux.HandleFunc("GET /api/v1/shared/pine-scripts/{id}", s.protect(s.sharedPineScript))
	mux.HandleFunc("POST /api/v1/shared/screeners/{id}/copy", s.protect(s.copyShared(sharedScreeners)))
	mux.HandleFunc("POST /api/v1/shared/strategies/{id}/copy", s.protect(s.copyShared(sharedStrategies)))
	mux.HandleFunc("POST /api/v1/shared/pine-scripts/{id}/copy", s.protect(s.copyShared(sharedPine)))
	mux.HandleFunc("POST /api/v1/screening-runs", s.protect(s.screeningRun))
	mux.HandleFunc("GET /api/v1/screening-runs", s.protect(s.screeningRuns))
	mux.HandleFunc("POST /api/v1/screening-universe", s.protect(s.screeningRun))
	mux.HandleFunc("POST /api/v1/screening-check", s.protect(s.screeningRun))
	mux.HandleFunc("POST /api/v1/screening-scripts", s.protect(s.screeningScriptSave))
	mux.HandleFunc("GET /api/v1/screening-scripts/{script}", s.protect(s.screeningScript))
	mux.HandleFunc("GET /api/v1/screening-dates", s.protect(s.screeningRecentDates))
	mux.HandleFunc("GET /api/v1/screening-runs/{id}", s.protect(s.screeningResult))
	mux.HandleFunc("DELETE /api/v1/screening-runs/{id}", s.protect(s.deleteScreening))
	mux.HandleFunc("GET /api/v1/screening-runs/{id}/results", s.protect(s.screeningResult))
	mux.HandleFunc("GET /api/v1/screening-runs/{id}/export", s.protect(s.screeningResult))
	mux.HandleFunc("GET /api/v1/screening-runs/{id}/results/{symbol}", s.protect(s.screeningResult))
	mux.HandleFunc("POST /api/v1/screening-runs/{id}/watchlist", s.protect(s.screeningWatch))
	mux.HandleFunc("GET /api/v1/preferences/theme", s.protect(s.themePreference))
	mux.HandleFunc("PUT /api/v1/preferences/theme", s.protect(s.themePreference))
	mux.HandleFunc("GET /api/v1/preferences/modules", s.protect(s.modulePreferences))
	mux.HandleFunc("PUT /api/v1/preferences/modules", s.protect(s.modulePreferences))
	mux.HandleFunc("GET /api/v1/preferences/market-columns", s.protect(s.marketColumnsPreference))
	mux.HandleFunc("PUT /api/v1/preferences/market-columns", s.protect(s.marketColumnsPreference))
	mux.HandleFunc("GET /api/v1/preferences/table-columns/{page}", s.protect(s.tableColumnsPreference))
	mux.HandleFunc("PUT /api/v1/preferences/table-columns/{page}", s.protect(s.tableColumnsPreference))
	mux.HandleFunc("GET /api/v1/disposition", s.protect(s.dispositionDay))
	mux.HandleFunc("GET /api/v1/disposition/verification", s.protect(s.dispositionVerification))
	mux.HandleFunc("GET /api/v1/disposition/history", s.protect(s.dispositionHistory))
	mux.HandleFunc("GET /api/v1/market-calendar", s.protect(s.marketCalendar))
	mux.HandleFunc("GET /api/v1/daytrade", s.protect(s.daytrade))
	mux.HandleFunc("GET /api/v1/daytrade/export", s.protect(s.daytradeExport))
	mux.HandleFunc("GET /api/v1/preferences/disposition-mail", s.protect(s.dispositionMailPreference))
	mux.HandleFunc("PUT /api/v1/preferences/disposition-mail", s.protect(s.dispositionMailPreference))
	mux.HandleFunc("GET /api/v1/pine-scripts/{id}/inputs", s.protect(s.pineScriptInputs))
	mux.HandleFunc("GET /api/v1/pine-screening-runs", s.protect(s.pineScreenRuns))
	mux.HandleFunc("GET /api/v1/pine-screening-runs/{id}", s.protect(s.pineScreenResults))
	mux.HandleFunc("DELETE /api/v1/pine-screening-runs/{id}", s.protect(s.deletePineScreening))
	mux.HandleFunc("GET /api/v1/strategies", s.protect(s.strategies))
	mux.HandleFunc("POST /api/v1/strategies", s.protect(s.strategies))
	mux.HandleFunc("PUT /api/v1/strategies/{id}", s.protect(s.strategies))
	mux.HandleFunc("DELETE /api/v1/strategies/{id}", s.protect(s.deleteStrategy))
	mux.HandleFunc("GET /api/v1/strategies/{id}/versions", s.protect(s.strategyVersions))
	mux.HandleFunc("POST /api/v1/strategies/{id}/versions", s.protect(s.strategyVersions))
	mux.HandleFunc("GET /api/v1/chart-tags", s.protect(s.chartTags))
	mux.HandleFunc("POST /api/v1/chart-tags", s.protect(s.chartTagSave))
	mux.HandleFunc("PUT /api/v1/chart-tags/{id}", s.protect(s.chartTagSave))
	mux.HandleFunc("DELETE /api/v1/chart-tags/{id}", s.protect(s.chartTagDelete))
	mux.HandleFunc("GET /api/v1/position-reminders", s.protect(s.positionReminders))
	mux.HandleFunc("POST /api/v1/position-reminders", s.protect(s.savePositionReminder))
	mux.HandleFunc("PUT /api/v1/position-reminders/{id}", s.protect(s.savePositionReminder))
	mux.HandleFunc("DELETE /api/v1/position-reminders/{id}", s.protect(s.deletePositionReminder))
	mux.HandleFunc("POST /api/v1/position-reminders/seen", s.protect(s.seePositionReminders))
	mux.HandleFunc("GET /api/v1/strategy-rules", s.protect(s.strategyRules))
	mux.HandleFunc("POST /api/v1/strategy-rules", s.protect(s.saveStrategyRule))
	mux.HandleFunc("PUT /api/v1/strategy-rules/{id}", s.protect(s.saveStrategyRule))
	mux.HandleFunc("DELETE /api/v1/strategy-rules/{id}", s.protect(s.deleteStrategyRule))
	mux.HandleFunc("GET /api/v1/strategies/{id}/combos", s.protect(s.strategyCombos))
	mux.HandleFunc("POST /api/v1/strategies/{id}/combos", s.protect(s.addStrategyCombos))
	mux.HandleFunc("PUT /api/v1/strategy-combos/{id}", s.protect(s.changeStrategyCombo))
	mux.HandleFunc("DELETE /api/v1/strategy-combos/{id}", s.protect(s.deleteStrategyCombo))
	mux.HandleFunc("POST /api/v1/strategies/{id}/combo-check", s.protect(s.checkComboBacktests))
	mux.HandleFunc("POST /api/v1/strategies/{id}/combo-backtests", s.protect(s.runComboBacktests))
	mux.HandleFunc("GET /api/v1/backtest-batches/{id}", s.protect(s.backtestBatch))
	mux.HandleFunc("DELETE /api/v1/backtest-batches/{id}", s.protect(s.cancelBacktestBatch))
	mux.HandleFunc("PUT /api/v1/backtest-batches/{id}/sharing", s.protect(s.shareBacktestBatch))
	mux.HandleFunc("POST /api/v1/strategies/preview", s.protect(s.strategyPreview))
	mux.HandleFunc("POST /api/v1/backtests/preflight", s.protect(s.backtestPreflight))
	mux.HandleFunc("POST /api/v1/backtests/check", s.protect(s.backtestCheck))
	mux.HandleFunc("POST /api/v1/backtests", s.protect(s.backtests))
	mux.HandleFunc("GET /api/v1/backtests", s.protect(s.backtests))
	mux.HandleFunc("GET /api/v1/backtests/{id}", s.protect(s.backtestResult))
	mux.HandleFunc("GET /api/v1/backtests/{id}/{section}", s.protect(s.backtestResult))
	mux.HandleFunc("GET /api/v1/backtests/{id}/trade-values", s.protect(s.backtestTradeValues))
	mux.HandleFunc("POST /api/v1/backtests/{id}/trips-export", s.protect(s.backtestTripsExport))
	mux.HandleFunc("DELETE /api/v1/backtests/{id}", s.protect(s.deleteBacktest))
	mux.HandleFunc("PUT /api/v1/backtests/{id}/sharing", s.protect(s.shareItem(sharedBacktests)))
	mux.HandleFunc("POST /api/v1/backtests/{id}/copy-strategy", s.protect(s.copyBacktestStrategy))
	mux.HandleFunc("GET /api/v1/backtests/{id}/comments", s.protect(s.backtestComments))
	mux.HandleFunc("POST /api/v1/backtests/{id}/comments", s.protect(s.addBacktestComment))
	mux.HandleFunc("DELETE /api/v1/backtest-comments/{id}", s.protect(s.deleteBacktestComment))
	mux.HandleFunc("GET /api/v1/backtest-comments/unread", s.protect(s.unreadBacktestComments))
	mux.HandleFunc("GET /api/v1/shared/backtests", s.protect(s.sharedBacktestList))
	mux.HandleFunc("GET /api/v1/preferences/workbench", s.protect(s.workbenchPreferences))
	mux.HandleFunc("GET /api/v1/pine-scripts", s.protect(s.listPineScripts))
	mux.HandleFunc("POST /api/v1/pine-scripts", s.protect(s.savePineScript))
	mux.HandleFunc("GET /api/v1/pine-scripts/{id}", s.protect(s.getPineScript))
	mux.HandleFunc("PUT /api/v1/pine-scripts/{id}", s.protect(s.savePineScript))
	mux.HandleFunc("DELETE /api/v1/pine-scripts/{id}", s.protect(s.deletePineScript))
	mux.HandleFunc("GET /api/v1/pine-libraries/{author}/{name}/{version}", s.protect(s.getPineScript))
	mux.HandleFunc("GET /api/v1/news", s.protect(s.newsList))
	mux.HandleFunc("GET /api/v1/pine-notify/rules", s.protect(s.pineNotifyRules))
	mux.HandleFunc("POST /api/v1/pine-notify/rules", s.protect(s.pineNotifyRuleSave))
	mux.HandleFunc("GET /api/v1/pine-notify/rules/{id}", s.protect(s.pineNotifyRuleGet))
	mux.HandleFunc("PUT /api/v1/pine-notify/rules/{id}", s.protect(s.pineNotifyRuleSave))
	mux.HandleFunc("DELETE /api/v1/pine-notify/rules/{id}", s.protect(s.pineNotifyRuleDelete))
	mux.HandleFunc("POST /api/v1/pine-notify/rules/{id}/analyze", s.protect(s.pineNotifyAnalyze))
	mux.HandleFunc("GET /api/v1/pine-notify/rules/{id}/runs", s.protect(s.pineNotifyRuns))
	mux.HandleFunc("POST /api/v1/pine-notify/rules/{id}/runs", s.protect(s.pineNotifyRunStart))
	mux.HandleFunc("POST /api/v1/pine-notify/universe", s.protect(s.pineNotifyUniverse))
	mux.HandleFunc("GET /api/v1/pine-notify/runs/{id}", s.protect(s.pineNotifyRun))
	mux.HandleFunc("GET /api/v1/pine-notify/runs/{id}/export", s.protect(s.pineNotifyRunExport))
	mux.HandleFunc("POST /api/v1/pine-notify/runs/{id}/cancel", s.protect(s.pineNotifyRunCancel))
	mux.HandleFunc("POST /api/v1/pine-notify/runs/{id}/mail", s.protect(s.pineNotifyRunMail))
	mux.HandleFunc("GET /api/v1/notify/rules", s.protect(s.notifyRules))
	mux.HandleFunc("POST /api/v1/notify/rules", s.protect(s.notifyRuleSave))
	mux.HandleFunc("PUT /api/v1/notify/rules/{id}", s.protect(s.notifyRuleSave))
	mux.HandleFunc("DELETE /api/v1/notify/rules/{id}", s.protect(s.notifyRuleDelete))
	mux.HandleFunc("POST /api/v1/notify/universe", s.protect(s.notifyUniverse))
	mux.HandleFunc("GET /api/v1/notify/key", s.protect(s.notifyKey))
	mux.HandleFunc("GET /api/v1/notify/subscriptions", s.protect(s.notifySubscriptions))
	mux.HandleFunc("GET /api/v1/notify/channels", s.protect(s.notifyChannels))
	mux.HandleFunc("POST /api/v1/notify/channels/discord", s.protect(s.notifyDiscordAdd))
	mux.HandleFunc("POST /api/v1/notify/channels/telegram", s.protect(s.notifyTelegramAdd))
	mux.HandleFunc("POST /api/v1/notify/channels/telegram/chats", s.protect(s.notifyTelegramChats))
	mux.HandleFunc("POST /api/v1/notify/channels/telegram/link", s.protect(s.notifyTelegramLink))
	mux.HandleFunc("GET /api/v1/notify/channels/telegram/link/{code}", s.protect(s.notifyTelegramLinkState))
	mux.HandleFunc("DELETE /api/v1/notify/channels/{id}", s.protect(s.notifyChannelDelete))
	mux.HandleFunc("POST /api/v1/notify/channels/{id}/test", s.protect(s.notifyChannelTest))
	mux.HandleFunc("PUT /api/v1/notify/telegram-bot", s.protect(s.notifyTelegramBotSet))
	mux.HandleFunc("DELETE /api/v1/notify/telegram-bot", s.protect(s.notifyTelegramBotDelete))
	mux.HandleFunc("POST /api/v1/notify/subscriptions", s.protect(s.notifySubscribe))
	mux.HandleFunc("DELETE /api/v1/notify/subscriptions/{id}", s.protect(s.notifyUnsubscribe))
	mux.HandleFunc("POST /api/v1/notify/test", s.protect(s.notifyTest))
	mux.HandleFunc("POST /api/v1/notify/rules/replay", s.protect(s.notifyReplay))
	mux.HandleFunc("POST /api/v1/notify/rules/replay/day", s.protect(s.notifyReplayDay))
	mux.HandleFunc("GET /api/v1/notify/tasks", s.protect(s.notifyTasks))
	mux.HandleFunc("PUT /api/v1/notify/tasks/{kind}", s.protect(s.notifyTaskSave))
	mux.HandleFunc("GET /api/v1/notify/deliveries", s.protect(s.notifyDeliveries))
	mux.HandleFunc("GET /api/v1/notify/deliveries/{id}", s.protect(s.notifyDelivery))
	mux.HandleFunc("POST /api/v1/notify/deliveries/read", s.protect(s.notifyDeliveriesRead))
	mux.HandleFunc("GET /api/v1/pine-data/{symbol}", s.protect(s.pineEventSeries))
	mux.HandleFunc("GET /api/v1/pine-index/{symbol}", s.protect(s.pineIndexBars))
	mux.HandleFunc("POST /api/v1/admin/pine-data", s.admin(s.importPineData))
	mux.HandleFunc("POST /api/v1/admin/pine-forecasts", s.admin(s.importPineForecast))
	mux.HandleFunc("PUT /api/v1/preferences/workbench", s.protect(s.workbenchPreferences))
	mux.HandleFunc("GET /api/v1/jobs/schedules", s.protect(s.jobSchedules))
	mux.HandleFunc("GET /api/v1/auth/status", s.authStatus)
	mux.HandleFunc("POST /api/v1/auth/setup", s.setup)
	mux.HandleFunc("POST /api/v1/auth/login", s.login)
	mux.HandleFunc("GET /api/v1/auth/otp/status", s.otpStatus)
	mux.HandleFunc("POST /api/v1/auth/otp/verify", s.otpConfirm)
	mux.HandleFunc("POST /api/v1/auth/otp/enroll/confirm", s.otpConfirm)
	mux.HandleFunc("POST /api/v1/auth/otp/recover", s.otpRecover)
	mux.HandleFunc("POST /api/v1/auth/otp/cancel", s.otpCancel)
	mux.HandleFunc("POST /api/v1/auth/otp/reset", s.otpReset)
	mux.HandleFunc("POST /api/v1/auth/otp/replace", s.protect(s.otpSecurity))
	mux.HandleFunc("POST /api/v1/auth/otp/recovery-codes", s.protect(s.otpSecurity))
	mux.HandleFunc("POST /api/v1/auth/passkey/login/options", s.passkeyLoginOptions)
	mux.HandleFunc("POST /api/v1/auth/passkey/login", s.passkeyLogin)
	mux.HandleFunc("POST /api/v1/auth/passkey/confirm/options", s.protect(s.passkeyConfirmOptions))
	mux.HandleFunc("GET /api/v1/auth/passkeys", s.protect(s.passkeyList))
	mux.HandleFunc("POST /api/v1/auth/passkeys/options", s.protect(s.passkeyAddOptions))
	mux.HandleFunc("POST /api/v1/auth/passkeys", s.protect(s.passkeyAdd))
	mux.HandleFunc("PUT /api/v1/auth/passkeys/hint", s.protect(s.passkeyHint))
	mux.HandleFunc("PUT /api/v1/auth/passkeys/{id}", s.protect(s.passkeyRename))
	mux.HandleFunc("DELETE /api/v1/auth/passkeys/{id}", s.protect(s.passkeyRemove))
	mux.HandleFunc("POST /api/v1/admin/users/{id}/otp-reset-link", s.admin(s.adminOTPReset))
	mux.HandleFunc("POST /api/v1/auth/register", s.register)
	mux.HandleFunc("GET /api/v1/auth/email/status", s.emailStatus)
	mux.HandleFunc("POST /api/v1/auth/email/verify", s.emailVerify)
	mux.HandleFunc("POST /api/v1/auth/email/resend", s.emailResend)
	mux.HandleFunc("POST /api/v1/auth/email/cancel", s.emailCancel)
	mux.HandleFunc("GET /api/v1/admin/mail-settings", s.admin(s.mailSettings))
	mux.HandleFunc("GET /api/v1/admin/margin-ratio-levels", s.admin(s.marginLevelsGet))
	mux.HandleFunc("PUT /api/v1/admin/margin-ratio-levels", s.admin(s.marginLevelsSave))
	mux.HandleFunc("GET /api/v1/admin/pine-engine", s.admin(s.pineEngineGet))
	mux.HandleFunc("PUT /api/v1/admin/pine-engine", s.admin(s.pineEngineSave))
	mux.HandleFunc("GET /api/v1/admin/pine-chart-engine", s.admin(s.pineChartEngineGet))
	mux.HandleFunc("PUT /api/v1/admin/pine-chart-engine", s.admin(s.pineChartEngineSave))
	mux.HandleFunc("GET /api/v1/admin/share-actions", s.admin(s.shareActionChecks))
	mux.HandleFunc("POST /api/v1/admin/share-actions/{symbol}/{date}/{action}", s.admin(s.shareActionDecide))
	mux.HandleFunc("PUT /api/v1/admin/mail-settings", s.admin(s.mailSettingsSave))
	mux.HandleFunc("POST /api/v1/admin/mail-settings/test", s.admin(s.mailSettingsTest))
	mux.HandleFunc("POST /api/v1/auth/reset-password", s.resetPassword)
	mux.HandleFunc("POST /api/v1/auth/forgot-password", s.forgotPassword)
	mux.HandleFunc("GET /api/v1/admin/notify/bindings", s.admin(s.adminNotifyBindings))
	mux.HandleFunc("POST /api/v1/admin/notify/bindings/{kind}/{id}/{action}", s.admin(s.adminNotifyBinding))
	mux.HandleFunc("GET /api/v1/admin/notify/records", s.admin(s.adminNotifyRecords))
	mux.HandleFunc("GET /api/v1/admin/notify/records/{id}", s.admin(s.adminNotifyRecord))
	mux.HandleFunc("GET /api/v1/ai/summary", s.protect(s.aiSummary))
	mux.HandleFunc("GET /api/v1/ai/connections", s.aiOnly(s.aiConnections))
	mux.HandleFunc("PUT /api/v1/ai/connections/{id}", s.aiOnly(s.aiConnectionSave))
	mux.HandleFunc("DELETE /api/v1/ai/connections/{id}", s.aiOnly(s.aiDisconnect))
	mux.HandleFunc("POST /api/v1/ai/keys", s.aiOnly(s.aiKeyMake))
	mux.HandleFunc("GET /api/v1/ai/calls", s.aiOnly(s.aiCalls))
	mux.HandleFunc("GET /api/v1/ai/authorize", s.aiOnly(s.aiAuthorizeAsk))
	mux.HandleFunc("POST /api/v1/ai/authorize", s.aiOnly(s.aiAuthorize))
	mux.HandleFunc("GET /api/v1/admin/ai/connections", s.admin(s.aiAdminConnections))
	mux.HandleFunc("DELETE /api/v1/admin/ai/connections/{id}", s.admin(s.aiAdminDisconnect))
	mux.HandleFunc("GET /api/v1/admin/ai/calls", s.admin(s.aiAdminCalls))
	mux.HandleFunc("GET /api/v1/admin/ai/settings", s.admin(s.aiAdminSettings))
	mux.HandleFunc("PUT /api/v1/admin/ai/settings", s.admin(s.aiAdminOpen))
	mux.HandleFunc("PUT /api/v1/admin/ai/sites/{host}", s.admin(s.aiAdminSite))
	// What an AI assistant itself calls (docs/ai-connection.md).
	mux.Handle("/.well-known/oauth-protected-resource", s.aiNoted(http.HandlerFunc(s.aiResourceMetadata)))
	mux.Handle("/.well-known/oauth-protected-resource"+aiPath, s.aiNoted(http.HandlerFunc(s.aiResourceMetadata)))
	mux.Handle("GET /.well-known/oauth-authorization-server", s.aiNoted(http.HandlerFunc(s.aiServerMetadata)))
	// ChatGPT asks for the document of the server's own address.
	mux.Handle("GET /.well-known/oauth-authorization-server"+aiPath, s.aiNoted(http.HandlerFunc(s.aiServerMetadata)))
	// Google asks below a server's path, and gives up at the first answer that is not 200.
	mux.Handle("GET "+aiPath+"/.well-known/oauth-authorization-server", s.aiNoted(http.HandlerFunc(s.aiServerMetadata)))
	// What software looks for in vain is no page of the site, which it would take for it.
	mux.Handle("/.well-known/", s.aiNoted(http.HandlerFunc(http.NotFound)))
	mux.Handle(aiPath+"/", s.aiNoted(http.HandlerFunc(http.NotFound)))
	mux.Handle("POST /oauth/register", s.aiNoted(http.HandlerFunc(s.aiRegister)))
	mux.Handle("POST /oauth/token", s.aiNoted(http.HandlerFunc(s.aiToken)))
	mux.HandleFunc("POST /oauth/revoke", s.aiRevocation)
	mux.Handle(aiPath, s.aiNoted(s.aiEndpoint()))
	mux.HandleFunc("GET /plugins/marketplace.json", s.aiMarketplace)
	mux.HandleFunc("GET /plugins/{file}", s.aiPluginFile)
	mux.HandleFunc("GET /api/v1/admin/users", s.admin(s.adminUsers))
	mux.HandleFunc("PUT /api/v1/admin/users/{id}", s.admin(s.adminUserUpdate))
	mux.HandleFunc("GET /api/v1/admin/users/{id}/audit", s.admin(s.adminUserAudit))
	mux.HandleFunc("POST /api/v1/admin/users/{id}/reset-link", s.admin(s.adminResetLink))
	mux.HandleFunc("GET /api/v1/auth/me", s.protect(s.me))
	mux.HandleFunc("PUT /api/v1/auth/profile", s.protect(s.profile))
	mux.HandleFunc("GET /api/v1/auth/email-change", s.protect(s.emailChange))
	mux.HandleFunc("POST /api/v1/auth/email-change", s.protect(s.emailChange))
	mux.HandleFunc("DELETE /api/v1/auth/email-change", s.protect(s.emailChange))
	mux.HandleFunc("POST /api/v1/auth/email-change/verify", s.protect(s.emailChangeVerify))
	mux.HandleFunc("POST /api/v1/auth/email-change/resend", s.protect(s.emailChange))
	mux.HandleFunc("GET /api/v1/admin/mail-settings/preview", s.admin(s.mailPreview))

	mux.HandleFunc("POST /api/v1/auth/logout", s.protect(s.logout))
	mux.HandleFunc("POST /api/v1/auth/password", s.protect(s.password))
	mux.HandleFunc("GET /api/v1/overview", s.protect(s.overview))
	mux.HandleFunc("GET /api/v1/market-data", s.protect(s.marketCatalog))
	mux.HandleFunc("GET /api/v1/market-data/{symbol}/history", s.protect(s.marketHistory))
	mux.HandleFunc("GET /api/v1/market-data/{symbol}/quotes", s.protect(s.marketQuotes))
	mux.HandleFunc("GET /api/v1/market-data/{symbol}/contracts", s.protect(s.marketContracts))
	mux.HandleFunc("GET /api/v1/market-data/r4", s.protect(s.r4Reading))
	mux.HandleFunc("GET /api/v1/market-data/r4/export", s.protect(s.r4Export))
	mux.HandleFunc("POST /api/v1/market-data/import", s.admin(s.marketImport))
	mux.HandleFunc("GET /api/v1/instruments", s.protect(s.instruments))
	mux.HandleFunc("GET /api/v1/instruments/export", s.protect(s.marketListExport))
	mux.HandleFunc("GET /api/v1/instruments/{symbol}", s.protect(s.instrument))
	mux.HandleFunc("GET /api/v1/datasets", s.protect(s.datasets))
	mux.HandleFunc("GET /api/v1/instruments/{symbol}/datasets", s.protect(s.instrumentDatasets))
	mux.HandleFunc("GET /api/v1/instruments/{symbol}/company", s.protect(s.company))
	mux.HandleFunc("GET /api/v1/stock-data/{symbol}/{dataset}", s.protect(s.stockData))
	mux.HandleFunc("GET /api/v1/realtime/status", s.protect(s.realtimeStatus))
	mux.HandleFunc("GET /api/v1/market-session", s.protect(s.marketSession))
	mux.HandleFunc("GET /api/v1/realtime/quotes", s.protect(s.realtimeQuotes))
	mux.HandleFunc("GET /api/v1/realtime/heatmap", s.protect(s.realtimeHeatmap))
	mux.HandleFunc("GET /api/v1/industry-flow", s.protect(s.industryFlow))
	mux.HandleFunc("GET /api/v1/industry-flow/today", s.protect(s.industryFlowToday))
	mux.HandleFunc("GET /api/v1/industry-flow/stocks", s.protect(s.industryFlowStocks))
	mux.HandleFunc("GET /api/v1/industry-flow/export", s.protect(s.industryFlowExport))
	mux.HandleFunc("GET /api/v1/pine-calendar", s.protect(s.pineCalendar))
	mux.HandleFunc("GET /api/v1/pine-tape/{symbol}", s.protect(s.pineTape))
	mux.HandleFunc("GET /api/v1/pine-adjustments/{symbol}", s.protect(s.pineAdjustments))
	mux.HandleFunc("GET /api/v1/realtime/candles/{symbol}/date", s.protect(s.candleDate))
	mux.HandleFunc("GET /api/v1/realtime/candles/{symbol}", s.protect(s.realtimeCandles))
	mux.HandleFunc("GET /api/v1/realtime/intraday/{symbol}", s.protect(s.realtimeCandles))
	mux.HandleFunc("POST /api/v1/realtime/interest/{symbol}", s.admin(s.realtimeInterest))
	mux.HandleFunc("GET /api/v1/prices/{symbol}", s.protect(s.prices))
	mux.HandleFunc("GET /api/v1/signals/{symbol}", s.protect(s.signals))
	mux.HandleFunc("POST /api/v1/watchlists/import/preview", s.protect(s.watchImportPreview))
	mux.HandleFunc("POST /api/v1/watchlists/import", s.protect(s.watchImport))
	mux.HandleFunc("GET /api/v1/watchlists", s.protect(s.watchlist))
	mux.HandleFunc("GET /api/v1/watchlist-groups", s.protect(s.watchGroups))
	mux.HandleFunc("POST /api/v1/watchlist-groups", s.protect(s.watchGroups))
	mux.HandleFunc("PUT /api/v1/watchlist-groups/{id}", s.protect(s.watchGroups))
	mux.HandleFunc("DELETE /api/v1/watchlist-groups/{id}", s.protect(s.watchGroups))
	mux.HandleFunc("PUT /api/v1/watchlist-groups/members/{symbol}", s.protect(s.watchGroupMembership))
	mux.HandleFunc("DELETE /api/v1/watchlist-groups/members/{symbol}", s.protect(s.watchGroupMembership))
	mux.HandleFunc("PUT /api/v1/watchlists/{symbol}", s.protect(s.watchAdd))
	mux.HandleFunc("DELETE /api/v1/watchlists/{symbol}", s.protect(s.watchDelete))
	mux.HandleFunc("GET /api/v1/rules", s.protect(s.rules))
	mux.HandleFunc("POST /api/v1/rules", s.admin(s.ruleCreate))
	mux.HandleFunc("GET /api/v1/providers", s.admin(s.providers))
	mux.HandleFunc("PUT /api/v1/providers/finmind", s.admin(s.providerSave))
	mux.HandleFunc("POST /api/v1/providers/finmind/test", s.admin(s.providerTest))
	mux.HandleFunc("GET /api/v1/jobs", s.protect(s.jobs))
	mux.HandleFunc("POST /api/v1/jobs", s.admin(s.jobCreate))
	mux.HandleFunc("GET /api/v1/jobs/{id}", s.protect(s.jobDetail))
	mux.HandleFunc("POST /api/v1/jobs/{id}/control", s.admin(s.jobControl))
	mux.HandleFunc("GET /api/v1/quality/issues", s.protect(s.qualityIssues))
	mux.HandleFunc("GET /api/v1/quality/issues/{symbol}", s.protect(s.qualityIssue))
	mux.HandleFunc("GET /api/v1/indicators/{symbol}", s.protect(s.indicators))
	mux.HandleFunc("GET /api/v1/indicators/{symbol}/history", s.protect(s.chipHistory))
	mux.HandleFunc("GET /api/v1/indicators/{symbol}/broker/{detail}", s.protect(s.chipHistory))
	mux.HandleFunc("GET /api/v1/indicators/{symbol}/broker-chips", s.protect(s.brokerChips))
	mux.HandleFunc("POST /api/v1/instruments/{symbol}/research-interest", s.protect(s.researchInterest))
	mux.HandleFunc("GET /api/v1/indicators/{symbol}/ownership", s.protect(s.ownership))
	mux.HandleFunc("GET /api/v1/indicators/{symbol}/margin-ratio", s.protect(s.marginRatio))
	mux.HandleFunc("GET /api/v1/indicators/{symbol}/holders", s.protect(s.holders))
	mux.HandleFunc("GET /api/v1/indicators/{symbol}/holding-lines", s.protect(s.holdingLines))
	mux.HandleFunc("GET /api/v1/preferences/chart-indicators", s.protect(s.chartPreferences))
	mux.HandleFunc("PUT /api/v1/preferences/chart-indicators", s.protect(s.chartPreferences))
	mux.HandleFunc("GET /api/v1/coverage", s.protect(s.coverage))
	mux.HandleFunc("GET /api/v1/coverage/{symbol}", s.protect(s.coverageSymbol))
	mux.HandleFunc("/", s.static)
	s.api = mux
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				log.Printf("request panic: %v", v)
				fail(w, 500, "服務暫時無法處理請求")
			}
		}()
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
		// The Pine frame's build-generated meta policy permits only its hashed bootstrap.
		// It has an opaque origin. Only its offline worker needs dynamic compilation.
		if r.URL.Path == "/pine-sandbox.html" {
			w.Header().Set("X-Frame-Options", "SAMEORIGIN")
			w.Header().Set("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'")
		}
		if !s.validHost(r) && !(r.URL.Path == aiPath && aiDockerHost(r.Host)) {
			// Log only the rejected authority, never cookies, credentials or request URLs.
			log.Printf("request origin rejected: host=%q", r.Host)
			fail(w, 403, "網站位址不符")
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			if v := s.webVersion(); v != "" {
				w.Header().Set(webVersionHeader, v)
			}
			if r.Method != "GET" && r.Method != "HEAD" {
				origin := r.Header.Get("Origin")
				if origin != "" && origin != s.origin(r) {
					fail(w, 403, "請求來源不符")
					return
				}
				if strings.HasPrefix(r.Header.Get("Sec-Fetch-Site"), "cross-site") {
					fail(w, 403, "不允許跨站請求")
					return
				}
			}
		}
		mux.ServeHTTP(w, r)
	})
}
func (s *Server) protect(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if u, ok := r.Context().Value(aiIdentityKey).(identity); ok {
			next(w, r.WithContext(context.WithValue(r.Context(), identityKey, u)))
			return
		}
		c, e := r.Cookie("twstock_session")
		if e != nil {
			fail(w, 401, "請先登入")
			return
		}
		var u identity
		e = s.S.DB.QueryRow(r.Context(), `SELECT u.id,u.username,se.csrf,u.display_name,u.email,u.email_verified_at,u.email_verification_required,u.role,u.status,u.otp_status,u.otp_enabled_at,u.auth_version,u.created_at FROM sessions se JOIN users u ON u.id=se.user_id WHERE se.token_hash=$1 AND se.expires_at>now() AND u.status='active' AND u.otp_status='enabled' AND se.otp_verified_at IS NOT NULL AND se.auth_version=u.auth_version AND (NOT u.email_verification_required OR u.email_verified_at IS NOT NULL)`, security.Hash(c.Value)).Scan(&u.ID, &u.Username, &u.CSRF, &u.DisplayName, &u.Email, &u.EmailVerifiedAt, &u.EmailVerificationRequired, &u.Role, &u.Status, &u.OTPStatus, &u.OTPEnabledAt, &u.AuthVersion, &u.CreatedAt)
		if e != nil {
			fail(w, 401, "登入已失效，請重新登入")
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" && r.Header.Get("X-CSRF-Token") != u.CSRF {
			fail(w, 403, "CSRF 驗證失敗，請重新登入")
			return
		}
		next(w, r.WithContext(context.WithValue(r.Context(), identityKey, u)))
	}
}
func user(r *http.Request) identity { return r.Context().Value(identityKey).(identity) }
func write(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, message string) {
	write(w, status, map[string]any{"error": message})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		fail(w, 415, "請使用 application/json")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if e := d.Decode(v); e != nil {
		fail(w, 400, "請求格式不正確")
		return false
	}
	return true
}
func (s *Server) dbError(w http.ResponseWriter, e error) {
	log.Printf("database: %v", e)
	fail(w, 500, "資料處理失敗，請稍後再試")
}
func (s *Server) static(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		fail(w, 404, "找不到 API")
		return
	}
	if r.Method != "GET" && r.Method != "HEAD" {
		fail(w, 405, "不支援此操作")
		return
	}
	if chartEngineFiles[r.URL.Path] && s.chartEngineOff(r.Context()) {
		w.Header().Set("Cache-Control", "no-store")
		http.NotFound(w, r)
		return
	}
	path := filepath.Join(s.WebDir, filepath.FromSlash(strings.TrimPrefix(filepath.Clean("/"+r.URL.Path), "/")))
	info, e := os.Stat(path)
	if e == nil && !info.IsDir() {
		staticCache(w, r.URL.Path)
		servePacked(w, r, path)
		return
	}
	if filepath.Ext(r.URL.Path) != "" {
		http.NotFound(w, r)
		return
	}
	staticCache(w, "/index.html")
	http.ServeFile(w, r, filepath.Join(s.WebDir, "index.html"))
}

// servePacked sends the smaller copy the image build keeps beside a large file
// (web/scripts/precompress.mjs): the Pine engine for browsers is 5.5 MB and
// 1.2 MB packed. A copy older than its file is left alone.
func servePacked(w http.ResponseWriter, r *http.Request, path string) {
	file, err := os.Stat(path)
	if err != nil {
		http.ServeFile(w, r, path)
		return
	}
	offered := false
	for _, packed := range []struct{ encoding, suffix string }{{"br", ".br"}, {"gzip", ".gz"}} {
		info, err := os.Stat(path + packed.suffix)
		if err != nil || info.IsDir() || info.ModTime().Before(file.ModTime()) {
			continue
		}
		if !offered {
			w.Header().Add("Vary", "Accept-Encoding")
			offered = true
		}
		// A range counts the bytes of the file itself.
		if r.Header.Get("Range") != "" || !acceptsEncoding(r.Header.Get("Accept-Encoding"), packed.encoding) {
			continue
		}
		kind := mime.TypeByExtension(filepath.Ext(path))
		if kind == "" {
			continue
		}
		f, err := os.Open(path + packed.suffix)
		if err != nil {
			continue
		}
		defer f.Close()
		w.Header().Set("Content-Type", kind)
		w.Header().Set("Content-Encoding", packed.encoding)
		w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
		http.ServeContent(w, r, path, file.ModTime(), f)
		return
	}
	http.ServeFile(w, r, path)
}

// acceptsEncoding reads one coding of an Accept-Encoding header.
func acceptsEncoding(header, coding string) bool {
	for _, part := range strings.Split(header, ",") {
		name, weight, _ := strings.Cut(part, ";")
		if strings.EqualFold(strings.TrimSpace(name), coding) {
			_, q, _ := strings.Cut(weight, "=")
			value, err := strconv.ParseFloat(strings.TrimSpace(q), 64)
			return err != nil || value > 0
		}
	}
	return false
}

// staticCache: the page and every file without a content hash in its name
// are checked with the server on each visit (an unchanged one answers 304),
// so a new build shows as soon as it is deployed (user, 2026-12-19: a tab
// kept the previous build until reloaded). Vite's assets/ carry a hash of
// their content in the name, never change under it, and are kept a year.
func staticCache(w http.ResponseWriter, urlPath string) {
	if strings.HasPrefix(urlPath, "/assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
}
func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if e := s.S.DB.Ping(ctx); e != nil {
		write(w, 503, map[string]any{"status": "unavailable"})
		return
	}
	cache := s.Redis != nil && s.Redis.Ping(ctx).Err() == nil
	write(w, 200, map[string]any{"status": "ok", "cache": cache})
}
func boundedInt(value string, def, min, max int) int {
	n, e := strconv.Atoi(value)
	if e != nil {
		return def
	}
	if n < min {
		return min
	}
	if n > max {
		return max
	}
	return n
}
func (s *Server) limited(ctx context.Context, key string, max int, window time.Duration) bool {
	if s.Redis != nil {
		n, e := s.Redis.Incr(ctx, key).Result()
		if e == nil {
			if n == 1 {
				s.Redis.Expire(ctx, key, window)
			}
			return n > int64(max)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.limits == nil {
		s.limits = map[string][]time.Time{}
	}
	now := time.Now()
	times := s.limits[key]
	keep := times[:0]
	for _, t := range times {
		if now.Sub(t) < window {
			keep = append(keep, t)
		}
	}
	s.limits[key] = append(keep, now)
	return len(keep) >= max
}
func (s *Server) cached(w http.ResponseWriter, r *http.Request, key string, fn func() (any, error)) {
	gen := "0"
	if s.Redis != nil {
		if v, e := s.Redis.Get(r.Context(), "query_generation").Result(); e == nil {
			gen = v
		}
	}
	s.cachedAs(w, r, "query:"+gen+":"+key, 30*time.Second, fn)
}

// cachedAs keeps an answer under a key that names everything it is made of, so
// other data changing does not drop it.
func (s *Server) cachedAs(w http.ResponseWriter, r *http.Request, key string, keep time.Duration, fn func() (any, error)) {
	if s.Redis != nil {
		if b, e := s.Redis.Get(r.Context(), key).Bytes(); e == nil {
			w.Header().Set("Content-Type", "application/json")
			w.Write(b)
			return
		}
	}
	value, e := fn()
	if e != nil {
		s.dbError(w, e)
		return
	}
	b, e := json.Marshal(value)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if s.Redis != nil {
		s.Redis.Set(r.Context(), key, b, keep)
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(b)
}
func id(r *http.Request) (int64, error) {
	v, e := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if v < 1 {
		return 0, errors.New("invalid id")
	}
	return v, e
}
func (s *Server) selection(ctx context.Context, r *http.Request) (string, string, int64) {
	date := r.URL.Query().Get("date")
	if !analysis.ValidDate(date) {
		date = ""
		s.S.DB.QueryRow(ctx, `SELECT COALESCE(GREATEST((SELECT max(date) FROM prices),(SELECT max(date) FROM imported_metrics))::text,'')`).Scan(&date)
	}
	profile := r.URL.Query().Get("profile")
	if profile != "excel" {
		profile = "finmind"
	}
	ruleID, _ := strconv.ParseInt(r.URL.Query().Get("rule_id"), 10, 64)
	if ruleID < 1 {
		s.S.DB.QueryRow(ctx, "SELECT max(id) FROM rules").Scan(&ruleID)
	}
	return date, profile, ruleID
}
func jobResult(id int64) map[string]any {
	return map[string]any{"job_id": id, "message": fmt.Sprintf("工作 #%d 已排入佇列", id)}
}
