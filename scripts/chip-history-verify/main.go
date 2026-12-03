// Read-only production verification of compressed source evidence and current 30-session windows.
package main

import (
 "context"
 "encoding/json"
 "fmt"
 "os"
 "time"
 "twstock/internal/analysis"
 "twstock/internal/provider"
 "twstock/internal/store"
)

func main(){
 ctx,cancel:=context.WithTimeout(context.Background(),time.Minute);defer cancel()
 s,e:=store.Open(ctx,os.Getenv("DATABASE_URL"));check(e);defer s.DB.Close()
 out:=[]map[string]any{}
 for _,symbol:=range []string{"2330","3324","6182"}{
  raw,e:=s.BranchRaw(ctx,symbol,"2026-09-29");check(e)
  detail,e:=s.BranchDays(ctx,symbol,"2026-09-29","2026-09-29");check(e)
  totals:=map[string][2]float64{}
  for _,row:=range raw{id:=provider.S(row,"securities_trader_id");buy,sell:=provider.N(row,"buy"),provider.N(row,"sell");if buy==nil||sell==nil{panic("invalid raw fields")};v:=totals[id];v[0]+=*buy;v[1]+=*sell;totals[id]=v}
  if len(totals)!=len(detail["2026-09-29"].Branches){panic("branch count mismatch")}
  for _,b:=range detail["2026-09-29"].Branches{v:=totals[b.ID];if v[0]!=b.Buy||v[1]!=b.Sell{panic("archived ranking mismatch")}}
  rows,e:=s.JSON(ctx,`WITH dates AS(SELECT DISTINCT date FROM calendar WHERE is_open AND date<='2026-11-13' ORDER BY date DESC LIMIT 30)
 SELECT jsonb_build_object('date',d.date,'has_price',p.symbol IS NOT NULL,'volume',p.volume,
 'foreign_net',i.foreign_buy-i.foreign_sell,'trust_net',i.trust_buy-i.trust_sell,'broker_net',b.top_buy-b.top_sell,
 'foreign_buy',i.foreign_buy,'foreign_sell',i.foreign_sell,'trust_buy',i.trust_buy,'trust_sell',i.trust_sell,
 'issued_shares',sh.issued,'shares_date',sh.date,'shares_source',sh.source)
 FROM dates d LEFT JOIN prices p ON p.date=d.date AND p.symbol=$1 LEFT JOIN institutional i ON i.symbol=p.symbol AND i.date=d.date
 LEFT JOIN effective_broker_daily b ON b.symbol=p.symbol AND b.date=d.date
 LEFT JOIN LATERAL(SELECT issued,date,source FROM shares WHERE symbol=$1 AND date<=d.date ORDER BY date DESC LIMIT 1)sh ON true ORDER BY d.date`,symbol);check(e)
  payload,e:=json.Marshal(rows);check(e);var days []analysis.ChipDay;check(json.Unmarshal(payload,&days))
  if len(days)!=30{panic("not 30 market sessions")}
  details,e:=s.BranchDays(ctx,symbol,days[0].Date,days[29].Date);check(e)
  exact:=analysis.RankBrokerIntervalRounded(days,details,"stock","",29,30,false)
  whole:=analysis.RankBrokerIntervalRounded(days,details,"stock","",29,30,true)
  if exact.Status!="complete" || whole.Status!="complete" {panic(fmt.Sprintf("incomplete %s: %s %s",symbol,exact.Status,whole.Status))}
  out=append(out,map[string]any{"symbol":symbol,"archived_date":"2026-09-29","raw_rows":len(raw),"branches":len(totals),"lossless_aggregation_matches":true,"interval_30_exact":exact,"interval_30_daily_lots":whole})
 }
 check(json.NewEncoder(os.Stdout).Encode(out))
}
func check(e error){if e!=nil{panic(e)}}
