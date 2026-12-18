// converse.go — a scripted test caller, to hear and time how a voice holds a conversation:
// `jeeves-phone converse <sip-uri> <script.json> <out-dir>`. It rings the URI as `dial` does (free,
// no account), lets the voice say its opening, then says the script's lines one by one (8 kHz mono
// PCM16 WAVs, paths relative to the script), each when the voice has finished its reply. A turn can
// talk over the reply (`interrupt`) or ask to be hung up on (`expectHangup`). It writes
// <out-dir>/call.wav, stereo at 8 kHz on one clock: this caller left, what came back from the line
// right, which is what a person on the phone hears; and <out-dir>/report.json, the turn timings
// as heard here, which include both directions of the line:
//
//	opening         answered → the voice's first sound, and how long its opening ran
//	replyLatencyMs  the end of a line said → the voice's first sound after it
//	replyMs         that reply's first → last sound (until replyEndSilenceMs of silence)
//	interrupt.stopMs
//	                the interruption's first sound → the voice's last sound before 300 ms of silence
//	hangupMs        the end of a line that asks to be hung up on → the far end's BYE, or its audio
//	                stopping (the bridge sends a packet every 20 ms; a BYE can miss a NATed rig)
//
// Sound is a 20 ms packet louder than the noise floor (voicedRMS); it is this rig's own measure,
// for timing only.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/emiago/diago/media"
	"github.com/rs/zerolog"
)

// A packet louder than this (RMS of PCM16) is sound; a quiet line is far below it.
const voicedRMS = 300

// lineGoneAfter is how long the line's audio may stop before the far end counts as gone.
const lineGoneAfter = 1500 * time.Millisecond

type converseScript struct {
	// how long to wait for the opening to start, and for any reply to start (ms)
	OpeningTimeoutMs int `json:"openingTimeoutMs"`
	ReplyTimeoutMs   int `json:"replyTimeoutMs"`
	// how much silence ends a reply (ms)
	ReplyEndSilenceMs int `json:"replyEndSilenceMs"`
	// how long a reply may run before the next line is said anyway (ms)
	ReplyMaxMs      int            `json:"replyMaxMs"`
	HangupTimeoutMs int            `json:"hangupTimeoutMs"`
	Turns           []converseTurn `json:"turns"`
}

type converseTurn struct {
	Say string `json:"say"`
	// said over the reply, this long after it starts
	Interrupt        string `json:"interrupt,omitempty"`
	InterruptAfterMs int    `json:"interruptAfterMs,omitempty"`
	ExpectHangup     bool   `json:"expectHangup,omitempty"`
}

type turnReport struct {
	Say            string `json:"say"`
	SaidMs         int    `json:"saidMs"`
	ReplyLatencyMs *int   `json:"replyLatencyMs"`
	ReplyMs        *int   `json:"replyMs"`
	Interrupt      *struct {
		AtMs   int  `json:"atMs"`
		StopMs *int `json:"stopMs"`
	} `json:"interrupt,omitempty"`
	HangupMs *int   `json:"hangupMs,omitempty"`
	Note     string `json:"note,omitempty"`
}

type converseReport struct {
	Target         string       `json:"target"`
	StartedAt      time.Time    `json:"startedAt"`
	OpeningStartMs *int         `json:"openingStartMs"`
	OpeningMs      *int         `json:"openingMs"`
	Turns          []turnReport `json:"turns"`
	EndedBy        string       `json:"endedBy"`
	Seconds        float64      `json:"seconds"`
	Recording      string       `json:"recording"`
}

// farEnd follows the sound coming back from the line.
type farEnd struct {
	mu     sync.Mutex
	voiced []time.Time // arrival of each packet with sound
}

func (f *farEnd) heard(at time.Time, samples []int16) {
	var sum float64
	for _, s := range samples {
		sum += float64(s) * float64(s)
	}
	if len(samples) > 0 && math.Sqrt(sum/float64(len(samples))) > voicedRMS {
		f.mu.Lock()
		f.voiced = append(f.voiced, at)
		f.mu.Unlock()
	}
}

// firstAfter answers the first sound after t, if there is one yet.
func (f *farEnd) firstAfter(t time.Time) (time.Time, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, at := range f.voiced {
		if at.After(t) {
			return at, true
		}
	}
	return time.Time{}, false
}

// quietSince answers the last sound after `from` once `gap` of silence has followed it.
func (f *farEnd) quietSince(from time.Time, gap time.Duration, now time.Time) (time.Time, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	last := from
	for _, at := range f.voiced {
		if !at.After(from) {
			continue
		}
		if at.Sub(last) >= gap && last.After(from) {
			return last, true
		}
		last = at
	}
	if last.After(from) && now.Sub(last) >= gap {
		return last, true
	}
	return time.Time{}, false
}

