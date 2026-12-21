//go:build windows

// Windows state privacy. Go's simulated Unix perm bits are derived from the
// read-only attribute, so directories report 0777 and files 0666 regardless
// of the real ACL; a mode comparison can never hold and would brick every
// state directory on Windows. Instead the check reads the security
// descriptor: every allowing ACE, inherited or explicit, must belong to the
// current user or the machine's SYSTEM / Local Service / Administrators
// identities — exactly the set the installer's ACL work grants. Any other
// trustee (a shared Users group, a sandbox identity) fails closed. Denying
// ACEs only narrow access and pass.
package privatefs

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

func PrivatePath(path string) bool {
	if _, err := os.Lstat(path); err != nil {
		return false
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	// A state directory may inherit its grants from the private gateway home
	// the installer created; what matters is that every allowing ACE, inherited
	// or explicit, belongs to an identity that is this machine's own.
	dacl, defaulted, err := sd.DACL()
	if err != nil || defaulted || dacl == nil {
		return false
	}
	allowed, err := allowedSids()
	if err != nil {
		return false
	}
	for index := uint32(0); index < uint32(dacl.AceCount); index++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, index, &ace); err != nil || ace == nil {
			return false
		}
		// Object ACEs (types 10/11, absent from x/sys) store the trustee SID
		// at a variable offset; state directories never need them, so a
		// strict reading fails closed on any that appear.
		switch ace.Header.AceType {
		case windows.ACCESS_DENIED_ACE_TYPE:
			continue
		case windows.ACCESS_ALLOWED_ACE_TYPE:
		default:
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		granted := false
		for _, own := range allowed {
			if sid.Equals(own) {
				granted = true
				break
			}
		}
		if !granted {
			return false
		}
	}
	return true
}

func allowedSids() ([]*windows.SID, error) {
	token, err := windows.OpenCurrentProcessToken()
	if err != nil {
		return nil, err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return nil, err
	}
	sids := []*windows.SID{user.User.Sid}
	for _, kind := range []windows.WELL_KNOWN_SID_TYPE{
		windows.WinLocalSystemSid,
		windows.WinLocalServiceSid,
		windows.WinBuiltinAdministratorsSid,
	} {
		sid, err := windows.CreateWellKnownSid(kind)
		if err != nil {
			return nil, err
		}
		sids = append(sids, sid)
	}
	return sids, nil
}
