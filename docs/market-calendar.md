# 股市行事曆

使用者 2026-12-31 的要求：標出臺股哪幾天休市、為什麼（國定假日、春節、颱風），以及期貨結算日、營收與財報期限、自選股的除權息與法說會。

程式：`internal/marketcalendar`（來源、更新、計算）、`internal/httpapi/market_calendar.go`、`internal/notify/closures.go`、`web/src/components/MarketCalendar.tsx`、`ClosureLine.tsx`（盤後總覽第一行）。

## 來源與更新

`notify` 服務裡的 `Keeper` 負責更新，每分鐘看一次有沒有到期的項目。來源失敗時保留上次的結果，下一分鐘再試；同一個錯誤只記一次。

| 內容 | 來源 | 多久讀一次 |
|---|---|---|
| 年度休市表 | 證交所 `rwd/zh/holidaySchedule/holidaySchedule?date=YYYY0101` | 今年與明年每 20 小時；往年只讀一次（2021 年起才有） |
| 颱風休市 | 證交所新聞「集中交易市場○年○月○日休市一天」 | 17:00～24:00、05:00～09:00 每 10 分鐘，其他時間每 3 小時 |
| 臺北市停班 | 人事行政總處 `typh/daily/nds.html` | 同上 |
| 除權息預告 | 證交所 `TWT48U_ALL`、櫃買中心 `tpex_exright_prepost` | 每 12 小時 |

最後讀取時間記在 `market_collector_status`，代號以 `closures:` 開頭。

## 颱風

證交所「天然災害侵襲處理措施」第一條：臺北市宣布全天或上午停止上班，當天全日休市；只有下午停班、只停課、其他縣市或個別學校停班都照常開市。

1. 臺北市宣布後，`market_closures` 記成 `expected`（預計），只在畫面上顯示。臺北市改口就刪掉。
2. 證交所公告後改成 `confirmed`，並由 `Close` 寫進 `market_holidays`、`calendar`、`market_calendar`。盤中收集、通知掃描、自動選股與盤後排程都看這三張表，當天就當成休市。
3. 颱風名稱取自 `news_items` 前後一天的標題，至少兩則說法一致才採用；沒有就寫「天然災害」。

過去的休市日只寫在 `market_closures`，不改動另外三張表，已經算好的回測與選股不受影響。

## 日期規則

- 期貨結算日：第三個星期三，遇休市延到下一個交易日（`marketdata.Expiry`；已結算的以實際結算日為準）。
- 月營收：次月 10 日。財報：`valuation.FilingDeadline`；實收資本額 100 億元以上與金融保險業的年報是 3 月 15 日（2022 年度起）。期限遇週末或國定假日延到下一個上班日；只辦交割的日子算上班日。證交所 2021～2026 年的公告都符合。
- 除權息遇休市延到下一個交易日。公司在兩週內改期的，以後來的公告為準。
- 選股與回測仍用原本的法定期限，不受這裡的順延影響。

## 介面

`GET /api/v1/market-calendar?from=YYYY-MM-DD&to=YYYY-MM-DD`，最多 400 天。不帶日期只回今天的情形（`summary`）。`open` 是 `null` 代表證交所還沒公布那一年。`expected` 為真時 `open` 仍是真。

AI 連線的工具是 `market_calendar`（唯讀）。

## 通知

任務通知的「股市休市」（`closure`），預設開啟，每位會員每次休市只通知一次（`closure_notices`）。

- 颱風：證交所公告後立刻送出，當天 13:30 以後不再送。
- 假日：放假前最後一個交易日 14:00～21:00。

## 測試

- `internal/marketcalendar`：`testdata` 是真實的休市表、公告與停班頁；`closed-weekdays.txt` 是 2021～2026 年實際沒有交易的 110 個平日，要逐日相同。
- `internal/httpapi`：`TestMarketCalendar`、`TestNotifyClosures`、`TestATyphoonClosesTheSite`。
- `web/tests/market-calendar.test.mjs`、`web/tests/browser/market-calendar.cjs`。
