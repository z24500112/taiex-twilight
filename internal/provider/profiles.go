package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// CompanyProfile is one company of the exchanges' 公司基本資料 list. Details
// holds what the stock page only shows, by the names in profileDetails.
type CompanyProfile struct {
	Symbol       string
	Market       string
	Date         string
	Name         string
	FoundedOn    string
	ListedOn     string
	ParValue     string
	IssuedShares int64
	Details      map[string]string
}

// Register is what the day's 公司基本資料 list of one market gives: each
// company's paid-in capital and its profile.
type Register struct {
	Capital  []CapitalRow
	Profiles []CompanyProfile
}

// CompanyRegister reads one market's list.
func (o *Official) CompanyRegister(ctx context.Context, market string) (Register, error) {
	body, err := o.listingBody(ctx, capitalFeeds[market])
	if err != nil {
		return Register{}, err
	}
	capital, err := parseCapital(body, market)
	if err != nil {
		return Register{}, err
	}
	profiles, err := parseProfiles(body, market)
	return Register{Capital: capital, Profiles: profiles}, err
}

// profileFields are the lists' own names for a field: TWSE's, then TPEx's.
type profileFields [2]string

var (
	profileSymbol  = profileFields{"公司代號", "SecuritiesCompanyCode"}
	profileDate    = profileFields{"出表日期", "Date"}
	profileName    = profileFields{"公司名稱", "CompanyName"}
	profileFounded = profileFields{"成立日期", "DateOfIncorporation"}
	profileListed  = profileFields{"上市日期", "DateOfListing"}
	profilePar     = profileFields{"普通股每股面額", "ParValueOfCommonStock"}
	profileShares  = profileFields{"已發行普通股數或TDR原股發行股數", "IssueShares"}
	profileDetails = map[string]profileFields{
		"english_name":    {"英文簡稱", "Symbol"},
		"country":         {"外國企業註冊地國", "Registration"},
		"chairman":        {"董事長", "Chairman"},
		"manager":         {"總經理", "GeneralManager"},
		"spokesman":       {"發言人", "Spokesman"},
		"spokesman_title": {"發言人職稱", "TitleOfSpokesman"},
		"deputy":          {"代理發言人", "DeputySpokesperson"},
		"phone":           {"總機電話", "Telephone"},
		"address":         {"住址", "Address"},
		"tax_id":          {"營利事業統一編號", "UnifiedBusinessNo."},
		"website":         {"網址", "WebAddress"},
		"transfer_agent":  {"股票過戶機構", "StockTransferAgent"},
		"auditor":         {"簽證會計師事務所", "AccountingFirm"},
		"auditor_1":       {"簽證會計師1", "CPA.CharteredPublicAccountant.First"},
		"auditor_2":       {"簽證會計師2", "CPA.CharteredPublicAccountant.Second"},
		"private_shares":  {"私募股數", "PrivateStock.shares"},
		"preferred":       {"特別股", "PreferredStock.shares"},
	}
)

// profileText is a field's text with runs of spaces closed; the lists write
// a missing value as a dash or 不適用.
func profileText(raw string) string {
	text := strings.Join(strings.Fields(raw), " ")
	switch text {
	case "-", "－", "—", "無", "不適用", "0":
		return ""
	}
	return text
}

// profileDay reads a day written 19870221 or 1151221 (ROC); "" when it is not
// a day.
func profileDay(raw string) string {
	raw = strings.TrimSpace(raw)
	if len(raw) == 7 {
		year, err := strconv.Atoi(raw[:3])
		if err != nil {
			return ""
		}
		raw = strconv.Itoa(year+1911) + raw[3:]
	}
	day, err := time.Parse("20060102", raw)
	if err != nil {
		return ""
	}
	return day.Format(time.DateOnly)
}

// profileParValue is 新台幣 10 元 for "新台幣    10.0000元"; other wordings
// (無面額, 美金0.05元) stay as the company writes them.
var profileTrailingZeros = regexp.MustCompile(`(\d+\.\d*?)0+(元?)$`)

