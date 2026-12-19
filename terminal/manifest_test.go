package terminal

import (
	"bytes"
	"testing"
)

func TestManifest(t *testing.T) {
	data := []byte(`{"schema":1,"id":"example","name":"Example","version":"1.0.0","repository":"hongmengchen/example","runtime":"tui","engines":{"harnessTerminal":1},"contributes":{"launch":"foreground","skill":true},"platforms":["windows-x64"]}`)
	if _, err := DecodeManifest(data, "example", "1.0.0"); err != nil {
		t.Fatal(err)
	}
	if _, err := DecodeManifest(data, "example", "1.1.0"); err == nil {
		t.Fatal("version mismatch")
	}
	var out bytes.Buffer
	if ok, err := WriteManifest([]string{"--plugin-manifest"}, &out, data); err != nil || !ok || !bytes.Equal(data, out.Bytes()) {
		t.Fatal("corrupted manifest")
	}
	t.Setenv("HARNESS_DESK_PLUGIN", "example")
	t.Setenv("HMCK_PLUGIN_PROTOCOL", "1")
	if ExitHint("example") != "返回 Harness Desk" || ExitHint("other") != "返回 Harness Terminal" {
		t.Fatal("wrong return host")
	}
}
