//! Asking an endpoint several things at once, and no more of them than it allows.

use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How many questions are asked at once: `most` to begin with, half as many after a round in which the endpoint said it is
/// asked too much, and one more after twenty rounds in which it did not. Hosts differ, and asking faster than one allows is
/// slower.
pub struct Pace { most: usize, at_once: AtomicUsize, clean: AtomicUsize, refused: AtomicUsize }

impl Pace {
    pub const fn new(most: usize) -> Self { Pace { most, at_once: AtomicUsize::new(most), clean: AtomicUsize::new(0), refused: AtomicUsize::new(0) } }
    /// To be called each time the endpoint says it is asked too much.
    pub fn refused(&self) { self.refused.fetch_add(1, Relaxed); }

    /// Run over a list, several at once, in its order. The first failure ends it.
    pub fn together<T: Sync, R: Send, E: Send>(&self, all: &[T], f: impl Fn(&T) -> Result<R, E> + Sync) -> Result<Vec<R>, E> {
        let (mut out, mut rest) = (Vec::with_capacity(all.len()), all);
        while !rest.is_empty() {
            let (some, more) = rest.split_at(self.at_once.load(Relaxed).min(rest.len()));
            rest = more;
            let before = self.refused.load(Relaxed);
            let got: Vec<Result<R, E>> = std::thread::scope(|s| {
                let hs: Vec<_> = some.iter().map(|x| { let f = &f; s.spawn(move || f(x)) }).collect();
                hs.into_iter().map(|h| h.join().unwrap_or_else(|e| std::panic::resume_unwind(e))).collect()
            });
            for r in got { out.push(r?); }
            let n = self.at_once.load(Relaxed);
            if self.refused.load(Relaxed) > before { self.at_once.store((n / 2).max(1), Relaxed); self.clean.store(0, Relaxed); }
            else if self.clean.fetch_add(1, Relaxed) >= 20 { self.at_once.store((n + 1).min(self.most), Relaxed); self.clean.store(0, Relaxed); }
        }
        Ok(out)
    }
}

/// The least time between one question and the next, for an endpoint that allows so many a second whatever they are: none
/// until it refuses, then a quarter of a second; each time it begins to refuse again, twice as much, or a quarter more once it
/// is a second; two seconds at most.
/// The same as core/endpoint.ts keeps for EVM endpoints.
pub struct Gap(Mutex<Turns>);
struct Turns { gap: Duration, next: Option<Instant>, refused: Option<Instant> }

impl Gap {
    pub const fn new() -> Self { Gap(Mutex::new(Turns { gap: Duration::ZERO, next: None, refused: None })) }
    /// Wait for this question's turn; gives when it was asked.
    pub fn turn(&self) -> Instant {
        let at = { let mut t = self.0.lock().unwrap(); let now = Instant::now(); let at = t.next.map_or(now, |n| n.max(now)); t.next = Some(at + t.gap); at };
        std::thread::sleep(at.saturating_duration_since(Instant::now()));
        Instant::now()
    }
    pub fn answered(&self, asked: Instant) { let mut t = self.0.lock().unwrap(); if t.refused.is_some_and(|r| asked > r) { t.refused = None; } }
    /// A refusal is the endpoint's, not the question's: no question is asked for as long as `wait`.
    pub fn refused(&self, wait: Duration) {
        let mut t = self.0.lock().unwrap();
        if t.refused.is_none() { t.gap = (if t.gap < Duration::from_secs(1) { t.gap * 2 } else { t.gap * 5 / 4 }).clamp(Duration::from_millis(250), Duration::from_secs(2)); }
        let now = Instant::now();
        t.refused = Some(now);
        t.next = t.next.max(Some(now + wait));
    }
}
/// How long a refusal asks to be left alone for (Retry-After, in seconds), a minute at most.
pub fn asked_to_wait(header: Option<&str>) -> Duration { Duration::from_secs(header.and_then(|h| h.trim().parse().ok()).unwrap_or(0).min(60)) }

impl Default for Gap { fn default() -> Self { Self::new() } }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn in_order_and_slower_when_refused() {
        static P: Pace = Pace::new(8);
        let all: Vec<usize> = (0..100).collect();
        assert_eq!(P.together(&all, |x| Ok::<_, ()>(x * 2)).unwrap(), all.iter().map(|x| x * 2).collect::<Vec<_>>());
        P.together(&all[..8], |x| { if *x == 3 { P.refused(); } Ok::<_, ()>(()) }).unwrap();
        assert_eq!(P.at_once.load(Relaxed), 4);
        assert_eq!(P.together(&all, |x| if *x == 50 { Err("fifty") } else { Ok(()) }), Err("fifty"));
    }
    #[test]
    fn spaced_once_for_each_time_it_begins_to_refuse() {
        let (g, began) = (Gap::new(), Instant::now());
        for _ in 0..50 { let t = g.turn(); g.answered(t); }
        assert!(began.elapsed() < Duration::from_millis(200), "no refusal, no waiting");
        for _ in 0..5 { g.refused(Duration::ZERO); }                 // several at once, or again and again while it waits
        assert_eq!(g.0.lock().unwrap().gap, Duration::from_millis(250));
        let began = Instant::now();
        for _ in 0..4 { let t = g.turn(); g.answered(t); }
        assert!(began.elapsed() >= Duration::from_millis(700));
        let began = Instant::now();
        g.refused(Duration::from_millis(600));
        assert_eq!(g.0.lock().unwrap().gap, Duration::from_millis(500));
        // everyone waits, and not only the question that was refused
        std::thread::scope(|s| { for _ in 0..2 { s.spawn(|| { let t = g.turn(); assert!(began.elapsed() >= Duration::from_millis(600)); g.answered(t); }); } });
        for (ms, _) in [(1000, 0), (1250, 1)] { let t = g.turn(); g.answered(t); g.refused(Duration::ZERO); assert_eq!(g.0.lock().unwrap().gap, Duration::from_millis(ms)); }
    }
}
