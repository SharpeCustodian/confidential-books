//! Public history kept between reads (spec/history.md): what anyone can fetch, for a whole program or mint and never for one
//! account, so that a read which must replay it from its beginning fetches only what is new. The same file as
//! core/history.ts keeps for contracts.
//!
//! One JSON value a line: a header; items; and every so often a mark, `{"through", "hash", "sha256"}`: the block the items
//! before it reach, that block's hash, and the digest of the mark before it (the header, for the first) with every line
//! since. The marks are a chain: the whole file can be checked, and its end alone, without reading the rest.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// Where the file holds up to: a mark (which begins at byte `last`), or the header alone; and the byte it ends at.
#[derive(Clone)]
struct Sound { at: Option<(u64, String)>, sha: String, last: u64, end: u64 }

pub struct History { path: PathBuf, sound: Sound, lock: Option<Lock> }

fn digest(before: &str, lines: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(before.as_bytes());
    h.update(lines);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}
/// A mark's three values, where a line is one.
fn mark(line: &[u8]) -> Option<(u64, String, String)> {
    if !line.starts_with(b"{\"through\":") { return None; }
    let v: Value = serde_json::from_slice(line).ok()?;
    Some((v["through"].as_u64()?, v["hash"].as_str()?.into(), v["sha256"].as_str()?.into()))
}

impl History {
    /// The history of `source` in a folder, up to its last sound mark. A file that holds another source, or nothing
    /// yet, or begins too late for what is asked, is begun again. `first` gives the block to begin at, and whether nothing of the source is older;
    /// it is asked only where the file does not say.
    pub fn open<E: From<io::Error>>(state: &Path, network: &str, source: &str, first: impl Fn() -> Result<(u64, bool), E>) -> Result<(Self, u64), E> {
        fs::create_dir_all(state).map_err(|e| io::Error::new(e.kind(), format!("the state folder {}: {e}", state.display())))?;
        let name: String = format!("history-{network}-{source}").chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect();
        let path = state.join(format!("{name}.jsonl"));
        let lock = Lock::take(&path.with_extension("lock"))?;
        let mut line = String::new();
        if let Ok(f) = File::open(&path) { let _ = BufReader::new(f).read_line(&mut line); }
        let header: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let ours = line.ends_with('\n') && header["version"] == "public-history/0" && header["network"] == network && header["source"] == source;
        let mut begins = header["first"].as_u64().filter(|_| ours);
        if let (Some(b), false) = (begins, header["whole"] == true) { if first()?.0 < b { begins = None; } }
        if let Some(b) = begins {
            let sound = Self::tail(&path, &line)?;
            if sound.at.is_some() { return Ok((History { path, sound, lock }, b)); }
        }
        let (b, whole) = first()?;
        let header = format!("{}\n", json!({ "version": "public-history/0", "network": network, "source": source, "first": b, "whole": whole }));
        // another process is writing this file: what is read here stays in memory
        if lock.is_some() { fs::write(&path, &header)?; }
        Ok((History { path, sound: Self::start(&header), lock }, b))
    }

    /// The block the file reaches, and its hash.
    pub fn through(&self) -> Option<&(u64, String)> { self.sound.at.as_ref() }

    /// Whether this process may write the file: another that is keeping it has it to itself.
    pub fn ours(&self) -> bool { self.lock.is_some() }

    /// Nothing in the file holds: begin it again.
    pub fn reset(&mut self) -> io::Result<()> {
        let mut line = String::new();
        BufReader::new(File::open(&self.path)?).read_line(&mut line)?;
        self.sound = Self::start(&line);
        Ok(())
    }
    fn start(header: &str) -> Sound { Sound { at: None, sha: digest("", header.as_bytes()), last: 0, end: header.len() as u64 } }

