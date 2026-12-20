// For test/lies.ts: a reader asks a silent endpoint again after one second, two, four… up to a minute in all. With this loaded, those waits
// pass fifty times as fast, and nothing else about the reader is different.
const wait = globalThis.setTimeout;
globalThis.setTimeout = Object.assign((run, ms, ...rest) => wait(run, ms >= 500 && ms <= 60_000 ? ms / 50 : ms, ...rest), wait);