func profileParValue(raw string) string {
	text := profileText(raw)
	text = profileTrailingZeros.ReplaceAllString(text, "$1$2")
	text = strings.Replace(text, ".元", "元", 1)
	return strings.TrimSuffix(text, ".")
}

func parseProfiles(body []byte, market string) ([]CompanyProfile, error) {
	var records []map[string]string
	if err := json.Unmarshal(body, &records); err != nil {
		return nil, err
	}
	column := 1
	if market == "twse" {
		column = 0
	}
	out := make([]CompanyProfile, 0, len(records))
	for _, record := range records {
		field := func(f profileFields) string { return record[f[column]] }
		row := CompanyProfile{Symbol: strings.TrimSpace(field(profileSymbol)), Market: market, Date: profileDay(field(profileDate)),
			Name: profileText(field(profileName)), FoundedOn: profileDay(field(profileFounded)), ListedOn: profileDay(field(profileListed)),
			ParValue: profileParValue(field(profilePar)), Details: map[string]string{}}
		if row.Symbol == "" || row.Name == "" || row.Date == "" {
			return nil, fmt.Errorf("公司基本資料缺代號、名稱或日期")
		}
		if shares, err := strconv.ParseInt(strings.ReplaceAll(strings.TrimSpace(field(profileShares)), ",", ""), 10, 64); err == nil && shares > 0 {
			row.IssuedShares = shares
		}
		for name, f := range profileDetails {
			if text := profileText(field(f)); text != "" {
				row.Details[name] = text
			}
		}
		out = append(out, row)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("公司基本資料清單為空")
	}
	return out, nil
}

// CompanyPageURL serves a company's 基本資料 page on MOPS, which says what
// the company does; the open data leaves that out.
const CompanyPageURL = "https://mopsov.twse.com.tw/mops/web/ajax_t05st03"

// ErrNoCompanyPage reports that MOPS has no page of the company.
var ErrNoCompanyPage = errors.New("觀測站查無公司基本資料")

var (
	companyBusiness = regexp.MustCompile(`(?is)主要經營業務\s*</th>\s*<td[^>]*>(.*?)</td>`)
	companyBreak    = regexp.MustCompile(`(?i)<br\s*/?>`)
)

// CompanyPage reads a company's page.
func (o *Official) CompanyPage(ctx context.Context, symbol string) ([]byte, error) {
	form := url.Values{"encodeURIComponent": {"1"}, "step": {"1"}, "firstin": {"1"}, "off": {"1"}, "queryName": {"co_id"},
		"inpuType": {"co_id"}, "TYPEK": {"all"}, "co_id": {symbol}}
	return o.mopsPost(ctx, CompanyPageURL, form)
}

// ParseCompanyBusiness reads 主要經營業務. MOPS breaks the text at a fixed
// width: a break inside a sentence is closed, one after an item's end or
// between short items stays a line of its own.
func ParseCompanyBusiness(page []byte) (string, error) {
	m := companyBusiness.FindSubmatch(page)
	if m == nil {
		for _, phrase := range insiderHistoryEmpty {
			if strings.Contains(string(page), phrase) {
				return "", ErrNoCompanyPage
			}
		}
		return "", fmt.Errorf("觀測站公司基本資料頁面格式不符")
	}
	var lines []string
	for _, line := range companyBreak.Split(string(m[1]), -1) {
		line = strings.TrimSpace(html.UnescapeString(mopsTag.ReplaceAllString(line, "")))
		if line == "" {
			continue
		}
		if n := len(lines); n > 0 && len([]rune(lines[n-1])) >= companyLineWidth && !strings.ContainsAny(lastRune(lines[n-1]), "。；;.") {
			lines[n-1] += line
			continue
		}
		lines = append(lines, line)
	}
	text := strings.Join(lines, "\n")
	if runes := []rune(text); len(runes) > 1200 {
		text = string(runes[:1200]) + "…"
	}
	return text, nil
}

// companyLineWidth is how many characters a line MOPS broke has at least.
const companyLineWidth = 28

func lastRune(s string) string {
	runes := []rune(s)
	return string(runes[len(runes)-1:])
}