    /// The last mark, checked against the one before it. Where the end does not hold, the whole file is checked for the
    /// last mark that does.
    fn tail(path: &Path, header: &str) -> io::Result<Sound> {
        let mut f = File::open(path)?;
        let size = f.metadata()?.len();
        let begin = Self::start(header);
        let mut window = 1u64 << 20;
        loop {
            let from = size.saturating_sub(window).max(begin.end);
            f.seek(SeekFrom::Start(from))?;
            let mut bytes = Vec::with_capacity((size - from) as usize);
            Read::by_ref(&mut f).take(size - from).read_to_end(&mut bytes)?;
            // the marks in the window: (start, end, values)
            let (mut marks, mut at) = (Vec::new(), 0usize);
            while let Some(n) = bytes[at..].iter().position(|b| *b == b'\n') {
                if let Some(m) = mark(&bytes[at..at + n]) { marks.push((at, at + n + 1, m)); }
                at += n + 1;
            }
            let whole = from == begin.end;
            match marks.len() {
                0 if whole => return Ok(begin),
                n if n >= 2 || whole => {
                    let (start, end, (through, hash, sha)) = marks.pop().unwrap();
                    let (before, since) = marks.pop().map(|(_, e, m)| (m.2, e)).unwrap_or((begin.sha.clone(), 0));
                    if digest(&before, &bytes[since..start]) == sha { return Ok(Sound { at: Some((through, hash)), sha, last: from + start as u64, end: from + end as u64 }); }
                    return Ok(Self::walk(path, header, |_| Ok(()))?);
                }
                _ => window *= 4,
            }
        }
    }

    /// Every line of the file up to its last sound mark, checked from the beginning.
    fn walk(path: &Path, header: &str, mut item: impl FnMut(&[u8]) -> io::Result<()>) -> io::Result<Sound> {
        let mut r = BufReader::with_capacity(1 << 20, File::open(path)?);
        r.seek(SeekFrom::Start(header.len() as u64))?;
        let mut sound = Self::start(header);
        let (mut since, mut line): (Vec<u8>, Vec<u8>) = (Vec::new(), Vec::new());
        loop {
            line.clear();
            if r.read_until(b'\n', &mut line)? == 0 || line.last() != Some(&b'\n') { return Ok(sound); }
            let Some((through, hash, sha)) = mark(&line) else { since.extend_from_slice(&line); continue };
            if digest(&sound.sha, &since) != sha { return Ok(sound); }
            for l in since.split_inclusive(|b| *b == b'\n') { item(l)?; }
            let last = sound.end + since.len() as u64;
            sound = Sound { at: Some((through, hash)), sha, last, end: last + line.len() as u64 };
            since.clear();
        }
    }

    /// The items of the file, every one of them checked. Where the file breaks off before its end, it counts from there.
    pub fn items(&mut self) -> io::Result<Vec<Value>> {
        let mut header = String::new();
        BufReader::new(File::open(&self.path)?).read_line(&mut header)?;
        let mut out = Vec::new();
        if self.sound.at.is_some() { self.sound = Self::walk(&self.path, &header, |l| { out.push(serde_json::from_slice(l)?); Ok(()) })?; }
        Ok(out)
    }

    /// Items up to a block, and the mark that closes them; with no items, the last mark is moved there. Without the lock
    /// nothing is written: another process keeps it.
    pub fn append(&mut self, items: &[Value], through: u64, hash: &str) -> io::Result<()> {
        if !self.lock.as_ref().is_some_and(Lock::still) { return Ok(()); }     // another's by now, where it was ever this one's
        let mut lines = Vec::new();
        for i in items { serde_json::to_writer(&mut lines, i)?; lines.push(b'\n'); }
        // a mark's digest is of the one before it and the lines between, which a mark that only moves leaves as they are
        let moves = items.is_empty() && self.sound.at.is_some();
        let (sha, from) = if moves { (self.sound.sha.clone(), self.sound.last) } else { (digest(&self.sound.sha, &lines), self.sound.end) };
        let last = from + lines.len() as u64;
        lines.extend_from_slice(format!("{{\"through\":{through},\"hash\":\"{hash}\",\"sha256\":\"{sha}\"}}\n").as_bytes());
        let mut f = OpenOptions::new().write(true).open(&self.path)?;
        f.set_len(from)?;                                             // what a run cut off left after the last mark, too
        f.seek(SeekFrom::End(0))?;
        f.write_all(&lines)?;
        if let Some(l) = &self.lock { let _ = File::open(&l.path).and_then(|l| l.set_modified(std::time::SystemTime::now())); }
        self.sound = Sound { at: Some((through, hash.to_string())), sha, last, end: from + lines.len() as u64 };
        Ok(())
    }
}