// talker sends what is queued to the line, 20 ms a packet, silence when there is nothing.
type talker struct {
	mu      sync.Mutex
	queue   []int16
	emptied chan struct{} // closed when the current utterance has all been sent
}

func (t *talker) say(samples []int16) <-chan struct{} {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.queue = append(t.queue[:0], samples...)
	t.emptied = make(chan struct{})
	return t.emptied
}

func (t *talker) next(frame []int16) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	n := copy(frame, t.queue)
	for i := n; i < len(frame); i++ {
		frame[i] = 0
	}
	t.queue = t.queue[n:]
	if n > 0 && len(t.queue) == 0 && t.emptied != nil {
		close(t.emptied)
		t.emptied = nil
	}
	return n > 0
}

func ms(d time.Duration) *int { v := int(d.Milliseconds()); return &v }

func converse(ctx context.Context, target, scriptPath, outDir string) error {
	log := zerolog.Ctx(ctx)
	raw, err := os.ReadFile(scriptPath)
	if err != nil {
		return err
	}
	script := converseScript{OpeningTimeoutMs: 15000, ReplyTimeoutMs: 15000, ReplyEndSilenceMs: 900, ReplyMaxMs: 30000, HangupTimeoutMs: 8000}
	if err := json.Unmarshal(raw, &script); err != nil {
		return fmt.Errorf("%s: %w", scriptPath, err)
	}
	load := func(name string) ([]int16, error) {
		samples, rate, err := readWAV(filepath.Join(filepath.Dir(scriptPath), name))
		if err != nil {
			return nil, err
		}
		if rate != lineRate {
			return nil, fmt.Errorf("%s is %d Hz: want 8000 Hz mono PCM16", name, rate)
		}
		return samples, nil
	}
	lines := map[string][]int16{}
	for _, turn := range script.Turns {
		for _, name := range []string{turn.Say, turn.Interrupt} {
			if name == "" || lines[name] != nil {
				continue
			}
			if lines[name], err = load(name); err != nil {
				return err
			}
		}
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return err
	}

	call, err := placeTestCall(ctx, target)
	if err != nil {
		return err
	}
	defer call.close()
	start := time.Now()
	report := converseReport{Target: target, StartedAt: start, Turns: []turnReport{}}
	rec := newRecorder()
	far := &farEnd{}
	var lastPacket atomic.Int64 // unix ns of the line's last packet
	mouth := &talker{}
	writer, err := call.media.AudioWriter()
	if err != nil {
		return err
	}
	done := make(chan struct{})
	var loops sync.WaitGroup
	loops.Add(2)
	go func() { // what comes back from the line
		defer loops.Done()
		buf := make([]byte, media.RTPBufSize)
		decoded := make([]int16, 0, lineFrameSamples)
		for {
			n, err := call.media.RTPPacketReader.Read(buf)
			if err != nil {
				return
			}
			select {
			case <-done:
				return
			default:
			}
			h := call.media.RTPPacketReader.PacketHeader
			if h.PayloadType != media.CodecAudioAlaw.PayloadType {
				continue
			}
			decoded = decoded[:0]
			for _, code := range buf[:n] {
				decoded = append(decoded, alawDecode(code))
			}
			rec.heard(h.Timestamp, decoded)
			far.heard(time.Now(), decoded)
			lastPacket.Store(time.Now().UnixNano())
		}
	}()
	go func() { // this caller's side, one packet every 20 ms
		defer loops.Done()
		tick := time.NewTicker(frameMs * time.Millisecond)
		defer tick.Stop()
		frame := make([]int16, lineFrameSamples)
		payload := make([]byte, lineFrameSamples)
		for {
			select {
			case <-done:
				return
			case <-tick.C:
			}
			mouth.next(frame)
			for i, sample := range frame {
				payload[i] = alawEncode(sample)
			}
			if _, err := writer.Write(payload); err != nil {
				return
			}
			rec.sent(time.Now(), frame)
		}
	}()
	hungUp := call.dialog.Context().Done()
	ended := func() bool {
		select {
		case <-hungUp:
			return true
		default:
			at := lastPacket.Load()
			return at != 0 && time.Since(time.Unix(0, at)) > lineGoneAfter
		}
	}
	// waitUntil polls `check` every 10 ms until it answers, the deadline passes or the call ends.
	waitUntil := func(deadline time.Duration, check func(now time.Time) bool) bool {
		limit := time.After(deadline)
		tick := time.NewTicker(10 * time.Millisecond)
		defer tick.Stop()
		for {
			if check(time.Now()) {
				return true
			}
			select {
			case <-tick.C:
			case <-limit:
				return false
			case <-hungUp:
				return check(time.Now())
			case <-ctx.Done():
				return false
			}
		}
	}
	gap := time.Duration(script.ReplyEndSilenceMs) * time.Millisecond
	// waitReply answers when the reply to what ended at `from` started and ended.
	waitReply := func(from time.Time) (onset, last time.Time, ok bool) {
		if !waitUntil(time.Duration(script.ReplyTimeoutMs)*time.Millisecond, func(time.Time) bool {
			onset, ok = far.firstAfter(from)
			return ok
		}) {
			return
		}
		waitUntil(time.Duration(script.ReplyMaxMs)*time.Millisecond, func(now time.Time) bool {
			var quiet bool
			last, quiet = far.quietSince(onset.Add(-time.Millisecond), gap, now)
			return quiet
		})
		return
	}

	// the opening
	if onset, last, ok := waitReply(start); ok {
		report.OpeningStartMs = ms(onset.Sub(start))
		if !last.IsZero() {
			report.OpeningMs = ms(last.Sub(onset))
		}
	}
	for _, turn := range script.Turns {
		if ended() {
			break
		}
		tr := turnReport{Say: turn.Say, SaidMs: len(lines[turn.Say]) * 1000 / lineRate}
		log.Info().Str("say", turn.Say).Msg("saying")
		<-mouth.say(lines[turn.Say])
		said := time.Now()
		if turn.ExpectHangup {
			if waitUntil(time.Duration(script.HangupTimeoutMs)*time.Millisecond, func(time.Time) bool { return ended() }) {
				end := time.Now()
				select {
				case <-hungUp:
				default: // the audio stopped: the call ended with its last packet
					end = time.Unix(0, lastPacket.Load())
				}
				tr.HangupMs = ms(end.Sub(said))
			} else {
				tr.Note = "not hung up on"
			}
			if onset, ok := far.firstAfter(said); ok {
				tr.ReplyLatencyMs = ms(onset.Sub(said))
			}
			report.Turns = append(report.Turns, tr)
			continue
		}
		if turn.Interrupt == "" {
			onset, last, ok := waitReply(said)
			if !ok {
				tr.Note = "no reply"
			} else {
				tr.ReplyLatencyMs = ms(onset.Sub(said))
				if !last.IsZero() {
					tr.ReplyMs = ms(last.Sub(onset))
				}
			}
			report.Turns = append(report.Turns, tr)
			continue
		}
		var onset time.Time
		if !waitUntil(time.Duration(script.ReplyTimeoutMs)*time.Millisecond, func(time.Time) bool {
			var ok bool
			onset, ok = far.firstAfter(said)
			return ok
		}) {
			tr.Note = "no reply to interrupt"
			report.Turns = append(report.Turns, tr)
			continue
		}
		tr.ReplyLatencyMs = ms(onset.Sub(said))
		waitUntil(time.Duration(turn.InterruptAfterMs)*time.Millisecond, func(now time.Time) bool { return false })
		cut := time.Now()
		interrupted := mouth.say(lines[turn.Interrupt])
		tr.Interrupt = &struct {
			AtMs   int  `json:"atMs"`
			StopMs *int `json:"stopMs"`
		}{AtMs: int(cut.Sub(onset).Milliseconds())}
		var stopped time.Time
		if waitUntil(10*time.Second, func(now time.Time) bool {
			var quiet bool
			stopped, quiet = far.quietSince(cut, 300*time.Millisecond, now)
			return quiet
		}) {
			tr.Interrupt.StopMs = ms(stopped.Add(frameMs * time.Millisecond).Sub(cut))
		}
		<-interrupted
		// then the reply to the interruption, if any, before the next line
		if _, last, ok := waitReply(time.Now()); ok && !last.IsZero() {
			tr.Note = "the voice answered the interruption"
		}
		report.Turns = append(report.Turns, tr)
	}
	report.EndedBy = "far end"
	if !ended() {
		report.EndedBy = "this caller"
		hangup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := call.dialog.Hangup(hangup); err != nil {
			log.Warn().Err(err).Msg("BYE failed")
		}
		cancel()
	}
	close(done)
	_ = call.media.Close()
	loops.Wait()
	report.Seconds = time.Since(start).Seconds()
	report.Recording = filepath.Join(outDir, "call.wav")
	rec.mu.Lock()
	err = writeStereoWAV(report.Recording, rec.out, rec.in, lineRate)
	rec.mu.Unlock()
	if err != nil {
		return err
	}
	out, _ := json.MarshalIndent(report, "", "  ")
	if err := os.WriteFile(filepath.Join(outDir, "report.json"), append(out, '\n'), 0o644); err != nil {
		return err
	}
	fmt.Println(string(out))
	return nil
}
