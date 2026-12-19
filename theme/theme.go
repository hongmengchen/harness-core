// Package theme exposes the shared desktop stylesheet to native Go applications.
package theme

import _ "embed"

//go:embed theme.css
var CSS string