/// One process writes a file at a time, named in a file beside it, which it touches as it writes. core/lock.ts does the same, in the same
/// files; every order in which several can take it, with any of them killed at any step, is tried in core/test/lock-model.ts.
struct Lock { path: PathBuf, name: String }
impl Lock {
    /// None where another holds it, or is just then taking away one that no longer counts.
    fn take(path: &Path) -> io::Result<Option<Lock>> {
        let name = named_once();
        for _ in 0..2 {
            if !path.exists() && put_once(path, &name)? { return Ok(Some(Lock { path: path.into(), name })); }
            let Some(holder) = named(path) else { continue };
            if !dead(path, &holder) || !cleared(path, &holder, &name)? { return Ok(None); }
        }
        Ok(None)
    }
    /// Whether it is still this one's: a process that slept for longer than a lock counts may wake to find it another's.
    fn still(&self) -> bool { named(&self.path).as_deref() == Some(&self.name) }
}
impl Drop for Lock { fn drop(&mut self) { if self.still() { let _ = fs::remove_file(&self.path); } } }

/// Take a dead lock away; false where someone living is at it. Whoever does has first claimed that very lock, by the name in it, which can be
/// done once: judged dead, and then removed by its place alone, it could be another's by that time. Where whoever claimed it has died as well,
/// it is their claim that is claimed, and so on.
fn cleared(path: &Path, holder: &str, name: &str) -> io::Result<bool> {
    let (mut claims, mut of): (Vec<PathBuf>, String) = (Vec::new(), holder.into());
    loop {
        let hash: String = Sha256::digest(of.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect();
        let claim = beside(path, &format!(".{hash}.over"));
        claims.push(claim.clone());
        if put_once(&claim, name)? { break; }
        let Some(by) = named(&claim) else { return Ok(true) };                // done since, by whoever was at it: look again
        if !dead(&claim, &by) { return Ok(false); }
        of = by;
    }
    if named(path).as_deref() == Some(holder) { let _ = fs::remove_file(path); }
    for c in claims { let _ = fs::remove_file(c); }
    Ok(true)
}
fn beside(path: &Path, end: &str) -> PathBuf { let mut p = path.as_os_str().to_owned(); p.push(end); p.into() }
fn named(path: &Path) -> Option<String> { fs::read_to_string(path).ok() }
/// This process's id, and a word that is used once.
fn named_once() -> String {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{} {now}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}
/// Write a file only where there is none, and whole: it is written beside its place, and given its name there in one step (core/whole.ts).
fn put_once(path: &Path, text: &str) -> io::Result<bool> {
    let told = |e: io::Error| io::Error::new(e.kind(), format!("the state folder cannot be written: {e}"));
    let once = |r: io::Result<()>| match r { Ok(()) => Ok(true), Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(false), Err(e) => Err(e) };
    let part = beside(path, &format!(".{}.part", text.replace(' ', "-")));
    fs::write(&part, text).map_err(told)?;
    let put = once(fs::hard_link(&part, path));
    let _ = fs::remove_file(&part);
    // a disk that knows no second name for a file: once still, though not whole
    put.or_else(|_| once(OpenOptions::new().write(true).create_new(true).open(path).and_then(|mut f| f.write_all(text.as_bytes())))).map_err(told)
}
/// Whether a lock no longer counts: its process is gone, or it has not been touched for a quarter of an hour (in a container a process id soon
/// means another process). One with no name in it is from where a file cannot be put in place whole, by someone about to write it.
fn dead(path: &Path, name: &str) -> bool {
    let Ok(touched) = fs::metadata(path).and_then(|m| m.modified()) else { return false };
    let age = touched.elapsed().map_or(0, |e| e.as_secs());
    if name.is_empty() { age >= 10 } else { age >= 900 || !alive(name.split(' ').next().unwrap_or("")) }
}
/// Whether a process is there. One of another user may not be signalled, and is there all the same (core/lock.ts).
fn alive(pid: &str) -> bool {
    extern "C" { fn kill(pid: i32, signal: i32) -> i32; }
    // signal 0 is none: it only asks. A number that is not above 0 would mean a whole group of processes
    pid.parse().is_ok_and(|p: i32| p > 0 && (unsafe { kill(p, 0) } == 0 || io::Error::last_os_error().kind() == io::ErrorKind::PermissionDenied))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn folder(name: &str) -> PathBuf { let d = std::env::temp_dir().join(format!("aleo-history-{}-{name}", std::process::id())); let _ = fs::remove_dir_all(&d); d }
    fn file(d: &Path) -> PathBuf { d.join("history-aleo_testnet-p.aleo.jsonl") }
    fn open(d: &Path) -> (History, u64) { History::open::<io::Error>(d, "aleo:testnet", "p.aleo", || Ok((5, true))).unwrap() }
    fn n(v: &[Value]) -> Vec<u64> { v.iter().map(|x| x["n"].as_u64().unwrap()).collect() }

    #[test]
    fn grows_and_is_checked() {
        let d = folder("grows");
        { let (mut h, b) = open(&d); assert!(b == 5 && h.through().is_none()); h.append(&[json!({"n": 1}), json!({"n": 2})], 10, "a").unwrap(); h.append(&[], 20, "b").unwrap(); h.append(&[json!({"n": 3})], 30, "c").unwrap(); }
        { let (mut h, b) = open(&d); assert_eq!((b, h.through().unwrap().0), (5, 30)); assert_eq!(n(&h.items().unwrap()), [1, 2, 3]); }
        // nothing new, again and again: the mark moves, and the file does not grow
        { let (mut h, _) = open(&d); let size = fs::metadata(file(&d)).unwrap().len(); for t in 31..40 { h.append(&[], t, "c").unwrap(); } assert_eq!(fs::metadata(file(&d)).unwrap().len(), size); assert_eq!((h.through().unwrap().0, n(&h.items().unwrap())), (39, vec![1, 2, 3])); }
        { let (mut h, _) = open(&d); h.append(&[], 30, "c").unwrap(); }
        // a run cut off in the writing: its lines are dropped, and the next goes on from the mark
        OpenOptions::new().append(true).open(file(&d)).unwrap().write_all(b"{\"n\":9}\n{\"n\":").unwrap();
        { let (mut h, _) = open(&d); assert_eq!(h.through().unwrap().0, 30); h.append(&[json!({"n": 4})], 40, "d").unwrap(); assert_eq!(n(&h.items().unwrap()), [1, 2, 3, 4]); }
        // an item taken out of the middle: the end alone still holds, reading it all finds the break
        let text = fs::read_to_string(file(&d)).unwrap().replace("{\"n\":2}\n", "");
        fs::write(file(&d), text).unwrap();
        { let (mut h, _) = open(&d); assert_eq!(h.through().unwrap().0, 40); assert!(h.items().unwrap().is_empty() && h.through().is_none()); }
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn one_writer_and_the_right_source() {
        let d = folder("lock");
        let (mut h, _) = open(&d); h.append(&[json!({"n": 1})], 10, "a").unwrap();
        { let (mut other, _) = open(&d); other.append(&[json!({"n": 7})], 20, "b").unwrap(); assert!(!other.ours()); assert_eq!(n(&other.items().unwrap()), [1]); }        // reads, does not write
        drop(h);
        fs::write(file(&d).with_extension("lock"), "999999").unwrap();                                                                          // a process that is gone
        { let (mut h, _) = open(&d); h.append(&[json!({"n": 2})], 20, "b").unwrap(); assert_eq!(n(&h.items().unwrap()), [1, 2]); }
        // a lock with no name in it yet is someone's who is about to write it; an old one is no one's
        let lock = file(&d).with_extension("lock");
        fs::write(&lock, "").unwrap();
        { let (h, _) = open(&d); assert!(!h.ours()); }
        File::options().write(true).open(&lock).unwrap().set_modified(std::time::UNIX_EPOCH).unwrap();
        { let (h, _) = open(&d); assert!(h.ours()); }
        assert!(!lock.exists());
        // a dead lock that a process now dead as well had begun to take away
        let claim = |of: &str| beside(&lock, &format!(".{}.over", Sha256::digest(of.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect::<String>()));
        fs::write(&lock, "999999 a").unwrap(); fs::write(claim("999999 a"), "999998 b").unwrap(); fs::write(claim("999998 b"), "999997 c").unwrap();
        { let (h, _) = open(&d); assert!(h.ours()); }
        assert_eq!(fs::read_dir(&d).unwrap().count(), 1, "and nothing of it is left");
        // and one that a living process is taking away: it is left to it
        fs::write(&lock, "999999 a").unwrap(); fs::write(claim("999999 a"), format!("{} b", std::process::id())).unwrap();
        { let (h, _) = open(&d); assert!(!h.ours()); }
        fs::remove_file(claim("999999 a")).unwrap(); fs::remove_file(&lock).unwrap();
        // one that slept, and woke to find the lock another's, writes nothing more
        { let (mut h, _) = open(&d); let was = fs::read(file(&d)).unwrap(); fs::write(&lock, "1 other").unwrap(); h.append(&[json!({"n": 9})], 90, "z").unwrap(); assert_eq!(fs::read(file(&d)).unwrap(), was); }
        assert_eq!(fs::read_to_string(&lock).unwrap(), "1 other"); fs::remove_file(&lock).unwrap();
        // one held by another user's process, which may not be signalled, is held (1 is the system's own)
        fs::write(&lock, "1 other").unwrap();
        { let (h, _) = open(&d); assert!(!h.ours(), "a living process of another user was taken for dead"); }
        // another's file under this one's name, as names that differ in a sign come to the same one: left alone while another writes it, and then begun again
        for (was, is) in [("\"network\":\"aleo:testnet\"", "\"network\":\"aleo_testnet\""), ("\"source\":\"p.aleo\"", "\"source\":\"P.aleo\""), ("public-history/0", "public-history/1")] {
            let own = fs::read_to_string(file(&d)).unwrap(); let foreign = own.replacen(was, is, 1); assert_ne!(own, foreign);
            fs::write(file(&d), &foreign).unwrap(); fs::write(&lock, "1 other").unwrap();
            { let (h, _) = open(&d); assert!(!h.ours() && h.through().is_none()); }
            assert_eq!(fs::read_to_string(file(&d)).unwrap(), foreign); fs::remove_file(&lock).unwrap();
            { let (mut h, _) = open(&d); assert!(h.ours() && h.through().is_none()); h.append(&[json!({"n": 1})], 10, "a").unwrap(); h.append(&[json!({"n": 2})], 20, "b").unwrap(); }
        }
        // a mark moved after the whole file was read is where the one before it was
        { let (mut h, _) = open(&d); let was = fs::read_to_string(file(&d)).unwrap(); assert_eq!(n(&h.items().unwrap()), [1, 2]); h.append(&[], 99, "b").unwrap(); assert_eq!(fs::read_to_string(file(&d)).unwrap(), was.replace("\"through\":20,", "\"through\":99,")); }
        // begun at a later block than is asked now: begun again; whole: never
        let late = folder("late");
        { let (mut h, _) = History::open::<io::Error>(&late, "aleo:testnet", "p.aleo", || Ok((50, false))).unwrap(); h.append(&[json!({"n": 5})], 60, "e").unwrap(); }
        { let (h, b) = History::open::<io::Error>(&late, "aleo:testnet", "p.aleo", || Ok((55, false))).unwrap(); assert!(b == 50 && h.through().is_some()); }
        { let (h, b) = open(&late); assert!(b == 5 && h.through().is_none()); }
        // nothing kept yet: begun where it is asked now, though it was to begin earlier
        { let (_, b) = History::open::<io::Error>(&late, "aleo:testnet", "p.aleo", || Ok((70, false))).unwrap(); assert_eq!(b, 70); }
        fs::remove_dir_all(d).unwrap(); fs::remove_dir_all(late).unwrap();
    }
}
