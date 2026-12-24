package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestUnifiedLinuxMemory(t *testing.T) {
	root := t.TempDir()
	if unifiedLinuxMemory(root) {
		t.Fatal("unknown hardware is not necessarily unified")
	}
	dir := filepath.Join(root, "proc/driver/nvidia/gpus/0000:01:00.0")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "information"), []byte("Model: NVIDIA GB10\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if !unifiedLinuxMemory(root) {
		t.Fatal("missed GB10")
	}
}
