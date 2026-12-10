package provider

import (
	"crypto/tls"
	"crypto/x509"
	"embed"
	"io/fs"
	"net/http"
	"sync"
)

// Intermediate certificates some issuers' servers leave out of their chain:
// browsers and Windows fetch them from the certificate's AIA address, Go on
// Linux does not. 大華銀 (www.uobam.com.tw) sends only its own certificate,
// issued by Chunghwa Telecom GCC R46 OV TLS CA 2025 under GlobalSign Root
// R46 (valid until 2030-07-16).
//
//go:embed certs/*.pem
var issuerCertFiles embed.FS

// issuerTransport verifies the issuers' servers against the system's roots
// and these intermediates.
var issuerTransport = sync.OnceValue(func() http.RoundTripper {
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	files, _ := fs.Glob(issuerCertFiles, "certs/*.pem")
	for _, f := range files {
		if b, err := issuerCertFiles.ReadFile(f); err == nil {
			pool.AppendCertsFromPEM(b)
		}
	}
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	return t
})
