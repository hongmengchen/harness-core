package npmrelease

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"

	"strings"
	"testing"
)

func TestNpmReleaseAndVerifiedBinary(t *testing.T) {
	binary := make([]byte, 150000)
	if _, err := rand.Read(binary); err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	z := gzip.NewWriter(&archive)
	tw := tar.NewWriter(z)
	if err := tw.WriteHeader(&tar.Header{Name: "package/bin/" + "example.exe", Mode: 0755, Size: int64(len(binary))}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(binary); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	hash := sha512.Sum512(archive.Bytes())
	integrity := "sha512-" + base64.StdEncoding.EncodeToString(hash[:])
	var server *httptest.Server
	server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".tgz") {
			_, _ = w.Write(archive.Bytes())
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"name": "@" + "owner/example", "version": "1.2.3", "dist": map[string]string{"tarball": server.URL + "/package.tgz", "integrity": integrity}})
	}))
	defer server.Close()
	c := Client{Registry: server.URL, HTTP: server.Client()}
	rel, err := c.Latest("owner/example")
	if err != nil || rel.Version != "1.2.3" {
		t.Fatalf("release=%v err=%v", rel, err)
	}
	file, err := c.Download("example.exe", rel.URL, rel.Integrity, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(file)
	if err != nil || !bytes.Equal(got, binary) {
		t.Fatalf("binary mismatch: %v", err)
	}
	bad := "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, sha512.Size))
	if _, err = c.Download("example.exe", rel.URL, bad, t.TempDir(), nil); err == nil {
		t.Fatal("invalid integrity accepted")
	}
}
