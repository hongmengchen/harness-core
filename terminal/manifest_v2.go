package terminal

import (
	"encoding/json"
	"errors"
	"slices"
)

// DesktopToken is the HD descriptor for an official, interactive credential tool.
// The caller supplies the trusted inventory identity and version.
type DesktopToken struct {
	Protocol          int
	ID, Name, Version string
	Platforms         []string
	Entries           map[string]struct {
		Runtime, File string
		Args          []string
	}
	Engines              struct{ HarnessDesk string }
	Methods, Permissions []string
	Contributes          struct{ Background bool }
}

func DecodeDesktopToken(data []byte, id, version string) (DesktopToken, error) {
	var m DesktopToken
	invalid := errors.New("不兼容的 HD 凭据工具清单")
	if len(data) > 16384 || json.Unmarshal(data, &m) != nil ||
		!slices.Contains([]string{"argo-token", "kube-token", "npm-token"}, id) ||
		m.Protocol != 2 || m.ID != id || m.Name == "" || version == "" || m.Version != version ||
		m.Engines.HarnessDesk != "^2.0.0" || !slices.Contains(m.Platforms, "win32-x64") ||
		!m.Contributes.Background || len(m.Entries) != 2 || len(m.Methods) != 0 || len(m.Permissions) != 0 {
		return DesktopToken{}, invalid
	}
	for _, key := range []string{"cli", "tui"} {
		e := m.Entries[key]
		if e.Runtime != "native" || e.File != id+".exe" || len(e.Args) != 0 {
			return DesktopToken{}, invalid
		}
	}
	return m, nil
}
