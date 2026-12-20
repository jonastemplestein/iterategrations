package main

import (
	"encoding/base64"
	"encoding/binary"
	"testing"
	"testing/synctest"
	"time"
)

func livePCM(level uint16, samples int) string {
	pcm := make([]byte, samples*2)
	for i := 0; i < len(pcm); i += 2 {
		binary.LittleEndian.PutUint16(pcm[i:], level)
	}
	return base64.StdEncoding.EncodeToString(pcm)
}

func TestRetireLive(t *testing.T) {
	for _, tc := range []struct {
		name        string
		stall, tick time.Duration
	}{
		{"normal", 0, 20 * time.Millisecond},
		{"immediate", 0, 0},
		{"stalled", 520 * time.Millisecond, 20 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				q := newVoiceQueue()
				s := server{active: &liveCall{id: "line", voice: q}}
				add := func(source string, level uint16, n int) {
					s.handle(serveInput{CallID: "line", LiveSource: source, PCM: livePCM(level, n*voiceFrame), Last: true})
				}
				add("a", 1, 12)
				add("", 2, 3) // untagged mix
				add("b", 3, 4)
				add("a", 1, 10)
				s.handle(serveInput{CallID: "line", RetireLive: "a"})
				time.Sleep(tc.stall)
				for i := range 29 {
					want := int16(0)
					switch {
					case i < 5 && tc.stall == 0:
						want = 1
					case i >= 12 && i < 15:
						want = 2
					case i >= 15 && i < 19:
						want = 3
					}
					frame := q.readFrame()
					if len(frame) != voiceFrame {
						t.Fatalf("missing frame %d", i)
					}
					for _, v := range frame {
						if v != want {
							t.Fatalf("frame %d got %d want %d", i, v, want)
						}
					}
					time.Sleep(tc.tick)
				}
				if q.readFrame() != nil || len(q.live) != 0 || q.snapshot().MaxQueuedMs != 580 || q.snapshot().FramesPlayed != 29 {
					t.Fatalf("unexpected queue %+v", q.snapshot())
				}
			})
		})
	}
}

func TestMediaRequiresCurrentCall(t *testing.T) {
	q := newVoiceQueue()
	s := server{active: &liveCall{id: "new", voice: q}}
	pcm := livePCM(1, voiceFrame)
	s.handle(serveInput{CallID: "new", PCM: pcm})
	for _, id := range []string{"", "old"} {
		s.handle(serveInput{CallID: id, Clear: true})
		s.handle(serveInput{CallID: id, PCM: livePCM(2, voiceFrame)})
		s.handle(serveInput{CallID: id, LiveSource: "a", PCM: pcm, WithoutLive: &pcm})
		s.handle(serveInput{CallID: id, Last: true})
		if len(q.samples) != voiceFrame || q.samples[0] != 1 || q.complete {
			t.Fatalf("media for %q changed the queue", id)
		}
	}
	s.handle(serveInput{CallID: "new", Last: true})
	if !q.complete {
		t.Fatal("the current call could not finish its answer")
	}
}

func TestRetireLiveIdentity(t *testing.T) {
	q := newVoiceQueue()
	s := server{active: &liveCall{id: "new", voice: q}}
	add := func(id string) {
		s.handle(serveInput{CallID: id, LiveSource: "a", PCM: livePCM(1, voiceFrame*7), Last: true})
	}
	add("new")
	for _, id := range []string{"", "old"} {
		add(id)
		s.handle(serveInput{CallID: id, RetireLive: "a"})
	}
	for range 7 {
		if q.readFrame()[0] != 1 {
			t.Fatal("stale retirement muted current call")
		}
	}
	if q.readFrame() != nil {
		t.Fatal("stale audio crossed calls")
	}
	add("new")
	s.handle(serveInput{CallID: "new", Clear: true})
	s.handle(serveInput{CallID: "new", PCM: livePCM(2, voiceFrame*7), Last: true})
	s.handle(serveInput{CallID: "new", RetireLive: "a"})
	for range 7 {
		if q.readFrame()[0] != 2 {
			t.Fatal("stale tag muted greeting after clear")
		}
	}
}

