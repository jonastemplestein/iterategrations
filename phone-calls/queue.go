// queue.go — the voice's audio on its way to the line: serve.go's voiceQueue of the WhatsApp
// bridge (whatsapp-calls/serve.go), with the same start, `last` and `clear` rules and the same
// stats, for a line that plays one 20 ms frame every 20 ms.
package main

import (
	"encoding/binary"
	"sync"
	"time"
)

// The voice's audio reaches this process in bursts and with the network's jitter: an answer starts
// playing once this much of it is queued (or it has waited this long, or it is already complete),
// so a late burst is absorbed by the queue and not heard as a gap. The same 180 ms and 240 ms as
// the WhatsApp bridge.
const (
	startPlayingAfterSamples = 180 * voiceRate / 1000
	startPlayingAfter        = 240 * time.Millisecond
)

// voiceStats is what the queue saw of one call, for the call's report. The fields are the WhatsApp
// bridge's; a frame here is 20 ms (FrameMs says so), not WhatsApp's 60.
type voiceStats struct {
	transportStats
	FrameMs int `json:"frameMs"`
	// FramesPlayed and FramesHeard count frames: said to the person, and heard from them.
	FramesPlayed int `json:"framesPlayed"`
	FramesHeard  int `json:"framesHeard"`
	// Underruns counts the times the queue ran dry in the middle of an answer: an audible gap.
	Underruns int `json:"underruns"`
	// MaxQueuedMs is the most audio that ever waited to be played.
	MaxQueuedMs int `json:"maxQueuedMs"`
	// Cleared counts the times queued audio was dropped because the person spoke over it.
	Cleared int `json:"cleared"`
}

// Offsets count real samples since the last clear. A mixed span carries the
// same samples without this source, indexed from start even after partial reads.
type liveSpan struct {
	source      string
	withoutLive []byte
	cutoff      int64
	start, end  int64
	expires     time.Time
}

func (span *liveSpan) replace(frame []int16, head, end int64) {
	from, to := max(head, span.start), min(end, span.end)
	if time.Now().Before(span.expires) {
		from = max(from, span.cutoff)
	}
	if from >= to {
		return
	}
	dst := frame[from-head : to-head]
	if span.withoutLive == nil {
		clear(dst)
		return
	}
	pcm := span.withoutLive[2*(from-span.start):]
	for i := range dst {
		dst[i] = int16(binary.LittleEndian.Uint16(pcm[2*i:]))
	}
}

// voiceQueue is what the parent has sent to say and the line has not yet played, at 16 kHz. With
// nothing to play, readFrame answers nil and the line sends silence.
type voiceQueue struct {
	clock       transportClock
	mu          sync.Mutex
	samples     []int16
	head        int64
	live        []liveSpan
	playing     bool      // false while an answer's first frames gather
	waitingFrom time.Time // when the answer now gathering got its first samples
	complete    bool      // the parent said nothing more is coming for this answer
	stats       voiceStats
}

func newVoiceQueue() *voiceQueue { return &voiceQueue{stats: voiceStats{FrameMs: frameMs}} }

// push queues PCM16 little-endian audio at 16 kHz. The queue owns withoutLive.
// Publish the completion flag with the samples so a tick cannot see a short
// complete chunk as an incomplete answer and play silence instead.
func (q *voiceQueue) push(pcm []byte, source string, withoutLive []byte, last bool) {
	if withoutLive != nil && len(withoutLive) != len(pcm) {
		return
	}
	samples := make([]int16, len(pcm)/2)
	for i := range samples {
		samples[i] = int16(binary.LittleEndian.Uint16(pcm[2*i:]))
	}
	q.mu.Lock()
	if len(q.samples) == 0 && !q.playing {
		q.waitingFrom = time.Now()
	}
	q.complete = last
	if source != "" && len(samples) > 0 {
		start := q.head + int64(len(q.samples))
		end := start + int64(len(samples))
		if n := len(q.live); n > 0 && withoutLive == nil && q.live[n-1].withoutLive == nil &&
			q.live[n-1].source == source && q.live[n-1].end == start && q.live[n-1].expires.IsZero() {
			q.live[n-1].end = end
		} else {
			q.live = append(q.live, liveSpan{source: source, start: start, end: end, withoutLive: withoutLive})
		}
	}
	q.samples = append(q.samples, samples...)
	if queued := len(q.samples) * 1000 / voiceRate; queued > q.stats.MaxQueuedMs {
		q.stats.MaxQueuedMs = queued
	}
	q.mu.Unlock()
}

// Preserve up to 100 ms of normal lead. A stalled writer must not replay
// even that lead after its deadline. Apply both limits when reading.
func (q *voiceQueue) retireLive(source string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	const lead = 100 * time.Millisecond
	deadline := time.Now().Add(lead)
	for i := range q.live {
		span := &q.live[i]
		if span.source != source || !span.expires.IsZero() {
			continue
		}
		span.expires = deadline
		span.cutoff = q.head + voiceRate*lead.Milliseconds()/1000
	}
}

// last marks the answer complete: its tail plays out without waiting for more.
func (q *voiceQueue) last() {
	q.mu.Lock()
	q.complete = true
	q.mu.Unlock()
}

func (q *voiceQueue) clear() {
	q.mu.Lock()
	if len(q.samples) > 0 {
		q.stats.Cleared++
	}
	q.samples = nil
	q.head = 0
	q.live = nil
	q.playing = false
	q.complete = false
	q.mu.Unlock()
}

func (q *voiceQueue) heard() {
	q.mu.Lock()
	q.stats.FramesHeard++
	q.mu.Unlock()
}

func (q *voiceQueue) snapshot() voiceStats {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.stats
}

// readFrame is pulled once a frame interval by the line's send loop: one 20 ms frame at 16 kHz, or
// nil for silence.
func (q *voiceQueue) readFrame() []int16 {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.samples) == 0 {
		if q.playing && !q.complete {
			q.stats.Underruns++ // ran dry mid-answer: gather again before going on
		}
		q.playing = false
		q.complete = false
		return nil
	}
	if !q.playing {
		if len(q.samples) < startPlayingAfterSamples && !q.complete && time.Since(q.waitingFrom) < startPlayingAfter {
			return nil
		}
		q.playing = true
	}
	frame := make([]int16, voiceFrame) // a last partial frame is padded with silence
	taken := copy(frame, q.samples)
	end := q.head + int64(taken)
	for len(q.live) > 0 && q.live[0].start < end {
		span := q.live[0]
		if !span.expires.IsZero() {
			span.replace(frame, q.head, end)
		}
		if span.end > end {
			break
		}
		q.live[0] = liveSpan{}
		q.live = q.live[1:]
	}
	q.head = end
	q.samples = q.samples[taken:]
	q.stats.FramesPlayed++
	return frame
}
