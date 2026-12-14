package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func TestTransportCounters(t *testing.T) {
	q := newVoiceQueue()
	at := time.Unix(1, 0)
	q.answered(at)
	for i, seq := range []uint16{65534, 0, 65535, 65535, 1, 3, 4} {
		q.received(at.Add(time.Duration(i+1)*20*time.Millisecond), 1, seq, 160, i != 4)
	}
	q.received(at.Add(time.Second), 2, 8000, 160, true)
	q.received(at.Add(time.Second), 2, 18000, 160, true)
	q.received(at.Add(time.Second), 2, 17900, 160, true)
	q.wrote(at, false, nil)
	q.wrote(at.Add(60*time.Millisecond), true, nil)
	q.wrote(at, true, errors.New("synthetic"))
	s := q.snapshot()
	if s.RTPGaps != 2 || s.RTPRecovered != 1 || s.RTPDuplicates != 1 || s.RTPResyncs != 2 || s.RTPTooOld != 1 || s.OtherPackets != 1 || s.ALawBytes != 1440 || s.FirstReceiveMs != 20 || s.MaxArrivalGapMs != 860 || s.MaxWriteGapMs != 60 || s.FirstQueuedWriteMs != 60 || s.WriteErrors != 1 {
		t.Fatal(s)
	}
	data, err := json.Marshal(s)
	if err != nil || !bytes.Contains(data, []byte(`"rtpRecovered":1`)) {
		t.Fatal(string(data), err)
	}
}

func TestInteriorSilence(t *testing.T) {
	q := newVoiceQueue()
	now := time.Unix(1, 0)
	q.answered(now)
	write := func(queued bool) {
		now = now.Add(20 * time.Millisecond)
		q.wrote(now, queued, nil)
	}
	write(false)
	write(true)
	for range 10 {
		write(false)
	}
	write(true)
	write(false)
	s := q.snapshot()
	if s.InteriorSilenceFrames != 10 || s.MaxInteriorSilenceFrames != 10 || s.FirstQueuedWriteMs != 40 {
		t.Fatal(s)
	}
}
