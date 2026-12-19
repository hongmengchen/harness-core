package terminal

import (
	"bytes"
	"os"
	"testing"
)

func TestDesktopFixture(t *testing.T) {
	b, err := os.ReadFile("../contracts/fixtures/token-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	read := func(data []byte) error { _, err := DecodeDesktopToken(data, "argo-token", "2.0.0-beta.1"); return err }
	if err = read(b); err != nil {
		t.Fatal(err)
	}
	for _, bad := range [][]byte{bytes.ReplaceAll(b, []byte("argo-token.exe"), []byte("../argo-token.exe")), bytes.ReplaceAll(b, []byte("win32-x64"), []byte("linux-x64")), bytes.ReplaceAll(b, []byte("native"), []byte("node"))} {
		if read(bad) == nil {
			t.Fatal("unsupported descriptor accepted")
		}
	}
}
