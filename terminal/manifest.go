// Package terminal owns protocol v1. Applications own their credentials and UI.
package terminal

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
)

type Manifest struct {
	Schema                                              int
	ID, Name, Description, Version, Repository, Runtime string
	Engines                                             struct{ HarnessTerminal int }
	Contributes                                         struct {
		Launch string
		Skill  bool
	}
	Platforms []string
}

func DecodeManifest(data []byte, id, version string) (Manifest, error) {
	var m Manifest
	if len(data) > 16384 || json.Unmarshal(data, &m) != nil || m.Schema != 1 || m.ID != id ||
		m.Repository != "hongmengchen/"+id || m.Version == "" || m.Version != version ||
		m.Runtime != "tui" || m.Engines.HarnessTerminal != 1 || m.Contributes.Launch != "foreground" ||
		!m.Contributes.Skill || m.Name == "" || len(m.Platforms) == 0 {
		return m, fmt.Errorf("%s 插件清单不匹配或协议不兼容", id)
	}
	return m, nil
}

func WriteManifest(args []string, out io.Writer, data []byte) (bool, error) {
	if len(args) != 1 || args[0] != "--plugin-manifest" {
		return false, nil
	}
	n, err := out.Write(data)
	if err == nil && n != len(data) {
		err = io.ErrShortWrite
	}
	return true, err
}

func InDesk(id string) bool { return id != "" && os.Getenv("HARNESS_DESK_PLUGIN") == id }
func ExitHint(id string) string {
	if InDesk(id) {
		return "返回 Harness Desk"
	}
	if os.Getenv("HMCK_PLUGIN_PROTOCOL") == "1" {
		return "返回 Harness Terminal"
	}
	return "退出"
}

// CredentialAlert never contains raw credentials, identities, paths or diagnostic output.
type CredentialAlert struct {
	ExpiresAt int64            `json:"expiresAt,omitempty"`
	IssuedAt  int64            `json:"issuedAt,omitempty"`
	Problem   string           `json:"problem,omitempty"`
	Other     *CredentialAlert `json:"other,omitempty"`
}
