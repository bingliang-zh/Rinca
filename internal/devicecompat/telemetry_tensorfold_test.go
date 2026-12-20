package devicecompat

import "testing"

func TestTensorFoldFirstSampleEstablishesBaselineWithoutRate(t *testing.T) {
	measurement, baseline := ParseTensorFoldMetrics("tensorfold:requests_running 0\n", nil, 1000, nil)
	if measurement == nil || measurement.Backend != "tensorfold" || baseline == nil || baseline.At != 1000 || measurement.Decode != nil || measurement.Prefill != nil {
		t.Fatalf("invalid first sample: measurement=%+v baseline=%+v", measurement, baseline)
	}
}
