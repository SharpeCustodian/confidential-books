/* A small client for Canton's JSON Ledger API (v2). Every call carries the caller's token: the participant decides what
   that user may read or submit, so a reader's token can read what its rights allow and nothing else. */
import { createHmac } from "node:crypto";
import { patiently } from "../../core/adapter.js";

export class LedgerError extends Error {
    constructor(public status: number, public body: string, path: string) { super(`${path}: HTTP ${status}: ${body.slice(0, 300)}`); }
}

export class Ledger {
    constructor(public base: string, private token: string) {}
    async call<T = any>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown, raw?: Uint8Array): Promise<T> {
        const r = await fetch(this.base + path, {
            method, headers: { Authorization: `Bearer ${this.token}`, "Content-Type": raw ? "application/octet-stream" : "application/json" },
            body: raw ? new Uint8Array(raw) : body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
        });
        const text = await r.text();
        if (!r.ok) throw new LedgerError(r.status, text, path);
        const answer = text ? JSON.parse(text) : undefined;
        if (answer === null) throw new LedgerError(r.status, "nothing", path);           // it has an object or a list to say, always
        return answer;
    }
    /** A question: asked again while the participant is busy, as nothing is changed by it. */
    get = <T = any>(path: string) => patiently(() => this.call<T>("GET", path));
    post = <T = any>(path: string, body?: unknown) => this.call<T>("POST", path, body);
    /** A list, however long, by the participant's own pages: asked for whole, one of more than two hundred is refused. A participant
        from before there were pages (`whole`, its question then) can give no more than that, and says so. */
    async pages<T = any>(path: string, body: object, field: string, whole: { path: string; body: object }): Promise<T[]> {
        const out: T[] = [];
        for (let pageToken: string | undefined; ;) {
            let page: Record<string, any>;
            try { page = await patiently(() => this.post(path, { ...body, ...(pageToken ? { pageToken } : {}) })); }
            catch (e) { if (pageToken || !(e instanceof LedgerError && e.status === 404)) throw e; return patiently(() => this.post<T[]>(whole.path, whole.body)); }
            for (const x of page[field] ?? []) out.push(x);
            if (!page.nextPageToken) return out;
            if (page.nextPageToken === pageToken) throw new Error(`${path}: the participant gives the same page again`);
            pageToken = page.nextPageToken;
        }
    }
}

/** A short-lived test token for a user (participants cap a token's lifetime), signed with the participant's HMAC secret. Real deployments get tokens from their identity
 *  provider; this is for local sandboxes run with the `unsafe-jwt-hmac-256` auth service. */
export function testToken(secret: string, userId: string, seconds = 240): string {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const head = b64({ alg: "HS256", typ: "JWT" }), body = b64({ sub: userId, scope: "daml_ledger_api", exp: Math.floor(Date.now() / 1000) + seconds });
    return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
}
