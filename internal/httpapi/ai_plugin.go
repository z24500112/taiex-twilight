package httpapi

import (
	"net/http"

	"twstock/internal/aiplugin"
)

// The plugins a member installs in their AI (internal/aiplugin). Anybody may
// fetch them: what installs one cannot sign in, and there is nothing of a
// member in it. A plugin leads to the site's public address.

func (s *Server) aiMarketplace(w http.ResponseWriter, r *http.Request) {
	body, err := aiplugin.Marketplace(s.canonicalOrigin(r))
	if err != nil {
		fail(w, 500, "暫時無法提供外掛程式")
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Write(body)
}

func (s *Server) aiPluginFile(w http.ResponseWriter, r *http.Request) {
	kind := aiplugin.Kind(r.PathValue("file"))
	if kind == "" {
		fail(w, 404, "沒有這個外掛程式，請回「AI 連線」下載最新版本")
		return
	}
	body, err := aiplugin.Zip(kind, s.canonicalOrigin(r))
	if err != nil {
		fail(w, 500, "暫時無法提供外掛程式")
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+aiplugin.File(kind)+`"`)
	w.Header().Set("Cache-Control", "no-cache")
	w.Write(body)
}

// aiPluginAbout is what the member's page says of them.
func (s *Server) aiPluginAbout(r *http.Request) map[string]any {
	files := map[string]string{}
	for _, kind := range aiplugin.Kinds {
		files[kind] = "/plugins/" + aiplugin.File(kind)
	}
	return map[string]any{"name": aiplugin.Name, "version": aiplugin.Version, "updated": aiplugin.Updated, "manuals": aiplugin.Manuals, "files": files, "marketplace": s.canonicalOrigin(r) + "/plugins/marketplace.json"}
}
