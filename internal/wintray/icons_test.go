package wintray

import (
	"bytes"
	"image/png"
	"testing"
)

func TestEmbeddedTrayIconsAreValid64x64PNGs(t *testing.T) {
	for name, set := range map[string]IconSet{"fleet": Fleet, "engine": Engine} {
		for state, raw := range set {
			cfg, err := png.DecodeConfig(bytes.NewReader(raw))
			if err != nil {
				t.Fatalf("%s[%d]: decode png: %v", name, state, err)
			}
			if cfg.Width != 64 || cfg.Height != 64 {
				t.Fatalf("%s[%d]: got %dx%d, want 64x64", name, state, cfg.Width, cfg.Height)
			}
		}
	}
}
