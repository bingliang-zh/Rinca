package main

import (
	"reflect"
	"testing"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/devicecompat"
)

func TestDiscoverLocalProfile(t *testing.T) {
	for _, tc := range []struct {
		name   string
		host   devicecompat.HostID
		models map[int][]string
		want   []string
	}{
		{"Spark without systemd units", "spark", map[int][]string{8080: {"GLM-5.3-Flash-EXL3"}}, []string{"tensorfold-glm"}},
		{"Rebecca native model name", "rebecca", map[int][]string{8080: {"qwen3.8-flash-next-nvfp4-gptq"}}, []string{"strata"}},
		{"ambiguous canonical name", "rebecca", map[int][]string{8080: {"qwen3.8-flash-next"}}, []string{"basalt", "strata"}},
		{"distinct engines on two ports", "rebecca", map[int][]string{8080: {"qwen3.8-flash-next-nvfp4-gptq"}, 8889: {"Qwen3.8-Flash-Next"}}, []string{"strata", "tensorfold-qwen38"}},
		{"unrecognized engine", "spark", map[int][]string{8080: {"something-else"}}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profiles, err := devicecompat.ResolveHost(tc.host)
			if err != nil {
				t.Fatal(err)
			}
			probed := map[int]bool{}
			got := discoverLocalProfile(profiles, func(port int) []string {
				if probed[port] {
					t.Fatalf("probed local port %d twice", port)
				}
				probed[port] = true
				return tc.models[port]
			})
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("matched %v, want %v", got, tc.want)
			}
		})
	}
}
