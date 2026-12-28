// Package wintray hosts a single native notification icon on the caller's UI thread.
package wintray

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

type Hub struct {
	Name   string
	Online bool
}

type App struct {
	Class, Title string
	Square       bool
	Status       func() []Hub
	Reconnect    func()
	Serve        func(context.Context) error
}

func Run(app App) error {
	runtime.LockOSThread() // HWND, Shell callbacks and message pump share one thread.
	defer runtime.UnlockOSThread()
	return (&tray{App: app}).run()
}

var (
	user32        = windows.NewLazySystemDLL("user32.dll")
	defWindowProc = user32.NewProc("DefWindowProcW")
	notifyIcon    = windows.NewLazySystemDLL("shell32.dll").NewProc("Shell_NotifyIconW")
)

// Win32 ABI: WNDCLASSEXW, MSG and NOTIFYICONDATAW (Vista and newer).
type windowClass struct {
	size, style                        uint32
	proc                               uintptr
	classExtra, windowExtra            int32
	instance, icon, cursor, background uintptr
	menu, name                         *uint16
	smallIcon                          uintptr
}
type point struct{ x, y int32 }
type message struct {
	hwnd           uintptr
	id             uint32
	wparam, lparam uintptr
	time           uint32
	pos            point
	private        uint32
}
type iconData struct {
	size                uint32
	hwnd                uintptr
	id, flags, callback uint32
	icon                uintptr
	tip                 [128]uint16
	state, mask         uint32
	info                [256]uint16
	version             uint32
	title               [64]uint16
	infoFlags           uint32
	guid                windows.GUID
	balloon             uintptr
}

type tray struct {
	App
	icon    iconData
	created uintptr
	added   bool
	lastTip string
	icons   [3]uintptr // offline, partially connected, online
}

const (
	trayEvent   = 0x8001
	gatewayDone = 0x8002
	wmClose     = 0x10
	wmTimer     = 0x113
	wmCommand   = 0x111
	reconnectID = 1
	exitID      = 2
	wmLeftUp    = 0x202
	wmRightUp   = 0x205
)

func text(s string) *uint16 { p, _ := windows.UTF16PtrFromString(s); return p }

// A high-contrast connection ring remains legible on light and dark taskbars.
func ringIcon(instance uintptr, color uint32, square bool) uintptr {
	var mask [32]byte
	var pixels [16 * 16]uint32
	for i := range pixels {
		x, y := 2*(i%16)-15, 2*(i/16)-15
		r := x*x + y*y
		if square {
			r = max(x*x, y*y)
		}
		switch {
		case r > 225:
			mask[i/8] |= 0x80 >> (i % 8)
		case r < 36 || r > 180:
			pixels[i] = 0xff172235
		default:
			pixels[i] = color
		}
	}
	h, _, _ := user32.NewProc("CreateIcon").Call(instance, 16, 16, 1, 32, uintptr(unsafe.Pointer(&mask)), uintptr(unsafe.Pointer(&pixels)))
	return h
}

func (t *tray) run() error {
	instance, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetModuleHandleW").Call(0)
	class := windowClass{instance: instance, name: text(t.Class), proc: windows.NewCallback(t.windowProc)}
	class.size = uint32(unsafe.Sizeof(class))
	atom, _, err := user32.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&class)))
	if atom == 0 {
		return fmt.Errorf("register tray window: %w", err)
	}
	// A hidden top-level window receives Explorer's TaskbarCreated broadcast.
	t.created, _, _ = user32.NewProc("RegisterWindowMessageW").Call(uintptr(unsafe.Pointer(text("TaskbarCreated"))))
	hwnd, _, err := user32.NewProc("CreateWindowExW").Call(0, atom, 0, 0, 0, 0, 0, 0, 0, 0, instance, 0)
	if hwnd == 0 {
		return fmt.Errorf("create tray window: %w", err)
	}
	defer user32.NewProc("DestroyWindow").Call(hwnd)
	t.icon = iconData{size: uint32(unsafe.Sizeof(t.icon)), hwnd: hwnd, id: 1, flags: 7, callback: trayEvent}
	for i, color := range []uint32{0xff9ca3af, 0xfffbbf24, 0xff34d399} {
		t.icons[i] = ringIcon(instance, color, t.Square)
		if t.icons[i] != 0 {
			defer user32.NewProc("DestroyIcon").Call(t.icons[i])
		} else {
			t.icons[i], _, _ = user32.NewProc("LoadIconW").Call(0, 32512)
		}
	}
	defer func() { notifyIcon.Call(2, uintptr(unsafe.Pointer(&t.icon))) }() // NIM_DELETE
	if timer, _, err := user32.NewProc("SetTimer").Call(hwnd, 1, 2000, 0); timer == 0 {
		return err
	}
	t.refresh()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- t.Serve(ctx)
		user32.NewProc("PostMessageW").Call(hwnd, gatewayDone, 0, 0)
	}()
	var msg message
	for {
		n, _, err := user32.NewProc("GetMessageW").Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(n) == -1 {
			return err
		}
		if n == 0 {
			break
		}
		user32.NewProc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&msg)))
	}
	cancel()
	err = <-done
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

