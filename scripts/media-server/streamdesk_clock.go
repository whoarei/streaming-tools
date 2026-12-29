// StreamDesk local file publisher, compiled into the pinned MediaMTX build.
package rtsp

import (
	"os"
	"time"

	"github.com/bluenviron/gortsplib/v5/pkg/description"
	"github.com/bluenviron/gortsplib/v5/pkg/format"
	"github.com/pion/rtp"

	"github.com/bluenviron/mediamtx/internal/stream"
	"github.com/bluenviron/mediamtx/internal/unit"
)

// File inputs often arrive in bursts (demux, GPU scheduling and loop seeks).
// Hold encoded packets *before* fan-out. TCP backpressure bounds memory;
// there is no per-player buffer here and no second encoder.
type filePacket struct {
	media  *description.Media
	format format.Format
	packet *rtp.Packet
	pts    int64
}

type fileClock struct {
	queue      chan filePacket
	decodeStep time.Duration
	cancel     chan struct{}
	done       chan struct{}
}

type frameClock struct {
	started    bool
	last       int64
	deadline   time.Time
	remainder  int64
	decodeStep time.Duration
	debt       time.Duration
}

// H264/H265 timestamps use 90 kHz. Group fragments by PTS. The fractional
// remainder avoids accumulating rounding errors on e.g. 60000/1001 streams.
func (c *frameClock) next(pts int64, now time.Time) time.Duration {
	if !c.started {
		c.started = true
		c.last = pts
		c.deadline = now.Add(120 * time.Millisecond)
		return c.deadline.Sub(now)
	}
	delta := pts - c.last
	if delta == 0 {
		return 0
	}
	c.last = pts
	step := c.decodeStep
	if step == 0 {
		if delta < 0 || delta > 90000 {
			c.remainder = 0
			c.debt = 0
			c.deadline = now
			return 0
		}
		n := delta*int64(time.Second) + c.remainder
		step = time.Duration(n / 90000)
		c.remainder = n % 90000
	}
	// Repay temporary scheduling overruns gradually. A slow machine must
	// neither accumulate minutes of delay nor send a burst to catch up.
	correction := min(c.debt, step/40)
	c.debt -= correction
	c.deadline = c.deadline.Add(step - correction)
	if c.deadline.Before(now.Add(-step / 2)) {
		c.debt = min(500*time.Millisecond, c.debt+now.Sub(c.deadline))
		c.deadline = now
	}
	return max(c.deadline.Sub(now), 0)
}

func (c *fileClock) run(dest *stream.SubStream) {
	defer close(c.done)
	clock := frameClock{decodeStep: c.decodeStep}
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		select {
		case <-c.cancel:
			return
		case item := <-c.queue:
			if item.media.Type == description.MediaTypeVideo && (!clock.started || clock.last != item.pts) {
				if d := clock.next(item.pts, time.Now()); d > 0 {
					timer.Reset(d)
					select {
					case <-timer.C:
					case <-c.cancel:
						return
					}
				}
			}
			dest.WriteUnit(item.media, item.format, &unit.Unit{PTS: item.pts, RTPPackets: []*rtp.Packet{item.packet}})
		}
	}
}

// Only the application's looping RTSP/TCP file publisher opts in.
// Each interleaved RTP packet already owns its payload. Decode PTS while
// the input callback still owns the session, leave the timestamps untouched.
func (s *session) startFileClock(dest *stream.SubStream) bool {
	if s.pathConf.UseAbsoluteTimestamp {
		return false
	}
	var step time.Duration
	if value := os.Getenv("STREAMDESK_FRAME_CLOCK"); value != "pts" {
		// For constant-rate B frames the sender has the decode cadence.
		// Preserve the original packet order and non-monotonic presentation timestamps.
		d, err := time.ParseDuration(value)
		if err != nil || d < time.Millisecond || d > 84*time.Millisecond {
			return false
		}
		step = d
	}
	c := &fileClock{queue: make(chan filePacket, 8192), decodeStep: step, cancel: make(chan struct{}), done: make(chan struct{})}
	s.fileClock = c
	go c.run(dest)
	for _, media := range s.rsession.AnnouncedDescription().Medias {
		for _, forma := range media.Formats {
			s.rsession.OnPacketRTP(media, forma, func(pkt *rtp.Packet) {
				pts, ok := s.rsession.PacketPTS(media, pkt)
				if !ok {
					return
				}
				select {
				case <-c.cancel:
				case c.queue <- filePacket{media: media, format: forma, packet: pkt, pts: pts}:
				}
			})
		}
	}
	return true
}

func (s *session) stopFileClock() {
	if c := s.fileClock; c != nil {
		close(c.cancel)
		<-c.done
		s.fileClock = nil
	}
}
