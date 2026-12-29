package rtsp

import (
	"testing"
	"time"
)

func TestStreamDeskClock(t *testing.T) {
	var c frameClock
	base := time.Unix(20, 0)
	first := c.next(4000, base)
	if first != 120*time.Millisecond {
		t.Fatal(first)
	}
	now := base.Add(first)
	for i := 1; i <= 60000; i++ {
		ts := 4000 + int64(i)*15015/10
		due := c.next(ts, now)
		if due < 16*time.Millisecond || due > 17*time.Millisecond {
			t.Fatal(i, due)
		}
		now = now.Add(due)
		if c.next(ts, now) != 0 {
			t.Fatal("fragment delayed twice")
		}
	}
	if span := now.Sub(base.Add(first)); span != 1001*time.Second {
		t.Fatal(span)
	}
	now = now.Add(500 * time.Millisecond)
	if c.next(c.last+1502, now) != 0 {
		t.Fatal("late frame delayed")
	}
	if c.next(c.last+1501, now) < 16*time.Millisecond {
		t.Fatal("post-stall burst")
	}
	if c.next(c.last+900000, now) != 0 || c.next(0, now) != 0 {
		t.Fatal("unsafe timestamp jump")
	}
}

func TestStreamDeskClockBFrames(t *testing.T) {
	now := time.Unix(40, 0)
	c := frameClock{decodeStep: 40 * time.Millisecond}
	now = now.Add(c.next(0, now))
	for _, pts := range []int64{10800, 3600, 7200, 21600, 14400, 18000} {
		d := c.next(pts, now)
		if d != 40*time.Millisecond {
			t.Fatalf("PTS %d reordered decode: %s", pts, d)
		}
		now = now.Add(d)
		if c.next(pts, now) != 0 {
			t.Fatal("fragment was delayed")
		}
	}
}

func TestStreamDeskClockRecovery(t *testing.T) {
	now := time.Unix(100, 0)
	c := frameClock{}
	now = now.Add(c.next(0, now))
	now = now.Add(140 * time.Millisecond)
	if c.next(3600, now) != 0 {
		t.Fatal("late video should be released")
	}
	for i := 2; i <= 151; i++ {
		d := c.next(int64(i)*3600, now)
		if d < 39*time.Millisecond || d > 40*time.Millisecond {
			t.Fatal("unexpected catchup", d)
		}
		now = now.Add(d)
	}
	if c.debt != 0 {
		t.Fatal(c.debt)
	}
}
