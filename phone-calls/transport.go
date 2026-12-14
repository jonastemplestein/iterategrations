package main

import "time"

// Sequence space is shared with non-audio events. Only count observed holes,
// never an assumed prefix or suffix. Old arrivals beyond the window are ambiguous.
type transportStats struct {
	// Successful silence writes between queued writes, including normal pauses.
	InteriorSilenceFrames    int `json:"interiorSilenceFrames"`
	MaxInteriorSilenceFrames int `json:"maxInteriorSilenceFrames"`
	RTPGaps                  int `json:"rtpGaps"`
	RTPRecovered             int `json:"rtpRecovered"`
	RTPDuplicates            int `json:"rtpDuplicates"`
	RTPTooOld                int `json:"rtpTooOld"`
	RTPResyncs               int `json:"rtpResyncs"`
	OtherPackets             int `json:"otherPackets"`
	ALawBytes                int `json:"alawBytes"`
	MaxArrivalGapMs          int `json:"maxArrivalGapMs"`
	FirstReceiveMs           int `json:"firstReceiveMs"`
	FirstQueuedWriteMs       int `json:"firstQueuedWriteMs"`
	MaxWriteGapMs            int `json:"maxWriteGapMs"`
	WriteErrors              int `json:"writeErrors"`
}

type transportClock struct {
	silence                   int
	answer, received, written time.Time
	initialized               bool
	source                    uint32
	high                      uint16
	seen, missing             uint64
}

func (q *voiceQueue) answered(now time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.clock.answer = now
	q.stats.FirstReceiveMs = -1
	q.stats.FirstQueuedWriteMs = -1
}

func (q *voiceQueue) received(now time.Time, source uint32, seq uint16, n int, audio bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	c, s := &q.clock, &q.stats
	delta := int(int16(seq - c.high))
	switch {
	case !c.initialized || source != c.source || delta > 3000 || delta < -3000:
		if c.initialized {
			s.RTPResyncs++
		}
		c.initialized, c.source, c.high, c.seen, c.missing = true, source, seq, 1, 0
	case delta > 0:
		s.RTPGaps += delta - 1
		c.missing = (c.missing << delta) | ((uint64(1)<<delta)-1)&^1
		c.seen = (c.seen << delta) | 1
		c.high = seq
	case delta <= -64:
		s.RTPTooOld++
	default:
		bit := uint64(1) << (-delta)
		if c.seen&bit != 0 {
			s.RTPDuplicates++
		}
		if c.missing&bit != 0 {
			s.RTPRecovered++
			c.missing &^= bit
		}
		c.seen |= bit
	}
	if !audio {
		s.OtherPackets++
		return
	}
	s.ALawBytes += n
	if c.received.IsZero() {
		s.FirstReceiveMs = int(now.Sub(c.answer).Milliseconds())
	} else {
		s.MaxArrivalGapMs = max(s.MaxArrivalGapMs, int(now.Sub(c.received).Milliseconds()))
	}
	c.received = now
}

func (q *voiceQueue) wrote(now time.Time, queued bool, err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	c, s := &q.clock, &q.stats
	if err != nil {
		s.WriteErrors++
		return
	}
	if queued {
		s.InteriorSilenceFrames += c.silence
		s.MaxInteriorSilenceFrames = max(s.MaxInteriorSilenceFrames, c.silence)
		c.silence = 0
	} else if s.FirstQueuedWriteMs >= 0 {
		c.silence++
	}
	if queued && s.FirstQueuedWriteMs < 0 {
		s.FirstQueuedWriteMs = int(now.Sub(c.answer).Milliseconds())
	}
	if !c.written.IsZero() {
		s.MaxWriteGapMs = max(s.MaxWriteGapMs, int(now.Sub(c.written).Milliseconds()))
	}
	c.written = now
}
