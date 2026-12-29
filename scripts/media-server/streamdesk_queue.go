// Compiled inside the pinned, vendored gosrt package for StreamDesk.
// The original Write treats a full packet channel as EOF. A UHD keyframe
// can exhaust that channel before the congestion controller runs.
package srt

import (
	"io"
	"os"
	"time"

	"github.com/datarhei/gosrt/packet"
)

// Keep the ordinary write path allocation-free. Only a reader whose own
// queue is full can wait, never the publisher or another SRT connection.
func (c *srtConn) streamdeskEnqueue(p packet.Packet) error {
	select {
	case <-c.ctx.Done():
		return io.EOF
	case c.writeQueue <- p:
		return nil
	default:
	}

	// MediaMTX sets a deadline before each frame. Cap the wait even if
	// there is no deadline. No queue growth, goroutines or polling.
	c.deadlineLock.Lock()
	deadline := c.writeDeadline
	c.deadlineLock.Unlock()
	wait := time.Second
	if !deadline.IsZero() {
		wait = min(wait, time.Until(deadline))
	}
	if wait <= 0 {
		return os.ErrDeadlineExceeded
	}

	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-c.ctx.Done():
		return io.EOF
	case c.writeQueue <- p:
		return nil
	case <-timer.C:
		return os.ErrDeadlineExceeded
	}
}
