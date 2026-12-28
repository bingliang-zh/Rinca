package wintray

// Sprite is drawn at native small-icon size. # follows connection state,
// + highlights the superstructure, and - outlines details on light taskbars.
type Sprite [16]string

var Fleet = Sprite{
	".......--.......",
	".......++.......",
	".....------.....",
	".....-++++-.....",
	"..+..-#--#-..+..",
	".+++-++++++-+++.",
	".---.------.---.",
	".##--..##..--##.",
	"####-######-####",
	".##-########-##.",
	".##-###-####-##.",
	"....-##-###-....",
	".++.--####--.++.",
	"+..++..##..++..+",
	".....++..++.....",
	"................",
}

var Engine = Sprite{
	"................",
	".....------.....",
	".....######.....",
	".......##.......",
	"....########....",
	"...##########..-",
	".#.#####--###-##",
	".#.####--#######",
	".#####----######",
	".#######-#######",
	".#.####-#####-##",
	".#.##########..-",
	".....#######....",
	"......#####.....",
	"................",
	"................",
}

func (s Sprite) bitmap(color uint32) (mask [32]byte, pixels [256]uint32) {
	for i := range pixels {
		switch s[i/16][i%16] {
		case '#':
			pixels[i] = color
		case '+':
			pixels[i] = 0xffb7d5ef
		case '-':
			pixels[i] = 0xff172235
		default:
			mask[i/8] |= 0x80 >> (i % 8)
		}
	}
	return mask, pixels
}
