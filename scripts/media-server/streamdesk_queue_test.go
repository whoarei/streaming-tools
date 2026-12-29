package srt

import (
	"context"
	"errors"
	"io"
	"os"
	"testing"
	"testing/synctest"
	"time"

	"github.com/datarhei/gosrt/packet"
)

func saturatedConn(t *testing.T, ctx context.Context) *srtConn {
	t.Helper()
	c := &srtConn{
		ctx:        ctx,
		start:      time.Now(),
		writeData:  make([]byte, 1316),
		writeQueue: make(chan packet.Packet, 1),
	}
	t.Cleanup(func() {
		for len(c.writeQueue) != 0 {
			(<-c.writeQueue).Decommission()
		}
	})
	if n, err := c.Write([]byte{42}); err != nil || n != 1 {
		t.Fatalf("initial write: %v, %d", err, n)
	}
	return c
}

func writeWhileFull(t *testing.T, c *srtConn) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		n, err := c.Write([]byte{81})
		if err == nil && n != 1 {
			err = io.ErrShortWrite
		}
		done <- err
	}()
	synctest.Wait()
	select {
	case err := <-done:
		t.Fatalf("write returned before a slot was available: %v", err)
	default:
	}
	return done
}

func TestStreamDeskQueueDrainsInOrder(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := saturatedConn(t, t.Context())
		done := writeWhileFull(t, c)
		for _, want := range []byte{42, 81} {
			p := <-c.writeQueue
			if got := p.Data(); len(got) != 1 || got[0] != want {
				t.Fatalf("got %v, expected %d", got, want)
			}
			p.Decommission()
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	})
}

func TestStreamDeskQueueDisconnect(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		c := saturatedConn(t, ctx)
		done := writeWhileFull(t, c)
		cancel()
		if err := <-done; !errors.Is(err, io.EOF) {
			t.Fatalf("expected EOF on close, got %v", err)
		}
	})
}

func TestStreamDeskQueueDeadline(t *testing.T) {
	for _, limit := range []time.Duration{0, 15 * time.Millisecond, 10 * time.Second} {
		t.Run(limit.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				c := saturatedConn(t, t.Context())
				start := time.Now()
				if limit > 0 {
					if err := c.SetWriteDeadline(start.Add(limit)); err != nil {
						t.Fatal(err)
					}
				}
				if err := <-writeWhileFull(t, c); !errors.Is(err, os.ErrDeadlineExceeded) {
					t.Fatalf("expected deadline, got %v", err)
				}
				want := time.Second
				if limit > 0 && limit < want {
					want = limit
				}
				if spent := time.Since(start); spent != want {
					t.Fatalf("waited %s, expected %s", spent, want)
				}
			})
		})
	}
}