func (t *tray) windowProc(hwnd, id, w, l uintptr) uintptr {
	switch id {
	case wmClose, gatewayDone:
		user32.NewProc("PostQuitMessage").Call(0)
	case trayEvent:
		if l == wmLeftUp || l == wmRightUp {
			t.menu()
		}
	case wmCommand:
		switch w {
		case reconnectID:
			t.Reconnect()
		case exitID:
			user32.NewProc("PostQuitMessage").Call(0)
		}
	case wmTimer:
		t.refresh()
	default:
		if id != 0 && id == t.created && t.icon.hwnd != 0 {
			t.added = false
			t.refresh()
		} else {
			result, _, _ := defWindowProc.Call(hwnd, id, w, l)
			return result
		}
	}
	return 0
}

func (t *tray) refresh() {
	online := 0
	hubs := t.Status()
	for _, hub := range hubs {
		if hub.Online {
			online++
		}
	}
	tip := fmt.Sprintf("%s • %d/%d online", t.Title, online, len(hubs))
	if t.added && tip == t.lastTip {
		return
	}
	t.lastTip = tip
	switch {
	case online == 0:
		t.icon.icon = t.icons[0]
	case online < len(hubs):
		t.icon.icon = t.icons[1]
	default:
		t.icon.icon = t.icons[2]
	}
	copy(t.icon.tip[:], windows.StringToUTF16(tip))
	var op uintptr // NIM_ADD, retry while Explorer is starting
	if t.added {
		op = 1
	} // NIM_MODIFY
	ok, _, _ := notifyIcon.Call(op, uintptr(unsafe.Pointer(&t.icon)))
	t.added = ok != 0
}

func (t *tray) menu() {
	menu, _, _ := user32.NewProc("CreatePopupMenu").Call()
	if menu == 0 {
		return
	}
	defer user32.NewProc("DestroyMenu").Call(menu)
	item := user32.NewProc("AppendMenuW")
	item.Call(menu, 3, 0, uintptr(unsafe.Pointer(text(t.Title))))
	for _, hub := range t.Status() {
		status := "Offline"
		if hub.Online {
			status = "Online"
		}
		item.Call(menu, 3, 0, uintptr(unsafe.Pointer(text(status+"   "+hub.Name))))
	}
	item.Call(menu, 0x800, 0, 0)
	item.Call(menu, 0, reconnectID, uintptr(unsafe.Pointer(text("Reconnect"))))
	item.Call(menu, 0, exitID, uintptr(unsafe.Pointer(text("Exit"))))
	var pos point
	user32.NewProc("GetCursorPos").Call(uintptr(unsafe.Pointer(&pos)))
	user32.NewProc("SetForegroundWindow").Call(t.icon.hwnd)
	user32.NewProc("TrackPopupMenu").Call(menu, 0x2, uintptr(pos.x), uintptr(pos.y), 0, t.icon.hwnd, 0)
	user32.NewProc("PostMessageW").Call(t.icon.hwnd, 0, 0, 0)
}
