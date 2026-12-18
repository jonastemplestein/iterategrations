// record.go — a call's audio as the line carried it, to listen back to: a stereo PCM16 WAV at the
// line's 8 kHz, the person on the left and what this side sent them on the right. On only with
// PHONE_CALLS_RECORD_DIR, and only for a call that was answered: `finish` writes
// <dir>/<callId>.wav and names it on the `ended` event (`recording`); the parent keeps or deletes it.
package main

import (
	"sync"
	"time"
)

// An hour of a channel at most: a stuck call cannot fill the disk.
const recordMaxSamples = lineRate * 60 * 60

type recorder struct {
	mu    sync.Mutex
	start time.Time
	in    []int16 // the person, placed by each packet's RTP timestamp
	out   []int16 // what was sent to the line, 20 ms a tick
	// the first packet from the line: where it landed and its RTP timestamp
	inSeen  bool
	inBase  int
	inFirst uint32
	outSeen bool
	outAt   int // where the next packet sent lands
}

func newRecorder() *recorder { return &recorder{start: time.Now()} }

func (r *recorder) sampleAt(at time.Time) int {
	return int(at.Sub(r.start).Milliseconds()) * lineRate / 1000
}

// heard places a packet from the line by its RTP timestamp, so network jitter does not move it.
func (r *recorder) heard(timestamp uint32, samples []int16) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.inSeen {
		r.inSeen, r.inFirst, r.inBase = true, timestamp, r.sampleAt(time.Now())
	}
	r.in = placeSamples(r.in, r.inBase+int(int32(timestamp-r.inFirst)), samples)
}

// sent adds a packet sent to the line. Packets follow each other, but a late tick (the ticker
// drops ticks it cannot deliver) lands when the write finished, even if the recorder was busy.
func (r *recorder) sent(written time.Time, samples []int16) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.sampleAt(written)
	if !r.outSeen || now > r.outAt+2*lineFrameSamples {
		r.outSeen, r.outAt = true, now
	}
	r.out = placeSamples(r.out, r.outAt, samples)
	r.outAt += len(samples)
}

func placeSamples(track []int16, at int, samples []int16) []int16 {
	if at < 0 || at+len(samples) > recordMaxSamples {
		return track
	}
	if need := at + len(samples); need > len(track) {
		track = append(track, make([]int16, need-len(track))...)
	}
	copy(track[at:], samples)
	return track
}

func (r *recorder) write(path string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return writeStereoWAV(path, r.in, r.out, lineRate)
}