func TestRetireLiveBoundary(t *testing.T) {
	q := newVoiceQueue()
	s := server{active: &liveCall{id: "line", voice: q}}
	s.handle(serveInput{CallID: "line", PCM: livePCM(1, voiceFrame*6+7), Last: true})
	s.handle(serveInput{CallID: "line", LiveSource: "a", PCM: livePCM(2, 12), Last: true})
	s.handle(serveInput{CallID: "line", PCM: livePCM(3, 1), Last: true})
	q.readFrame()
	s.handle(serveInput{CallID: "line", RetireLive: "a"})
	for range 5 {
		q.readFrame()
	}
	frame := q.readFrame()
	if frame[6] != 1 || frame[7] != 0 || frame[18] != 0 || frame[19] != 3 || frame[20] != 0 {
		t.Fatal("changed adjacent samples")
	}
}

func TestRetireLiveMixed(t *testing.T) {
	for _, stall := range []time.Duration{0, 520 * time.Millisecond} {
		t.Run(stall.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				q := newVoiceQueue()
				s := server{active: &liveCall{id: "line", voice: q}}
				add := func(level uint16, n int, alt *string) {
					s.handle(serveInput{CallID: "line", LiveSource: "a", PCM: livePCM(level, n), WithoutLive: alt, Last: true})
				}
				// A partial read before retirement leaves the next frame in the
				// middle of this span. Its replacement must use the same offset.
				const size = 7*voiceFrame + 13
				alt := make([]byte, 2*size)
				for i := range size {
					binary.LittleEndian.PutUint16(alt[i*2:], uint16(i+1))
				}
				encoded := base64.StdEncoding.EncodeToString(alt)
				add(9000, size, &encoded)
				add(5000, 3, nil)
				add(4000, 5, nil)
				next := livePCM(55, 4)
				add(8000, 4, &next)
				s.handle(serveInput{CallID: "line", PCM: livePCM(99, 1), Last: true})
				if len(q.live) != 3 {
					t.Fatal("only contiguous pure live spans should merge")
				}
				if q.readFrame()[0] != 9000 {
					t.Fatal("changed active mix")
				}
				s.handle(serveInput{CallID: "line", RetireLive: "a"})
				time.Sleep(stall)
				for i := voiceFrame; i < 8*voiceFrame; i += voiceFrame {
					frame := q.readFrame()
					if len(frame) != voiceFrame {
						t.Fatal("missing packet")
					}
					for j, v := range frame {
						at := i + j
						want := int16(0)
						switch {
						case stall == 0 && at < 6*voiceFrame:
							want = 9000
						case at < size:
							want = int16(at + 1)
						case at >= size+8 && at < size+12:
							want = 55
						case at == size+12:
							want = 99
						}
						if v != want {
							t.Fatalf("sample %d got %d want %d", at, v, want)
						}
					}
				}
				if q.readFrame() != nil || len(q.live) != 0 {
					t.Fatal("mix extended the queue")
				}
			})
		})
	}
}

func TestRetireLiveInvalidAlternate(t *testing.T) {
	q := newVoiceQueue()
	s := server{active: &liveCall{id: "line", voice: q}}
	s.handle(serveInput{CallID: "line", PCM: livePCM(123, 1)})
	for _, bad := range []string{"", "!", livePCM(9, 1), livePCM(9, 3)} {
		s.handle(serveInput{CallID: "line", LiveSource: "a", PCM: livePCM(4, 2), WithoutLive: &bad, Clear: true, Last: true})
	}
	odd := "AQ=="
	s.handle(serveInput{CallID: "line", LiveSource: "a", PCM: odd, WithoutLive: &odd, Last: true})
	if len(q.samples) != 1 || q.samples[0] != 123 || len(q.live) != 0 || q.complete {
		t.Fatal("invalid alternate changed the queue")
	}
}

func TestRoomChunkCompletion(t *testing.T) {
	q := newVoiceQueue()
	s := server{active: &liveCall{id: "line", voice: q}}
	for _, combined := range []bool{true, false} {
		s.handle(serveInput{CallID: "line", PCM: livePCM(7, voiceFrame), Last: combined})
		if !combined {
			if q.readFrame() != nil {
				t.Fatal("played incomplete chunk")
			}
			s.handle(serveInput{CallID: "line", Last: true})
		}
		if frame := q.readFrame(); len(frame) != voiceFrame || frame[0] != 7 {
			t.Fatalf("combined=%v: missed first tick after completion", combined)
		}
		if q.readFrame() != nil || q.snapshot().Underruns != 0 {
			t.Fatal("unexpected tail or underrun")
		}
	}
}
