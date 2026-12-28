package wintray

import _ "embed"

// IconSet holds 64x64 RGBA PNG tray icons indexed by connection state:
// 0 = offline, 1 = partially online, 2 = all online.
type IconSet [3][]byte

//go:embed icons/fleet-offline.png
var fleetOfflinePNG []byte

//go:embed icons/fleet-partial.png
var fleetPartialPNG []byte

//go:embed icons/fleet-online.png
var fleetOnlinePNG []byte

//go:embed icons/engine-offline.png
var engineOfflinePNG []byte

//go:embed icons/engine-partial.png
var enginePartialPNG []byte

//go:embed icons/engine-online.png
var engineOnlinePNG []byte

var (
	Fleet  = IconSet{fleetOfflinePNG, fleetPartialPNG, fleetOnlinePNG}
	Engine = IconSet{engineOfflinePNG, enginePartialPNG, engineOnlinePNG}
)
