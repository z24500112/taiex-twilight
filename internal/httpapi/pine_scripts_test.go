package httpapi

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestPineInputPreservesSourceAndChecksVersionKey(t *testing.T) {
	source := "  //@version=2\r\nstudy('早期版本')\r\nplot(close)\r\n"
	for _, path := range []string{"", "TradingView/ta/10", "my-author/Lib/1"} {
		b := pineScriptInput{Name: "  我的腳本 ", Source: source, ImportPath: path}
		if message := b.validate(); message != "" || b.Source != source || b.Name != "我的腳本" {
			t.Fatal(path, message)
		}
	}
	for _, path := range []string{"author/name", "author/name/0", "author/name/2/3", "a b/name/1", "a/b\x00/1"} {
		b := pineScriptInput{Name: "x", Source: source, ImportPath: path}
		if b.validate() == "" {
			t.Errorf("accepted invalid import path %q", path)
		}
	}
}

func TestPineScriptsLibraryRevisionsAndAccountIsolation(t *testing.T) {
	f := recoverySetup(t)
	request := func(method, path string, body any, status int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != status {
			t.Fatalf("%s %s: %d, want %d (%v)", method, path, code, status, out["error"])
		}
		return out
	}
	otherID := f.count(t, `INSERT INTO users(username,password_hash,status,role)
		VALUES('other_pine','unused','active','member') RETURNING id`)
	otherScript := f.count(t, `INSERT INTO pine_scripts(user_id,name,source,import_path)
		VALUES($1,'other','foreign library','alice/stats/2') RETURNING id`, otherID)
	otherRoute := fmt.Sprintf("/pine-scripts/%d", otherScript)
	if items := request("GET", "/pine-scripts", nil, 200)["items"].([]any); len(items) != 0 {
		t.Fatal("saw another user's script")
	}
	for _, library := range []struct{ name, version string }{{"ZigZag", "9"}, {"RelativeValue", "4"}, {"ta", "14"}} {
		key := "TradingView/" + library.name + "/" + library.version
		route := "/pine-libraries/" + key
		original, err := os.ReadFile(filepath.Join("..", "..", "testdata", "pine-tv-library-TradingView-"+library.name+"-"+library.version+".pine"))
		if err != nil {
			t.Fatal(err)
		}
		f.count(t, `INSERT INTO pine_scripts(user_id,name,source,import_path)
			VALUES($1,'private','other account source',$2) RETURNING id`, otherID, key)
		got := request("GET", route, nil, 200)
		if got["source"] != string(original) || got["import_path"] != key || got["name"] != library.name {
			t.Fatalf("fresh account returned the wrong public library for %s", key)
		}
		override := pineScriptInput{Name: "personal copy", Source: string(original) + "\n// personal\n", ImportPath: key}
		saved := request("POST", "/pine-scripts", override, 201)
		if request("GET", route, nil, 200)["source"] != override.Source {
			t.Fatalf("failed to resolve personal copy of %s", key)
		}
		request("DELETE", fmt.Sprintf("/pine-scripts/%.0f", saved["id"].(float64)), nil, 200)
		if request("GET", route, nil, 200)["source"] != string(original) {
			t.Fatalf("failed to restore public copy of %s", key)
		}
	}
	compat := request("GET", "/pine-libraries/TradingView/RelativeValue/3", nil, 200)
	if compat["source"] != pineRelativeValue3Compat || compat["source"] == pineRelativeValue4 {
		t.Fatal("incorrect RelativeValue version 3 implementation")
	}
	request("GET", "/pine-libraries/TradingView/RelativeValue/2", nil, 404)
	request("GET", "/pine-libraries/TradingView/ta/13", nil, 404)
	request("GET", "/pine-libraries/TradingView/zigzag/9", nil, 404)
	input := pineScriptInput{Name: "均線", Source: "study('test')\nplot(close)\n"}
	item := request("POST", "/pine-scripts", input, 201)
	path := fmt.Sprintf("/pine-scripts/%.0f", item["id"].(float64))
	if item["revision"] != float64(1) || request("GET", path, nil, 200)["source"] != input.Source {
		t.Fatal("initial source / revision")
	}
	input.Revision = 1
	input.Source += "// 加入註解\n"
	if updated := request("PUT", path, input, 200); updated["revision"] != float64(2) {
		t.Fatal(updated)
	}
	request("PUT", path, input, 409)
	request("GET", otherRoute, nil, 404)
	request("PUT", otherRoute, input, 404)
	request("DELETE", otherRoute, nil, 404)
	request("GET", "/pine-libraries/alice/stats/2", nil, 404)

	source := "//@version=6\nlibrary('stats')\nexport double(float x) => 2*x\n"
	lib := pineScriptInput{Name: "版本 1", Source: source, ImportPath: "alice/stats/1"}
	v1 := request("POST", "/pine-scripts", lib, 201)
	request("POST", "/pine-scripts", lib, 409)
	lib.Source += "// 版本 2\n"
	lib.Revision = 1
	request("PUT", fmt.Sprintf("/pine-scripts/%.0f", v1["id"].(float64)), lib, 409)
	lib.ImportPath = "alice/stats/2"
	request("POST", "/pine-scripts", lib, 201)
	if v := request("GET", "/pine-libraries/alice/stats/1", nil, 200); v["source"] != source {
		t.Fatal("pinned version was overwritten")
	}
	if v := request("GET", "/pine-libraries/alice/stats/2", nil, 200); v["source"] != lib.Source {
		t.Fatal("wrong account / version")
	}
	request("DELETE", path, nil, 200)
	request("GET", path, nil, 404)
	list := request("GET", "/pine-scripts", nil, 200)["items"].([]any)
	if len(list) != 2 || list[0].(map[string]any)["import_path"] != lib.ImportPath || list[0].(map[string]any)["source"] != nil {
		t.Fatal("expected latest library metadata first", list)
	}
}
