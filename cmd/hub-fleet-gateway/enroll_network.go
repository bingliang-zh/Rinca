package main

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/bingliang-zh/Rinca/internal/fleetgateway"
)

// Preserve errors.Is/As for callers without printing the raw transport error.
type enrollmentNetworkError struct {
	message string
	cause   error
}

func (e *enrollmentNetworkError) Error() string { return e.message }
func (e *enrollmentNetworkError) Unwrap() error { return e.cause }

var enrollmentSecret = regexp.MustCompile(`(?i)https?://\S+|[a-z0-9_-]{43,}`)

// Do not replay a POST: the Hub may already have processed it. Only log
// the fixed endpoint path, never the request, headers or response body.
func enrollmentPost(state *State, client *http.Client, req *http.Request, stage string) (*http.Response, error) {
	start := time.Now()
	response, err := client.Do(req)
	if err == nil {
		return response, nil
	}
	cause := err
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		cause = urlErr.Err
	}
	detail := enrollmentSecret.ReplaceAllString(cause.Error(), "[redacted]")
	detail = strings.Join(strings.Fields(fleetgateway.CleanDiagnostic(detail)), " ")
	message := fmt.Sprintf("%s: POST %s failed after %s: %s", stage, req.URL.Path, time.Since(start).Round(time.Millisecond), detail)
	path := state.path("enrollment.log")
	file, logErr := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if logErr == nil {
		_, logErr = fmt.Fprintln(file, time.Now().UTC().Format(time.RFC3339), message)
		if closeErr := file.Close(); logErr == nil {
			logErr = closeErr
		}
	}
	if logErr == nil {
		message += " (log: " + path + ")"
	} else {
		message += " (could not write enrollment.log)"
	}
	return nil, &enrollmentNetworkError{message, err}
}
