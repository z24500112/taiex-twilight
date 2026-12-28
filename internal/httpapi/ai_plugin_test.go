package httpapi

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"testing"

	"twstock/internal/aiplugin"
)

// A manual that names a tool, an argument or a choice the site no longer has
// leads an AI astray: whoever changes a tool changes the manuals too.
func TestAIManuals(t *testing.T) {
	tools := map[string]aiTool{}
	for _, tool := range aiTools {
		tools[tool.Name] = tool
	}
	param := func(tool aiTool, name string) *aiParam {
		if i := slices.IndexFunc(tool.Params, func(p aiParam) bool { return p.Name == name }); i >= 0 {
			return &tool.Params[i]
		}
		return nil
	}
	quoted, word, with := regexp.MustCompile("`([^`]+)`"), regexp.MustCompile(`^[a-z]+(_[a-z]+)*$`), regexp.MustCompile(`(?:加上|填) ([a-z_]+)\b`)
	pine, named := []string{"plotshape"}, 0
	texts := map[string]string{}
	for _, m := range aiplugin.Manuals {
		_, body, err := aiplugin.Read(m.ID)
		if err != nil {
			t.Fatal(err)
		}
		texts[m.ID] = body
	}
	// What is installed names tools as well.
	body, err := aiplugin.Zip(aiplugin.Claude, "https://example.com")
	if err != nil {
		t.Fatal(err)
	}
	z, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range z.File {
		if !strings.HasPrefix(f.Name, "skills/") {
			continue
		}
		r, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		text, _ := io.ReadAll(r)
		r.Close()
		texts[f.Name] = string(text)
	}
	for name, text := range texts {
		for n, line := range strings.Split(text, "\n") {
			here := []aiTool{}
			for _, m := range quoted.FindAllStringSubmatch(line, -1) {
				words := strings.Fields(m[1])
				if !word.MatchString(words[0]) || slices.Contains(pine, words[0]) {
					continue
				}
				tool, ok := tools[words[0]]
				if !ok {
					t.Errorf("%s:%d: no tool %s", name, n+1, words[0])
					continue
				}
				named++
				here = append(here, tool)
				for _, pair := range words[1:] {
					k, v, _ := strings.Cut(pair, "=")
					p := param(tool, k)
					if p == nil || v == "" || len(p.Enum) > 0 && !slices.Contains(p.Enum, v) {
						t.Errorf("%s:%d: %s does not take %s", name, n+1, words[0], pair)
					}
				}
			}
			for _, m := range with.FindAllStringSubmatch(line, -1) {
				if len(here) > 0 && !slices.ContainsFunc(here, func(tool aiTool) bool { return param(tool, m[1]) != nil }) {
					t.Errorf("%s:%d: none of its tools takes %s", name, n+1, m[1])
				}
			}
		}
	}
	if named < 40 {
		t.Error("the manuals name", named, "tools")
	}
}

// A manual reaches the AI as it is on the site now, plugin or not (user,
// 2026-12-29: 「如何可以讓外掛程式自動更新？」).
func TestAIReadManual(t *testing.T) {
	c := &aiCall{args: map[string]any{}}
	out, err := aiReadManual(c)
	if list := aiRows(aiMap(out)["手冊"]); err != nil || len(list) != len(aiplugin.Manuals) || aiMap(list[0])["使用時機"] == "" {
		t.Fatal(out, err)
	}
	for _, m := range aiplugin.Manuals {
		for _, name := range []string{m.ID, m.Name} {
			c.args["name"] = name
			out, err := aiReadManual(c)
			text, ok := out.(string)
			if err != nil || !ok || !strings.HasPrefix(text, "# "+m.Name) || !strings.Contains(text, "## 共同規則") || strings.Contains(text, "description:") || c.detail != m.Name {
				t.Error(name, err, text[:min(80, len(text))])
			}
			// It fits an AI of 精簡模式 whole.
			if n := len([]rune(text)); n > aiAnswerCompact {
				t.Error(name, n)
			}
		}
	}
	c.args["name"] = "沒有這份"
	if out, err := aiReadManual(c); err != nil || !strings.Contains(aiString(aiMap(out)["說明"]), "沒有「沒有這份」") {
		t.Error(out, err)
	}
	if !strings.Contains(aiInstructions(aiCaller{}), "read_manual") {
		t.Error("an AI without the plugin is not told of the manuals")
	}
}

func TestAIPlugin(t *testing.T) {
	f := aiSetup(t)
	fetch := func(path string) (*http.Response, []byte) {
		t.Helper()
		r, err := http.Get(f.srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		return r, b
	}
	// What installs a plugin cannot sign in.
	r, b := fetch("/plugins/marketplace.json")
	list := struct {
		Plugins []struct{ Source struct{ URL, SHA256 string } }
	}{}
	if err := json.Unmarshal(b, &list); err != nil || r.StatusCode != 200 || len(list.Plugins) != 1 {
		t.Fatal(r.Status, string(b), err)
	}
	// A plugin leads to the public address, wherever it was fetched.
	source, public := list.Plugins[0].Source, f.app.PublicOrigin
	if public == "" || !strings.HasPrefix(source.URL, public+"/plugins/mupan-claude-") {
		t.Fatal(source.URL)
	}
	r, b = fetch(strings.TrimPrefix(source.URL, public))
	if sum := sha256.Sum256(b); r.StatusCode != 200 || r.Header.Get("Content-Type") != "application/zip" || hex.EncodeToString(sum[:]) != source.SHA256 {
		t.Error(r.Status, r.Header, hex.EncodeToString(sum[:]), source.SHA256)
	}
	if r, b = fetch("/plugins/mupan-claude-0.0.1.zip"); r.StatusCode != 404 || !strings.Contains(string(b), "最新版本") {
		t.Error(r.Status, string(b))
	}
	// The member's page says what there is, and each file is there.
	f.call(f.client, "PUT", "/admin/ai/settings", map[string]any{"open": true}, 200)
	c, _ := f.member("plugged")
	about := aiMap(f.call(c, "GET", "/ai/connections", nil, 200)["plugin"])
	if about["version"] != aiplugin.Version || about["marketplace"] != public+"/plugins/marketplace.json" || len(aiRows(about["manuals"])) != len(aiplugin.Manuals) {
		t.Error(about)
	}
	for _, kind := range aiplugin.Kinds {
		path, _ := aiMap(about["files"])[kind].(string)
		if r, _ := fetch(path); r.StatusCode != 200 || !strings.Contains(r.Header.Get("Content-Disposition"), "mupan-"+kind) {
			t.Error(kind, path, r.Status)
		}
	}
}
