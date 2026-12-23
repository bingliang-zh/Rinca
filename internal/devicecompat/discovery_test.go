package devicecompat

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
)

func TestAutomaticEngine(t *testing.T) {
	for _, tt := range []struct{ health, owner, want string }{{`{"service":"basalt"}`, "vllm", "Basalt"}, {`{"service":"strata"}`, "", "Strata"}, {`{"backend":"tensorfold"}`, "", "TensorFold"}, {"", "vllm", "vLLM"}, {"", "sglang", "SGLang"}, {"", "llamacpp", "llama.cpp"}, {"", "organization", "Unknown"}} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				fmt.Fprintf(w, `{"data":[{"id":"model","owned_by":%q}]}`, tt.owner)
			case "/health":
				fmt.Fprint(w, tt.health)
			default:
				http.NotFound(w, r)
			}
		}))
		u, _ := url.Parse(s.URL)
		port, _ := strconv.Atoi(u.Port())
		e := NewEngine(port)
		if !e.Discover(context.Background()) || e.Label() != tt.want {
			t.Errorf("%s: %s", tt.want, e.Label())
		}
		s.Close()
	}
}
func TestPortableMetrics(t *testing.T) {
	for _, tc := range []struct{ backend, metric string }{{"vllm", "vllm:num_requests_running"}, {"sglang", "sglang:num_running_reqs"}, {"llamacpp", "llamacpp:requests_processing"}} {
		e := NewEngine(1)
		m := e.prometheus(tc.backend, tc.metric+`{model_name="m"} 2`, 1000)
		if m.Running == nil || *m.Running != 2 || m.Queued != nil {
			t.Fatal(tc.backend, m)
		}
	}
	e := NewEngine(1)
	e.prometheus("vllm", "vllm:generation_tokens_total 50", 1000)
	m := e.prometheus("vllm", "vllm:generation_tokens_total 70", 3000)
	if m.Decode == nil || m.Decode.Value != 10 {
		t.Fatal(m)
	}
	if e.prometheus("vllm", "vllm:generation_tokens_total 1", 4000).Decode != nil {
		t.Fatal("counter reset")
	}
	s := NewEngine(2)
	s.prometheus("sglang", "sglang:prompt_tokens_total 100", 1000)
	m = s.prometheus("sglang", "sglang:prompt_tokens_total 200\nsglang:gen_throughput 22\nsglang:num_queue_reqs 3", 3000)
	if m.Prefill.Value != 50 || m.Decode.Value != 22 || *m.Queued != 3 {
		t.Fatal(m)
	}
	m = NewEngine(3).prometheus("llamacpp", "llamacpp:prompt_tokens_seconds 900\nllamacpp:predicted_tokens_seconds 36", 1000)
	llamaSlots([]byte(`[{"is_processing":false},{"is_processing":true}]`), m)
	if *m.Capacity != 2 || *m.Running != 1 || m.Decode.Value != 36 || m.Prefill.Value != 900 {
		t.Fatal(m)
	}
}
