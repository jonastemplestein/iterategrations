package main

import (
	"path/filepath"
	"testing"
	"time"
)

func TestRecorderKeepsBothSidesInStep(t *testing.T) {
	r := newRecorder()
	a := []int16{1, 2, 3, 4}
	r.heard(1000, a)
	r.heard(1008, a) // 8 samples on: a gap of 4 stays silent
	r.heard(1004, []int16{9, 9, 9, 9})
	r.sent(r.start, []int16{5, 6})
	r.sent(r.start, []int16{7, 8})
	want := []int16{1, 2, 3, 4, 9, 9, 9, 9, 1, 2, 3, 4}
	got := r.in[r.inBase:]
	if len(got) != len(want) {
		t.Fatalf("left channel %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("left channel %v, want %v", got, want)
		}
	}
	if out := r.out[r.outAt-4:]; out[0] != 5 || out[3] != 8 {
		t.Fatalf("right channel %v", out)
	}
	path := filepath.Join(t.TempDir(), "call.wav")
	if err := r.write(path); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readWAV(path); err == nil {
		t.Fatal("a stereo file read as mono")
	}
}

func TestRecorderUsesLineWriteTime(t *testing.T) {
	r := newRecorder()
	r.sent(r.start.Add(20*time.Millisecond), []int16{1})
	r.sent(r.start.Add(100*time.Millisecond), []int16{2})
	if len(r.out) != 5*lineFrameSamples+1 || r.out[lineFrameSamples] != 1 || r.out[5*lineFrameSamples] != 2 {
		t.Fatal("recording moved a packet away from its write time")
	}
}

func TestRecorderDropsWhatIsOutOfReach(t *testing.T) {
	r := newRecorder()
	r.heard(5000, []int16{1})
	r.heard(4000, []int16{2}) // before the first packet, and before the start
	if len(r.in) > r.inBase+1 {
		t.Fatalf("a packet from before the start was kept: %v", r.in)
	}
}
