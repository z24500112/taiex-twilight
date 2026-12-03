package httpapi

import (
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
)

func configuredOrigin(raw string) (string, string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" || u.ForceQuery {
		return "", "", fmt.Errorf("網站來源須為完整 http/https 網址，不能包含路徑或參數")
	}
	return u.Scheme + "://" + strings.ToLower(u.Host), strings.ToLower(u.Host), nil
}

func (s *Server) ValidateOrigins() error {
	_, err := s.originMap()
	return err
}
func (s *Server) originMap() (map[string]string, error) {
	out := map[string]string{}
	if s.PublicOrigin == "" && len(s.AdditionalOrigins) > 0 {
		return nil, fmt.Errorf("額外入口需先設定正式網址")
	}
	values := append([]string{s.PublicOrigin}, s.AdditionalOrigins...)
	for _, raw := range values {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		origin, host, err := configuredOrigin(raw)
		if err != nil {
			return nil, err
		}
		if prior, ok := out[host]; ok && prior != origin {
			return nil, fmt.Errorf("同一主機不能設定兩種通訊協定")
		}
		out[host] = origin
	}
	return out, nil
}

// Resolve only explicitly configured origins, never forwarded headers or an Origin supplied by a client.
func (s *Server) origin(r *http.Request) string {
	origins, err := s.originMap()
	if err != nil {
		return ""
	}
	if len(origins) > 0 {
		return origins[strings.ToLower(r.Host)]
	}
	h := r.Host
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	if h != "localhost" && h != "127.0.0.1" && h != "::1" {
		return ""
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}
func (s *Server) validHost(r *http.Request) bool { return s.origin(r) != "" }
func (s *Server) canonicalOrigin(r *http.Request) string {
	if s.PublicOrigin != "" {
		origin, _, err := configuredOrigin(s.PublicOrigin)
		if err == nil {
			return origin
		}
		return ""
	}
	return s.origin(r)
}
func (s *Server) secureCookie(r *http.Request) bool {
	return strings.HasPrefix(s.origin(r), "https://")
}
