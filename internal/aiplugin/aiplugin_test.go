package aiplugin

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image/png"
	"io"
	"regexp"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

const origin = "https://example.com"

func unpack(t *testing.T, body []byte) (names []string, files map[string]string) {
	t.Helper()
	z, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	files = map[string]string{}
	for _, f := range z.File {
		r, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(r)
		r.Close()
		names, files[f.Name] = append(names, f.Name), string(b)
	}
	return names, files
}

func read(t *testing.T, s string) map[string]any {
	t.Helper()
	m := map[string]any{}
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatal(err, s)
	}
	return m
}

// at walks into an object.
func at(m map[string]any, keys ...string) any {
	var v any = m
	for _, k := range keys {
		o, _ := v.(map[string]any)
		v = o[k]
	}
	return v
}

func TestPlugins(t *testing.T) {
	want := map[string][]string{
		Claude:      {".claude-plugin/plugin.json", ".mcp.json", "README.md", ".claude-plugin/icon.png"},
		ChatGPT:     {"plugin.json", "mcp.json", "README.md", "assets/icon.png"},
		Antigravity: {"mupan/plugin.json", "mupan/mcp_config.json", "mupan/README.md", "mupan/assets/icon.png"},
	}
	for _, kind := range Kinds {
		body, err := Zip(kind, origin)
		if err != nil {
			t.Fatal(err)
		}
		if again, _ := Zip(kind, origin); !bytes.Equal(body, again) {
			t.Error(kind, "is another each time")
		}
		names, files := unpack(t, body)
		root := ""
		if kind == Antigravity {
			root = "mupan/"
		}
		expected := want[kind]
		for _, m := range Manuals {
			expected = append(expected, root+"skills/"+m.ID+"/SKILL.md")
		}
		expected = append(expected, root+"skills/"+Guide+"/SKILL.md")
		if !slices.Equal(names, expected) {
			t.Error(kind, names)
		}
		about := read(t, files[want[kind][0]])
		if about["name"] != Name || about["version"] != Version || about["description"] == "" {
			t.Error(kind, about)
		}
		server, _ := at(read(t, files[want[kind][1]]), "mcpServers", Name).(map[string]any)
		if server["url"] != origin+"/mcp" || server["headers"] != nil {
			t.Error(kind, server)
		}
		for name, text := range files {
			if strings.HasSuffix(name, ".png") {
				if icon, err := png.DecodeConfig(strings.NewReader(text)); err != nil || icon.Width != 512 || icon.Height != 512 {
					t.Error(kind, name, err)
				}
				continue
			}
			if strings.Contains(text, "\r") || !utf8.ValidString(text) || regexp.MustCompile(`(?i)bearer |mpk_|password|secret`).MatchString(text) {
				t.Error(kind, name)
			}
		}
	}
	_, files := unpack(t, must(Zip(Claude, origin)))
	if server := at(read(t, files[".mcp.json"]), "mcpServers", Name).(map[string]any); server["type"] != "http" {
		t.Error(server)
	}
	_, files = unpack(t, must(Zip(ChatGPT, origin)))
	auth := at(read(t, files["mcp.json"]), "mcpServers", Name, "extensions", "com.openai", "auth").(map[string]any)
	if auth["type"] != "oauth" || auth["authorizationUrl"] != origin+"/oauth/authorize" || auth["tokenUrl"] != origin+"/oauth/token" || at(auth, "client", "mode") != "cimd" {
		t.Error(auth)
	}
	face := at(read(t, files["plugin.json"]), "extensions", "com.openai", "interface").(map[string]any)
	for _, k := range []string{"displayName", "shortDescription"} {
		if n := utf8.RuneCountInString(face[k].(string)); n < 1 || n > 30 {
			t.Error(k, n)
		}
	}
	if _, err := Zip("gemini", origin); err == nil {
		t.Error("a plugin for an AI that takes none")
	}
}

func must(b []byte, err error) []byte {
	if err != nil {
		panic(err)
	}
	return b
}

func TestManuals(t *testing.T) {
	if len(Manuals) != 7 {
		t.Error(len(Manuals))
	}
	installed := map[string]string{}
	for _, m := range Manuals {
		when, body, err := Read(m.ID)
		if err != nil || !strings.HasPrefix(body, "# "+m.Name+"\n") || !strings.Contains(body, "## 共同規則") || !strings.Contains(body, "不是個人化的投資建議") || m.Text == "" || m.Try == "" {
			t.Error(m.ID, err)
		}
		thin := string(must(skill(m)))
		installed[m.ID] = thin
		// Installed is what the manual is for and how it is read, nothing of its text.
		if !strings.Contains(thin, "description: "+when+"\n") || !strings.Contains(thin, "`read_manual`") || !strings.Contains(thin, "name 填「"+m.ID+"」") || strings.Contains(thin, "{{") || strings.Contains(thin, "回答格式\n") || strings.Contains(thin, "find_fields") {
			t.Error(m.ID, thin)
		}
	}
	installed[Guide] = string(must(manuals.ReadFile("manuals/" + Guide + ".md")))
	for id, body := range installed {
		parts := strings.SplitN(body, "---\n", 3)
		if len(parts) != 3 || parts[0] != "" {
			t.Fatal(id, "has no head")
		}
		head := map[string]string{}
		for _, line := range strings.Split(strings.TrimSpace(parts[1]), "\n") {
			k, v, _ := strings.Cut(line, ": ")
			head[k] = v
		}
		// Antigravity takes 1,024 characters and wants the folder's name.
		if n := utf8.RuneCountInString(head["description"]); len(head) != 2 || head["name"] != id || n < 40 || n > 1000 || strings.ContainsAny(head["description"], "<>") || strings.Contains(head["description"], ": ") {
			t.Error(id, head)
		}
	}
	if entries, _ := manuals.ReadDir("manuals"); len(entries) != len(Manuals)+4 {
		t.Error("a manual that is not listed")
	}
}

func TestMarketplace(t *testing.T) {
	list := read(t, string(must(Marketplace(origin))))
	one := list["plugins"].([]any)[0].(map[string]any)
	source := one["source"].(map[string]any)
	sum := sha256.Sum256(must(Zip(Claude, origin)))
	if list["name"] != Name || one["name"] != Name || one["version"] != nil || source["source"] != "archive" || source["url"] != origin+"/plugins/mupan-claude-"+Version+".zip" || source["sha256"] != hex.EncodeToString(sum[:]) {
		t.Error(list)
	}
	for name, kind := range map[string]string{"mupan-claude-" + Version + ".zip": Claude, "mupan-chatgpt.zip": ChatGPT, "mupan-antigravity-" + Version + ".zip": Antigravity, "mupan-claude-0.0.1.zip": "", "mupan-gemini.zip": "", "marketplace.json": ""} {
		if got := Kind(name); got != kind {
			t.Error(name, got)
		}
	}
}

// What is in a plugin and its version go together: with another version alone
// is one that members have installed renewed. After a change raise Version (and
// Updated), then put both here.
func TestPinned(t *testing.T) {
	h := sha256.New()
	for _, kind := range Kinds {
		names, files := unpack(t, must(Zip(kind, origin)))
		for _, name := range names {
			io.WriteString(h, kind+" "+name+"\n"+files[name])
		}
	}
	const version, digest = "1.2.0", "6f1f49217202a372"
	if got := hex.EncodeToString(h.Sum(nil))[:16]; Version != version || got != digest {
		t.Errorf("the plugin is another: version %s, digest %s", Version, got)
	}
}
